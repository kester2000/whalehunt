/**
 * QQ 通道插件（§4.1）——已在真群上验证过网关注册与事件形状（2026-12-01）。
 *
 * 负责：
 * - 配置缺 appId/appSecret 时**保持待命**，绝不去连；
 * - WebSocket 握手与 intents 订阅（`GROUP_AT_MESSAGE_CREATE` 与 `GROUP_MESSAGE_CREATE` 都接，
 *   后者只在 `mentions[].is_you` 时处理）；
 * - 入站图片"收到即落盘"并登记成原图附件；
 * - 出站节流器（被动回复 5 次 / 60 分钟窗口，超限转主动消息）；
 * - 运行期状态写到 `<数据目录>/qq-runtime.json`：通道是静默失败的，出问题时先看它。
 *
 * 这里刻意**不写假实现**：宁可让群消息收不到，也不要让主循环以为通道通了。
 * @module @whalehunt/whalehunt/qq
 */

import { createHash } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { normalizeInbound } from '../core/events.js'
import { attachmentRegistry } from '../host/reasoner.js'
import { defaultDataDir } from '../host/state.js'
import { peekSingleton } from '../shared/registry.js'
import { QQClient } from './client.js'
import { parseGroupAtMessage } from './protocol.js'

export const name = 'whalehunt-qq'

/**
 * 必须声明 inject 才能读 `ctx.whalehunt`：Cordis 里读未声明的服务会**抛错**，
 * 不是返回 undefined（troubleshooting #1 同一个坑）。声明后还会等 Host 服务就绪再激活，
 * 顺带避免"Host 的 async apply 还没跑完、QQ 先读不到服务"的竞态。
 */
export const inject = ['whalehunt']

/** 平台硬约束（§4.1 第 1 条）：被动回复 60 分钟内最多 5 次；主动消息群内 20 qpm。 */
export const LIMITS = Object.freeze({
  passiveRepliesPerWindow: 5,
  passiveWindowMs: 60 * 60 * 1000,
  activePerMinute: 20,
})

/**
 * 出站节流器：把"一条逻辑消息"变成"一条平台能接受的发送"。
 * 逻辑与平台无关，所以可以单独测。
 */
export class OutboundThrottle {
  /**
   * @param {{now?: () => number, limits?: typeof LIMITS}} [options] 时钟与限额。
   */
  constructor(options = {}) {
    this.now = options.now ?? (() => Date.now())
    this.limits = { ...LIMITS, ...(options.limits ?? {}) }
    /** @type {Map<string, number[]>} msgId → 已用被动回复的时间戳 */
    this.passive = new Map()
    /** @type {number[]} 主动消息时间戳 */
    this.active = []
  }

  /**
   * 决定这次发送用被动回复还是主动消息。
   * @param {{msgId?: string|null}} input 被动回复要绑的消息 id。
   * @returns {{mode: 'passive'|'active', msgId: string|null, reason: string}} 发送方式。
   */
  pick(input = {}) {
    const now = this.now()
    this.active = this.active.filter(at => now - at < 60_000)
    const msgId = input.msgId ?? null
    if (msgId !== null) {
      const used = (this.passive.get(msgId) ?? []).filter(at => now - at < this.limits.passiveWindowMs)
      if (used.length < this.limits.passiveRepliesPerWindow) {
        used.push(now)
        this.passive.set(msgId, used)
        return { mode: 'passive', msgId, reason: `被动回复 ${used.length}/${this.limits.passiveRepliesPerWindow}` }
      }
      return { mode: 'active', msgId: null, reason: '被动回复超过 5 次上限，转主动消息' }
    }
    if (this.active.length >= this.limits.activePerMinute) {
      return { mode: 'active', msgId: null, reason: `主动消息已达 ${this.limits.activePerMinute} qpm，这条要合并或延后` }
    }
    this.active.push(now)
    return { mode: 'active', msgId: null, reason: '主动消息' }
  }
}

/**
 * 激活 QQ 通道。
 *
 * 没凭据时只登记状态、不产生任何网络行为；有凭据时连网关、落盘入站图片、
 * 把消息交给编排层，并把编排层的出站消息（审批、回填通知）发回最近活跃的群。
 * @param {any} ctx 插件上下文。
 * @param {{appId?: string, appSecret?: string, sandbox?: boolean, approvalAnswerer?: boolean}} config 行配置。
 * @returns {void|(() => void)} 清理函数。
 */
