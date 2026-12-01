/**
 * 答案册（§8.5、D24）。它是 meta 的唯一输入，所以只认一条铁律：**只增不改**。
 * 更正 = 追加一行 + 旧行转 `已推翻`；两行都留时间与作者；读取时折掉历史，只给现役答案。
 * @module @whalehunt/whalehunt/core/ledger
 */
import { normalizeAnswer } from './answer.js'
import { CODES, invariant, WhaleError } from './errors.js'
import { comparePuzzleId, normalizePuzzleId, normalizeRound } from './puzzle-id.js'

/** 答案只有三态，且只有一种前进方式：`候选 → 已确认`；任何时刻可 `→ 已推翻`。没有"删除"。 */
export const ANSWER_STATUSES = Object.freeze(['已确认', '候选', '已推翻'])

/** 空账本。 */
export function createLedger() {
  return { version: 1, seq: 0, entries: [] }
}

/**
 * 取某道题的现役答案（最新一条未被推翻的）。
 * @param {{entries: Array<Record<string, any>>}} ledger 答案册。
 * @param {string} puzzleId 题号（任意写法）。
 * @returns {Record<string, any>|null} 现役条目，没有则 null。
 */
export function currentAnswer(ledger, puzzleId) {
  const id = normalizePuzzleId(puzzleId)
  let current = null
  for (const entry of ledger.entries) {
    if (entry.puzzleId !== id) continue
    if (entry.status === '已推翻') continue
    if (current === null || entry.seq > current.seq) current = entry
  }
  return current
}

/**
 * 折掉历史，给出每道题一条现役答案。
 * @param {{entries: Array<Record<string, any>>}} ledger 答案册。
 * @returns {Map<string, Record<string, any>>} 题号 → 现役条目。
 */
export function currentEntries(ledger) {
  /** @type {Map<string, Record<string, any>>} */
  const current = new Map()
  for (const entry of ledger.entries) {
    if (entry.status === '已推翻') continue
    const previous = current.get(entry.puzzleId)
    if (previous === undefined || entry.seq > previous.seq) current.set(entry.puzzleId, entry)
  }
  return current
}

/**
 * 校验并补全一条答案条目的公共字段。
 * @param {Record<string, any>} input 调用方给的条目。
 * @param {number} seq 分配到的序号。
 * @returns {Record<string, any>} 可落库的条目。
 */
function toEntry(input, seq) {
  const { raw, normalized, len } = normalizeAnswer(input.raw)
  const puzzleId = normalizePuzzleId(input.puzzleId)
  const status = input.status ?? '候选'
  invariant(ANSWER_STATUSES.includes(status), CODES.INVALID_ANSWER, `答案状态只能是 ${ANSWER_STATUSES.join(' / ')}，收到 ${JSON.stringify(status)}。`)
  const at = typeof input.at === 'string' && input.at !== '' ? input.at : new Date().toISOString()
  const round = normalizeRound(input.round ?? '') ?? roundGuess(puzzleId)
  const provenance = {
    subagentId: input.provenance?.subagentId ?? null,
    approvalId: input.provenance?.approvalId ?? null,
    decidedBy: input.provenance?.decidedBy ?? null,
  }
  if (status === '已确认') {
    invariant(
      provenance.approvalId !== null && provenance.decidedBy !== null,
      CODES.INVALID_ANSWER,
      '把答案标成「已确认」必须带审批记录（approvalId 与 decidedBy）：没经过审批的答案只能是「候选」。',
      { puzzleId, status },
    )
  }
  return {
    entryId: `a-${seq}`,
    seq,
    puzzleId,
    round,
    title: typeof input.title === 'string' ? input.title : '',
    raw,
    normalized,
    len,
    status,
    provenance,
    at,
    supersededBy: null,
  }
}

/**
 * 由题号约定猜分区；猜不到给空串（不硬编一个分区，免得 meta 按错分区取答案）。
 * @param {string} puzzleId 规范化后的题号。
 * @returns {string} 分区名或空串。
 */
function roundGuess(puzzleId) {
  const index = puzzleId.slice(1).split('-')
  return index.length === 2 ? `第${Number(index[0])}区` : ''
}

/**
 * 新增一条答案（该题还没有现役答案时）。已有现役答案的更正请走 {@link supersedeAnswer}。
 * @param {ReturnType<typeof createLedger>} ledger 答案册。
 * @param {Record<string, any>} input 条目。
 * @returns {{ledger: ReturnType<typeof createLedger>, entry: Record<string, any>}} 新账本与新条目。
 * @throws {WhaleError} 该题已有现役答案时抛 `INVALID_ANSWER`，提示走更正。
 */
