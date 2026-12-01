/**
 * 随笔页（§8.6、D26）。价值全在"筛得准"，不在"记得多"：
 * 整页丢进 Brief = 把噪声当前提；只记不推 = 白记。
 * @module @whalehunt/whalehunt/core/ideas
 */
import { CODES, invariant, WhaleError } from './errors.js'
import { normalizePuzzleId, normalizeRound } from './puzzle-id.js'

/** `生` 刚记下未验证 / `验` 被某道题验证过 / `废` 已排除但保留 / `已升skill` 已进经验库。 */
export const IDEA_STATUSES = Object.freeze(['生', '验', '废', '已升skill'])

/** 人记的和它记的分开：`author` 决定这条能不能进 Brief。 */
export const IDEA_AUTHORS = Object.freeze(['human', '鲸寻'])

/** 全局范围关键字。 */
export const GLOBAL_SCOPE = '通用'

/** Brief 里默认最多带几条有效 idea（§6.2 硬上限 8 条）。 */
export const BRIEF_IDEA_LIMIT = 8

/** 死路另带几条——"别走这条路"比"走这条路"更省时间。 */
export const BRIEF_DISCARDED_LIMIT = 3

/** 单题相关条目超过这个数就提示归档。 */
export const IDEA_SOFT_CAP = 20

/** 空随笔本。 */
export function createIdeaBook() {
  return { version: 1, seq: 0, items: [] }
}

/**
 * 把范围写法收敛成三种：题号 `#3` / 分区 `第2区` / `通用`。
 * @param {string} raw 范围写法。
 * @returns {string} 规范化后的范围。
 * @throws {import('./errors.js').WhaleError} 看不懂时抛 `INVALID_IDEA`。
 */
export function normalizeScope(raw) {
  invariant(typeof raw === 'string' && raw.trim() !== '', CODES.INVALID_IDEA, '随笔条目必须带范围：题号（#3）、分区（第2区）或 通用。', { raw })
  const text = raw.trim()
  if (text === GLOBAL_SCOPE) return GLOBAL_SCOPE
  const round = normalizeRound(text)
  if (round !== null && !text.startsWith('#')) return round
  try {
    return normalizePuzzleId(text)
  } catch {
    throw new WhaleError(CODES.INVALID_IDEA, `看不懂范围 ${JSON.stringify(raw)}，请写 #3、第2区 或 通用。`, { raw })
  }
}

/**
 * 新增一条随笔。
 * @param {ReturnType<typeof createIdeaBook>} book 随笔本。
 * @param {{author?: string, scope: string, body: string, at?: string, links?: string[], status?: string}} input 条目。
 * @returns {{book: ReturnType<typeof createIdeaBook>, idea: Record<string, any>}} 新本子与新条目。
 * @throws {import('./errors.js').WhaleError} 字段缺失或非法时抛 `INVALID_IDEA`。
 */
export function addIdea(book, input) {
  const body = typeof input.body === 'string' ? input.body.trim() : ''
  invariant(body !== '', CODES.INVALID_IDEA, '随笔内容不能为空。')
  const author = input.author ?? 'human'
  invariant(IDEA_AUTHORS.includes(author), CODES.INVALID_IDEA, `随笔作者只能是 ${IDEA_AUTHORS.join(' / ')}，收到 ${JSON.stringify(author)}。`)
  const status = input.status ?? '生'
  invariant(IDEA_STATUSES.includes(status), CODES.INVALID_IDEA, `随笔状态只能是 ${IDEA_STATUSES.join(' / ')}，收到 ${JSON.stringify(status)}。`)
  const scope = normalizeScope(input.scope)
  const seq = book.seq + 1
  const idea = {
    id: `i-${seq}`,
    seq,
    author,
    scope,
    body,
    status,
    at: typeof input.at === 'string' && input.at !== '' ? input.at : new Date().toISOString(),
    links: Array.isArray(input.links) ? input.links.map(String) : [],
  }
  return { book: { ...book, seq, items: [...book.items, idea] }, idea }
}

/**
 * 改一条随笔的状态（含升格为 skill 后的归档）。
 * @param {ReturnType<typeof createIdeaBook>} book 随笔本。
 * @param {{id: string, status: string}} input 目标条目与目标状态。
 * @returns {{book: ReturnType<typeof createIdeaBook>, idea: Record<string, any>}} 新本子与改后的条目。
 * @throws {import('./errors.js').WhaleError} 条目不存在或状态非法时抛 `INVALID_IDEA`。
 */
