/**
 * 腾讯在线表格白板后端（"表格格式"，2026-12-01 按使用者要求换的形态）。
 *
 * 物理形态：**一个在线表格（sheet）= 一块白板**，**一个页签（子表）= 一道题**；
 * 另有 `答案册`、`随笔` 两个页签。
 *
 * **页签用题名命名**（`欢迎来到互联网`），不挂 `#` 前缀——页签是给人看的；
 * 题目主键（`#3`）只做内部标识，`文档:#3` 这个 ref 不随页签改名而变。
 * 老表里按 `#键` 建的页签，第一次被读到时会自动迁成题名（`sheet.rename_sheet`）。
 *
 * 每个题页签是"题目内容是主体"的一张表（2026-12-02 按使用者要求改）：
 *
 * - 顶部只有 `题名 / 链接 / 状态`（分区有证据才多一行）；
 * - `风味文本` 一行；
 * - `题面` **一行一段**（A 列 1..N，B 列原文）；
 * - `题面图` 紧跟题面（真图，一行一张）；
 * - 人的思路 / 鲸寻的理解 / 假设与验证 / 草稿区 / 结论候选 / 死路 / 收尾 排在下面。
 *
 * 鲸寻按"节名在 A 列、内容在 B 列（题面按行号）"读写；题面增删段落时用
 * `sheet.insert_dimension`/`delete_dimension` 搬行，图片块与登记跟着平移。
 * 与 `LocalBoard`/`TencentDocsBoard` 同一套 `BoardPort` 接口，编排层不动。
 * @module @whalehunt/whalehunt/board/tencent-sheet
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { createHash } from 'node:crypto'

import { emptySectionHint, renderIdeaPage, renderLedgerPage, sectionsFor } from '../core/template.js'
import { CODES, WhaleError } from '../core/errors.js'
import { fitSize, imageSize, mediaTypeOf } from '../core/image-size.js'
import { DEFAULT_TOKEN_FILE, loadTencentToken, TencentMcpClient } from './tencent-mcp.js'
import { tabLabelOf, tabTitleOf } from '../core/puzzle-key.js'

/** 内容指纹（与其它后端同算法）。 */
export function fingerprint(text) {
  return createHash('sha256').update(String(text), 'utf8').digest('hex').slice(0, 12)
}

/** 主键 → 老式页签名（`#3`）。新页签改用题名（`tabTitleOf`），这里只用于迁移与兜底。 */
export function tabNameOf(puzzleId) {
  return tabLabelOf(puzzleId)
}

/** 页签名 → 题号：只在页签仍是老式 `#键` 时成立（题名页签反推不出主键，走注册表 `pages`）。 */
export function puzzleIdOfTab(tabName) {
  return String(tabName)
}

const LEDGER_TAB = '答案册'
const IDEAS_TAB = '随笔'
const INDEX_TAB = '题目总表'
/** 题图块的节名（人打开表看到的就是这三个字，所以不叫「附件」「图片」这种机器词）。 */
export const IMAGE_HEADING = '题面图'
/** 题图显示的上限框（像素）：宽受内容列约束，高超这个就会把一屏占满。 */
const IMAGE_BOX = Object.freeze({ maxWidth: 1000, maxHeight: 1000 })
/** 图与图之间留的空行高度（像素）。 */
const IMAGE_GAP = 8

/**
 * 题页顶部只留人真会看的信息（2026-12-02 按使用者要求收口）：
 * 题号/类型/来源/难度不进表——内部身份在注册表和「题目总表」里，难度与来源不是解题材料。
 */
const META_KEYS = Object.freeze(['题名', '链接', '分区', '状态'])
/** 老页可能有的元信息标签：读的时候要认（迁移前），写新页时不再生成。 */
const LEGACY_META_KEYS = Object.freeze(['题号', '类型', '分区', '链接', '来源', '难度', '状态'])
const META_LABELS = new Set([...META_KEYS, ...LEGACY_META_KEYS])
/** 题面按行拆（一行一段）；其它节仍是一个单元格。 */
const PARAGRAPH_SECTION = '题面'

/**
 * 表格里的节顺序：题面是主体，题面图紧跟在题面后面，工作区在下面。
 * meta 题没有题面，就把题面图放在答案集后面。
 * @param {'puzzle'|'meta'} kind 题型。
 * @returns {string[]} 节名顺序。
 */
function sheetSections(kind) {
  const base = [...sectionsFor(kind)]
  if (kind === 'meta') return [base[0], IMAGE_HEADING, ...base.slice(1)]
  return [base[0], PARAGRAPH_SECTION, IMAGE_HEADING, ...base.slice(2)]
}

/** 所有能当"节/元信息"的 A 列标签；题面的行号、图片的「图 N」不算。 */
const KNOWN_LABELS = new Set([...META_LABELS, ...sectionsFor('puzzle'), ...sectionsFor('meta'), IMAGE_HEADING])


/**
 * 白板页名（`ledger`/`ideas`/`pT0`）→ 表格页签名。
 * @param {string} name 页名。
 * @returns {string} 页签名。
 */
export function tabNameForPage(name) {
  if (name === 'ledger') return LEDGER_TAB
  if (name === 'ideas') return IDEAS_TAB
  if (/^p[^/]+$/.test(name)) return tabLabelOf(`#${name.slice(1)}`)
  return name
}

/** 元信息行（旧版顺序；新页不再按它写，读老页时仍认这些标签）。 */

/**
 * 把二维单元格表读成 `Map<row, Map<col, string>>`。
 * @param {Array<Record<string, any>>} cells `sheet.get_cell_data` 的 cells。
 * @returns {Map<number, Map<number, string>>} 行 → 列 → 文本。
 */
function toGrid(cells) {
  /** @type {Map<number, Map<number, string>>} */
  const grid = new Map()
  for (const cell of cells ?? []) {
    const row = Number(cell.row)
    const col = Number(cell.col)
    if (!Number.isInteger(row) || !Number.isInteger(col)) continue
    const text = typeof cell.string_value === 'string' && cell.string_value !== ''
      ? cell.string_value
      : cell.value_type === 'NUMBER' && typeof cell.number_value === 'number'
        ? String(cell.number_value)
        : ''
    if (text === '') continue
    if (!grid.has(row)) grid.set(row, new Map())
    grid.get(row).set(col, text)
  }
  return grid
}

/**
 * 行数据 → Markdown 表格（`read()` 的合成视图）。
 * @param {string} title 标题。
 * @param {Array<Array<string>>} rows 行。
 * @returns {string} Markdown。
 */
function tableToMarkdown(title, rows) {
  if (rows.length === 0) return `# ${title}\n`
  const header = rows[0]
  const lines = [`# ${title}`, '', `| ${header.join(' | ')} |`, `|${header.map(() => '---').join('|')}|`]
  for (const row of rows.slice(1)) lines.push(`| ${row.join(' | ')} |`)
  return `${lines.join('\n')}\n`
}

