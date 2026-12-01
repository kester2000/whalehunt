/**
 * 腾讯文档白板后端（§8.3、U1）。
 *
 * 物理形态（实测确定）：**一个智能文档（smartcanvas）= 一块白板**，每页一个节点：
 * - 每道题一页，标题 `#T1`；
 * - `答案册` 一页、`随笔` 一页。
 *
 * 读写用腾讯文档托管 MCP 的 `smartcanvas.*` 工具：
 * - `create_page` 建页、`overwrite_page` 整页覆写（内容为 MDX/Markdown）；
 * - `read` 读回 MDX，再由 `mdxToMarkdown()` 折回我们模板用的 Markdown 子集。
 *
 * 选整页覆写而不是逐块编辑，是因为编排层本来就是"读整页 → 按节改 → 写整页"：
 * 与 `LocalBoard` 同语义，两个后端之间不会分叉。
 * @module @whalehunt/whalehunt/board/tencent-docs
 */
import { readFile, writeFile, mkdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { createHash } from 'node:crypto'

import { readSection, renderIdeaPage, renderLedgerPage, renderPuzzlePage, setSection } from '../core/template.js'
import { WhaleError } from '../core/errors.js'
import { DEFAULT_TOKEN_FILE, loadTencentToken, TencentMcpClient } from './tencent-mcp.js'

/**
 * 内容指纹，作为页面版本戳（与 LocalBoard 同一算法，回滚时能对得上）。
 * @param {string} text 内容。
 * @returns {string} 12 位十六进制指纹。
 */
export function fingerprint(text) {
  return createHash('sha256').update(String(text), 'utf8').digest('hex').slice(0, 12)
}

/**
 * 页名 → 腾讯文档页面标题。
 *
 * 页名是编排层的主键（`pT0`/`ledger`/`ideas`），标题是给人看的；
 * 两者映射固定，所以人改标题会让页面"找不到"——这是有意的：主键不能被人手改。
 * @param {string} name 页名。
 * @returns {string} 页面标题。
 */
export function titleOf(name) {
  if (name === 'ledger') return '答案册'
  if (name === 'ideas') return '随笔'
  if (/^p[^/]+$/.test(name)) return `#${name.slice(1)}`
  return name
}

/** 白板页面的名字（与 LocalBoard 的 `p<T>` 对齐）。 */
export function pageNameOf(puzzleId) {
  return `p${String(puzzleId).replace(/^#/, '')}`
}

// ── MDX → Markdown ──────────────────────────────────────────────
//
// 腾讯文档读回的是 MDX：<Heading level="2">题面</Heading>、<Table>…</Table> 这种。
// 我们只需要折回 `core/template.js` 用到的子集：标题、段落、引用、列表、表格、
// 分隔线、代码块。其它块类型退化成它的纯文本，不让它变成乱码。

/** 标签扫描器：只认名字 + 简单属性（值里没有裸 `>`）。 */
const TAG_RE = /<(\/?)([A-Za-z][A-Za-z0-9_.-]*)((?:\s+[^<>]*?)?)(\/?)>/g

/**
 * 拆属性串。
 * @param {string} text 属性串。
 * @returns {Record<string, string>} 属性。
 */
function parseAttrs(text) {
  /** @type {Record<string, string>} */
  const attrs = {}
  const re = /([A-Za-z_][\w.:-]*)\s*=\s*"([^"]*)"/g
  let match
  while ((match = re.exec(text)) !== null) attrs[match[1]] = match[2]
  return attrs
}

/**
 * 把 MDX 文本拆成节点树。
 * @param {string} text 正文（已去掉 frontmatter）。
 * @returns {{type: 'root', children: Array<Record<string, any>>}} 树。
 */
export function parseMdx(text) {
  const root = { type: 'root', name: 'root', attrs: {}, children: [] }
  const stack = [root]
  let last = 0
  let match
  TAG_RE.lastIndex = 0
  while ((match = TAG_RE.exec(text)) !== null) {
    const [full, closing, name, attrs, selfClosing] = match
    const before = text.slice(last, match.index)
    if (before !== '') stack[stack.length - 1].children.push({ type: 'text', text: before })
    if (closing !== '') {
      while (stack.length > 1) {
        const node = stack.pop()
        if (node.name === name) break
      }
    } else if (selfClosing !== '') {
      stack[stack.length - 1].children.push({ type: 'element', name, attrs: parseAttrs(attrs), children: [] })
    } else {
      const node = { type: 'element', name, attrs: parseAttrs(attrs), children: [] }
      stack[stack.length - 1].children.push(node)
      stack.push(node)
    }
    last = match.index + full.length
  }
  const tail = text.slice(last)
  if (tail !== '') stack[stack.length - 1].children.push({ type: 'text', text: tail })
  return root
}

