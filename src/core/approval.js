/**
 * 审批（D9、§6.5、U8 的默认词表）。
 *
 * 两条硬约束写在这里，而不是提示词里：
 * 1. **幂等**：同一条审批被解析两次，第二次必须什么也不做（R2 的审批级幂等）。
 * 2. **词表受限**：只有"整条消息就是一个审批词"才算数；"过"出现在一句闲聊里不算，
 *    这是 R3 误批的第一道闸。
 * @module @whalehunt/whalehunt/core/approval
 */
import { CODES, invariant, WhaleError } from './errors.js'

/** 同意词表。故意收窄：宁可多问一次，不要错批一次。 */
export const APPROVE_WORDS = Object.freeze(['过', '通过', '可以', '行', '好', '同意', 'ok', 'okay', 'pass', 'approve'])

/** 驳回词表；其后跟着的文字就是理由。 */
export const REJECT_WORDS = Object.freeze(['驳回', '退回', '不行', '不对', '不同意', 'reject', 'rejected', '再想想', '重来'])

/** 语气词与标点：`过了`、`过！`、`过吧` 都算"过"。 */
const TRAILING_NOISE_RE = /[\s。！!，,～~啊吧呢了呀哈]+$/u

/** 开头的 @ 提及与标点。 */
const LEADING_NOISE_RE = /^(?:[@＠]\S+\s*)+/u

/**
 * 把群消息正文归一成可判定的短语：去掉 @ 提及、首尾标点与语气词、压平空白。
 * @param {string} text 原始消息。
 * @returns {string} 归一化短语。
 */
