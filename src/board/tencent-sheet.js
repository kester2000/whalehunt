/**
 * 腾讯在线表格白板后端（"表格格式"，2026-12-01 按使用者要求换的形态）。
 *
 * 物理形态：**一个在线表格（sheet）= 一块白板**，**一个页签（子表）= 一道题**；
 * 另有 `答案册`、`随笔` 两个页签。
 *
 * 每个题页签是一张"字段 → 内容"表：
 *
 * | 节 | 内容 | 最后写入 |
 * |---|---|---|
 * | 题号 | #T0 | |
 * | 题名 | 倒影 | |
 * | …元信息… | | |
 * | 题面 | （原文…） | 2026-12-01 22:52 |
 * | 人的思路 | … | |
 * | … 8 个节 … | | |
 *
 * 这样人打开就是一张表，鲸寻按"节名在 A 列、内容在 B 列"读写；
 * 与 `LocalBoard`/`TencentDocsBoard` 同一套 `BoardPort` 接口，编排层不动。
 * @module @whalehunt/whalehunt/board/tencent-sheet
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { createHash } from 'node:crypto'

import { emptySectionHint, renderIdeaPage, renderLedgerPage, sectionsFor } from '../core/template.js'
import { CODES, WhaleError } from '../core/errors.js'
import { DEFAULT_TOKEN_FILE, loadTencentToken, TencentMcpClient } from './tencent-mcp.js'

/** 内容指纹（与其它后端同算法）。 */
export function fingerprint(text) {
  return createHash('sha256').update(String(text), 'utf8').digest('hex').slice(0, 12)
}

/** 题号 → 页签名（页签最长 31 字符）。 */
export function tabNameOf(puzzleId) {
  return String(puzzleId).slice(0, 31)
}

/** 页签名 → 题号（`#T0` 原样就是题号）。 */
export function puzzleIdOfTab(tabName) {
  return String(tabName)
}

const SECTION_HEADER = ['节', '内容', '最后写入']
const LEDGER_TAB = '答案册'
const IDEAS_TAB = '随笔'
const INDEX_TAB = '题目总表'

/**
 * 白板页名（`ledger`/`ideas`/`pT0`）→ 表格页签名。
 * @param {string} name 页名。
 * @returns {string} 页签名。
 */
export function tabNameForPage(name) {
  if (name === 'ledger') return LEDGER_TAB
  if (name === 'ideas') return IDEAS_TAB
  if (/^p[^/]+$/.test(name)) return `#${name.slice(1)}`
  return name
}

/** 元信息行（顺序固定，跟着 renderPuzzlePage 的头部对齐）。 */
const META_ROWS = ['题号', '题名', '类型', '链接', '来源', '难度', '状态']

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
 * 腾讯在线表格白板。
 */
