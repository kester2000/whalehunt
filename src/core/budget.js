/**
 * 派单预算与卡壳判定（§7.3、D18、R6、R15）。
 *
 * 两条设计意图：
 * 1. **派单不由快模型裁量**，命中枚举规则即派；边界模糊时归"派单"。
 * 2. **成本按"派单次数 × 带进去的材料量"算**，不按聊了多少轮算；超限先汇报，不静默继续。
 * @module @whalehunt/whalehunt/core/budget
 */
import { CODES, invariant } from './errors.js'
import { normalizePuzzleId } from './puzzle-id.js'

/** §7.3 的六条派单规则，命名与文档一一对应。 */
export const DISPATCH_RULES = Object.freeze([
  'new_puzzle',
  'new_clue',
  'human_idea',
  'stuck',
  'low_confidence',
  'human_forced',
])

/** 明确"不许派单"的活：只是抄字、排版、重述已确认事实、把结论搬进文档。 */
export const NON_REASONING_TASKS = Object.freeze(['transcribe', 'format', 'restate', 'write_doc'])

/** 默认预算与阈值（U6 的初值，改了要记在 docs/status.md）。 */
export const DEFAULT_POLICY = Object.freeze({
  stuckRounds: 8,
  confidenceThreshold: 0.7,
  maxDispatchesPerPuzzle: 12,
  maxTokensPerPuzzle: 400_000,
  subagentContextWarnRatio: 0.6,
})

/**
 * 新的一道题的预算状态。
 * @param {string} puzzleId 题号。
 * @returns {Record<string, any>} 预算状态。
 */
export function createBudgetState(puzzleId) {
  return {
    puzzleId: normalizePuzzleId(puzzleId),
    rounds: 0,
    roundsWithoutNewHypothesis: 0,
    dispatches: 0,
    tokens: 0,
    lastDispatchAt: null,
  }
}

/**
 * 判定这一轮该不该派单。命中任一规则即派；预算封顶时**不派但要汇报**。
 * @param {Record<string, any>} state 预算状态。
 * @param {{trigger?: string|null, confidence?: number|null, task?: string|null, policy?: Partial<typeof DEFAULT_POLICY>}} context
 *   `trigger` 取 {@link DISPATCH_RULES} 里的值；`task` 是这一轮要做的事的类型。
 * @returns {{dispatch: boolean, rule: string|null, reason: string, mustReport: boolean}} 判定结果。
 */
export function shouldDispatch(state, context = {}) {
  const policy = { ...DEFAULT_POLICY, ...(context.policy ?? {}) }
  if (context.task != null && NON_REASONING_TASKS.includes(context.task)) {
    return { dispatch: false, rule: null, reason: `这一轮是「${context.task}」，属于执行类，不许派单。`, mustReport: false }
  }
  if (state.dispatches >= policy.maxDispatchesPerPuzzle) {
    return {
      dispatch: false,
      rule: null,
      reason: `这道题已派单 ${state.dispatches} 次，到上限了。先汇报成本与进展，再决定要不要继续。`,
      mustReport: true,
    }
  }
  const trigger = context.trigger ?? null
  if (trigger === 'human_forced') {
    return { dispatch: true, rule: 'human_forced', reason: '人明说"用强的想一下"。', mustReport: false }
  }
  if (trigger === 'new_puzzle') {
    return { dispatch: true, rule: 'new_puzzle', reason: '新题的题面还没被分析过。', mustReport: false }
  }
  if (trigger === 'new_clue') {
    return { dispatch: true, rule: 'new_clue', reason: '出现了新线索 / 新图片，还没并入推理。', mustReport: false }
  }
  if (trigger === 'human_idea') {
    return { dispatch: true, rule: 'human_idea', reason: '人提出新思路或反驳，必须让它对撞一次。', mustReport: false }
  }
  if (state.roundsWithoutNewHypothesis >= policy.stuckRounds) {
    return {
      dispatch: true,
      rule: 'stuck',
      reason: `连续 ${state.roundsWithoutNewHypothesis} 轮没有新假设，按规则派单（也是该降级的信号）。`,
      mustReport: true,
    }
  }
  if (context.confidence != null && context.confidence < policy.confidenceThreshold) {
    return {
      dispatch: true,
      rule: 'low_confidence',
      reason: `有候选答案但置信度 ${context.confidence} 低于阈值 ${policy.confidenceThreshold}。`,
      mustReport: false,
    }
  }
  return { dispatch: false, rule: null, reason: '没有任何派单规则命中，这一轮不派单。', mustReport: false }
}