export function setIdeaStatus(book, input) {
  invariant(IDEA_STATUSES.includes(input.status), CODES.INVALID_IDEA, `随笔状态只能是 ${IDEA_STATUSES.join(' / ')}。`)
  const target = book.items.find(item => item.id === input.id)
  invariant(target !== undefined, CODES.INVALID_IDEA, `找不到随笔条目 ${JSON.stringify(input.id)}。`)
  const idea = { ...target, status: input.status }
  return { book: { ...book, items: book.items.map(item => (item.id === idea.id ? idea : item)) }, idea }
}

/**
 * 派单前按"范围 + 状态"确定性筛选（D26）。结果顺序按时间正序，便于子会话读脉络。
 * @param {ReturnType<typeof createIdeaBook>} book 随笔本。
 * @param {{puzzleId?: string, round?: string, includeGlobal?: boolean, max?: number, maxDiscarded?: number}} params
 *   `includeGlobal` 一处控制两件事：通用范围的条目、以及鲸寻自己写的条目——两者默认都不带。
 * @returns {{active: Array<Record<string, any>>, discarded: Array<Record<string, any>>, notes: string[]}} 有效条目、死路条目与筛选说明。
 */
export function filterIdeasForBrief(book, params) {
  const puzzleId = params.puzzleId === undefined ? null : normalizePuzzleId(params.puzzleId)
  const round = params.round === undefined ? null : (normalizeRound(params.round) ?? params.round)
  const includeGlobal = params.includeGlobal === true
  const max = params.max ?? BRIEF_IDEA_LIMIT
  const maxDiscarded = params.maxDiscarded ?? BRIEF_DISCARDED_LIMIT
  const notes = []
  /** @type {Array<Record<string, any>>} */
  const active = []
  /** @type {Array<Record<string, any>>} */
  const discarded = []
  let skippedGlobal = 0
  let skippedSelf = 0
  let skippedArchived = 0
  for (const idea of book.items) {
    if (idea.status === '已升skill') { skippedArchived++; continue }
    const inScope = idea.scope === puzzleId || idea.scope === round
    const isGlobal = idea.scope === GLOBAL_SCOPE
    if (isGlobal) {
      if (!includeGlobal) { skippedGlobal++; continue }
    } else if (!inScope) {
      continue
    }
    if (idea.author === '鲸寻' && !includeGlobal) { skippedSelf++; continue }
    if (idea.status === '废') discarded.push({ ...idea, excluded: true })
    else active.push({ ...idea, excluded: false })
  }
  if (skippedGlobal > 0) notes.push(`另有 ${skippedGlobal} 条通用范围的随笔未带上（需要显式 include_global）。`)
  if (skippedSelf > 0) notes.push(`另有 ${skippedSelf} 条鲸寻自产的随笔未带上（防自我强化）。`)
  if (skippedArchived > 0) notes.push(`${skippedArchived} 条已升格为 skill，不在随笔里重复推。`)
  const chosenActive = active.slice(-max)
  if (active.length > chosenActive.length) notes.push(`有效随笔共 ${active.length} 条，只带了最近 ${chosenActive.length} 条。`)
  const chosenDiscarded = discarded.slice(-maxDiscarded)
  if (discarded.length > chosenDiscarded.length) notes.push(`死路共 ${discarded.length} 条，只带了最近 ${chosenDiscarded.length} 条。`)
  return { active: chosenActive, discarded: chosenDiscarded, notes }
}

/**
 * 随笔页健康检查：单题条目过多就提示归档或合并（§8.6 第 3 条）。
 * @param {ReturnType<typeof createIdeaBook>} book 随笔本。
 * @param {{puzzleId: string}} params 要检查的题。
 * @returns {{count: number, overCap: boolean, note: string}} 条目数与提示。
 */
export function ideaPressure(book, params) {
  const puzzleId = normalizePuzzleId(params.puzzleId)
  const count = book.items.filter(item => item.scope === puzzleId && item.status !== '已升skill').length
  const overCap = count > IDEA_SOFT_CAP
  return {
    count,
    overCap,
    note: overCap ? `${puzzleId} 相关随笔有 ${count} 条，超过 ${IDEA_SOFT_CAP} 条，建议归档或合并。` : '',
  }
}
