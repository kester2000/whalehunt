/**
 * QQ 机器人 API v2 的协议纯函数（§4.1）。
 *
 * 这一层只做「JSON ↔ 对象」，不碰网络、不碰时钟、不碰 socket——所以没有凭据也能全量测。
 * 依据：官方文档 v2（2026-12 抓取）
 * - 网关：GET /gateway → { url }，连上先收 op 10 Hello（heartbeat_interval）
 * - 鉴权：op 2 Identify，`token: "QQBot {access_token}"`，intents 位掩码
 * - 心跳：op 1，d 是收到的最新 s（首帧 null）
 * - 恢复：op 6 Resume {token, session_id, seq}
 * - 群@事件：GROUP_AT_MESSAGE_CREATE（intents 1<<25）
 * - 发消息：POST /v2/groups/{group_openid}/messages，被动回复要 msg_id + msg_seq
 * @module @whalehunt/whalehunt/qq/protocol
 */

/** 事件 intents 位。只列我们会用到的。 */
export const INTENTS = Object.freeze({
  PUBLIC_GUILD_MESSAGES: 1 << 30,
  GROUP_AND_C2C_EVENT: 1 << 25,
})

/** 群里 @ 机器人所需的最小 intents。 */
export const GROUP_INTENTS = INTENTS.GROUP_AND_C2C_EVENT

/** opcode 含义（官方表）。 */
export const OP = Object.freeze({
  DISPATCH: 0,
  HEARTBEAT: 1,
  IDENTIFY: 2,
  RESUME: 6,
  RECONNECT: 7,
  INVALID_SESSION: 9,
  HELLO: 10,
  HEARTBEAT_ACK: 11,
})

/** 鉴权 token 的前缀：v2 是 `QQBot {access_token}`。 */
export const TOKEN_PREFIX = 'QQBot'

/** 群消息事件名。 */
export const GROUP_AT_MESSAGE_CREATE = 'GROUP_AT_MESSAGE_CREATE'
/**
 * 群消息事件（另一条链路）：机器人开了「接收所有消息」时，群里**所有**消息都走这个事件，
 * 而不是 GROUP_AT_MESSAGE_CREATE。2026-12-01 实测：@ 机器人后收到的是这个，
 * `d.mentions[].is_you === true` 表示这条 @ 了机器人。
 */
export const GROUP_MESSAGE_CREATE = 'GROUP_MESSAGE_CREATE'

/**
 * 拼鉴权字符串。
 * @param {string} accessToken 访问令牌。
 * @param {string} [prefix] 前缀，默认 `QQBot`。
 * @returns {string} `QQBot xxxx`。
 */
export function authToken(accessToken, prefix = TOKEN_PREFIX) {
  return `${prefix} ${accessToken}`
}

/**
 * op 2 Identify 的 payload。
 * @param {{accessToken: string, intents?: number, shard?: [number, number], prefix?: string}} input 参数。
 * @returns {Record<string, any>} payload。
 */
export function buildIdentify(input) {
  return {
    op: OP.IDENTIFY,
    d: {
      token: authToken(input.accessToken, input.prefix),
      intents: input.intents ?? GROUP_INTENTS,
      shard: input.shard ?? [0, 1],
      properties: { $os: 'windows', $browser: 'whalehunt', $device: 'whalehunt' },
    },
  }
}

/**
 * op 1 心跳的 payload。首帧 `d` 必须是 null，不是 0。
 * @param {number|null} seq 最新序号。
 * @returns {Record<string, any>} payload。
 */
export function buildHeartbeat(seq) {
  return { op: OP.HEARTBEAT, d: seq === undefined ? null : seq }
}

/**
 * op 6 Resume 的 payload。
 * @param {{accessToken: string, sessionId: string, seq: number|null, prefix?: string}} input 参数。
 * @returns {Record<string, any>} payload。
 */
export function buildResume(input) {
  return {
    op: OP.RESUME,
    d: {
      token: authToken(input.accessToken, input.prefix),
      session_id: input.sessionId,
      seq: input.seq ?? null,
    },
  }
}

/**
 * 解析 /gateway 的返回。
 * @param {Record<string, any>} payload 响应。
 * @returns {{url: string, shards: number|null}} 网关地址与建议分片数。
 * @throws {Error} 没有 url 时抛错（宁可不连，也不要连一个空地址）。
 */
export function parseGateway(payload) {
  const url = payload?.url
  if (typeof url !== 'string' || url === '') throw new Error('/gateway 没有返回 url')
  return { url, shards: typeof payload.shards === 'number' ? payload.shards : null }
}

/**
 * 解析 access_token 响应，算出到期时间。
 * @param {{access_token?: string, expires_in?: number|string}} payload 响应。
 * @param {{now?: number}} [options] 当前时间。
 * @returns {{token: string, expiresAt: number}} 令牌与到期毫秒。
 * @throws {Error} 缺 token 时抛错。
 */
