/**
 * 每群一个租户（§4.5 决策：一个群 = 一个独立项目）。
 *
 * 为什么要在 Host 里做这一层：QQ 通道收到消息时只知道 `group_openid`，
 * 而状态、白板、会话、待审都必须按群隔离。于是"群 → 一套依赖"的映射落在这里：
 *
 *   groups/<群id指纹>/config.json      本群配置（表格链接、谁配的、改过几次）
 *   groups/<群id指纹>/state.json       绑定 / 待审 / 去重 / 预算 / 答案册 / 随笔 / 草稿
 *   groups/<群id指纹>/tencent-sheet.json  表格注册表（fileId + 页签映射）
 *   groups/<群id指纹>/qq-session.json  本群的主循环会话 id
 *
 * 目录名用群 id 的指纹前 12 位：openid 很长，直接当目录名在 Windows 上不友好，
 * 而指纹是确定性的、也够区分一个机器人能进的群。
 * @module @whalehunt/whalehunt/host/tenants
 */
import { createHash } from 'node:crypto'
import { mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { createBoard } from '../board/index.js'
import { CODES, WhaleError } from '../core/errors.js'
import { parseSheetLink } from '../core/tenant-config.js'
import { WhalehuntService } from './service.js'
import { StateStore } from './state.js'

/** 配置变更记录的保留条数（够追溯，又不会无限长）。 */
export const CONFIG_HISTORY_LIMIT = 20

/**
 * 群 id → 目录名。确定性、定长、Windows 友好。
 * @param {string} groupId 群的 openid。
 * @returns {string} 12 位十六进制。
 */
export function slugOf(groupId) {
  return createHash('sha256').update(String(groupId), 'utf8').digest('hex').slice(0, 12)
}

/**
 * 原子写一个 JSON 文件（先写 tmp 再 rename）。
 * @param {string} path 目标路径。
 * @param {unknown} value 值。
 * @returns {Promise<void>} 完成。
 */
async function writeJsonAtomic(path, value) {
  const tmp = `${path}.tmp-${process.pid}`
  await writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
  await rename(tmp, path)
}

/**
 * 读一个 JSON 文件；不存在返回 null。
 * @param {string} path 路径。
 * @returns {Promise<any|null>} 值。
 */
async function readJsonOrNull(path) {
  try {
    return JSON.parse(await readFile(path, 'utf8'))
  } catch (error) {
    if (/** @type {any} */ (error)?.code === 'ENOENT') return null
    return null
  }
}

/**
 * 每群租户的登记表。
 */
export class TenantRegistry {
  /**
   * @param {{
   *   root: string,
   *   backend?: string,
   *   boardOptions?: Record<string, any>,
   *   policy?: Record<string, any>,
   *   skillsDir?: string,
   *   reasoner?: {dispatch: Function},
   *   now?: () => number,
   * }} options 根目录与各租户共享的依赖。
   */
  constructor(options) {
    this.root = options.root
    this.backend = options.backend ?? 'tencent-sheet'
    // profile 里可能还留着"全局 fileId"：那是单群时代的配置。每群现在各配各的，
    // 这里把它剥掉——不剥的话，没配过表格的群会静默沿用旧表格。
    const { fileId: _ignoredFileId, ...inheritedBoardOptions } = options.boardOptions ?? {}
    this.boardOptions = inheritedBoardOptions
    this.policy = options.policy ?? {}
    this.skillsDir = options.skillsDir
    this.reasoner = options.reasoner
    this.now = options.now ?? (() => Date.now())
    /** @type {Map<string, Record<string, any>>} groupId → 租户 */
    this.tenants = new Map()
    /** @type {Map<string, Promise<Record<string, any>>>} 并发 ensure 去重 */
    this.pending = new Map()
    /** @type {string|null} 当前正在服务的群（主循环一次只干一件事）。 */
    this.currentGroup = null
    /** @type {Map<string, string>} agent 会话 id → 群 id。 */
    this.sessionGroups = new Map()
  }

  /**
   * 数据根目录下的 groups 目录。
   * @returns {string} 路径。
   */
  get groupsDir() {
    return join(this.root, 'groups')
  }

  /**
   * 扫描盘上已有的群，启动时恢复（配置、状态都在盘上，进程重启不就丢）。
   * @returns {Promise<string[]>} 已恢复的群 id。
   */
  async load() {
    await mkdir(this.groupsDir, { recursive: true })
    const entries = await readdir(this.groupsDir, { withFileTypes: true })
    const restored = []
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const config = await readJsonOrNull(join(this.groupsDir, entry.name, 'config.json'))
      const groupId = typeof config?.groupId === 'string' ? config.groupId : ''
      if (groupId === '') continue
      await this.ensure(groupId)
      restored.push(groupId)
    }
    return restored
  }

  /**
   * 取一个租户；没有就按需要建好（目录、状态层、白板、服务）。
   *
   * 没配置表格的群也会建租户：状态层要记去重与 pending，`/配置` 也要落盘。
   * @param {string} groupId 群的 openid。
   * @returns {Promise<Record<string, any>>} 租户。
   */
  async ensure(groupId) {
    if (typeof groupId !== 'string' || groupId.trim() === '') {
      throw new WhaleError(CODES.INVALID_COMMAND, '租户必须挂在某个群上（group_openid 为空）。')
    }
    const existing = this.tenants.get(groupId)
    if (existing !== undefined) return existing
    const pending = this.pending.get(groupId)
    if (pending !== undefined) return pending
    const creating = this.#create(groupId).finally(() => this.pending.delete(groupId))
    this.pending.set(groupId, creating)
    return creating
  }

  /**
   * 真正创建租户。只由 {@link ensure} 调用，保证同一个群不会建两份状态层。
   * @param {string} groupId 群的 openid。
   * @returns {Promise<Record<string, any>>} 租户。
   */
  async #create(groupId) {
    const slug = slugOf(groupId)
    const dir = join(this.groupsDir, slug)
    await mkdir(dir, { recursive: true })
    const configPath = join(dir, 'config.json')
    const saved = await readJsonOrNull(configPath)
    const config = saved !== null && typeof saved === 'object' ? saved : { groupId, sheet: null, history: [] }
    if (typeof config.groupId !== 'string') config.groupId = groupId
    if (!Array.isArray(config.history)) config.history = []
    const { board } = createBoard({
      backend: this.backend,
      dir,
      boardOptions: {
        ...this.boardOptions,
        ...(typeof config.sheet?.fileId === 'string' ? { fileId: config.sheet.fileId } : {}),
      },
    })
    const service = await WhalehuntService.create({
      dir,
      board,
      ...(this.reasoner === undefined ? {} : { reasoner: this.reasoner }),
      policy: this.policy,
      ...(this.skillsDir === undefined ? {} : { skillsDir: this.skillsDir }),
    })
    const tenant = {
      groupId,
      slug,
      dir,
      configPath,
      config,
      board,
      service,
      /** @type {{agent: any}|null} 本群的主循环桥（QQ 通道接上后填）。 */
      agent: null,
    }
    this.tenants.set(groupId, tenant)
    return tenant
  }

  /**
   * 取一个已存在的租户（同步）。
   * @param {string} groupId 群的 openid。
   * @returns {Record<string, any>|undefined} 租户。
   */
  get(groupId) {
    return this.tenants.get(groupId)
  }

  /**
   * 全部租户。
   * @returns {Array<Record<string, any>>} 租户列表。
   */
  list() {
    return [...this.tenants.values()]
  }

  /**
   * 这个群配好表格了吗。
   * @param {string} groupId 群的 openid。
   * @returns {boolean} 配好为 true。
   */
  isConfigured(groupId) {
    const tenant = this.tenants.get(groupId)
    return typeof tenant?.config?.sheet?.fileId === 'string' && tenant.config.sheet.fileId !== ''
  }

  /**
   * 配表格：校验链接 → 原子落盘 → 换白板 → 记变更。
   *
   * 换表必须回显旧→新（决定见 §4.5），所以这里把 before/after 一起交回去。
   * @param {string} groupId 群的 openid。
   * @param {{url: string, by?: string, at?: string}} input 链接与操作人。
   * @returns {Promise<{before: Record<string, any>|null, after: {fileId: string, url: string}, tenant: Record<string, any>}>} 变更结果。
   */
  async configure(groupId, input) {
    const tenant = await this.ensure(groupId)
    const parsed = parseSheetLink(input.url)
    const before = tenant.config.sheet ?? null
    const at = input.at ?? new Date(this.now()).toISOString()
    const by = typeof input.by === 'string' && input.by !== '' ? input.by : '群友'
    const changed = before?.fileId !== parsed.fileId
    if (changed) {
      const history = [
        ...(Array.isArray(tenant.config.history) ? tenant.config.history : []),
        { at, by, fromUrl: before?.url ?? null, toUrl: parsed.url },
      ].slice(-CONFIG_HISTORY_LIMIT)
      tenant.config = {
        ...tenant.config,
        groupId,
        sheet: parsed,
        configuredBy: by,
        configuredAt: at,
        history,
      }
      await writeJsonAtomic(tenant.configPath, tenant.config)
      // 换表 = 换白板：旧表格的页签映射不能带过去，否则会拿旧 sheetId 往新表里写。
      // 每群目录里已经隔离了一份注册表，直接把它删掉让新表重建即可。
      await rm(this.#registryPathOf(tenant), { force: true }).catch(() => undefined)
      const { board } = createBoard({
        backend: this.backend,
        dir: tenant.dir,
        boardOptions: {
          ...this.boardOptions,
          ...(this.backend === 'local' ? {} : { fileId: parsed.fileId }),
        },
      })
      tenant.board = board
      tenant.service.board = board
    }
    return { before, after: parsed, changed, tenant }
  }

  /**
   * 本群白板注册表的落盘路径（换表时要清掉它）。
   * @param {Record<string, any>} tenant 租户。
   * @returns {string} 路径。
   */
  #registryPathOf(tenant) {
    return this.backend === 'tencent-docs'
      ? join(tenant.dir, 'tencent-board.json')
      : join(tenant.dir, 'tencent-sheet.json')
  }

  /**
   * 记下"这个 agent 会话属于哪个群"。
   * @param {string} sessionId 会话 id。
   * @param {string} groupId 群的 openid。
   * @returns {void}
   */
  bindSession(sessionId, groupId) {
    if (typeof sessionId === 'string' && sessionId !== '') this.sessionGroups.set(sessionId, groupId)
  }

  /**
   * 反查会话属于哪个群。
   * @param {string} sessionId 会话 id。
   * @returns {string|null} 群的 openid。
   */
  groupOfSession(sessionId) {
    return this.sessionGroups.get(sessionId) ?? null
  }

  /**
   * 指定"现在在服务哪个群"，主循环的工具据此落到正确的租户上。
   * @param {string|null} groupId 群的 openid。
   * @returns {void}
   */
  setCurrent(groupId) {
    this.currentGroup = groupId
  }

  /**
   * 当前租户的服务。
   *
   * 解析顺序：显式 current（QQ 通道会在唤醒主循环前设好）→ 只有一个已配置的群时就是它。
   * 其他情况**宁可不做事**，也不要写到别人的表里。
   * @returns {WhalehuntService|undefined} 服务。
   */
  currentService() {
    if (typeof this.currentGroup === 'string') {
      const tenant = this.tenants.get(this.currentGroup)
      if (tenant !== undefined) return tenant.service
    }
    const configured = this.list().filter(tenant => this.isConfigured(tenant.groupId))
    if (configured.length === 1) return configured[0].service
    return undefined
  }

  /**
   * 当前租户；没指定时退到"唯一的已配置群"。
   * @returns {Record<string, any>|undefined} 租户。
   */
  currentTenant() {
    if (typeof this.currentGroup === 'string') {
      const tenant = this.tenants.get(this.currentGroup)
      if (tenant !== undefined) return tenant
    }
    const configured = this.list().filter(tenant => this.isConfigured(tenant.groupId))
    return configured.length === 1 ? configured[0] : undefined
  }
}