export function appendAnswer(ledger, input) {
  const puzzleId = normalizePuzzleId(input.puzzleId)
  const existing = currentAnswer(ledger, puzzleId)
  invariant(
    existing === null,
    CODES.INVALID_ANSWER,
    `${puzzleId} 已有现役答案「${existing?.raw ?? ''}」；改答案不能覆盖，请用更正（supersedeAnswer），好让历史留痕。`,
    { puzzleId, existing },
  )
  const seq = ledger.seq + 1
  const entry = toEntry(input, seq)
  return { ledger: { ...ledger, seq, entries: [...ledger.entries, entry] }, entry }
}

/**
 * 更正一条答案：旧条目转 `已推翻`，同时追加新条目（§5.3「答案被推翻怎么办」）。
 * @param {ReturnType<typeof createLedger>} ledger 答案册。
 * @param {Record<string, any>} input 新条目；`puzzleId` 必须已有现役答案。
 * @returns {{ledger: ReturnType<typeof createLedger>, entry: Record<string, any>, previous: Record<string, any>}} 新账本、新条目与被推翻的旧条目。
 * @throws {WhaleError} 该题没有现役答案时抛 `INVALID_ANSWER`。
 */
export function supersedeAnswer(ledger, input) {
  const puzzleId = normalizePuzzleId(input.puzzleId)
  const previous = currentAnswer(ledger, puzzleId)
  invariant(
    previous !== null,
    CODES.INVALID_ANSWER,
    `${puzzleId} 还没有现役答案，不能更正；请先新增答案。`,
    { puzzleId },
  )
  const seq = ledger.seq + 2
  const entry = toEntry(input, seq)
  const retired = {
    ...previous,
    status: '已推翻',
    supersededBy: entry.entryId,
    supersededAt: entry.at,
    supersededByWho: input.provenance?.decidedBy ?? null,
  }
  const entries = ledger.entries
    .map(item => (item.entryId === previous.entryId ? retired : item))
    .concat([entry])
  return { ledger: { ...ledger, seq, entries }, entry, previous: retired }
}

/**
 * `候选 → 已确认`：唯一的前进方式。
 * @param {ReturnType<typeof createLedger>} ledger 答案册。
 * @param {{puzzleId: string, approvalId: string, decidedBy: string, at?: string}} input 审批凭据。
 * @returns {{ledger: ReturnType<typeof createLedger>, entry: Record<string, any>}} 新账本与confirmed条目。
 * @throws {WhaleError} 没有现役答案、已是已确认、或缺少审批凭据时抛 `INVALID_ANSWER`。
 */
export function confirmAnswer(ledger, input) {
  const current = currentAnswer(ledger, input.puzzleId)
  invariant(current !== null, CODES.INVALID_ANSWER, `${input.puzzleId} 还没有答案，无从确认。`)
  invariant(current.status !== '已确认', CODES.INVALID_ANSWER, `${input.puzzleId} 的答案已经是「已确认」。`)
  invariant(typeof input.approvalId === 'string' && input.approvalId !== '', CODES.INVALID_APPROVAL, '确认答案必须带审批记录 id。')
  invariant(typeof input.decidedBy === 'string' && input.decidedBy !== '', CODES.INVALID_APPROVAL, '确认答案必须记下是谁批的。')
  const entry = {
    ...current,
    status: '已确认',
    provenance: {
      ...current.provenance,
      approvalId: input.approvalId,
      decidedBy: input.decidedBy,
    },
  }
  return {
    ledger: { ...ledger, entries: ledger.entries.map(item => (item.entryId === current.entryId ? entry : item)) },
    entry,
  }
}

/**
 * 分区小结：应有 / 已确认 / 候选 / 空缺（§8.5 的分区小结）。
 * @param {ReturnType<typeof createLedger>} ledger 答案册。
 * @param {{round: string, expected?: string[]}} params 分区名与"应有"的题号列表。
 * @returns {{round: string, expected: number, confirmed: number, candidate: number, missing: number, missingPuzzles: string[]}} 小结。
 */
export function summarizeRound(ledger, params) {
  const round = normalizeRound(params.round) ?? params.round
  const current = currentEntries(ledger)
  const scoped = [...current.values()].filter(entry => entry.round === round)
  const confirmed = scoped.filter(entry => entry.status === '已确认').length
  const candidate = scoped.filter(entry => entry.status === '候选').length
  const expectedList = params.expected ?? []
  const accounted = new Set(scoped.map(entry => entry.puzzleId))
  const missingPuzzles = expectedList
    .map(id => normalizePuzzleId(id))
    .filter(id => !accounted.has(id))
  const expectedCount = expectedList.length > 0 ? expectedList.length : confirmed + candidate + missingPuzzles.length
  return {
    round,
    expected: expectedCount,
    confirmed,
    candidate,
    missing: missingPuzzles.length,
    missingPuzzles: missingPuzzles.sort(comparePuzzleId),
  }
}

