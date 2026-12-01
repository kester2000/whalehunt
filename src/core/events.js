/**
 * 归一化入站事件（§6.1）。
 *
 * 两条平台事实在这里变成代码约束：
 * 1. 图片 URL 有时效（R9），所以**进事件之前必须已落盘**；没有 `localPath` 的图片直接拒绝，
 *    不许"等推理到一半再去取"。
 * 2. 平台会重投事件（R2），所以每条事件都有去重键，且窗口至少覆盖一次完整任务（默认 24h）。
 * @module @whalehunt/whalehunt/core/events
 */
import { CODES, invariant } from './errors.js'

/** 附件只支持图片（当前需求）；文件类以后再加 kind。 */
export const ATTACHMENT_KINDS = Object.freeze(['image'])

/** 去重窗口默认 24 小时。 */
export const DEFAULT_DEDUPE_TTL_MS = 24 * 60 * 60 * 1000

/**
 * 校验并归一化一条入站事件。
 * @param {{
 *   eventId: string,
 *   msgId: string,
 *   groupOpenid: string,
 *   senderOpenid: string,
 *   text?: string,
 *   attachments?: Array<{kind: string, localPath: string, sha256: string, mime?: string}>,
 *   quotedMsgId?: string|null,
 *   guess?: {puzzleId: string|null, confidence: number, basis: string, basisText?: string},
 *   receivedAt?: string,
 * }} input 平台事件。
 * @returns {Record<string, any>} InboundEvent。
 * @throws {import('./errors.js').WhaleError} 关键字段缺失或图片未落盘时抛 `INVALID_BRIEF`。
 */
export function normalizeInbound(input) {
  const eventId = requireId(input.eventId, 'eventId')
  const msgId = requireId(input.msgId, 'msgId')
  const groupOpenid = requireId(input.groupOpenid, 'groupOpenid')
  const senderOpenid = requireId(input.senderOpenid, 'senderOpenid')
  const attachments = (input.attachments ?? []).map((item, index) => {
    invariant(
      ATTACHMENT_KINDS.includes(item?.kind),
      CODES.INVALID_BRIEF,
      `attachments[${index}].kind 只能是 ${ATTACHMENT_KINDS.join(' / ')}。`,
    )
    invariant(
      typeof item.localPath === 'string' && item.localPath !== '',
      CODES.INVALID_BRIEF,
      `attachments[${index}] 还没有落盘：平台图片 URL 有时效，收到就必须先下载成本地文件。`,
    )
    invariant(
      typeof item.sha256 === 'string' && /^[0-9a-f]{64}$/.test(item.sha256),
      CODES.INVALID_BRIEF,
      `attachments[${index}] 必须带 sha256（同一张图被重复发送时要能认出来）。`,
    )
    return { kind: item.kind, localPath: item.localPath, sha256: item.sha256, mime: item.mime ?? 'image/png' }
  })
  const text = typeof input.text === 'string' ? input.text : ''
  invariant(
    text.trim() !== '' || attachments.length > 0,
    CODES.INVALID_BRIEF,
    '既没有文字也没有附件的事件不用进会话。',
  )
  return {
    eventId,
    msgId,
    groupOpenid,
    senderOpenid,
    text,
    attachments,
    quotedMsgId: input.quotedMsgId ?? null,
    guess: normalizeGuess(input.guess),
    receivedAt: input.receivedAt ?? new Date().toISOString(),
  }
}

/**
 * 校验一个 id 字段非空。
 * @param {unknown} value 字段值。
 * @param {string} name 字段名，用于报错。
 * @returns {string} 该字段。
 */
function requireId(value, name) {
  invariant(typeof value === 'string' && value !== '', CODES.INVALID_BRIEF, `事件缺少 ${name}。`)
  return value
}

/**
 * 归一化路由猜测；没有猜测时给出"未定"的显式值，而不是留空。
 * @param {{puzzleId?: string|null, confidence?: number, basis?: string, basisText?: string}|undefined} guess 猜测。
 * @returns {{puzzleId: string|null, confidence: number, basis: string, basisText: string}} 归一化后的猜测。
 */
function normalizeGuess(guess) {
  if (guess === undefined) {
    return { puzzleId: null, confidence: 0, basis: 'none', basisText: '未做路由判断' }
  }
  return {
    puzzleId: guess.puzzleId ?? null,
    confidence: typeof guess.confidence === 'number' ? guess.confidence : 0,
    basis: typeof guess.basis === 'string' ? guess.basis : 'none',
    basisText: typeof guess.basisText === 'string' ? guess.basisText : '',
  }
}

/**
 * 事件去重键：优先 `eventId`，退回 `msgId`。
 * @param {{eventId?: string, msgId?: string}} event 事件。
 * @returns {string} 去重键。
 */
export function dedupeKey(event) {
  if (typeof event.eventId === 'string' && event.eventId !== '') return `e:${event.eventId}`
  if (typeof event.msgId === 'string' && event.msgId !== '') return `m:${event.msgId}`
  throw new TypeError('事件既没有 eventId 也没有 msgId，无法去重')
}

/**
 * 判断事件是否已处理过。
 * @param {Record<string, string>} seen 去重表：键 → 首次处理时间（ISO）。
 * @param {{eventId?: string, msgId?: string}} event 事件。
 * @param {{now?: number, ttlMs?: number}} [options] 当前时间与窗口长度。
 * @returns {{seen: boolean, key: string, ageMs: number|null}} 判定结果。
 */
export function isDuplicate(seen, event, options = {}) {
  const key = dedupeKey(event)
  const at = seen[key]
  if (at === undefined) return { seen: false, key, ageMs: null }
  const now = options.now ?? Date.now()
  const ttlMs = options.ttlMs ?? DEFAULT_DEDUPE_TTL_MS
  const ageMs = now - Date.parse(at)
  if (!Number.isFinite(ageMs) || ageMs > ttlMs) return { seen: false, key, ageMs }
  return { seen: true, key, ageMs }
}

/**
 * 记下一条事件已处理。
 * @param {Record<string, string>} seen 去重表。
 * @param {{eventId?: string, msgId?: string}} event 事件。
 * @param {{at?: string}} [options] 处理时间。
 * @returns {Record<string, string>} 新的去重表。
 */
export function markSeen(seen, event, options = {}) {
  return { ...seen, [dedupeKey(event)]: options.at ?? new Date().toISOString() }
}

/**
 * 清掉过期条目，避免去重表无限长。
 * @param {Record<string, string>} seen 去重表。
 * @param {{now?: number, ttlMs?: number}} [options] 当前时间与窗口长度。
 * @returns {Record<string, string>} 清过的新表。
 */
export function pruneSeen(seen, options = {}) {
  const now = options.now ?? Date.now()
  const ttlMs = options.ttlMs ?? DEFAULT_DEDUPE_TTL_MS
  /** @type {Record<string, string>} */
  const next = {}
  for (const [key, at] of Object.entries(seen)) {
    const ageMs = now - Date.parse(at)
    if (!Number.isFinite(ageMs) || ageMs <= ttlMs) next[key] = at
  }
  return next
}