export function apply(ctx, config = {}) {
  // 凭据优先取配置，其次取环境变量——两者都不进仓库（凭据在 profile 覆盖层或进程环境里）。
  const appId = typeof config.appId === 'string' && config.appId !== '' ? config.appId : (process.env.QQ_APP_ID ?? '')
  const appSecret = typeof config.appSecret === 'string' && config.appSecret !== ''
    ? config.appSecret
    : (process.env.QQ_APP_SECRET ?? '')
  const configured = appId !== '' && appSecret !== ''
  const throttle = new OutboundThrottle()
  getState().configured = configured
  getState().throttle = throttle

  /**
   * 运行期状态：写进 `<数据目录>/qq-runtime.json`。
   *
   * 为什么要落盘：通道是**静默失败**的（没连上就不吭声），出问题时人只能干猜。
   * 这份文件把"插件加载了没有 / 服务拿到没有 / 网关连上没有 / 最近一次事件"写清楚，
   * 排查时先看它，不用重启加日志。
   */
  const statusPath = join(process.env.WHALEHUNT_DATA_DIR ?? defaultDataDir(), 'qq-runtime.json')
  const runtime = {
    at: null,
    configured,
    serviceReady: false,
    clientState: 'idle',
    sessionId: null,
    lastError: null,
    lastEventAt: null,
    lastEventType: null,
    lastReplyAt: null,
  }
  const flushStatus = () => {
    runtime.at = new Date().toISOString()
    const text = `${JSON.stringify(runtime, null, 2)}\n`
    // 状态文件是诊断用的，写失败不能影响通道本身。
    return writeFile(statusPath, text, 'utf8').catch(() => undefined)
  }

  if (!configured) {
    ctx.logger?.info?.('whalehunt-qq: 没有配置 appId/appSecret，通道待命（不会去连 QQ）。用 `node scripts/p0/qq-token.mjs` 验凭据。')
    void flushStatus()
    return
  }

  const service = ctx.whalehunt ?? peekSingleton('whalehunt')
  if (service === undefined) {
    runtime.lastError = '编排层服务还没就绪（ctx.whalehunt 为空）'
    ctx.logger?.warn?.('whalehunt-qq: 编排层还没就绪（拿不到 whalehunt 服务），通道待命。')
    void flushStatus()
    return
  }
  runtime.serviceReady = true
  void flushStatus()

  /** 每个 msg_id 已用过的被动回复序号：同一个 msg_id + msg_seq 重复发会被平台判重。 */
  const sequences = new Map()
  const nextSeq = msgId => {
    const used = sequences.get(msgId) ?? 0
    sequences.set(msgId, used + 1)
    return used + 1
  }

  const client = new QQClient({
    appId,
    appSecret,
    logger: ctx.logger,
    onDispatch: async payload => {
      runtime.lastEventAt = new Date().toISOString()
      runtime.lastEventType = String(payload?.t ?? '')
      void flushStatus()
      const parsed = parseGroupAtMessage(payload)
      if (parsed === null) return
      // 记下最近活跃的群：编排层的出站消息（审批/回填通知）要发到这里。
      getState().lastGroupOpenid = parsed.groupOpenid
      const attachments = []
      for (const image of parsed.images) {
        try {
          attachments.push(await landImage(image, service.dataDir, ctx))
        } catch (error) {
          ctx.logger?.warn?.(`whalehunt-qq: 入站图片落盘失败：${error instanceof Error ? error.message : String(error)}`)
        }
      }
      const event = normalizeInbound({ ...parsed, attachments })
      const result = await service.handleInbound(event)
      if (result.ignored === true) return
      const reply = composeReply(result)
      if (reply === '') return
      const decision = throttle.pick({ msgId: parsed.msgId })
      try {
        await client.sendGroupMessage({
          groupOpenid: parsed.groupOpenid,
          content: reply,
          msgId: decision.mode === 'passive' ? parsed.msgId : null,
          ...(decision.mode === 'passive' ? { msgSeq: nextSeq(parsed.msgId) } : {}),
        })
        runtime.lastReplyAt = new Date().toISOString()
      } catch (error) {
        runtime.lastError = `回复失败：${error instanceof Error ? error.message : String(error)}`
      }
      void flushStatus()
    },
  })

  // 出站通道换成 QQ：审批、回填通知都发回最近说话的群。
  const qqChannel = {
    async send(text) {
      const group = getState().lastGroupOpenid
      if (typeof group !== 'string' || group === '') return { delivered: false, transport: 'qq', reason: '还没有任何群说过话，不知道发哪儿' }
      const decision = throttle.pick({ msgId: null })
      if (decision.reason.includes('已达')) return { delivered: false, transport: 'qq', reason: decision.reason }
      await client.sendGroupMessage({ groupOpenid: group, content: String(text).slice(0, 4500) })
      return { delivered: true, transport: 'qq' }
    },
  }
  service.useChannel?.(qqChannel)

  client.start().then(() => {
    runtime.clientState = client.state
    runtime.sessionId = typeof client.session?.id === 'string' ? client.session.id.slice(0, 8) : null
    void flushStatus()
  }).catch(error => {
    runtime.lastError = error instanceof Error ? error.message : String(error)
    runtime.clientState = client.state
    void flushStatus()
    ctx.logger?.warn?.(`whalehunt-qq: 连接失败（通道保持待命，不会假装已连）：${runtime.lastError}`)
  })
  getState().client = client

  return () => {
    client.stop()
    getState().client = null
  }
}