export function parseAccessToken(payload, options = {}) {
  const token = payload?.access_token
  if (typeof token !== 'string' || token === '') throw new Error('access_token 响应里没有 access_token')
  const seconds = Number(payload.expires_in)
  const now = options.now ?? Date.now()
  // 提前 60 秒判过期，避免"刚拿到就过期"的边界
  const ttl = Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : 7200 * 1000
  return { token, expiresAt: now + Math.max(ttl - 60_000, 30_000) }
}

/**
 * 拼群消息请求体（被动回复）。
 * @param {{content: string, msgId?: string|null, msgSeq?: number}} input 内容与被动回复锚点。
 * @returns {Record<string, any>} 请求体。
 * @throws {Error} 内容为空或超长时抛错。
 */
export function buildGroupMessageBody(input) {
  const content = String(input.content ?? '').trim()
  if (content === '') throw new Error('不能发空消息')
  // 平台限制约 5000 字符；留余量，超了直接拒绝而不是被服务端模糊报错
  if (content.length > 4500) throw new Error(`消息太长（${content.length} 字），平台上限约 5000`)
  const body = { msg_type: 0, content }
  if (typeof input.msgId === 'string' && input.msgId !== '') {
    body.msg_id = input.msgId
    body.msg_seq = Number.isInteger(input.msgSeq) && input.msgSeq > 0 ? input.msgSeq : 1
  }
  return body
}

/**
 * 判断一个附件是不是图片。
 * @param {{content_type?: string}} attachment 附件。
 * @returns {boolean} 是否图片。
 */
export function isImageAttachment(attachment) {
  return typeof attachment?.content_type === 'string' && attachment.content_type.startsWith('image/')
}

/**
 * 去掉群消息里的 @ 标记（`<@8F2A…>` / `<@!8F2A…>` 两种写法都见过）。
 * @param {string} text 原始文本。
 * @returns {string} 去掉 @ 标记的文本。
 */
export function stripMentions(text) {
  return String(text ?? '')
    .replace(/<@!?[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * 把群消息 payload 折成入站事件原料（还没落盘图片）。
 *
 * 两种事件都接：
 * - `GROUP_AT_MESSAGE_CREATE`：官方文档里的「@ 机器人」事件，只推 @ 消息；
 * - `GROUP_MESSAGE_CREATE`：机器人开了「接收所有消息」后收到的**全部**群消息
 *   （2026-12-01 实测：@ 机器人后平台走的是这个）。这种只处理 `mentions[].is_you`
 *   的，否则会对群里每句话都接话。
 *
 * 注意：图片只给出 URL 与元数据，**落盘与 sha256 由调用方做**——
 * 协议层不碰文件系统，这样它可以被单测直接喂。
 * @param {{id?: string, t?: string, d?: Record<string, any>}} payload 网关下行 payload。
 * @returns {{
 *   eventId: string,
 *   msgId: string,
 *   groupOpenid: string,
 *   senderOpenid: string,
 *   senderName: string,
 *   text: string,
 *   images: Array<{url: string, filename: string, contentType: string, width: number|null, height: number|null, size: number|null}>,
 *   receivedAt: string,
 * }|null} 原料；不是「群里 @ 了机器人」的消息时返回 null。
 */
export function parseGroupAtMessage(payload) {
  const type = payload?.t
  if (type !== GROUP_AT_MESSAGE_CREATE && type !== GROUP_MESSAGE_CREATE) return null
  const d = payload.d ?? {}
  if (type === GROUP_MESSAGE_CREATE) {
    const mentions = Array.isArray(d.mentions) ? d.mentions : []
    if (!mentions.some(item => item?.is_you === true)) return null
  }
  const images = (Array.isArray(d.attachments) ? d.attachments : [])
    .filter(isImageAttachment)
    .map(item => ({
      url: String(item.url ?? ''),
      filename: String(item.filename ?? 'image'),
      contentType: String(item.content_type ?? 'image/png'),
      width: typeof item.width === 'number' ? item.width : null,
      height: typeof item.height === 'number' ? item.height : null,
      size: typeof item.size === 'number' ? item.size : null,
    }))
    .filter(item => item.url !== '')
  return {
    eventId: String(payload.id ?? ''),
    msgId: String(d.id ?? ''),
    groupOpenid: String(d.group_openid ?? ''),
    senderOpenid: String(d.author?.member_openid ?? d.author?.id ?? ''),
    senderName: String(d.author?.username ?? ''),
    // 文档说 GROUP_AT_MESSAGE_CREATE 的 content 已去掉 @ 前缀，但 GROUP_MESSAGE_CREATE
    // 实测仍带 `<@…>`（2026-12-01），所以统一再剥一遍。
    text: stripMentions(d.content),
    images,
    receivedAt: new Date().toISOString(),
  }
}

/**
 * 从 message_scene.ext 里取引用消息索引（`ref_msg_idx`），没有就 null。
 * @param {Record<string, any>} d 事件体。
 * @returns {string|null} 引用索引。
 */
export function quotedIndex(d) {
  const ext = Array.isArray(d?.message_scene?.ext) ? d.message_scene.ext : []
  for (const item of ext) {
    const text = String(item)
    if (text.startsWith('ref_msg_idx=')) return text.slice('ref_msg_idx='.length)
  }
  return null
}
