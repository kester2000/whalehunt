/**
 * Host 最小强一致状态层（§4.2、D19）。
 *
 * 形态选择：**一个 JSON 文档 + 原子替换**。理由不是省事，而是 D24 要求
 * "回填主区与写入答案册发生在同一次审批里"——两处落笔必须原子。DSH 的 storage domain
 * 没有跨表事务（只有单表 `update` 的原子性），而一个文档的 `rename` 能一次性带上全部变更，
 * 语义比多表更强。代价是整份状态在内存里，适合"一场比赛、一道题一份"的体量。
 *
 * 写入方式：先写 `<file>.tmp`，再 `rename` 覆盖；进程内所有写操作串行排队。
 * @module @whalehunt/whalehunt/host/state
 */
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'
import { createHash } from 'node:crypto'

import { createDraftBook } from '../core/draft.js'
import { createIdeaBook } from '../core/ideas.js'
import { createLedger } from '../core/ledger.js'

/** 状态文档版本；结构变化时迁移要写在 {@link migrate}。 */
export const STATE_VERSION = 1

/**
 * 空状态文档。
 * @returns {Record<string, any>} 状态。
 */
export function createEmptyState() {
  return {
    version: STATE_VERSION,
    createdAt: new Date().toISOString(),
    /** 题号 → 绑定（§4.2 的 `bind:<puzzleId>`）。 */
    bindings: {},
    /** 分区 → `{round, expected: string[]}`。 */
    rounds: {},
    /** approvalId → 审批记录。 */
    approvals: {},
    /** 平台事件去重表。 */
    seen: {},
    /** 题号 → 预算状态。 */
    budgets: {},
    /** 推理子会话登记表（D23 的来源校验）。 */
    sources: {},
    /** 答案册。 */
    ledger: createLedger(),
    /** 随笔本。 */
    ideas: createIdeaBook(),
    /** 草稿本。 */
    drafts: createDraftBook(),
    /** 技巧草稿（§6.7）：draftId → {…, status, decidedBy?}；批准后才落成 skills/<name>.md。 */
    skills: {},
    /** 单调递增计数器，用于生成 approvalId 等。 */
    seq: 0,
  }
}

/**
 * 迁移旧版本状态；现在只有 v1，占位以便将来加。
 * @param {any} raw 读到的原始对象。
 * @returns {Record<string, any>} 迁移后的状态。
 */
export function migrate(raw) {
  if (raw === null || typeof raw !== 'object') return createEmptyState()
  const state = { ...createEmptyState(), ...raw }
  state.version = STATE_VERSION
  if (state.ledger === null || typeof state.ledger !== 'object') state.ledger = createLedger()
  if (state.ideas === null || typeof state.ideas !== 'object') state.ideas = createIdeaBook()
  if (state.drafts === null || typeof state.drafts !== 'object') state.drafts = createDraftBook()
  if (state.skills === null || typeof state.skills !== 'object') state.skills = {}
  return state
}

/**
 * 默认数据目录：`$DSH_HOME/whalehunt`，退到 `~/.dsh/whalehunt`。
 * @returns {string} 目录路径。
 */
export function defaultDataDir() {
  const home = process.env.DSH_HOME ?? join(homedir(), '.dsh')
  return join(home, 'whalehunt')
}

/**
 * 文本指纹，用来判断盘上的文件是不是"我见过的那一份"。
 * @param {string} text 文件内容。
 * @returns {string} 十六进制指纹。
 */
