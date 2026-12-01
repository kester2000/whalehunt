/**
 * QQ 网关客户端：令牌 → 网关 → Identify/Resume → 心跳 → 事件回调（§4.1）。
 *
 * 三件事刻意做成可注入的：`fetchImpl`、`wsFactory`、`now`。
 * 这样没有 appId/appSecret 也能把状态机跑完（测试里用假 socket 驱动 hello/ready/dispatch）。
 * @module @whalehunt/whalehunt/qq/client
 */
import {
  OP,
  buildGroupMessageBody,
  buildHeartbeat,
  buildIdentify,
  buildResume,
  parseAccessToken,
  parseGateway,
} from './protocol.js'

/** 默认 API 根。 */
export const DEFAULT_API_BASE = 'https://api.sgroup.qq.com'
/** 令牌接口。 */
export const DEFAULT_TOKEN_URL = 'https://bots.qq.com/app/getAppAccessToken'

/**
 * 把 fetch 的「fetch failed」展开成有信息量的那句话。
 *
 * undici 只把底层错误塞在 `cause` 里，直接抛 "fetch failed" 等于没说——
 * 上一次真踩到的就是 ECONNRESET（安全软件/防火墙把 bots.qq.com 的 TLS 掐了）。
 * @param {unknown} error 原始错误。
 * @param {string} what 在做什么。
 * @returns {Error} 带原因的错误。
 */
function describeFetchError(error, what) {
  const cause = /** @type {any} */ (error)?.cause
  const code = cause?.code ?? cause?.errno ?? ''
  const detail = code === '' ? (cause?.message ?? '') : `${code}${cause?.message === undefined ? '' : ` ${cause.message}`}`
  const hint = code === 'ECONNRESET' || code === 'ETIMEDOUT' || code === 'ENOTFOUND'
    ? '（网络层问题：检查本机安全软件/防火墙是否拦了这个域名，或换网络）'
    : ''
  return new Error(`${what}失败：${detail === '' ? '未知原因' : detail}${hint}`, { cause: error })
}

/**
 * 机器人网关客户端。
 */
export class QQClient {
  /**
   * @param {{
   *   appId: string,
   *   appSecret: string,
   *   fetchImpl?: typeof fetch,
   *   wsFactory?: (url: string) => any,
   *   now?: () => number,
   *   logger?: {info?: Function, warn?: Function},
   *   apiBase?: string,
   *   tokenUrl?: string,
   *   intents?: number,
   *   reconnectDelayMs?: number,
   *   onDispatch?: (payload: Record<string, any>) => void|Promise<void>,
   * }} input 依赖。
   */
  constructor(input) {
    this.appId = input.appId
    this.appSecret = input.appSecret
    this.fetch = input.fetchImpl ?? globalThis.fetch
    this.wsFactory = input.wsFactory ?? (url => new WebSocket(url))
    this.now = input.now ?? (() => Date.now())
    this.logger = input.logger ?? {}
    this.apiBase = input.apiBase ?? DEFAULT_API_BASE
    this.tokenUrl = input.tokenUrl ?? DEFAULT_TOKEN_URL
    this.intents = input.intents
    this.reconnectDelayMs = input.reconnectDelayMs ?? 3000
    this.onDispatch = input.onDispatch ?? (() => {})
    /** @type {{token: string, expiresAt: number}|null} */
    this.token = null
    /** @type {{id: string, seq: number|null}|null} */
    this.session = null
    this.socket = null
    this.heartbeatTimer = null
    this.reconnectTimer = null
    this.closed = false
    /** 便于测试断言的状态。 */
    this.state = 'idle'
    this.sent = []
    this.errors = []
  }