/**
 * `answers_for_round()` 的返回：meta 题的 Brief 只能原样引用它，不许主循环自己抄一遍（D25）。
 * @param {ReturnType<typeof createLedger>} ledger 答案册。
 * @param {{round: string, expected?: string[], generatedAt?: string}} params 分区、应有题号、生成时间。
 * @returns {{
 *   kind: 'answers_for_round',
 *   round: string,
 *   expected: number,
 *   confirmed: number,
 *   candidate: number,
 *   missingCount: number,
 *   missing: Array<{puzzleId: string, title: string}>,
 *   answers: Array<{puzzleId: string, title: string, raw: string, normalized: string, len: number, status: string}>,
 *   summary: string,
 *   generatedAt: string,
 * }} 结构化答案集。
 */
export function answersForRound(ledger, params) {
  const round = normalizeRound(params.round) ?? params.round
  const summary = summarizeRound(ledger, { round, expected: params.expected })
  const current = currentEntries(ledger)
  const answers = [...current.values()]
    .filter(entry => entry.round === round)
    .sort((a, b) => comparePuzzleId(a.puzzleId, b.puzzleId))
    .map(entry => ({
      puzzleId: entry.puzzleId,
      title: entry.title,
      raw: entry.raw,
      normalized: entry.normalized,
      len: entry.len,
      status: entry.status,
    }))
  const missing = summary.missingPuzzles.map(puzzleId => ({ puzzleId, title: '' }))
  return {
    kind: 'answers_for_round',
    round,
    expected: summary.expected,
    confirmed: summary.confirmed,
    candidate: summary.candidate,
    missingCount: summary.missing,
    missing,
    answers,
    summary: `${round}：应有 ${summary.expected} / 已确认 ${summary.confirmed} / 候选 ${summary.candidate} / 空缺 ${summary.missing}`,
    generatedAt: params.generatedAt ?? new Date().toISOString(),
  }
}

/**
 * 一致性校验（R18）：主区结论与答案册比对，揪出"人改了主区但没落账"的漂移。
 * @param {ReturnType<typeof createLedger>} ledger 答案册。
 * @param {Array<{puzzleId: string, raw: string}>} mainArea 主区里读到的结论。
 * @returns {Array<{puzzleId: string, kind: 'mismatch'|'missing-in-ledger'|'missing-in-main', main: string|null, ledger: string|null}>} 差异列表，空数组表示一致。
 */
export function checkConsistency(ledger, mainArea) {
  const current = currentEntries(ledger)
  /** @type {Array<{puzzleId: string, kind: 'mismatch'|'missing-in-ledger'|'missing-in-main', main: string|null, ledger: string|null}>} */
  const diffs = []
  const seen = new Set()
  for (const row of mainArea) {
    const puzzleId = normalizePuzzleId(row.puzzleId)
    seen.add(puzzleId)
    const entry = current.get(puzzleId)
    if (entry === undefined) {
      diffs.push({ puzzleId, kind: 'missing-in-ledger', main: row.raw, ledger: null })
      continue
    }
    const mainNormalized = normalizeAnswer(row.raw).normalized
    if (mainNormalized !== entry.normalized) {
      diffs.push({ puzzleId, kind: 'mismatch', main: row.raw, ledger: entry.raw })
    }
  }
  for (const entry of current.values()) {
    if (!seen.has(entry.puzzleId)) {
      diffs.push({ puzzleId: entry.puzzleId, kind: 'missing-in-main', main: null, ledger: entry.raw })
    }
  }
  return diffs
}

/**
 * 断言答案册结构可用（落库前/读库后都跑一遍，防止手改 JSON 造成静默漂移）。
 * @param {unknown} value 待校验对象。
 * @returns {asserts value is ReturnType<typeof createLedger>} 校验通过。
 * @throws {WhaleError} 结构不对时抛 `INVALID_ANSWER`。
 */
export function assertLedger(value) {
  const ledger = /** @type {any} */ (value)
  invariant(ledger !== null && typeof ledger === 'object', CODES.INVALID_ANSWER, '答案册结构损坏：不是对象。')
  invariant(Array.isArray(ledger.entries), CODES.INVALID_ANSWER, '答案册结构损坏：entries 不是数组。')
  invariant(typeof ledger.seq === 'number', CODES.INVALID_ANSWER, '答案册结构损坏：缺少 seq。')
  for (const entry of ledger.entries) {
    invariant(typeof entry?.entryId === 'string', CODES.INVALID_ANSWER, '答案册结构损坏：条目缺少 entryId。')
    invariant(ANSWER_STATUSES.includes(entry.status), CODES.INVALID_ANSWER, `答案册结构损坏：条目 ${entry.entryId} 的状态非法。`)
  }
}