function fingerprintText(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

/**
 * 单文档 JSON 状态存储。
 */
export class StateStore {
  /**
   * @param {string} dir 数据目录。
   * @param {string} [fileName] 文件名。
   */
  constructor(dir, fileName = 'state.json') {
    this.dir = dir
    this.path = join(dir, fileName)
    /** @type {Record<string, any>|null} */
    this.data = null
    this.queue = Promise.resolve()
    this.writes = 0
    /** 上一次读/写时磁盘内容的指纹；用于发现"别人也在写这个文件"。 */
    this.diskHash = null
    /** 因为别人先写而重新载入的次数（可观测，不是静默）。 */
    this.reloads = 0
  }

  /**
   * 打开存储（读取或初始化）。
   * @param {{dir?: string}} [options] 覆盖目录。
   * @returns {Promise<StateStore>} 已就绪的存储。
   */
  static async open(options = {}) {
    const store = new StateStore(options.dir ?? defaultDataDir())
    await store.load()
    return store
  }

  /**
   * 读取磁盘内容到内存；文件不存在时建空状态并落盘。
   * @returns {Promise<void>} 读取完成。
   */
  async load() {
    await mkdir(dirname(this.path), { recursive: true })
    try {
      const text = await readFile(this.path, 'utf8')
      this.data = migrate(JSON.parse(text))
      this.diskHash = fingerprintText(text)
    } catch (error) {
      if (/** @type {any} */ (error)?.code !== 'ENOENT') {
        // 文件坏了也不要静默丢数据：备份后重建，让下一次 open 能继续。
        await this.#backupBroken()
      }
      this.data = createEmptyState()
      await this.#flush()
    }
  }

  /**
   * 把读坏的文件挪到一边，保留现场。
   * @returns {Promise<void>} 备份完成。
   */
  async #backupBroken() {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    try {
      await rename(this.path, `${this.path}.broken-${stamp}`)
    } catch {
      // 备份失败也不阻塞重建。
    }
  }

  /**
   * 原子写盘。
   * @returns {Promise<void>} 写盘完成。
   */
  async #flush() {
    const text = `${JSON.stringify(this.data, null, 2)}\n`
    const tmp = `${this.path}.tmp-${process.pid}`
    await writeFile(tmp, text, 'utf8')
    await rename(tmp, this.path)
    this.diskHash = fingerprintText(text)
    this.writes += 1
  }

  /**
   * 盘上的内容是否已经不是"我读/写时那一份"。
   * @returns {Promise<boolean>} true 表示别人写过。
   */
  async #diskChanged() {
    try {
      const text = await readFile(this.path, 'utf8')
      return this.diskHash !== null && fingerprintText(text) !== this.diskHash
    } catch (error) {
      if (/** @type {any} */ (error)?.code === 'ENOENT') return false
      throw error
    }
  }

  /**
   * 只读快照（调用方不得原地修改）。
   * @returns {Record<string, any>} 状态。
   */
  snapshot() {
    if (this.data === null) throw new Error('StateStore 还没有 load()')
    return this.data
  }

  /**
   * 在一个串行槽位里做一次"读—改—写"。
   * 回调跑完才落盘；回调抛错则什么都不写（这就是 D24 需要的事务语义）。
   * @template T
   * @param {(draft: Record<string, any>) => T|Promise<T>} mutator 修改草稿并返回结果。
   * @returns {Promise<T>} 回调结果。
   */
  async transaction(mutator) {
    const run = async () => {
      if (this.data === null) throw new Error('StateStore 还没有 load()')
      // 单文档 + 内存缓存最怕的不是进程内并发（那有队列），而是"拿旧内存盖掉别人已写进盘的新数据"。
      // 所以每次事务开头先看盘：变了就重新载入，再在新状态上做读—改—写，而不是盲写。
      if (await this.#diskChanged()) {
        const text = await readFile(this.path, 'utf8')
        this.data = migrate(JSON.parse(text))
        this.diskHash = fingerprintText(text)
        this.reloads += 1
      }
      const draft = structuredClone(this.data)
      const result = await mutator(draft)
      this.data = draft
      await this.#flush()
      return result
    }
    const next = this.queue.then(run, run)
    // 队列不能因为一次失败就断掉。
    this.queue = next.then(() => undefined, () => undefined)
    return next
  }

  /**
   * 只读事务（不落盘）。
   * @template T
   * @param {(state: Record<string, any>) => T} reader 读取回调。
   * @returns {T} 回调结果。
   */
  read(reader) {
    return reader(this.snapshot())
  }

  /**
   * 下一个序号，用于生成 id。
   * @returns {Promise<number>} 新序号。
   */
  async nextSeq() {
    return this.transaction(draft => {
      draft.seq += 1
      return draft.seq
    })
  }
}