/**
 * 网格里最大行号（没有内容时 -1）。
 * @param {Map<number, Map<number, string>>} grid 网格。
 * @returns {number} 最大行号。
 */
function maxRowOf(grid) {
  let max = -1
  for (const row of grid.keys()) max = Math.max(max, row)
  return max
}

/**
 * A 列的标签（去空白）；空单元返回空串。
 * @param {Map<number, Map<number, string>>} grid 网格。
 * @param {number} row 行号。
 * @returns {string} 标签。
 */
function labelAt(grid, row) {
  return String(grid.get(row)?.get(0) ?? '').trim()
}

/**
 * 一个节的内容行：标签行下面、下一个已知标签之前的所有行（含空行，行号用来定位）。
 * 题面是"一行一段"，所以这里返回行号列表，不只是文本。
 * @param {Map<number, Map<number, string>>} grid 网格。
 * @param {number} labelRow 节标签所在行。
 * @param {number} maxRow 最大行号。
 * @returns {number[]} 内容行号。
 */
function contentRowsOf(grid, labelRow, maxRow) {
  const rows = []
  for (let row = labelRow + 1; row <= maxRow; row += 1) {
    const label = labelAt(grid, row)
    // 「图 N」是图片行的编号：即使人把「题面图」标签删了，也不能把它当成题面内容写掉。
    if (label !== '' && (KNOWN_LABELS.has(label) || /^图 \d+$/u.test(label))) break
    rows.push(row)
  }
  return rows
}

/**
 * 一个节的正文：标签行 B（如果它不是空/占位）＋下面内容行的 B。
 * @param {Map<number, Map<number, string>>} grid 网格。
 * @param {number} labelRow 节标签所在行。
 * @param {number} maxRow 最大行号。
 * @returns {string} 正文。
 */
function sectionTextAt(grid, labelRow, maxRow) {
  const lines = []
  const labelValue = String(grid.get(labelRow)?.get(1) ?? '').trim()
  if (labelValue !== '' && labelValue !== ' ') lines.push(labelValue)
  for (const row of contentRowsOf(grid, labelRow, maxRow)) {
    const value = String(grid.get(row)?.get(1) ?? '').trim()
    if (value !== '' && value !== ' ') lines.push(value)
  }
  return lines.join('\n')
}

/**
 * 从 `row` 开始（不含）找下一个已知标签行；没有就返回 `maxRow + 1`。
 * @param {Map<number, Map<number, string>>} grid 网格。
 * @param {number} row 起始行。
 * @param {number} maxRow 最大行号。
 * @returns {number} 下一节的行号（或末尾的后一行）。
 */
function nextLabelRow(grid, row, maxRow) {
  for (let at = row + 1; at <= maxRow; at += 1) {
    const label = labelAt(grid, at)
    if (label !== '' && KNOWN_LABELS.has(label)) return at
  }
  return maxRow + 1
}

/**
 * 把节正文拆成行：一行一段（空行丢掉）。
 * @param {string} text 正文。
 * @returns {string[]} 段落。
 */
function paragraphsOf(text) {
  return String(text ?? '')
    .split(/\r?\n/u)
    .map(line => line.trim())
    // 老页面把题面写成 Markdown 列表（`- 一段`）；拆成表格行之后 A 列已经有行号，
    // 再把「- 」抄进每个单元格就是双重编号。
    .map(line => line.replace(/^[-*•·]\s+/u, '').trim())
    .filter(line => line !== '')
}

/**
 * 校验一张待插队的图，并算出它在表格里的显示尺寸。
 *
 * 尺寸优先用调用方给的（浏览器读 DOM 拿到的），没有再读文件头——两边都不猜。
 * @param {{name?: string, data?: Uint8Array|Buffer, mediaType?: string, width?: number, height?: number, caption?: string}} image 图片。
 * @returns {{name: string, data: Buffer, mediaType: string, size: {width: number, height: number}, display: {width: number, height: number}, extension: string, safeName: string, caption: string}} 结果。
 */
