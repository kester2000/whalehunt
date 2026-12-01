/**
 * 结论来源校验（D23、R15、§7.5）。
 *
 * 这是"主循环不许自己想题"唯一的可校验落点：写结论的工具必须带 `subagentId`，
 * 且这个 id 必须指向一个**真的产出过 `answer_candidate` 的推理子会话**。
 * 人直接给结论时用 `human:<openid>`。校验不过就拒绝写入——不是一个提示词约束，是一次会失败的写入。
 * @module @whalehunt/whalehunt/core/conclusion
 */
import { CODES, invariant, WhaleError } from './errors.js'

/** 人给结论时的来源前缀。 */
export const HUMAN_SOURCE_PREFIX = 'human:'

/** 子会话必须产出过的产出类型。 */
export const REQUIRED_PRODUCE = 'answer_candidate'

/**
 * 校验一条结论的来源。
 * @param {{
 *   subagentId?: string|null,
 *   sources?: Array<{id: string, alive?: boolean, produced?: string[], puzzleId?: string|null}>,
 *   puzzleId?: string|null,
 * }} input `sources` 是本进程登记过的推理子会话。
 * @returns {{subagentId: string, kind: 'human'|'subagent', puzzleId: string|null}} 校验通过的来源。
 * @throws {WhaleError} 缺 id、id 不存在、id 没产出过答案、或跨题复用时抛对应错误。
 */
export function assertConclusionSource(input) {
  const subagentId = typeof input.subagentId === 'string' ? input.subagentId.trim() : ''
  invariant(
    subagentId !== '',
    CODES.NO_CONCLUSION_SOURCE,
    '这条没有推理来源：写结论必须带 subagentId（人或另一个会话给的结论用 human:<openid>）。',
  )
  if (subagentId.startsWith(HUMAN_SOURCE_PREFIX)) {
    const openid = subagentId.slice(HUMAN_SOURCE_PREFIX.length).trim()
    invariant(openid !== '', CODES.NO_CONCLUSION_SOURCE, '人给的结论要写成 human:<openid>，openid 不能空。')
    return { subagentId, kind: 'human', puzzleId: input.puzzleId ?? null }
  }
  const sources = Array.isArray(input.sources) ? input.sources : []
  const source = sources.find(item => item.id === subagentId)
  invariant(
    source !== undefined,
    CODES.UNKNOWN_CONCLUSION_SOURCE,
    `来源 ${subagentId} 不是本进程登记过的推理子会话（是不是拼错了，或者这个会话已经重开？）。`,
  )
  invariant(
    source.alive !== false,
    CODES.UNKNOWN_CONCLUSION_SOURCE,
    `来源 ${subagentId} 已经不在了，它的结论不能再当作依据；请重新派单。`,
  )
  invariant(
    Array.isArray(source.produced) && source.produced.includes(REQUIRED_PRODUCE),
    CODES.NO_CONCLUSION_SOURCE,
    `来源 ${subagentId} 没有产出过 answer_candidate，不能拿它当结论依据。`,
  )
  if (input.puzzleId != null && source.puzzleId != null) {
    invariant(
      source.puzzleId === input.puzzleId,
      CODES.UNKNOWN_CONCLUSION_SOURCE,
      `来源 ${subagentId} 属于 ${source.puzzleId}，不能给 ${input.puzzleId} 下结论（跨题复用会串味）。`,
    )
  }
  return { subagentId, kind: 'subagent', puzzleId: source.puzzleId ?? null }
}

/**
 * 登记一个推理子会话，供后续结论校验使用。
 * @param {{id: string, puzzleId: string, createdAt?: string}} input 子会话信息。
 * @returns {{id: string, puzzleId: string, produced: string[], alive: boolean, createdAt: string}} 登记项。
 */
export function registerSource(input) {
  invariant(typeof input.id === 'string' && input.id !== '', CODES.NO_CONCLUSION_SOURCE, '登记子会话必须有 id。')
  invariant(typeof input.puzzleId === 'string' && input.puzzleId !== '', CODES.NO_CONCLUSION_SOURCE, '登记子会话必须挂一道题。')
  return {
    id: input.id,
    puzzleId: input.puzzleId,
    produced: [],
    alive: true,
    createdAt: input.createdAt ?? new Date().toISOString(),
  }
}

/**
 * 给登记项补一条产出记录（`answer_candidate` 是结论的前置条件）。
 * @param {{produced: string[]}} source 登记项。
 * @param {string} kind 产出类型。
 * @returns {{produced: string[]}} 新的产出列表（去重）。
 */
export function noteProduction(source, kind) {
  return { produced: [...new Set([...source.produced, kind])] }
}

/**
 * 生成给人看的"这条结论凭什么"摘要（R13：无依据的结论要标出来）。
 * @param {{subagentId: string, answer: string, confidence: number, basis: string, evidence?: string[]}} input 结论。
 * @returns {string} 一行摘要。
 */
export function describeConclusion(input) {
  const confidence = Number.isFinite(input.confidence) ? input.confidence.toFixed(2) : '未知'
  const evidence = Array.isArray(input.evidence) && input.evidence.length > 0 ? input.evidence.join('；') : '无依据'
  return `结论「${input.answer}」置信度 ${confidence}，来源 ${input.subagentId}，依据：${evidence}`
}

/**
 * 判定置信度是否低到必须派单复核（§7.3 规则 5）。
 * @param {number} confidence 置信度，0~1。
 * @param {number} [threshold=0.7] 阈值。
 * @returns {boolean} 低于阈值时为 true。
 */
export function needsStrongerReview(confidence, threshold = 0.7) {
  return !(typeof confidence === 'number' && confidence >= threshold)
}

/**
 * 兜底把"没来源"的错误包装成模型能读懂的一句话（工具层直接用这个 message）。
 * @param {unknown} error 捕获到的错误。
 * @returns {string} 面向模型的说明。
 */
export function explainSourceError(error) {
  if (error instanceof WhaleError) return error.message
  return '这条没有推理来源：请先派单给推理子会话，拿到 answer_candidate 再写结论。'
}
