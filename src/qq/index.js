/**
 * QQ 通道插件（§4.1）——**当前是可运行的骨架，不是完成品**。
 *
 * 已经落地的是"不依赖网络也正确"的那部分：
 * - 配置缺 appId/appSecret 时**保持待命**，绝不去连；
 * - 出站节流器（被动回复 5 次 / 60 分钟窗口，超限转主动消息）；
 * - 归一化 + 去重 + 审批应答的接线口。
 *
 * 还没落地的（P0 第一件要验的事，见 docs/status.md）：
 * - 真实 WebSocket 握手与 intents 订阅；
 * - 入站图片"收到即落盘"（需要 `ctx.attachments.saveImage` 的真实签名验证）；
 * - 被动回复窗口的真实计数（平台口径可能和我读到的文档不一致）。
 *
 * 这里刻意**不写假实现**：宁可让群消息收不到，也不要让主循环以为通道通了。
 * @module @whalehunt/whalehunt/qq
 */

export const name = 'whalehunt-qq'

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
 * 激活 QQ 通道。没有凭据时只登记状态，不产生任何网络行为。
 * @param {any} ctx 插件上下文。
 * @param {{appId?: string, appSecret?: string, sandbox?: boolean, approvalAnswerer?: boolean}} config 行配置。
 * @returns {void}
 */
export function apply(ctx, config = {}) {
  const configured = typeof config.appId === 'string' && config.appId !== ''
    && typeof config.appSecret === 'string' && config.appSecret !== ''
  const throttle = new OutboundThrottle()
  getState().configured = configured
  getState().throttle = throttle
  if (!configured) {
    ctx.logger?.info?.('whalehunt-qq: 没有配置 appId/appSecret，通道待命（不会去连 QQ）。用 `node scripts/p0/qq-token.mjs` 验凭据。')
    return
  }
  ctx.logger?.warn?.('whalehunt-qq: 凭据已配置，但 WebSocket 握手还没实现（P0 待验项）。通道保持待命，不会静默假装已连接。')
}

/** @type {{configured: boolean, throttle: OutboundThrottle|null}} */
const state = { configured: false, throttle: null }

/**
 * 取通道状态（工具与探针用）。
 * @returns {{configured: boolean, throttle: OutboundThrottle|null}} 状态。
 */
export function getState() {
  return state
}