/**
 * 记一轮结束：轮次 +1，没有新假设就累加卡壳计数（D18）。
 * @param {Record<string, any>} state 预算状态。
 * @param {{newHypothesis: boolean}} input 这一轮有没有产出新假设。
 * @returns {Record<string, any>} 新状态。
 */
export function recordRound(state, input) {
  const rounds = state.rounds + 1
  const streak = input.newHypothesis ? 0 : state.roundsWithoutNewHypothesis + 1
  return { ...state, rounds, roundsWithoutNewHypothesis: streak }
}

/**
 * 记一次派单，累计成本。
 * @param {Record<string, any>} state 预算状态。
 * @param {{tokens?: number, at?: string}} input 本次派单的 token 用量。
 * @returns {Record<string, any>} 新状态。
 */
export function recordDispatch(state, input = {}) {
  return {
    ...state,
    dispatches: state.dispatches + 1,
    tokens: state.tokens + (input.tokens ?? 0),
    lastDispatchAt: input.at ?? new Date().toISOString(),
  }
}

/**
 * 是否该降级（卡壳）。降级动作由主循环选：降频、换方向、转人工。
 * @param {Record<string, any>} state 预算状态。
 * @param {{stuckRounds?: number}} [policy] 阈值覆盖。
 * @returns {{stuck: boolean, action: 'report'|'none', suggestion: string}} 判定与建议。
 */
export function stuckness(state, policy = {}) {
  const threshold = policy.stuckRounds ?? DEFAULT_POLICY.stuckRounds
  if (state.roundsWithoutNewHypothesis < threshold) return { stuck: false, action: 'none', suggestion: '' }
  return {
    stuck: true,
    action: 'report',
    suggestion: `连续 ${state.roundsWithoutNewHypothesis} 轮没有新假设：先汇报现状（试过什么、卡在哪），再换方向或转人工，不要继续硬猜。`,
  }
}

/**
 * 子会话上下文是否到了该重开的硬线（§7.3：超过 60% 必须重开，并写明上一会话已确认的结论）。
 * @param {{usedRatio?: number, maxRatio?: number}} input 当前占用比例与阈值。
 * @returns {{mustRestart: boolean, note: string}} 是否必须重开与要做的事。
 */
export function subagentContextPressure(input) {
  const ratio = input.usedRatio ?? 0
  const max = input.maxRatio ?? DEFAULT_POLICY.subagentContextWarnRatio
  if (ratio < max) return { mustRestart: false, note: '' }
  return {
    mustRestart: true,
    note: `子会话上下文已用到 ${(ratio * 100).toFixed(0)}%（硬线 ${(max * 100).toFixed(0)}%），必须重开；重开时把「上一会话已确认的结论」写进 priorAttempts，否则新会话会把死路重走一遍。`,
  }
}

/**
 * token 预算守卫：超过单题上限就停，并要求先汇报。
 * @param {Record<string, any>} state 预算状态。
 * @param {number} [maxTokens] 上限。
 * @returns {{exceeded: boolean, remaining: number, message: string}} 守卫结果。
 */
export function tokenGuard(state, maxTokens = DEFAULT_POLICY.maxTokensPerPuzzle) {
  const remaining = maxTokens - state.tokens
  if (remaining > 0) return { exceeded: false, remaining, message: '' }
  return {
    exceeded: true,
    remaining: 0,
    message: `这道题已花 ${state.tokens} tokens，超过单题上限 ${maxTokens}。先汇报，再决定是否继续。`,
  }
}

/**
 * 校验预算状态结构（落库前/读库后）。
 * @param {unknown} value 待校验对象。
 * @returns {asserts value is Record<string, any>} 校验通过。
 */
export function assertBudgetState(value) {
  const state = /** @type {any} */ (value)
  invariant(state !== null && typeof state === 'object', CODES.INVALID_BRIEF, '预算状态损坏：不是对象。')
  for (const key of ['rounds', 'roundsWithoutNewHypothesis', 'dispatches', 'tokens']) {
    invariant(typeof state[key] === 'number' && Number.isFinite(state[key]), CODES.INVALID_BRIEF, `预算状态损坏：${key} 不是数字。`)
  }
}