/**
 * 还原 JSX 文本里的实体与反斜杠转义（腾讯文档会把 `[`、`#` 等转成 `\[`、`\#`）。
 * 注意：**每一处裸文本都要过这个函数**——列表项、块间散落文本也走它，
 * 否则写回再读会越攒越多反斜杠。
 * @param {string} text 原文。
 * @returns {string} 还原后的文本。
 */
function unescapeInline(text) {
  return String(text)
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/\\([\\`*_{}[\]()#+\-.!|>~])/g, '$1')
}

/**
 * 取文本内容并还原 JSX 转义。
 * @param {Array<Record<string, any>>} nodes 节点。
 * @returns {string} 纯文本（保留行内 Markdown）。
 */
function inlineText(nodes) {
  return unescapeInline(nodes.map(node => {
    if (node.type === 'text') return node.text
    return inlineText(node.children ?? [])
  }).join(''))
}

/**
 * 取一个元素里"一行文本"（表格单元格里可能有多个段落）。
 * @param {Array<Record<string, any>>} nodes 节点。
 * @returns {string} 单行文本。
 */
function oneLine(nodes) {
  return inlineText(nodes).split(/\r?\n/).map(line => line.trim()).filter(Boolean).join(' ')
}

/**
 * 渲染表格。
 * @param {Array<Record<string, any>>} children TableRow 列表。
 * @returns {string[]} Markdown 行。
 */
function renderTable(children) {
  const rows = []
  for (const row of children) {
    if (row.type !== 'element' || (row.name !== 'TableRow' && row.name !== 'TableHeaderRow')) continue
    const cells = row.children
      .filter(child => child.type === 'element' && child.name === 'TableCell')
      .map(cell => oneLine(cell.children).replace(/\|/g, '\\|'))
    rows.push(`| ${cells.join(' | ')} |`)
    if (rows.length === 1) rows.push(`|${cells.map(() => '---').join('|')}|`)
  }
  return rows
}

/**
 * 渲染列表。
 * @param {Array<Record<string, any>>} children 节点。
 * @param {'-'|'1.'} bullet 列表符号。
 * @returns {string[]} Markdown 行。
 */
function renderList(children, bullet) {
  const items = []
  const pushText = text => {
    for (const line of unescapeInline(text).split(/\r?\n/)) {
      const trimmed = line.trim()
      if (trimmed !== '') items.push(`${bullet} ${trimmed}`)
    }
  }
  for (const child of children) {
    if (child.type === 'text') pushText(child.text)
    else if (child.type === 'element' && (child.name === 'ListItem' || child.name === 'NumberedListItem' || child.name === 'BulletedListItem')) {
      const text = oneLine(child.children)
      if (text !== '') items.push(`${bullet} ${text}`)
    } else {
      const text = inlineText([child]).trim()
      if (text !== '') pushText(text)
    }
  }
  return items
}

/**
 * 渲染块级节点为 Markdown 块。
 * @param {Array<Record<string, any>>} children 节点。
 * @returns {string[]} 块列表。
 */
function renderBlocks(children) {
  /** @type {string[]} */
  const blocks = []
  let pendingText = ''
  const flushText = () => {
    const trimmed = unescapeInline(pendingText).trim()
    if (trimmed !== '') blocks.push(trimmed)
    pendingText = ''
  }
  for (const node of children) {
    if (node.type === 'text') {
      pendingText += node.text
      continue
    }
    const name = node.name
    if (name === 'Paragraph') {
      const text = oneLine(node.children).replace(/^\s+/, '')
      const lead = inlineText(node.children).trim()
      if (lead !== '') blocks.push(lead)
      else if (text !== '') blocks.push(text)
      continue
    }
    flushText()
    if (name === 'Heading') {
      const level = Number(node.attrs.level ?? 1) || 1
      const text = oneLine(node.children)
      if (text !== '') blocks.push(`${'#'.repeat(Math.min(Math.max(level, 1), 6))} ${text}`)
      continue
    }
    if (name === 'BlockQuote') {
      const text = inlineText(node.children).trim()
      if (text !== '') blocks.push(text.split(/\r?\n/).map(line => `> ${line}`).join('\n'))
      continue
    }
    if (name === 'BulletedList') {
      const items = renderList(node.children, '-')
      if (items.length > 0) blocks.push(items.join('\n'))
      continue
    }
    if (name === 'NumberedList') {
      const items = renderList(node.children, '1.')
      if (items.length > 0) blocks.push(items.join('\n'))
      continue
    }
    if (name === 'Table') {
      const rows = renderTable(node.children)
      if (rows.length > 0) blocks.push(rows.join('\n'))
      continue
    }
    if (name === 'Divider' || name === 'HorizontalRule') {
      blocks.push('---')
      continue
    }
    if (name === 'CodeBlock' || name === 'Code') {
      const text = inlineText(node.children).replace(/^\n+|\n+$/g, '')
      const lang = node.attrs.lang ?? node.attrs.language ?? ''
      blocks.push(`\`\`\`${lang}\n${text}\n\`\`\``)
      continue
    }
    if (name === 'Image') {
      const alt = node.attrs.alt ?? ''
      const src = node.attrs.src ?? node.attrs.url ?? ''
      if (src !== '') blocks.push(`![${alt}](${src})`)
      continue
    }
    // 未知块：有块级子节点就递归，否则当段落处理。
    const hasBlocks = (node.children ?? []).some(child => child.type === 'element'
      && ['Paragraph', 'Heading', 'Table', 'BulletedList', 'NumberedList', 'BlockQuote', 'Divider', 'CodeBlock'].includes(child.name))
    if (hasBlocks) {
      blocks.push(...renderBlocks(node.children))
    } else {
      const text = inlineText(node.children ?? []).trim()
      if (text !== '') blocks.push(text)
    }
  }
  flushText()
  return blocks
}

