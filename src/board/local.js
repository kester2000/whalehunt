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
import { fileSafeKey } from '../core/puzzle-key.js'

/**
 * 计算内容指纹，作为页面版本戳（回滚时要能指着一个版本说"退回这里"）。
 * @param {string} text 内容。
 * @returns {string} 12 位十六进制指纹。
 */
function fingerprint(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 12)
}

/**
 * 图片扩展名：按媒体类型；认不出按 png。
 * @param {string} [mediaType] 媒体类型。
 * @returns {string} 扩展名。
 */
function imageExtension(mediaType) {
  const type = String(mediaType ?? '').toLowerCase()
  if (type.includes('webp')) return 'webp'
  if (type.includes('jpeg') || type.includes('jpg')) return 'jpg'
  if (type.includes('gif')) return 'gif'
  if (type.includes('bmp')) return 'bmp'
  return 'png'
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
   *
   * 题名做主键之后页名里会出现中文、空格与标点，所以这里统一折成安全片段：
   * 既不让 `/` 逃出目录，也保证同一个主键总是同一个文件。
   * @param {string} name 页名，如 `p3`、`ledger`、`ideas`。
   * @returns {string} 路径。
   */
  pathOf(name) {
    if (name === 'ledger' || name === 'ideas') return join(this.dir, `${name}.md`)
    const bare = name.replace(/^p/, '')
    return join(this.dir, `p${fileSafeKey(`#${bare}`)}.md`)
  }

  /**
   * 题目总表的落盘文件（本地后端用 JSON，方便回读分区）。
   * @returns {string} 路径。
   */
  get indexPath() {
    return join(this.dir, 'index.json')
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
   * @param {{puzzleId: string, title?: string, kind?: 'puzzle'|'meta', round?: string, link?: string, source?: string, status?: string}} input 题页信息。
   * @returns {Promise<{ref: string, created: boolean, version: string, body: string}>} 结果。
   */
  async ensurePuzzlePage(input) {
    const name = `p${fileSafeKey(`#${input.puzzleId.replace(/^#/, '')}`)}`
    const existing = await this.read(name)
    if (existing !== null) return { ref: `文档:${name}`, created: false, version: fingerprint(existing), body: existing }
    const body = renderPuzzlePage(input)
    const written = await this.write(name, body)
    await this.upsertIndexRow(input.puzzleId, input.title ?? '未命名', input.status ?? '起草', input.round ?? '—')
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
   * 把题图放进题页文件（Markdown 里用相对路径的图片）。
   *
   * 本地后端没有人会打开表格看，所以这里不做行高/缩放——把文件拷进
   * `board/images/<主键>/` 并在页末追加 Markdown 图片引用即可；
   * 用 Markdown 预览打开题页时能直接看到图。
   * @param {{puzzleId: string, heading?: string, note?: string, images: Array<{name: string, data: Uint8Array|Buffer, mediaType?: string}>}} input 参数。
   * @returns {Promise<{ref: string, version: string, headingRow: null, inserted: number, skipped: number, rows: number[], names: string[], failed: Array<{name: string, error: string}>}>} 结果。
   */
  async insertPuzzleImages(input) {
    const images = Array.isArray(input.images) ? input.images : []
    if (images.length === 0) throw new Error('要放上白板至少给一张图。')
    const name = `p${input.puzzleId.replace(/^#/, '')}`
    const body = await this.read(name)
    if (body === null) throw new Error(`题页 ${input.puzzleId} 还不存在：先建档再放图。`)
    const heading = String(input.heading ?? '题面图').trim() || '题面图'
    const dirKey = fileSafeKey(input.puzzleId)
    const dir = join(this.dir, 'images', dirKey)
    await mkdir(dir, { recursive: true })
    const appended = []
    const names = []
    const failed = []
    for (const image of images) {
      const imageName = String(image?.name ?? '').trim()
      if (imageName === '') { failed.push({ name: '', error: '没有附件名' }); continue }
      const data = Buffer.isBuffer(image?.data) ? image.data : Buffer.from(image?.data ?? [])
      if (data.length === 0) { failed.push({ name: imageName, error: '没有文件内容' }); continue }
      const extension = imageExtension(image?.mediaType)
      const file = `${imageName.replace(/[^0-9A-Za-z_-]+/g, '_')}.${extension}`
      const relative = `images/${dirKey}/${file}`
      names.push(imageName)
      if (body.includes(relative)) continue
      await writeFile(join(dir, file), data)
      appended.push(relative)
    }
    if (names.length === 0) return { ref: `文档:${name}`, version: fingerprint(body), headingRow: null, inserted: 0, skipped: 0, rows: [], names: [], failed }
    if (appended.length === 0) return { ref: `文档:${name}`, version: fingerprint(body), headingRow: null, inserted: 0, skipped: names.length, rows: [], names, failed }
    const list = names.map(item => `附件:${item}`).join('、')
    const head = String(input.note ?? '').trim()
    const lines = [
      body.trimEnd(),
      '',
      `## ${heading}`,
      '',
      ...(head === '' ? [] : [head, '']),
      `共 ${names.length} 张（按放入顺序）。原图：${list}。派单仍用附件原名，不许用文字转述。`,
      '',
      ...appended.map((relative, index) => `![图 ${index + 1}](${relative})`),
      '',
    ]
    const written = await this.write(name, lines.join('\n'))
    return { ref: written.ref, version: written.version, headingRow: null, inserted: appended.length, skipped: names.length - appended.length, rows: [], names, failed }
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

  /**
   * 更新题目总表里的一行（本地后端用 JSON 落盘）。
   * @param {string} puzzleId 主键。
   * @param {string} title 题名。
   * @param {string} status 状态。
   * @param {string} [round] 分区。
   * @returns {Promise<void>} 完成。
   */
  async upsertIndexRow(puzzleId, title, status, round = '—') {
    const rows = await this.readIndex()
    const next = rows.filter(row => row.puzzleId !== puzzleId)
    next.push({ puzzleId, title, round: round === '' ? '—' : round, status })
    await this.ready()
    await writeFile(this.indexPath, `${JSON.stringify(next, null, 2)}\n`, 'utf8')
  }

  /**
   * 读题目总表（分区由人维护，机器只读）。
   * @returns {Promise<Array<{puzzleId: string, title: string, round: string, status: string}>>} 行。
   */
  async readIndex() {
    try {
      const parsed = JSON.parse(await readFile(this.indexPath, 'utf8'))
      return Array.isArray(parsed)
        ? parsed
            .filter(row => typeof row?.puzzleId === 'string' && row.puzzleId !== '')
            .map(row => ({
              puzzleId: row.puzzleId,
              title: typeof row.title === 'string' ? row.title : '',
              round: typeof row.round === 'string' ? row.round : '',
              status: typeof row.status === 'string' ? row.status : '',
            }))
        : []
    } catch (error) {
      if (/** @type {any} */ (error)?.code === 'ENOENT') return []
      return []
    }
  }
}