/**
 * 把一张入站图片落盘，并尽量登记成「原图附件」。
 *
 * 平台图片 URL 有时效（R9），所以收到就下载；`sha256` 既用于去重也用于文件名。
 * @param {{url: string, filename: string, contentType: string}} image 图片。
 * @param {string} dataDir 数据目录。
 * @param {any} ctx 插件上下文（可能没有 attachments 服务）。
 * @returns {Promise<{kind: 'image', localPath: string, sha256: string, mime: string}>} 附件。
 */
async function landImage(image, dataDir, ctx) {
  const response = await fetch(image.url)
  if (!response.ok) throw new Error(`下载图片失败：HTTP ${response.status}`)
  const bytes = Buffer.from(await response.arrayBuffer())
  const sha = createHash('sha256').update(bytes).digest('hex')
  const dir = join(dataDir, 'attachments')
  await mkdir(dir, { recursive: true })
  const localPath = join(dir, `${sha.slice(0, 16)}.png`)
  await writeFile(localPath, bytes)
  // 登记原图附件：读 ctx.attachments 在 Cordis 里可能抛错，所以整段包 try。
  const name = `qq-${sha.slice(0, 12)}`
  try {
    const attachments = ctx?.attachments
    const saveImage = attachments?.saveImage
    if (typeof saveImage === 'function') {
      const ref = await saveImage.call(attachments, { data: new Uint8Array(bytes), mediaType: image.contentType, name })
      attachmentRegistry().set(name, ref)
    }
  } catch {
    // 没有 attachments 服务：图已落盘，但这一张不能作为原图进派单
  }
  return { kind: 'image', localPath, sha256: sha, mime: image.contentType }
}

/**
 * 把编排层的处理结果压成一条群消息（一轮最多一条，不刷屏）。
 * @param {Record<string, any>} result `service.handleInbound` 的返回。
 * @returns {string} 消息正文；没话说时返回空串。
 */
export function composeReply(result) {
  const approval = result?.approval
  if (approval !== null && approval !== undefined) {
    if (approval.ambiguous === true) return approval.note ?? '同时有多条待审，请带上题号再回一次。'
    if (approval.changed === false) return `没改动：${approval.note ?? '这条已经判过了'}`
    if (approval.decision === 'reject') return `${approval.approvalId ?? ''} 已驳回：${approval.reason ?? ''}`.trim()
    if (approval.decision === 'approve') return `${approval.approvalId ?? ''} 已回填。`.trim()
  }
  const declaration = typeof result?.declaration === 'string' ? result.declaration : ''
  return declaration
}

/** @type {{configured: boolean, throttle: OutboundThrottle|null, client: QQClient|null, lastGroupOpenid: string|null}} */
const state = { configured: false, throttle: null, client: null, lastGroupOpenid: null }

/**
 * 取通道状态（工具与探针用）。
 * @returns {{configured: boolean, throttle: OutboundThrottle|null}} 状态。
 */
export function getState() {
  return state
}