/**
 * 去掉页面头部的 frontmatter（`---\ntitle: …\n---`）。
 *
 * 注意：分页时**每一块都会重复一次 frontmatter**（实测 chunk 2 也带），
 * 所以每块都要单独剥；只剥整串开头会让第二块的前缀被当成正文写回去，
 * `title: …` 下一行是 `---` 时会被 Markdown 解析成 setext 二级标题（踩过）。
 * @param {string} text MDX 正文。
 * @returns {string} 去掉 frontmatter 的正文。
 */
export function stripFrontmatter(text) {
  return String(text ?? '').replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '')
}

/**
 * 把腾讯文档读回的 MDX 折成模板用的 Markdown。
 * @param {string} mdx MDX 正文。
 * @returns {string} Markdown。
 */
export function mdxToMarkdown(mdx) {
  const text = stripFrontmatter(mdx)
  const root = parseMdx(text)
  const blocks = renderBlocks(root.children)
  return `${blocks.join('\n\n').trim()}\n`
}

// ── 白板后端 ────────────────────────────────────────────────────

/**
 * 腾讯文档白板：接口与 {@link import('./local.js').LocalBoard} 一致，编排层不用改。
 */
export class TencentDocsBoard {
  /**
   * @param {{
   *   fileId?: string|null,
   *   docTitle?: string,
   *   tokenPath?: string,
   *   registryPath?: string|null,
   *   mcp?: {callTool: (name: string, args?: Record<string, any>) => Promise<any>}|null,
   *   decode?: (mdx: string) => string,
   * }} options 白板参数。
   */
  constructor(options = {}) {
    this.fileId = options.fileId ?? null
    this.docTitle = options.docTitle ?? '鲸寻白板'
    this.tokenPath = options.tokenPath ?? DEFAULT_TOKEN_FILE
    this.registryPath = options.registryPath ?? null
    this.decode = options.decode ?? mdxToMarkdown
    this.injectedMcp = options.mcp ?? null
    /** @type {any} */
    this.client = null
    this.url = null
    /** @type {Map<string, string>} 页名 → pageId。 */
    this.pages = new Map()
    this.readyPromise = null
  }

  /**
   * 取（或造）MCP 客户端。
   * @returns {Promise<any>} MCP 客户端。
   */
  async mcp() {
    if (this.injectedMcp !== null) return this.injectedMcp
    if (this.client !== null) return this.client
    const { accessToken } = await loadTencentToken(this.tokenPath)
    this.client = new TencentMcpClient({ accessToken })
    return this.client
  }

  /**
   * 读注册表（fileId + 页映射）。
   * @returns {Promise<void>} 完成。
   */
  async loadRegistry() {
    if (this.registryPath === null) return
    try {
      const raw = JSON.parse(await readFile(this.registryPath, 'utf8'))
      if (this.fileId === null && typeof raw.fileId === 'string') this.fileId = raw.fileId
      if (typeof raw.url === 'string') this.url = raw.url
      for (const [name, pageId] of Object.entries(raw.pages ?? {})) {
        if (typeof pageId === 'string') this.pages.set(name, pageId)
      }
    } catch (error) {
      if (/** @type {any} */ (error)?.code !== 'ENOENT') throw error
    }
  }