/**
 * 造一个"转发到当前租户"的服务门面。
 *
 * 为什么是普通对象而不是 Proxy：这个对象要交给 Cordis 的 `ctx.provide('whalehunt', …)`，
 * 而 `provide` 对 Proxy 的行为没验证过；一旦 provide 失败，`inject: ['whalehunt']` 的
 * QQ 行会永远停在 INACTIVE。普通对象上逐个转发方法，行为确定、也能被 inspection 看见。
 *
 * 工具面仍然写 `peekSingleton('whalehunt')`，所以 18 个工具一行都不用改。
 * @param {TenantRegistry} registry 租户登记表。
 * @returns {Record<string, any>} 门面对象。
 */
export function createServiceProxy(registry) {
  /**
   * 取当前租户的服务；没有就明确拒绝（绝不猜一个群去写）。
   * @returns {WhalehuntService} 服务。
   */
  const resolve = () => {
    const service = registry.currentService()
    if (service === undefined) {
      throw new WhaleError(
        CODES.NOT_CONFIGURED,
        '还没有哪个群配置过表格：先在群里发 /配置 <腾讯文档表格链接>，主循环才有地方落笔。',
      )
    }
    return service
  }

  /** @type {Record<string, any>} */
  const facade = { registry }
  // 方法：从原型上一次性抄过来，转发到当前租户那一份实例。
  for (const member of Object.getOwnPropertyNames(WhalehuntService.prototype)) {
    if (member === 'constructor') continue
    const descriptor = Object.getOwnPropertyDescriptor(WhalehuntService.prototype, member)
    if (descriptor === undefined) continue
    if (typeof descriptor.value === 'function') {
      facade[member] = (...args) => resolve()[member](...args)
      continue
    }
    if (typeof descriptor.get === 'function') {
      const getter = descriptor.get
      Object.defineProperty(facade, member, { get: () => getter.call(resolve()), enumerable: true })
    }
  }
  // 实例字段（board / policy / dataDir / channel …）：读写都落到当前租户上。
  for (const field of ['board', 'policy', 'dataDir', 'skillsDir', 'store', 'channel', 'reasoner']) {
    Object.defineProperty(facade, field, {
      get: () => resolve()[field],
      set: value => {
        resolve()[field] = value
      },
      enumerable: true,
    })
  }
  // `await` 会摸 then：普通对象上没有它，await 就直接把对象本身当作结果。
  facade.then = undefined
  return facade
}