function canon(text) {
  return text
    .replace(LEADING_NOISE_RE, '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(TRAILING_NOISE_RE, '')
    .toLowerCase()
}

/**
 * 解析一条群消息是不是审批答复。
 * @param {string} text 消息正文。
 * @returns {{decision: 'approve'|'reject'|null, reason: string, matched: string}} 结论；不是审批答复时 `decision: null`。
 */
export function parseDecision(text) {
  if (typeof text !== 'string') return { decision: null, reason: '', matched: '' }
  const body = canon(text)
  if (body === '') return { decision: null, reason: '', matched: '' }
  for (const word of APPROVE_WORDS) {
    if (body === word) return { decision: 'approve', reason: '', matched: word }
  }
  for (const word of REJECT_WORDS) {
    if (body === word) return { decision: 'reject', reason: '', matched: word }
    if (body.startsWith(word)) {
      const reason = text.slice(text.toLowerCase().indexOf(word) + word.length).replace(/^[\s,，:：、-]+/u, '').trim()
      return { decision: 'reject', reason, matched: word }
    }
  }
  return { decision: null, reason: '', matched: '' }
}

/**
 * 建一条待审记录（§6.5 的 `ApprovalRecord`）。
 * @param {{
 *   approvalId: string,
 *   puzzleId: string,
 *   draftVersion: number,
 *   summary: string,
 *   requestedBy?: string,
 *   requestedAt?: string,
 *   answer?: string|null,
 *   ledgerEntry?: boolean,
 * }} input 审批请求。
 * @returns {Record<string, any>} 记录。
 * @throws {WhaleError} 缺关键字段时抛 `INVALID_APPROVAL`。
 */
export function createApproval(input) {
  invariant(typeof input.approvalId === 'string' && input.approvalId !== '', CODES.INVALID_APPROVAL, '审批必须有 approvalId。')
  invariant(typeof input.puzzleId === 'string' && input.puzzleId !== '', CODES.INVALID_APPROVAL, '审批必须挂在某道题上。')
  invariant(typeof input.summary === 'string' && input.summary.trim() !== '', CODES.INVALID_APPROVAL, '审批必须有一句摘要，群里的人才判得动。')
  return {
    approvalId: input.approvalId,
    puzzleId: input.puzzleId,
    draftVersion: Number.isInteger(input.draftVersion) ? input.draftVersion : 0,
    summary: input.summary.trim(),
    // 'answer'（默认）= 回填结论；'skill' = 技巧草稿落盘。两条队列共用一套幂等与词表。
    kind: input.kind === 'skill' ? 'skill' : 'answer',
    skillId: input.skillId ?? null,
    answer: input.answer ?? null,
    ledgerEntry: input.ledgerEntry === true,
    requestedAt: input.requestedAt ?? new Date().toISOString(),
    requestedBy: input.requestedBy ?? 'executor',
    decidedAt: null,
    decidedBy: null,
    decision: null,
    reason: '',
    appliedVersion: null,
  }
}

/**
 * 落一次审批结论。**幂等**：已判定过的记录再判一次，原记录原样返回并置 `alreadyDecided`。
 * @param {Record<string, any>} record 待审记录。
 * @param {{decidedBy: string, text: string, at?: string, sourceMsgId?: string}} input 谁、说了什么、什么时候。
 * @returns {{record: Record<string, any>, changed: boolean, alreadyDecided: boolean}} 结果记录与是否真的改动了。
 * @throws {WhaleError} 消息里没有可识别的审批词、或缺少判定人时抛 `INVALID_APPROVAL`。
 */
export function decideApproval(record, input) {
  invariant(typeof input.decidedBy === 'string' && input.decidedBy !== '', CODES.INVALID_APPROVAL, '审批必须记下是谁批的。')
  if (record.decision !== null) {
    return { record, changed: false, alreadyDecided: true }
  }
  const parsed = parseDecision(input.text)
  invariant(
    parsed.decision !== null,
    CODES.INVALID_APPROVAL,
    `「${input.text}」不是审批答复：回「过」表示通过，回「驳回+理由」表示否决。`,
    { text: input.text },
  )
  if (parsed.decision === 'reject' && parsed.reason === '') {
    invariant(false, CODES.INVALID_APPROVAL, '驳回必须带理由，否则我下一轮还是不知道错在哪。')
  }
  return {
    record: {
      ...record,
      decision: parsed.decision,
      reason: parsed.reason,
      decidedBy: input.decidedBy,
      decidedAt: input.at ?? new Date().toISOString(),
      decidedOnMsgId: input.sourceMsgId ?? null,
    },
    changed: true,
    alreadyDecided: false,
  }
}

/**
 * 记下回填后的主区版本号，便于回滚（R3）。
 * @param {Record<string, any>} record 已通过的审批记录。
 * @param {string} appliedVersion 主区写入后的版本号/戳。
 * @returns {Record<string, any>} 新记录。
 */
export function markApplied(record, appliedVersion) {
  invariant(record.decision === 'approve', CODES.INVALID_APPROVAL, '只有通过了的审批才能记回填版本。')
  return { ...record, appliedVersion }
}

/**
 * 是否已经挂起太久（R11：审批永久挂起）。
 * @param {Record<string, any>} record 待审记录。
 * @param {{now?: number, timeoutMs?: number}} [options] 当前时间与超时阈值，默认 30 分钟。
 * @returns {{expired: boolean, waitedMs: number}} 是否超时与已等待时长。
 */
export function approvalExpiry(record, options = {}) {
  if (record.decision !== null) return { expired: false, waitedMs: 0 }
  const now = options.now ?? Date.now()
  const timeoutMs = options.timeoutMs ?? 30 * 60 * 1000
  const waitedMs = now - Date.parse(record.requestedAt)
  return { expired: Number.isFinite(waitedMs) && waitedMs >= timeoutMs, waitedMs: Number.isFinite(waitedMs) ? waitedMs : 0 }
}

/**
 * 群里展示用的审批摘要：**默认不贴答案全文**（R12 答案泄露），只贴长度与首字母。
 * @param {Record<string, any>} record 待审记录。
 * @param {{revealAnswer?: boolean}} [options] 是否允许贴答案全文（已提交的题才允许）。
 * @returns {string} 摘要文本。
 */
export function approvalMessage(record, options = {}) {
  const lines = [`【待审】${record.puzzleId} 草稿 v${record.draftVersion}`, record.summary]
  if (record.kind === 'skill') {
    lines[0] = `【待审·技巧】${record.puzzleId} ${record.skillId ?? ''}`.trim()
    lines.push('通过后会写进 skills/ 目录；驳回必须带理由。')
  }
  if (record.answer !== null && record.answer !== '') {
    const answer = options.revealAnswer === true ? record.answer : `${record.answer.slice(0, 1)}…（${[...record.answer].length} 字）`
    lines.push(`答案：${answer}`)
  }
  if (record.ledgerEntry) lines.push('通过后会同时回填主区并写入答案册。')
  lines.push('回「过」= 通过；回「驳回+理由」= 否决（必须带理由）。')
  return lines.join('\n')
}