export class TencentSheetBoard {
  /**
   * @param {{
   *   fileId?: string|null,
   *   title?: string,
   *   tokenPath?: string,
   *   registryPath?: string|null,
   *   mcp?: {callTool: (name: string, args?: Record<string, any>) => Promise<any>}|null,
   * }} options 参数。
   */
  constructor(options = {}) {
    this.fileId = options.fileId ?? null
    this.title = options.title ?? '鲸寻白板'
    this.tokenPath = options.tokenPath ?? DEFAULT_TOKEN_FILE
    this.registryPath = options.registryPath ?? null
    this.injectedMcp = options.mcp ?? null
    this.client = null
    this.url = null
    /** @type {Map<string, string>} 页签名 → sheetId。 */
    this.tabs = new Map()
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
      tabs: Object.fromEntries(this.tabs),
    }, null, 2)}\n`, 'utf8')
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
      if (typeof name === 'string' && name !== '') rowOf.set(name.trim(), row)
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
   * @param {{puzzleId: string, title?: string, kind?: 'puzzle'|'meta', link?: string, source?: string, difficulty?: string, status?: string}} input 题页信息。
   * @returns {Promise<{ref: string, created: boolean, version: string, body: string}>} 结果。
   */
  async ensurePuzzlePage(input) {
    const name = tabNameOf(input.puzzleId)
    const kind = input.kind ?? 'puzzle'
    const existingId = await this.tabId(name)
    if (existingId !== null) {
      // 页签在、但骨架不在（迁移/人手改坏）时重建骨架，而不是把坏页当真。
      const { rowOf } = await this.readFields(existingId)
      const missing = sectionsFor(kind).filter(section => !rowOf.has(section))
      if (missing.length === 0) {
        const body = await this.renderPageMarkdown(name, kind)
        return { ref: `文档:${name}`, created: false, version: fingerprint(body), body }
      }
    }
    const sheetId = await this.tabId(name, { create: true })
    const meta = {
      题号: input.puzzleId,
      题名: input.title ?? '未命名',
      类型: kind,
      链接: input.link ?? '—',
      来源: input.source ?? '—',
      难度: input.difficulty ?? '—',
      状态: input.status ?? '起草',
    }
    const cells = SECTION_HEADER.map((text, col) => ({ row: 0, col, text }))
    let row = 1
    for (const key of META_ROWS) {
      cells.push({ row, col: 0, text: key })
      cells.push({ row, col: 1, text: String(meta[key]) })
      row += 1
    }
    for (const section of sectionsFor(kind)) {
      cells.push({ row, col: 0, text: section })
      cells.push({ row, col: 1, text: emptySectionHint(section) })
      row += 1
    }
    await this.writeCells(sheetId, cells)
    await this.upsertIndexRow(name, String(input.title ?? '未命名'), String(meta['状态']))
    const body = await this.renderPageMarkdown(name, kind)
    return { ref: `文档:${name}`, created: true, version: fingerprint(body), body }
  }

  /**
   * 更新「题目总表」页签里的一行（没有就追加）。
   * @param {string} puzzleId 题号。
   * @param {string} title 题名。
   * @param {string} status 状态。
   * @returns {Promise<void>} 完成。
   */
  async upsertIndexRow(puzzleId, title, status) {
    try {
      const sheetId = await this.tabId(INDEX_TAB, { create: true })
      const grid = await this.readGrid(sheetId)
      if (grid.size === 0) {
        await this.writeCells(sheetId, [
          { row: 0, col: 0, text: '题号' },
          { row: 0, col: 1, text: '题名' },
          { row: 0, col: 2, text: '状态' },
        ])
      }
      let target = -1
      let maxRow = 0
      for (const [row, cols] of grid) {
        maxRow = Math.max(maxRow, row)
        if (cols.get(0) === puzzleId) target = row
      }
      const row = target === -1 ? maxRow + (grid.size === 0 ? 1 : 1) : target
      await this.writeCells(sheetId, [
        { row, col: 0, text: puzzleId },
        { row, col: 1, text: title },
        { row, col: 2, text: status },
      ])
    } catch {
      // 总表只是给人看的索引，失败不该挡住建档。
    }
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
    const lines = [`# ${name}`, '']
    const sections = new Set(sectionsFor(kind))
    for (const [row, cols] of [...grid].sort((a, b) => a[0] - b[0])) {
      const key = cols.get(0)
      if (typeof key !== 'string' || key === '') continue
      const value = cols.get(1) ?? ''
      if (sections.has(key) || key === '题面' || key === '答案集') {
        lines.push(`## ${key}`, '', value, '')
      } else {
        lines.push(`${key}：${value}`)
      }
    }
    return `${lines.join('\n').trim()}\n`
  }

  /**
   * 读一页（供契约测试与答案册/随笔用）。
   * @param {string} name 页签名。
   * @returns {Promise<string|null>} Markdown。
   */
  async read(name) {
    const tabName = tabNameForPage(name)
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
    const name = tabNameOf(input.puzzleId)
    const sheetId = await this.tabId(name)
    if (sheetId === null) return { ref: `文档:${name}`, content: null, version: '' }
    const { grid, rowOf } = await this.readFields(sheetId)
    const body = await this.renderPageMarkdown(name, input.section === '答案集' ? 'meta' : 'puzzle')
    const row = rowOf.get(input.section)
    return {
      ref: `文档:${name}`,
      content: row === undefined ? null : (grid.get(row)?.get(1) ?? ''),
      version: fingerprint(body),
    }
  }

  /**
   * 写题页某一节。
   * @param {{puzzleId: string, section: string, content: string, mode?: 'append'|'replace', kind?: 'puzzle'|'meta', stamp?: string}} input 参数。
   * @returns {Promise<{ref: string, version: string}>} 结果。
   */
  async writePuzzleSection(input) {
    const name = tabNameOf(input.puzzleId)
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
    const row = rowOf.get(input.section)
    if (row === undefined) throw new WhaleError(CODES.SKELETON_MISSING, `「${input.section}」不是 ${kind} 题页的节。`)
    const existing = (grid.get(row)?.get(1) ?? '').trim()
    const hint = emptySectionHint(input.section).trim()
    const onlyPlaceholder = existing === hint && !hint.startsWith('|')
    const next = input.mode === 'append' && existing !== '' && !onlyPlaceholder
      ? `${existing}\n\n${input.content.trim()}`
      : input.content.trim()
    const stamp = input.stamp === undefined ? '' : input.stamp
    await this.writeCells(sheetId, [
      { row, col: 1, text: next },
      { row, col: 2, text: stamp },
    ])
    const body = await this.renderPageMarkdown(name, kind)
    return { ref: `文档:${name}`, version: fingerprint(body) }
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