  /**
   * 取（或复用）access_token。
   * @returns {Promise<string>} 令牌。
   */
  async ensureToken() {
    if (this.token !== null && this.token.expiresAt > this.now()) return this.token.token
    const response = await this.fetch(this.tokenUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ appId: this.appId, clientSecret: this.appSecret }),
    }).catch(error => {
      throw describeFetchError(error, '连 bots.qq.com 换 access_token ')
    })
    if (!response.ok) throw new Error(`换取 access_token 失败：HTTP ${response.status}`)
    const parsed = parseAccessToken(await response.json(), { now: this.now() })
    this.token = parsed
    return parsed.token
  }

  /**
   * 拿网关地址。
   * @param {string} token 令牌。
   * @returns {Promise<string>} WSS 地址。
   */
  async gatewayUrl(token) {
    const response = await this.fetch(`${this.apiBase}/gateway`, {
      headers: { authorization: `QQBot ${token}` },
    }).catch(error => {
      throw describeFetchError(error, '取网关地址 ')
    })
    if (!response.ok) throw new Error(`取网关地址失败：HTTP ${response.status}`)
    return parseGateway(await response.json()).url
  }

  /**
   * 起连接（幂等：已连上时不做任何事）。
   * @returns {Promise<void>} 连接发起完成（不等待 READY）。
   */
  async start() {
    if (this.state !== 'idle') return
    this.closed = false
    await this.connect({ resume: false })
  }

  /**
   * 建一次 WebSocket 连接。
   * @param {{resume: boolean}} options 是否尝试 resume。
   * @returns {Promise<void>} 完成。
   */
  async connect(options) {
    const token = await this.ensureToken()
    const url = await this.gatewayUrl(token)
    this.state = 'connecting'
    const socket = this.wsFactory(url)
    this.socket = socket
    const send = payload => {
      const text = JSON.stringify(payload)
      this.sent.push(payload)
      socket.send(text)
    }
    this.send = send
    this.bind(socket, { resume: options.resume === true, token })
  }

  /**
   * 绑定 socket 事件。
   * @param {any} socket 套接字。
   * @param {{resume: boolean, token: string}} context 连接上下文。
   * @returns {void}
   */
  bind(socket, context) {
    const onOpen = () => {
      this.state = 'open'
    }
    const onMessage = event => {
      const raw = typeof event === 'string' ? event : event?.data
      this.handlePayload(raw, context)
    }
    const onClose = () => {
      this.clearHeartbeat()
      if (this.closed) return
      this.state = 'closed'
      this.logger.warn?.('qq: 连接断开，准备重连')
      this.scheduleReconnect()
    }
    const onError = error => {
      this.errors.push(error instanceof Error ? error : new Error(String(error?.message ?? error)))
    }
    if (typeof socket.addEventListener === 'function') {
      socket.addEventListener('open', onOpen)
      socket.addEventListener('message', onMessage)
      socket.addEventListener('close', onClose)
      socket.addEventListener('error', onError)
    } else {
      socket.onopen = onOpen
      socket.onmessage = onMessage
      socket.onclose = onClose
      socket.onerror = onError
    }
  }

  /**
   * 处理一条下行 payload。
   * @param {string|Record<string, any>} raw 原始消息。
   * @param {{resume: boolean, token: string}} context 连接上下文。
   * @returns {void}
   */
  handlePayload(raw, context) {
    let payload
    try {
      payload = typeof raw === 'string' ? JSON.parse(raw) : raw
    } catch (error) {
      this.errors.push(new Error(`下行 payload 不是 JSON：${String(error?.message ?? error)}`))
      return
    }
    if (typeof payload?.s === 'number') this.lastSeq = payload.s
    switch (payload?.op) {
      case OP.HELLO: {
        const interval = Number(payload?.d?.heartbeat_interval) || 45000
        if (context.resume && this.session !== null) {
          this.send(buildResume({ accessToken: context.token, sessionId: this.session.id, seq: this.session.seq }))
        } else {
          this.send(buildIdentify({ accessToken: context.token, intents: this.intents }))
        }
        this.startHeartbeat(interval)
        return
      }
      case OP.HEARTBEAT_ACK:
        return
      case OP.RECONNECT:
        this.logger.info?.('qq: 服务端要求重连')
        this.reconnect()
        return
      case OP.INVALID_SESSION:
        // 会话失效：清掉 session，下次走全新 Identify
        this.session = null
        this.scheduleReconnect()
        return
      case OP.DISPATCH: {
        this.state = 'ready'
        // READY/RESUMED 是连接生命周期，不是业务事件——别丢给上层当消息处理。
        if (payload.t === 'READY') {
          this.session = { id: String(payload.d?.session_id ?? ''), seq: this.lastSeq ?? null }
          this.logger.info?.(`qq: 已就绪（session ${this.session.id || '未知'}）`)
          return
        }
        if (payload.t === 'RESUMED') return
        Promise.resolve(this.onDispatch(payload)).catch(error => {
          this.errors.push(error instanceof Error ? error : new Error(String(error)))
        })
        return
      }
      default:
        return
    }
  }

  /**
   * 起心跳定时器。
   * @param {number} intervalMs 周期。
   * @returns {void}
   */
  startHeartbeat(intervalMs) {
    this.clearHeartbeat()
    this.heartbeatTimer = setInterval(() => {
      try {
        this.send?.(buildHeartbeat(this.lastSeq ?? null))
      } catch (error) {
        this.errors.push(error instanceof Error ? error : new Error(String(error)))
      }
    }, intervalMs)
    // Node 里不让心跳把进程钉住
    this.heartbeatTimer?.unref?.()
  }

  /** 停心跳。 */
  clearHeartbeat() {
    if (this.heartbeatTimer !== null) {
      clearInterval(this.heartbeatTimer)
      this.heartbeatTimer = null
    }
  }

  /** 立即重连（服务端要求时）。 */
  reconnect() {
    this.clearHeartbeat()
    this.state = 'idle'
    try {
      this.socket?.close()
    } catch {
      // 关不上也不影响重连
    }
    Promise.resolve(this.connect({ resume: this.session !== null })).catch(error => {
      this.errors.push(error instanceof Error ? error : new Error(String(error)))
      this.scheduleReconnect()
    })
  }

  /** 延迟重连。 */
  scheduleReconnect() {
    if (this.closed || this.reconnectTimer !== null) return
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      this.reconnect()
    }, this.reconnectDelayMs)
    this.reconnectTimer?.unref?.()
  }

  /**
   * 发一条群消息（被动回复：带 msg_id + msg_seq）。
   * @param {{groupOpenid: string, content: string, msgId?: string|null, msgSeq?: number}} input 参数。
   * @returns {Promise<Record<string, any>>} 平台响应。
   */
  async sendGroupMessage(input) {
    const token = await this.ensureToken()
    const body = buildGroupMessageBody(input)
    const response = await this.fetch(`${this.apiBase}/v2/groups/${input.groupOpenid}/messages`, {
      method: 'POST',
      headers: {
        authorization: `QQBot ${token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
    })
    const payload = await response.json().catch(() => ({}))
    if (!response.ok) {
      const code = payload?.code ?? payload?.err_code ?? response.status
      throw new Error(`发群消息失败：${code} ${payload?.message ?? ''}`.trim())
    }
    return payload
  }

  /** 停止客户端（关 socket、清定时器）。 */
  stop() {
    this.closed = true
    this.clearHeartbeat()
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
    try {
      this.socket?.close()
    } catch {
      // 忽略
    }
    this.socket = null
    this.state = 'idle'
  }
}