function prepareImage(image) {
  const name = String(image?.name ?? '').trim()
  if (name === '') throw new WhaleError(CODES.INVALID_BRIEF, '每张图都要有名字：派单与去重都靠它。')
  const data = Buffer.isBuffer(image?.data) ? image.data : Buffer.from(image?.data ?? [])
  if (data.length === 0) throw new WhaleError(CODES.INVALID_BRIEF, `${name} 没有文件内容。`)
  const declared = Number(image?.width) > 0 && Number(image?.height) > 0
    ? { width: Number(image.width), height: Number(image.height) }
    : null
  const size = declared ?? imageSize(data)
  if (size === null || size.width <= 0 || size.height <= 0) {
    throw new WhaleError(CODES.INVALID_BRIEF, `${name} 读不出图片尺寸（支持 png/jpeg/gif/webp/bmp）：换这些格式再放，别用猜的尺寸排版。`)
  }
  const mediaType = typeof image?.mediaType === 'string' && image.mediaType.startsWith('image/')
    ? image.mediaType
    : mediaTypeOf(`${name}.${uploadExtension(image?.mediaType)}`)
  return {
    name,
    data,
    mediaType,
    size,
    display: fitSize(size, IMAGE_BOX),
    extension: uploadExtension(mediaType),
    safeName: name.replace(/[^0-9A-Za-z_-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 60) || 'image',
    caption: typeof image?.caption === 'string' ? image.caption.trim() : '',
  }
}

/**
 * 上传时的文件名后缀（`upload_image` 靠它识别编码）。
 * @param {string} [mediaType] 媒体类型。
 * @returns {string} 后缀。
 */
function uploadExtension(mediaType) {
  const type = String(mediaType ?? '').toLowerCase()
  if (type.includes('webp')) return 'webp'
  if (type.includes('jpeg') || type.includes('jpg')) return 'jpg'
  if (type.includes('gif')) return 'gif'
  if (type.includes('bmp')) return 'bmp'
  return 'png'
}

/**
 * 「题面图」行的说明文字：人看的 + 派单要用的附件名，都在这一行。
 * @param {string[]} names 附件名。
 * @param {string} [hint] 调用方补充说明。
 * @returns {string} 说明。
 */
function imageNote(names, hint) {
  const head = String(hint ?? '').trim()
  const body = names.length === 0
    ? '（还没有图片）'
    : `共 ${names.length} 张（按放入顺序）。原图：${describeNames(names)}。往下翻就是大图；派单仍用附件原名，不许用文字转述。`
  return head === '' ? body : `${head}\n${body}`
}

/**
 * 附件名清单的短写法：同一前缀的连续编号压成 `附件:a-01 … 10`。
 *
 * 十个名字全列出来有 250+ 字，人在「题面图」标题下面看到一堵墙；
 * 而模型只需要知道"这些名字在"与"从哪到哪"。
 * @param {string[]} names 附件名。
 * @returns {string} 可读清单。
 */
function describeNames(names) {
  if (names.length >= 3) {
    const parts = names.map(name => /^(.*?)(\d+)$/u.exec(name))
    if (parts.every(part => part !== null) && new Set(parts.map(part => part[1])).size === 1) {
      const numbers = parts.map(part => Number(part[2]))
      const consecutive = numbers.every((number, index) => index === 0 || number === numbers[index - 1] + 1)
      if (consecutive) {
        const width = parts[0][2].length
        const first = String(numbers[0]).padStart(width, '0')
        const last = String(numbers[numbers.length - 1]).padStart(width, '0')
        return `附件:${parts[0][1]}${first} … ${last}`
      }
    }
  }
  return names.map(name => `附件:${name}`).join('、')
}

/**
 * 腾讯在线表格白板。
 */
export class TencentSheetBoard {
  /**
   * @param {{
   *   fileId?: string|null,
   *   title?: string,
   *   tokenPath?: string,
   *   registryPath?: string|null,
   *   imageRegistryPath?: string|null,
   *   mcp?: {callTool: (name: string, args?: Record<string, any>) => Promise<any>}|null,
   * }} options 参数。
   */
  constructor(options = {}) {
    this.fileId = options.fileId ?? null
    this.title = options.title ?? '鲸寻白板'
    this.tokenPath = options.tokenPath ?? DEFAULT_TOKEN_FILE
    this.registryPath = options.registryPath ?? null
    // 题图登记单独一份文件：老进程（没有 images 字段的版本）会整份重写 tencent-sheet.json，
    // 把图片记录冲掉；独立文件它们不碰，重启后仍能去重。
    this.imageRegistryPath = options.imageRegistryPath
      ?? (this.registryPath === null ? null : this.registryPath.replace(/\.json$/u, '-images.json'))
    this.injectedMcp = options.mcp ?? null
    this.client = null
    this.url = null
    /** @type {Map<string, string>} 页签名 → sheetId。 */
    this.tabs = new Map()
    /** @type {Map<string, string>} 题目主键 → 页签名（页签用题名，不再等于主键）。 */
    this.pages = new Map()
    /** @type {Map<string, {tab?: string, headingRow?: number, rows: number[], names: string[]}>} 主键 → 已放进页签的题图。 */
    this.imageBlocks = new Map()
    this.tabsReconciled = false
    this.readyPromise = null
  }

  /**
   * 取 MCP 客户端（懒连接）。
   * @returns {Promise<any>} 客户端。
   */
  async mcp() {
    if (this.injectedMcp !== null) return this.injectedMcp
    if (this.client !== null) return this.client
    const { accessToken } = await loadTencentToken(this.tokenPath)
    this.client = new TencentMcpClient({ accessToken })
    return this.client
  }

  /**
   * 读注册表。
   * @returns {Promise<void>} 完成。
   */
  async loadRegistry() {
    if (this.registryPath === null) return
    try {
      const raw = JSON.parse(await readFile(this.registryPath, 'utf8'))
      if (this.fileId === null && typeof raw.fileId === 'string') this.fileId = raw.fileId
      if (typeof raw.url === 'string') this.url = raw.url
      for (const [name, id] of Object.entries(raw.tabs ?? {})) {
        if (typeof id === 'string') this.tabs.set(name, id)
      }
      for (const [key, name] of Object.entries(raw.pages ?? {})) {
        if (typeof name === 'string') this.pages.set(key, name)
      }
      this.mergeImageRegistry(raw.images)
    } catch (error) {
      if (/** @type {any} */ (error)?.code !== 'ENOENT') throw error
    }
    if (this.imageRegistryPath !== null) {
      try {
        const raw = JSON.parse(await readFile(this.imageRegistryPath, 'utf8'))
        this.mergeImageRegistry(raw.images)
      } catch (error) {
        if (/** @type {any} */ (error)?.code !== 'ENOENT') throw error
      }
    }
  }

  /**
   * 把一份 `images` 映射并进内存注册表（后读到的覆盖先读到的）。
   * @param {Record<string, any>} [raw] 注册表里的 images 段。
   * @returns {void}
   */
  mergeImageRegistry(raw) {
    for (const [key, block] of Object.entries(raw ?? {})) {
      if (block === null || typeof block !== 'object') continue
      const names = Array.isArray(block.names) ? block.names.filter(name => typeof name === 'string') : []
      const rows = Array.isArray(block.rows) ? block.rows.filter(row => Number.isInteger(row)) : []
      this.imageBlocks.set(key, {
        tab: typeof block.tab === 'string' ? block.tab : undefined,
        headingRow: Number.isInteger(block.headingRow) ? block.headingRow : undefined,
        names,
        rows,
      })
    }
  }

  /**
   * 用线上的页签列表校正本地缓存（每个 board 实例只做一次）。
   *
   * 人会手工改名/删页签、也会像 `模板` 这样自己加页签；注册表里留着已经不存在的
   * sheetId 会让后面每一次读写都撞"没有页签"，所以在第一次动页签前对一次账。
   * @returns {Promise<void>} 完成。
   */
  async reconcileTabs() {
    if (this.tabsReconciled) return
    this.tabsReconciled = true
    const tabs = await this.listTabs()
    const alive = new Map(tabs.map(tab => [tab.sheet_name, tab.sheet_id]))
    for (const [name, id] of [...this.tabs]) {
      if (alive.get(name) !== id) this.tabs.delete(name)
    }
    for (const [name, id] of alive) this.tabs.set(name, id)
    for (const [key, name] of [...this.pages]) {
      if (!alive.has(name)) this.pages.delete(key)
    }
    await this.saveRegistry()
  }

  /**
   * 写注册表。
   * @returns {Promise<void>} 完成。
   */
  async saveRegistry() {
    if (this.registryPath === null) return
    const images = Object.fromEntries(this.imageBlocks)
    await mkdir(dirname(this.registryPath), { recursive: true })
    await writeFile(this.registryPath, `${JSON.stringify({
      fileId: this.fileId,
      url: this.url,
      tabs: Object.fromEntries(this.tabs),
      pages: Object.fromEntries(this.pages),
      images,
    }, null, 2)}\n`, 'utf8')
    if (this.imageRegistryPath !== null) {
      await writeFile(this.imageRegistryPath, `${JSON.stringify({ images }, null, 2)}\n`, 'utf8')
    }
  }

  /**
   * 确保表格文件存在（没有就建一个在线表格）。
   * @returns {Promise<string>} fileId。
   */
  async ensureDoc() {
    if (this.readyPromise !== null) return this.readyPromise
    this.readyPromise = (async () => {
      await this.loadRegistry()
      if (this.fileId !== null) return this.fileId
      const mcp = await this.mcp()
      const created = await mcp.callTool('manage.create_file', { title: this.title, file_type: 'sheet' })
      if (typeof created?.file_id !== 'string' || created.file_id === '') {
        throw new Error(`建白板表格失败：${JSON.stringify(created).slice(0, 300)}`)
      }
      this.fileId = created.file_id
      this.url = typeof created.url === 'string' ? created.url : null
      await this.saveRegistry()
      return this.fileId
    })()
    return this.readyPromise
  }

  /**
   * 列出页签。
   * @returns {Promise<Array<{sheet_id: string, sheet_name: string}>>} 页签。
   */
  async listTabs() {
    const fileId = await this.ensureDoc()
    const mcp = await this.mcp()
    const info = await mcp.callTool('sheet.get_sheet_info', { file_id: fileId })
    return Array.isArray(info?.sheets) ? info.sheets : []
  }

  /**
   * 页签名 → sheetId；`create=true` 时没有就建。
   * @param {string} name 页签名。
   * @param {{create?: boolean}} [options] 选项。
   * @returns {Promise<string|null>} sheetId。
   */
  async tabId(name, options = {}) {
    if (this.tabs.has(name)) return this.tabs.get(name) ?? null
    const tabs = await this.listTabs()
    const found = tabs.find(tab => tab.sheet_name === name)
    if (found !== undefined) {
      this.tabs.set(name, found.sheet_id)
      await this.saveRegistry()
      return found.sheet_id
    }
    if (options.create !== true) return null
    const fileId = await this.ensureDoc()
    const mcp = await this.mcp()
    await mcp.callTool('sheet.add_sheet', { file_id: fileId, name })
    const after = await this.listTabs()
    const created = after.find(tab => tab.sheet_name === name)
    if (created === undefined) throw new Error(`建页签「${name}」失败：列表里找不到。`)
    this.tabs.set(name, created.sheet_id)
    await this.saveRegistry()
    return created.sheet_id
  }

  /**
   * 改一个页签的名字（腾讯 MCP 的 `sheet.rename_sheet`），并同步本地映射。
   * @param {string} from 旧名。
   * @param {string} to 新名。
   * @returns {Promise<void>} 完成。
   */
  async renameTab(from, to) {
    const sheetId = await this.tabId(from)
    if (sheetId === null) throw new Error(`改名时找不到页签「${from}」。`)
    const fileId = await this.ensureDoc()
    const mcp = await this.mcp()
    await mcp.callTool('sheet.rename_sheet', { file_id: fileId, sheet_id: sheetId, name: to })
    if (this.tabs.get(from) === sheetId) this.tabs.delete(from)
    this.tabs.set(to, sheetId)
  }

  /**
   * 给一道题算一个不撞车的页签名（题名优先）。
   * @param {string} puzzleId 主键。
   * @param {string} title 题名。
   * @param {string|null} current 当前页签名（它本身不算"已占用"，改名才不会被自己挡）。
   * @returns {Promise<string>} 页签名。
   */
  async uniqueTabName(puzzleId, title, current) {
    const tabs = await this.listTabs()
    const taken = tabs.map(tab => tab.sheet_name).filter(name => name !== current)
    return tabTitleOf(title, puzzleId, { taken })
  }

  /**
   * 解析一道题该用的页签名。
   *
   * 新页用**题名**（`欢迎来到互联网`），不再用 `#1` 这种主键；老页签（按 `#键` 建的）
   * 在第一次被访问时顺手迁成题名——迁移失败就留在老名字上，不让读挂掉。
   * @param {string} puzzleId 主键。
   * @param {string} [titleHint] 已知题名；空串时从页里的「题名」字段读。
   * @param {{upgrade?: boolean}} [options] 建档时传 `upgrade:true`，允许把已登记的老名字升级成题名。
   * @returns {Promise<string>} 页签名。
   */
  async tabNameFor(puzzleId, titleHint = '', options = {}) {
    await this.ensureDoc()
    try {
      await this.reconcileTabs()
    } catch {
      // 拉不到线上列表就按缓存来：一次对账失败不该把读挂掉。
    }
    const known = this.pages.get(puzzleId)
    if (known !== undefined && options.upgrade !== true) return known
    const legacy = tabNameOf(puzzleId)
    let current = null
    let sheetId = null
    if (known !== undefined) {
      sheetId = await this.tabId(known)
      if (sheetId !== null) current = known
    }
    if (current === null) {
      sheetId = await this.tabId(legacy)
      if (sheetId !== null) current = legacy
    }
    // 还没有这个页：题名已知就先算好名字登记下来，建页时用同一个名字。
    if (current === null) {
      if (titleHint === '') return legacy
      const name = await this.uniqueTabName(puzzleId, titleHint, null)
      this.pages.set(puzzleId, name)
      await this.saveRegistry()
      return name
    }
    if (options.upgrade === true || known === undefined) {
      let title = titleHint
      if (title === '') {
        try {
          title = (await this.fieldValue(sheetId, '题名')) ?? ''
        } catch {
          // 读不到题名（页被人改坏/网络抖动）就别迁名了，按现有名字继续。
          title = ''
        }
      }
      const desired = await this.uniqueTabName(puzzleId, title, current)
      if (desired !== current) {
        try {
          await this.renameTab(current, desired)
          current = desired
        } catch {
          // 改不动（没权限/重名/接口变了）不是错：老名字照样能读写。
        }
      }
    }
    this.pages.set(puzzleId, current)
    await this.saveRegistry()
    return current
  }

  /**
   * 读一个页签的单元格网格。
   * @param {string} sheetId 页签 id。
   * @param {{rows?: number, cols?: number}} [options] 读取范围。
   * @returns {Promise<Map<number, Map<number, string>>>} 网格。
   */
  async readGrid(sheetId, options = {}) {
    const fileId = await this.ensureDoc()
    const mcp = await this.mcp()
    const data = await mcp.callTool('sheet.get_cell_data', {
      file_id: fileId,
      sheet_id: sheetId,
      start_row: 0,
      start_col: 0,
      end_row: options.rows ?? 200,
      end_col: options.cols ?? 6,
      return_csv: false,
    })
    return toGrid(data?.cells)
  }

  /**
   * 写单元格。
   * @param {string} sheetId 页签 id。
   * @param {Array<{row: number, col: number, text: string}>} cells 单元格。
   * @returns {Promise<void>} 完成。
   */
  async writeCells(sheetId, cells) {
    if (cells.length === 0) return
    const fileId = await this.ensureDoc()
    const mcp = await this.mcp()
    await mcp.callTool('sheet.set_range_value', {
      file_id: fileId,
      sheet_id: sheetId,
      values: cells.map(cell => ({ row: cell.row, col: cell.col, value_type: 'STRING', string_value: String(cell.text) })),
    })
  }

  /**
   * 读一个题页的"字段 → 内容"。
   * @param {string} sheetId 页签 id。
   * @returns {Promise<{grid: Map<number, Map<number, string>>, rowOf: Map<string, number>}>} 网格与字段行号。
   */
  async readFields(sheetId) {
    const grid = await this.readGrid(sheetId)
    /** @type {Map<string, number>} */
    const rowOf = new Map()
    for (const [row, cols] of grid) {
      const name = cols.get(0)
      if (typeof name !== 'string') continue
      const label = name.trim()
      // 题面的行号（1..N）和图片的「图 N」不是标签：只认元信息与节名。
      if (label !== '' && KNOWN_LABELS.has(label)) rowOf.set(label, row)
    }
    return { grid, rowOf }
  }

  /**
   * 读某字段的内容。
   * @param {string} sheetId 页签 id。
   * @param {string} name 字段名。
   * @returns {Promise<string|null>} 内容。
   */
  async fieldValue(sheetId, name) {
    const { grid, rowOf } = await this.readFields(sheetId)
    const row = rowOf.get(name)
    if (row === undefined) return null
    return grid.get(row)?.get(1) ?? ''
  }

  /**
   * 新建题页签并写入骨架。
   *
   * 页签用**题名**命名（老页签会顺手迁移）；`ref` 仍以主键为标识（`文档:#3`），
   * 因为 ref 会被写进绑定、派单材料里，改名不该把它弄断。
   * @param {{puzzleId: string, title?: string, kind?: 'puzzle'|'meta', round?: string, link?: string, source?: string, difficulty?: string, status?: string}} input 题页信息。
   * @returns {Promise<{ref: string, created: boolean, version: string, body: string}>} 结果。
   */
  async ensurePuzzlePage(input) {
    const kind = input.kind ?? 'puzzle'
    const name = await this.tabNameFor(input.puzzleId, input.title ?? '', { upgrade: true })
    const ref = `文档:${input.puzzleId}`
    const existingId = await this.tabId(name)
    if (existingId !== null) {
      const { grid, rowOf } = await this.readFields(existingId)
      const missing = sectionsFor(kind).filter(section => !rowOf.has(section))
      if (missing.length === 0) {
        const body = await this.renderPageMarkdown(name, kind)
        return { ref, created: false, version: fingerprint(body), body }
      }
      // 页签在、骨架缺节（模板升级 / 人手删了一节）：**只补缺的行**，不覆盖已有内容——
      // 整页重写会把「人的思路」「草稿区」里已有的东西抹掉，那是最贵的错误。
      if (grid.size > 0) {
        let row = Math.max(...grid.keys()) + 1
        const patch = []
        for (const section of missing) {
          patch.push({ row, col: 0, text: section })
          patch.push({ row, col: 1, text: emptySectionHint(section) })
          row += 1
        }
        await this.writeCells(existingId, patch)
        const body = await this.renderPageMarkdown(name, kind)
        return { ref, created: false, patched: missing, version: fingerprint(body), body }
      }
    }
    const sheetId = await this.tabId(name, { create: true })
    /** @type {Record<string, string>} */
    const meta = {
      题名: String(input.title ?? '未命名'),
      链接: String(input.link ?? '—'),
      分区: String(input.round ?? ''),
      状态: String(input.status ?? '起草'),
    }
    /** @type {Array<{row: number, col: number, text: string}>} */
    const cells = []
    let row = 0
    /**
     * 写一行「标签 | 值」；值为空时只写标签。
     * @param {string} label 标签。
     * @param {string} value 值。
     * @returns {void}
     */
    const put = (label, value) => {
      cells.push({ row, col: 0, text: label })
      if (value !== '') cells.push({ row, col: 1, text: value })
      row += 1
    }
    put('题名', meta.题名)
    put('链接', meta.链接)
    // 分区没有证据时不占一行：它由人在「题目总表」里维护（§4.5）。
    if (meta.分区 !== '' && meta.分区 !== '—') put('分区', meta.分区)
    put('状态', meta.状态)
    if (kind === 'meta') put('类型', 'meta（答案册是输入）')
    for (const section of sheetSections(kind)) {
      put(section, section === IMAGE_HEADING ? '（还没有图片）' : emptySectionHint(section))
    }
    await this.writeCells(sheetId, cells)
    // 总表第一列写**主键**（不是页签名）：分区回填按主键匹配绑定。
    await this.upsertIndexRow(input.puzzleId, meta.题名, meta.状态, meta.分区 === '' ? '—' : meta.分区)
    const body = await this.renderPageMarkdown(name, kind)
    return { ref, created: true, version: fingerprint(body), body }
  }

  /**
   * 更新「题目总表」页签里的一行（没有就追加）。
   *
   * 分区列是**人可改**的：链接里有明确证据时机器人会填，没有就留空，
   * 到做 meta 时由人在这一列里分区（§4.5 决策 22）。
   * @param {string} puzzleId 题号/题名主键。
   * @param {string} title 题名。
   * @param {string} status 状态。
   * @param {string} [round] 分区（`第2区`）；空串或未给时留 `—`。
   * @returns {Promise<void>} 完成。
   */
  async upsertIndexRow(puzzleId, title, status, round = '—') {
    try {
      const sheetId = await this.tabId(INDEX_TAB, { create: true })
      const grid = await this.readGrid(sheetId)
      if (grid.size === 0) {
        await this.writeCells(sheetId, [
          { row: 0, col: 0, text: '题号' },
          { row: 0, col: 1, text: '题名' },
          { row: 0, col: 2, text: '分区' },
          { row: 0, col: 3, text: '状态' },
        ])
      }
      let target = -1
      let maxRow = 0
      for (const [row, cols] of grid) {
        maxRow = Math.max(maxRow, row)
        if (cols.get(0) === puzzleId) target = row
      }
      const row = target === -1 ? maxRow + 1 : target
      await this.writeCells(sheetId, [
        { row, col: 0, text: puzzleId },
        { row, col: 1, text: title },
        { row, col: 2, text: round === '' ? '—' : round },
        { row, col: 3, text: status },
      ])
    } catch {
      // 总表只是给人看的索引，失败不该挡住建档。
    }
  }

  /**
   * 读「题目总表」页签（§4.5：分区可以从这里由人维护）。
   *
   * 表头按名字认列，所以人加列（难度、备注）不会把解析搞坏；
   * 只要求第一列是题号。表不存在时返回空数组。
   * @returns {Promise<Array<{puzzleId: string, title: string, round: string, status: string}>>} 行。
   */
  async readIndex() {
    const sheetId = await this.tabId(INDEX_TAB)
    if (sheetId === null) return []
    const grid = await this.readGrid(sheetId)
    if (grid.size === 0) return []
    /** @type {Map<number, string>} */
    const header = new Map()
    for (const [row, cols] of grid) {
      if (row !== 0) continue
      for (const [col, text] of cols) header.set(col, String(text).trim())
    }
    const colOf = label => {
      for (const [col, name] of header) {
        if (name === label) return col
      }
      return undefined
    }
    const puzzleCol = colOf('题号') ?? 0
    const titleCol = colOf('题名') ?? 1
    const roundCol = colOf('分区') ?? 2
    const statusCol = colOf('状态') ?? 3
    const rows = []
    for (const [row, cols] of [...grid].sort((a, b) => a[0] - b[0])) {
      if (row === 0) continue
      const puzzleId = String(cols.get(puzzleCol) ?? '').trim()
      if (puzzleId === '') continue
      rows.push({
        puzzleId,
        title: String(cols.get(titleCol) ?? '').trim(),
        round: String(cols.get(roundCol) ?? '').trim(),
        status: String(cols.get(statusCol) ?? '').trim(),
      })
    }
    return rows
  }

  /**
   * 题页签 → Markdown（供 `read()` 与契约测试用）。
   * @param {string} name 页签名。
   * @param {'puzzle'|'meta'} kind 题型。
   * @returns {Promise<string>} Markdown。
   */
  async renderPageMarkdown(name, kind = 'puzzle') {
    const sheetId = await this.tabId(name)
    if (sheetId === null) return ''
    const { grid } = await this.readFields(sheetId)
    const maxRow = maxRowOf(grid)
    const lines = [`# ${name}`, '']
    const metaLines = []
    for (const [row] of [...grid].sort((a, b) => a[0] - b[0])) {
      const label = labelAt(grid, row)
      if (label === '' || !META_LABELS.has(label)) continue
      const value = String(grid.get(row)?.get(1) ?? '').trim()
      if (value !== '') metaLines.push(`- ${label}：${value}`)
    }
    if (metaLines.length > 0) lines.push(...metaLines, '')
    const wanted = new Set([...sheetSections(kind), IMAGE_HEADING])
    for (const [row] of [...grid].sort((a, b) => a[0] - b[0])) {
      const label = labelAt(grid, row)
      if (label === '' || META_LABELS.has(label) || !wanted.has(label)) continue
      lines.push(`## ${label}`, '', sectionTextAt(grid, row, maxRow), '')
    }
    return `${lines.join('\n').trim()}\n`
  }

  /**
   * 读一页（供契约测试与答案册/随笔用）。
   * @param {string} name 页名（`ledger`/`ideas`/`p<主键>`）。
   * @returns {Promise<string|null>} Markdown。
   */
  async read(name) {
    const puzzleName = /^p[^/]+$/.test(String(name)) ? `#${String(name).slice(1)}` : null
    const tabName = puzzleName === null ? tabNameForPage(name) : await this.tabNameFor(puzzleName)
    const sheetId = await this.tabId(tabName)
    if (sheetId === null) return null
    if (name === 'ledger' || name === 'ideas') {
      const grid = await this.readGrid(sheetId)
      const rows = [...grid].sort((a, b) => a[0] - b[0]).map(([, cols]) => {
        const maxCol = Math.max(...cols.keys())
        return Array.from({ length: maxCol + 1 }, (_, index) => cols.get(index) ?? '')
      })
      return tableToMarkdown(name === 'ledger' ? '答案册' : '随笔', rows)
    }
    return this.renderPageMarkdown(tabName, 'puzzle')
  }

  /**
   * 读题页某一节。
   * @param {{puzzleId: string, section: string}} input 参数。
   * @returns {Promise<{ref: string, content: string|null, version: string}>} 结果。
   */
  async readPuzzleSection(input) {
    const ref = `文档:${input.puzzleId}`
    const name = await this.tabNameFor(input.puzzleId)
    const sheetId = await this.tabId(name)
    if (sheetId === null) return { ref, content: null, version: '' }
    const { grid, rowOf } = await this.readFields(sheetId)
    const body = await this.renderPageMarkdown(name, input.section === '答案集' ? 'meta' : 'puzzle')
    const row = rowOf.get(input.section)
    return {
      ref,
      content: row === undefined ? null : sectionTextAt(grid, row, maxRowOf(grid)),
      version: fingerprint(body),
    }
  }

  /**
   * 写题页某一节。
   * @param {{puzzleId: string, section: string, content: string, mode?: 'append'|'replace', kind?: 'puzzle'|'meta', stamp?: string}} input 参数。
   * @returns {Promise<{ref: string, version: string}>} 结果。
   */
  async writePuzzleSection(input) {
    const ref = `文档:${input.puzzleId}`
    const name = await this.tabNameFor(input.puzzleId)
    const sheetId = await this.tabId(name)
    if (sheetId === null) throw new Error(`题页 ${input.puzzleId} 还不存在：先建档再写。`)
    const { grid, rowOf } = await this.readFields(sheetId)
    const kind = input.kind ?? 'puzzle'
    const missing = sectionsFor(kind).filter(section => !rowOf.has(section))
    if (missing.length > 0) {
      throw new WhaleError(
        CODES.SKELETON_MISSING,
        `页签「${name}」缺少这些节：${missing.join('、')}。请先恢复骨架（每节一行，A 列节名、B 列内容）。`,
        { missing },
      )
    }
    if (input.section === IMAGE_HEADING) {
      throw new WhaleError(
        CODES.INVALID_BRIEF,
        `「${IMAGE_HEADING}」是图片块，不能用写节的方式写文字：用 whalehunt_board_images 把原图放进去。`,
      )
    }
    const row = rowOf.get(input.section)
    if (row === undefined) throw new WhaleError(CODES.SKELETON_MISSING, `「${input.section}」不是 ${kind} 题页的节。`)
    const maxRow = maxRowOf(grid)
    const existing = sectionTextAt(grid, row, maxRow)
    const hint = emptySectionHint(input.section).trim()
    const onlyPlaceholder = existing === hint && !hint.startsWith('|')
    const next = input.mode === 'append' && existing !== '' && !onlyPlaceholder
      ? `${existing}\n\n${input.content.trim()}`
      : input.content.trim()
    if (input.section === PARAGRAPH_SECTION) {
      await this.writeParagraphRows(sheetId, row, next, input.puzzleId)
    } else {
      await this.writeCells(sheetId, [{ row, col: 1, text: next }])
    }
    const body = await this.renderPageMarkdown(name, kind)
    return { ref, version: fingerprint(body) }
  }

  /**
   * 把「题面」写成**一行一段**：不够就插行，多了就删行，图片块跟着平移。
   *
   * 为什么不能只写一个格子：十段线索挤在 B 列一个单元格里，人读起来是一堵墙；
   * 而行号（1..10）放在 A 列后，表格本身就成了"线索清单"。
   * @param {string} sheetId 页签 id。
   * @param {number} labelRow 「题面」标签行。
   * @param {string} text 题面全文（换行分段）。
   * @param {string} puzzleId 题目主键（图片登记要跟着平移）。
   * @returns {Promise<void>} 完成。
   */
  async writeParagraphRows(sheetId, labelRow, text, puzzleId) {
    const paragraphs = paragraphsOf(text)
    const grid = await this.readGrid(sheetId)
    const rows = contentRowsOf(grid, labelRow, maxRowOf(grid))
    const delta = paragraphs.length - rows.length
    if (delta > 0) {
      const at = labelRow + 1 + rows.length
      await this.insertRows(sheetId, at, delta)
      await this.shiftImageRows(puzzleId, at, delta)
    } else if (delta < 0) {
      const at = labelRow + 1 + paragraphs.length
      await this.deleteRows(sheetId, at, -delta)
      await this.shiftImageRows(puzzleId, at, delta)
    }
    /** @type {Array<{row: number, col: number, text: string}>} */
    const cells = [{ row: labelRow, col: 1, text: '' }]
    for (const [index, paragraph] of paragraphs.entries()) {
      cells.push({ row: labelRow + 1 + index, col: 0, text: String(index + 1) })
      cells.push({ row: labelRow + 1 + index, col: 1, text: paragraph })
    }
    await this.writeCells(sheetId, cells)
  }

  /**
   * 插行（表格 API 会把下面的图片锚点一起下移，实测过）。
   * @param {string} sheetId 页签 id。
   * @param {number} at 起始行。
   * @param {number} count 行数。
   * @returns {Promise<void>} 完成。
   */
  async insertRows(sheetId, at, count) {
    if (count <= 0) return
    const fileId = await this.ensureDoc()
    const mcp = await this.mcp()
    await mcp.callTool('sheet.insert_dimension', {
      file_id: fileId,
      sheet_id: sheetId,
      dimension_type: 'row',
      index: at,
      count,
      direction: 'before',
    })
  }

  /**
   * 删行（只删题面留下的空内容行；图片锚点会跟着上移）。
   * @param {string} sheetId 页签 id。
   * @param {number} at 起始行。
   * @param {number} count 行数。
   * @returns {Promise<void>} 完成。
   */
  async deleteRows(sheetId, at, count) {
    if (count <= 0) return
    const fileId = await this.ensureDoc()
    const mcp = await this.mcp()
    await mcp.callTool('sheet.delete_dimension', {
      file_id: fileId,
      sheet_id: sheetId,
      dimension_type: 'row',
      index: at,
      count,
    })
  }

  /**
   * 行插入/删除后平移这道题的图片登记（图片本身会跟着单元格走，登记要跟着改）。
   * @param {string} puzzleId 题目主键。
   * @param {number} at 变动起始行。
   * @param {number} delta 正数插行、负数删行。
   * @returns {Promise<void>} 完成。
   */
  async shiftImageRows(puzzleId, at, delta) {
    if (delta === 0) return
    const block = this.imageBlocks.get(puzzleId)
    if (block === undefined) return
    /** @type {number[]} */
    const rows = []
    for (const row of block.rows ?? []) {
      // 删掉的那几行里的登记直接丢弃（题面行里不会有图，防御而已）。
      if (delta < 0 && row >= at && row < at - delta) continue
      rows.push(row >= at ? row + delta : row)
    }
    block.rows = rows
    if (block.headingRow !== undefined && block.headingRow >= at) block.headingRow += delta
    await this.saveRegistry()
  }

  /**
   * 把题图放进题页签。
   *
   * 为什么必须放进表里：`附件:名` 是给派单用的内部引用，URL 也只是字符串——
   * 人打开表格时**看不见任何图**。而表格里的图片是按单元格等比缩放的
   * （实测默认单元格把 970×933 压成 61×37），所以尺寸不能交给默认值：
   * 先把内容列撑到 1000px，再按图算行高，一行一张。
   *
   * 2026-12-02 按使用者要求把图块从页末搬到**「题面」后面**：题目内容（线索 + 图）
   * 是表格主体，工作区（人的思路/草稿/死路）排在下面。同名图片只放一次。
   * @param {{
   *   puzzleId: string,
   *   heading?: string,
   *   note?: string,
   *   images: Array<{name: string, data: Uint8Array|Buffer, mediaType?: string, width?: number, height?: number, caption?: string}>,
   * }} input 参数。
   * @returns {Promise<{ref: string, version: string, headingRow: number|null, inserted: number, skipped: number, rows: number[], names: string[], failed: Array<{name: string, error: string}>}>} 结果。
   */
  async insertPuzzleImages(input) {
    const heading = String(input.heading ?? IMAGE_HEADING).trim() || IMAGE_HEADING
    const images = Array.isArray(input.images) ? input.images : []
    if (images.length === 0) throw new WhaleError(CODES.INVALID_BRIEF, '要放上白板至少给一张图。')
    // 先把每张图校验、算出显示尺寸，再动白板：半途才发现一张读不出尺寸，
    // 会在页面上留一个"只放了一半"的图块，比没放更误导人。
    const prepared = images.map(image => prepareImage(image))
    const ref = `文档:${input.puzzleId}`
    const tab = await this.tabNameFor(input.puzzleId)
    const sheetId = await this.tabId(tab)
    if (sheetId === null) throw new Error(`题页 ${input.puzzleId} 还不存在：先建档再放图。`)

    let grid = await this.readGrid(sheetId)
    const block = this.imageBlocks.get(input.puzzleId) ?? { names: [], rows: [] }
    const seen = new Set(block.names ?? [])
    const fresh = []
    let skipped = 0
    for (const item of prepared) {
      if (seen.has(item.name)) {
        skipped += 1
        continue
      }
      seen.add(item.name)
      fresh.push(item)
    }

    let headingRow = null
    for (const [row] of grid) {
      if (labelAt(grid, row) === heading) headingRow = row
    }
    if (headingRow === null) {
      headingRow = await this.createImageBlock(sheetId, grid, input.puzzleId, heading)
      grid = await this.readGrid(sheetId)
    }
    const maxRow = maxRowOf(grid)
    const nextSection = nextLabelRow(grid, headingRow, maxRow)
    let existing = (block.rows ?? []).filter(row => row > headingRow && row < nextSection)
    if (existing.length === 0) {
      // 注册表丢了/被老进程冲掉时，从网格上的「图 N」把已有图片找回来，避免叠图。
      existing = []
      for (const [row] of grid) {
        if (row <= headingRow || row >= nextSection) continue
        if (/^图 \d+$/u.test(labelAt(grid, row))) existing.push(row)
      }
    }

    /** @param {string[]} names 已放进去的附件名。 */
    const writeHeading = async names => {
      await this.writeCells(sheetId, [
        { row: headingRow, col: 0, text: heading },
        { row: headingRow, col: 1, text: imageNote(names, input.note) },
      ])
    }

    if (fresh.length === 0) {
      await writeHeading(block.names ?? [])
      // 顺手把独立图片登记落盘：老版本进程只认主注册表，不能指望它在下次启动时还在。
      await this.saveRegistry()
      const body = await this.renderPageMarkdown(tab, 'puzzle')
      return {
        ref,
        version: fingerprint(body),
        headingRow,
        inserted: 0,
        skipped,
        rows: block.rows ?? [],
        names: block.names ?? [],
        failed: [],
      }
    }

    // 图块紧跟在「题面」后面：一张图一行、图与图之间一条薄空行。
    const start = Math.min(
      existing.length > 0 ? Math.max(...existing) + 2 : headingRow + 1,
      nextSection,
    )
    const placements = fresh.map((item, index) => ({ item, at: start + index * 2 }))
    // 先插行（把下面的工作区整体下移），再设行高/插图；图片按插入那一刻的单元格大小缩放。
    await this.insertRows(sheetId, start, fresh.length * 2)
    await this.shiftImageRows(input.puzzleId, start, fresh.length * 2)

    const fileId = await this.ensureDoc()
    const mcp = await this.mcp()
    await mcp.callTool('sheet.set_dimension_size', {
      file_id: fileId,
      sheet_id: sheetId,
      dimensions: [
        { dimension_type: 'col', index: 1, size: IMAGE_BOX.maxWidth },
        ...placements.flatMap(placement => [
          { dimension_type: 'row', index: placement.at, size: placement.item.display.height },
          { dimension_type: 'row', index: placement.at + 1, size: IMAGE_GAP },
        ]),
      ],
    })

    const rows = []
    const failed = []
    for (const placement of placements) {
      try {
        const uploaded = await mcp.callTool('upload_image', {
          file_name: `${placement.item.safeName}.${placement.item.extension}`,
          image_base64: placement.item.data.toString('base64'),
        })
        const imageId = uploaded?.image_id
        if (typeof imageId !== 'string' || imageId === '') throw new Error('上传图片没有返回 image_id')
        await mcp.callTool('sheet.insert_image', {
          file_id: fileId,
          sheet_id: sheetId,
          row_index: placement.at,
          col_index: 1,
          image_id: imageId,
        })
        rows.push(placement.at)
      } catch (error) {
        failed.push({ name: placement.item.name, error: error instanceof Error ? error.message : String(error) })
      }
    }
    const placed = placements.filter(placement => rows.includes(placement.at))
    const names = [...(block.names ?? []), ...placed.map(placement => placement.item.name)]
    // 图从 B 列开始，A 列不会被盖住：写「图 N」当编号，人往下翻时知道这是第几张。
    await this.writeCells(sheetId, placed.map((placement, index) => ({
      row: placement.at,
      col: 0,
      text: placement.item.caption === '' ? `图 ${(block.names ?? []).length + index + 1}` : placement.item.caption,
    })))
    await writeHeading(names)
    if (placed.length > 0) {
      this.imageBlocks.set(input.puzzleId, {
        tab,
        headingRow,
        names,
        rows: [...existing, ...rows],
      })
      await this.saveRegistry()
    }
    const body = await this.renderPageMarkdown(tab, 'puzzle')
    return {
      ref,
      version: fingerprint(body),
      headingRow,
      inserted: rows.length,
      skipped,
      rows,
      names,
      failed,
    }
  }

  /**
   * 在「题面」后面插入「题面图」标签行；没有题面（meta 题）就插在「答案集」后面。
   * @param {string} sheetId 页签 id。
   * @param {Map<number, Map<number, string>>} grid 当前网格。
   * @param {string} puzzleId 主键。
   * @param {string} heading 标签。
   * @returns {Promise<number>} 新标签行号。
   */
  async createImageBlock(sheetId, grid, puzzleId, heading = IMAGE_HEADING) {
    const maxRow = maxRowOf(grid)
    let anchor = null
    for (const [row] of grid) {
      const label = labelAt(grid, row)
      if (label === PARAGRAPH_SECTION || label === '答案集') {
        anchor = nextLabelRow(grid, row, maxRow)
        break
      }
    }
    if (anchor === null) anchor = maxRow + 1
    await this.insertRows(sheetId, anchor, 1)
    await this.shiftImageRows(puzzleId, anchor, 1)
    await this.writeCells(sheetId, [
      { row: anchor, col: 0, text: heading },
      { row: anchor, col: 1, text: '（还没有图片）' },
    ])
    return anchor
  }

  /**
   * 重建答案册整页。
   * @param {{ledger: Record<string, any>, expected?: Array<Record<string, any>>, rounds?: Array<Record<string, any>>}} input 账本。
   * @returns {Promise<{ref: string, version: string}>} 结果。
   */
  async renderLedger(input) {
    const sheetId = await this.tabId(LEDGER_TAB, { create: true })
    const markdown = renderLedgerPage(input ?? { ledger: { version: 1, seq: 0, entries: [] }, expected: [], rounds: [] })
    const rows = markdown.split(/\r?\n/).filter(line => line.trim().startsWith('|')).map(line => line
      .trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map(cell => cell.trim()))
    // 跳过 Markdown 表格的分隔行（`|---|---|`），它不是数据。
    const dataRows = rows.filter(row => !row.every(cell => /^:?-{3,}:?$/.test(cell)))
    if (dataRows.length > 0) {
      const cells = dataRows.flatMap((row, rowIndex) => row.map((text, col) => ({ row: rowIndex, col, text })))
      await this.writeCells(sheetId, cells)
    }
    const body = tableToMarkdown('答案册', dataRows)
    return { ref: '文档:ledger', version: fingerprint(body) }
  }

  /**
   * 重建随笔页。
   * @param {{book: Record<string, any>}} input 随笔本。
   * @returns {Promise<{ref: string, version: string}>} 结果。
   */
  async renderIdeas(input) {
    const sheetId = await this.tabId(IDEAS_TAB, { create: true })
    const markdown = renderIdeaPage(input?.book ?? { version: 1, seq: 0, items: [] })
    void markdown
    const rows = [['状态', '范围', '作者', '时间', '想法']]
    for (const idea of input?.book?.items ?? []) {
      rows.push([String(idea.status), String(idea.scope), String(idea.author), String(idea.at), String(idea.body)])
    }
    const cells = rows.flatMap((row, rowIndex) => row.map((text, col) => ({ row: rowIndex, col, text })))
    await this.writeCells(sheetId, cells)
    const body = tableToMarkdown('随笔', rows)
    return { ref: '文档:ideas', version: fingerprint(body) }
  }
}

/**
 * 默认注册表路径。
 * @param {string} dir 数据目录。
 * @returns {string} 路径。
 */
export function defaultSheetRegistryPath(dir) {
  return join(dir, 'tencent-sheet.json')
}