  /**
   * 写注册表。
   * @returns {Promise<void>} 完成。
   */
  async saveRegistry() {
    if (this.registryPath === null) return
    await mkdir(dirname(this.registryPath), { recursive: true })
    await writeFile(this.registryPath, `${JSON.stringify({
      fileId: this.fileId,
      url: this.url,
      pages: Object.fromEntries(this.pages),
    }, null, 2)}\n`, 'utf8')
  }

  /**
   * 确保白板文档存在（没有就建一个智能文档）。
   * @returns {Promise<string>} fileId。
   */
  async ensureDoc() {
    if (this.readyPromise !== null) return this.readyPromise
    this.readyPromise = (async () => {
      await this.loadRegistry()
      if (this.fileId !== null) return this.fileId
      const mcp = await this.mcp()
      const created = await mcp.callTool('manage.create_file', {
        title: this.docTitle,
        file_type: 'smartcanvas',
      })
      if (typeof created?.file_id !== 'string' || created.file_id === '') {
        throw new Error(`建白板文档失败：${JSON.stringify(created).slice(0, 300)}`)
      }
      this.fileId = created.file_id
      this.url = typeof created.url === 'string' ? created.url : null
      await this.saveRegistry()
      return this.fileId
    })()
    return this.readyPromise
  }

  /**
   * 列出文档页面树。
   * @returns {Promise<Array<{id: string, title: string}>>} 扁平页面列表。
   */
  async listPages() {
    const fileId = await this.ensureDoc()
    const mcp = await this.mcp()
    const tree = await mcp.callTool('smartcanvas.get_page_tree', { file_id: fileId })
    return Array.isArray(tree?.pages) ? tree.pages : []
  }

  /**
   * 页名 → pageId；`create=true` 时没有就建。
   * @param {string} name 页名。
   * @param {{create?: boolean}} [options] 选项。
   * @returns {Promise<string|null>} pageId。
   */
  async pageId(name, options = {}) {
    if (this.pages.has(name)) return this.pages.get(name) ?? null
    const title = titleOf(name)
    const pages = await this.listPages()
    const found = pages.find(page => page.title === title)
    if (found !== undefined && typeof found.id === 'string') {
      this.pages.set(name, found.id)
      await this.saveRegistry()
      return found.id
    }
    if (options.create !== true) return null
    const fileId = await this.ensureDoc()
    const mcp = await this.mcp()
    const created = await mcp.callTool('smartcanvas.create_page', { file_id: fileId, title })
    if (typeof created?.page_id !== 'string' || created.page_id === '') {
      throw new Error(`建页面「${title}」失败：${JSON.stringify(created).slice(0, 300)}`)
    }
    this.pages.set(name, created.page_id)
    await this.saveRegistry()
    return created.page_id
  }

  /**
   * 读一页完整 MDX（处理分页）。
   * @param {string} pageId 页面 id。
   * @returns {Promise<string>} MDX。
   */
  async readPageMdx(pageId) {
    const fileId = await this.ensureDoc()
    const mcp = await this.mcp()
    const parts = []
    let nextToken = ''
    for (let guard = 0; guard < 50; guard += 1) {
      const page = await mcp.callTool('smartcanvas.read', {
        file_id: fileId,
        page_id: pageId,
        size: 20,
        ...(nextToken === '' ? {} : { next_token: nextToken }),
      })
      // 每块都带一遍 frontmatter，必须逐块剥（见 stripFrontmatter 的说明）。
      if (typeof page?.content === 'string') parts.push(stripFrontmatter(page.content))
      const next = page?.next_token
      if (typeof next !== 'string' || next === '') break
      nextToken = next
    }
    return parts.join('\n')
  }

  /**
   * 读一页；不存在返回 null。
   * @param {string} name 页名。
   * @returns {Promise<string|null>} Markdown。
   */
  async read(name) {
    const pageId = await this.pageId(name)
    if (pageId === null) return null
    const mdx = await this.readPageMdx(pageId)
    return this.decode(mdx)
  }

