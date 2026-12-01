/**
 * 本地文件白板：把每一页写成 `<数据目录>/board/<名字>.md`。
 *
 * 这是"腾讯文档连接器"的**可运行替身**：接口（{@link LocalBoard}）与将来的
 * 腾讯文档实现一致，所以换后端不用动编排层。当前连接器是 disconnected，
 * 与其等它，不如先把三段式的读写语义在本机跑通——这才是 P1 的验收点。
 * @module @whalehunt/whalehunt/board/local
 */
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createHash } from 'node:crypto'

import { readSection, renderIdeaPage, renderLedgerPage, renderPuzzlePage, setSection } from '../core/template.js'

/**
 * 计算内容指纹，作为页面版本戳（回滚时要能指着一个版本说"退回这里"）。
 * @param {string} text 内容。
 * @returns {string} 12 位十六进制指纹。
 */
function fingerprint(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 12)
}

/** 本地文件白板。 */
export class LocalBoard {
  /**
   * @param {{dir: string}} options 数据目录。
   */
  constructor(options) {
    this.dir = join(options.dir, 'board')
    /** @type {Map<string, string>} 页名 → 内容缓存（避免每次都读盘）。 */
    this.cache = new Map()
  }

  /**
   * 确保目录存在。
   * @returns {Promise<void>} 完成。
   */
  async ready() {
    await mkdir(this.dir, { recursive: true })
  }

  /**
   * 页名 → 文件路径。
   * @param {string} name 页名，如 `p3`、`ledger`、`ideas`。
   * @returns {string} 路径。
   */
  pathOf(name) {
    return join(this.dir, `${name.replace(/[#\s]/g, '')}.md`)
  }

  /**
   * 读一页；不存在返回 null。
   * @param {string} name 页名。
   * @returns {Promise<string|null>} 内容。
   */
  async read(name) {
    if (this.cache.has(name)) return this.cache.get(name) ?? null
    try {
      const text = await readFile(this.pathOf(name), 'utf8')
      this.cache.set(name, text)
      return text
    } catch (error) {
      if (/** @type {any} */ (error)?.code === 'ENOENT') return null
      throw error
    }
  }

  /**
   * 原子写一页。
   * @param {string} name 页名。
   * @param {string} text 内容。
   * @returns {Promise<{ref: string, version: string}>} 页面引用与版本戳。
   */
  async write(name, text) {
    await this.ready()
    const path = this.pathOf(name)
    const tmp = `${path}.tmp-${process.pid}`
    await writeFile(tmp, text, 'utf8')
    await rename(tmp, path)
    this.cache.set(name, text)
    return { ref: `文档:${name}`, version: fingerprint(text) }
  }

  /**
   * 建题页（已存在则原样返回）。
   * @param {{puzzleId: string, title?: string, kind?: 'puzzle'|'meta', link?: string, source?: string, status?: string}} input 题页信息。
   * @returns {Promise<{ref: string, created: boolean, version: string, body: string}>} 结果。
   */
  async ensurePuzzlePage(input) {
    const name = `p${input.puzzleId.replace(/^#/, '')}`
    const existing = await this.read(name)
    if (existing !== null) return { ref: `文档:${name}`, created: false, version: fingerprint(existing), body: existing }
    const body = renderPuzzlePage(input)
    const written = await this.write(name, body)
    return { ref: written.ref, created: true, version: written.version, body }
  }

  /**
   * 读题页某一节。
   * @param {{puzzleId: string, section: string, kind?: 'puzzle'|'meta'}} input 参数。
   * @returns {Promise<{ref: string, content: string|null, version: string}>} 节内容。
   */
  async readPuzzleSection(input) {
    const name = `p${input.puzzleId.replace(/^#/, '')}`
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
    const name = `p${input.puzzleId.replace(/^#/, '')}`
    const body = await this.read(name)
    if (body === null) throw new Error(`题页 ${input.puzzleId} 还不存在：先建档再写。`)
    const withStamp = input.stamp === undefined ? input.content : `${input.content.trim()}\n\n> ${input.stamp}`
    const next = setSection(body, input.section, withStamp, { mode: input.mode ?? 'append', kind: input.kind ?? 'puzzle' })
    return this.write(name, next)
  }

  /**
   * 重建答案册整页。
   * @param {{ledger: Record<string, any>, expected?: Array<Record<string, any>>, rounds?: Array<Record<string, any>>}} input 账本与应有清单。
   * @returns {Promise<{ref: string, version: string}>} 写入结果。
   */
  async renderLedger(input) {
    const text = renderLedgerPage(input)
    return this.write('ledger', text)
  }

  /**
   * 重建随笔页。
   * @param {{book: Record<string, any>}} input 随笔本。
   * @returns {Promise<{ref: string, version: string}>} 写入结果。
   */
  async renderIdeas(input) {
    const text = renderIdeaPage(input.book)
    return this.write('ideas', text)
  }
}