  /**
   * 整页覆写。
   * @param {string} name 页名。
   * @param {string} text Markdown。
   * @returns {Promise<{ref: string, version: string, pageId: string, url: string|null}>} 写入结果。
   */
  async write(name, text) {
    const pageId = await this.pageId(name, { create: true })
    const fileId = await this.ensureDoc()
    const mcp = await this.mcp()
    await mcp.callTool('smartcanvas.overwrite_page', {
      file_id: fileId,
      page_id: pageId,
      content: String(text),
    })
    // 版本取"读回来的那一份"：腾讯文档会规范化空行，直接指纹原文会让
    // 第二次 read 的版本与第一次 write 的版本对不上（契约要求稳定）。
    const readBack = this.decode(await this.readPageMdx(pageId))
    return { ref: `文档:${name}`, version: fingerprint(readBack), pageId, url: this.url }
  }

  /**
   * 建题页（已存在则原样返回）。
   * @param {{puzzleId: string, title?: string, kind?: 'puzzle'|'meta', link?: string, source?: string, status?: string}} input 题页信息。
   * @returns {Promise<{ref: string, created: boolean, version: string, body: string}>} 结果。
   */
  async ensurePuzzlePage(input) {
    const name = pageNameOf(input.puzzleId)
    const existing = await this.read(name)
    if (existing !== null) return { ref: `文档:${name}`, created: false, version: fingerprint(existing), body: existing }
    const body = renderPuzzlePage(input)
    const written = await this.write(name, body)
    return { ref: written.ref, created: true, version: written.version, body }
  }

  /**
   * 读题页某一节。
   * @param {{puzzleId: string, section: string}} input 参数。
   * @returns {Promise<{ref: string, content: string|null, version: string}>} 节内容。
   */
  async readPuzzleSection(input) {
    const name = pageNameOf(input.puzzleId)
    const body = await this.read(name)
    if (body === null) return { ref: `文档:${name}`, content: null, version: '' }
    return { ref: `文档:${name}`, content: readSection(body, input.section), version: fingerprint(body) }
  }

  /**
   * 写题页某一节。
   * @param {{puzzleId: string, section: string, content: string, mode?: 'append'|'replace', kind?: 'puzzle'|'meta', stamp?: string}} input 参数。
   * @returns {Promise<{ref: string, version: string}>} 写入结果。
   */
  async writePuzzleSection(input) {
    const name = pageNameOf(input.puzzleId)
    const body = await this.read(name)
    if (body === null) throw new Error(`题页 ${input.puzzleId} 还不存在：先建档再写。`)
    const withStamp = input.stamp === undefined ? input.content : `${input.content.trim()}\n\n> ${input.stamp}`
    const next = setSection(body, input.section, withStamp, { mode: input.mode ?? 'append', kind: input.kind ?? 'puzzle' })
    return this.write(name, next)
  }

  /**
   * 把题图放进白板——**这个后端还没接**。
   *
   * 智能文档（smartcanvas）的图片要走上传输/专有 MDX 节点，和在线表格的
   * `sheet.insert_image` 不是一回事；没实测过的写入路径不能假装成功，
   * 否则人打开文档只会看到占位文字。当前用 `tencent-sheet` 后端。
   * @returns {Promise<never>} 永远拒绝。
   */
  async insertPuzzleImages() {
    throw new WhaleError(
      'BOARD_UNAVAILABLE',
      '腾讯文档（智能文档）后端还没接「把图片放进白板」：图片会变成一段没有人看得见的文字。'
      + '要让人看见题图，把 board.backend 换成 tencent-sheet（在线表格）再放。',
    )
  }

  /**
   * 重建答案册整页。
   * @param {{ledger: Record<string, any>, expected?: Array<Record<string, any>>, rounds?: Array<Record<string, any>>}} input 账本与应有清单。
   * @returns {Promise<{ref: string, version: string}>} 写入结果。
   */
  async renderLedger(input) {
    return this.write('ledger', renderLedgerPage(input))
  }

  /**
   * 重建随笔页。
   * @param {{book: Record<string, any>}} input 随笔本。
   * @returns {Promise<{ref: string, version: string}>} 写入结果。
   */
  async renderIdeas(input) {
    return this.write('ideas', renderIdeaPage(input.book))
  }

  /**
   * 读题目总表里的分区（§4.5）。
   *
   * 智能文档后端没有"总表页签"这个概念（一题一页），分区目前只存在于题页头部；
   * 这里明确返回空数组，而不是假装读到了——调用方会把"没读到分区"当成没分区。
   * @returns {Promise<Array<{puzzleId: string, title: string, round: string, status: string}>>} 空行。
   */
  async readIndex() {
    return []
  }
}

/**
 * 默认注册表路径：放在数据目录里，与 LocalBoard 的 board/ 并列。
 * @param {string} dir 数据目录。
 * @returns {string} 路径。
 */
export function defaultRegistryPath(dir) {
  return join(dir, 'tencent-board.json')
}
