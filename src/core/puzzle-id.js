/**
 * 题号与分区的规范化。题号是整套系统的外键：绑定、待审、预算、答案册、meta 都挂在它上面，
 * 所以只允许一种写法落库：`#3`（未分区）或 `#2-3`（第 2 区第 3 题）。
 * @module @whalehunt/whalehunt/core/puzzle-id
 */
import { CODES, invariant, WhaleError } from './errors.js'

/** 合法题号的形状：可选 `#`、可选一个字母前缀（`#M1` 这种 meta 题）、一到两段数字。 */
const ID_RE = /^#?([A-Za-z]?)(\d{1,3})(?:-(\d{1,3}))?$/

/** 中文数字到阿拉伯数字，只覆盖到 20（够一道比赛的分区数）。 */
const CN_NUMERALS = Object.freeze({
  一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10,
  十一: 11, 十二: 12, 十三: 13, 十四: 14, 十五: 15, 十六: 16, 十七: 17, 十八: 18, 十九: 19, 二十: 20,
})

/**
 * 把用户/模型写的题号收敛成唯一写法。
 * @param {string} raw 任意写法，如 `3`、`#03`、`＃2-3`、`# 2 - 3`、`#m1`。
 * @returns {string} `#3`、`#2-3` 或 `#M1`。
 * @throws {WhaleError} 形状不合法时抛 `INVALID_PUZZLE_ID`。
 */
export function normalizePuzzleId(raw) {
  invariant(typeof raw === 'string' && raw.trim() !== '', CODES.INVALID_PUZZLE_ID, '题号不能为空，请写成 #3 或 #2-3。', { raw })
  const cleaned = raw
    .trim()
    .replace(/＃/g, '#')
    .replace(/[－—–]/g, '-')
    .replace(/\s+/g, '')
    .replace(/^#+/, '#')
  const match = ID_RE.exec(cleaned)
  invariant(match !== null, CODES.INVALID_PUZZLE_ID, `看不懂题号 ${JSON.stringify(raw)}，请写成 #3 或 #2-3。`, { raw })
  const [, prefix, block, index] = match
  const tag = prefix === '' ? '' : prefix.toUpperCase()
  if (index === undefined) return `#${tag}${Number(block)}`
  return `#${tag}${Number(block)}-${Number(index)}`
}

/**
 * 拆解题号。
 * @param {string} raw 任意写法的题号。
 * @returns {{puzzleId: string, prefix: string, block: number, index: number|null, round: string|null}}
 *   `round` 是约定推出的分区名：`#2-3` → `第2区`；未分区的 `#3`、以及带字母前缀的 `#M1` 给 null，不能瞎猜分区。
 */
export function parsePuzzleId(raw) {
  const puzzleId = normalizePuzzleId(raw)
  const [, prefix, block, index] = ID_RE.exec(puzzleId.slice(1))
  return {
    puzzleId,
    prefix: prefix === '' ? '' : prefix.toUpperCase(),
    block: Number(block),
    index: index === undefined ? null : Number(index),
    round: index === undefined || prefix !== '' ? null : `第${Number(block)}区`,
  }
}

/**
 * 由题号约定推出分区名（`#2-3` → `第2区`）。
 * @param {string} raw 题号。
 * @returns {string|null} 分区名；未分区的题号返回 null。
 */
export function roundOf(raw) {
  return parsePuzzleId(raw).round
}

/**
 * 解析人写的分区名：`第2区`、`2区`、`二区`、`round 2` 都收。
 * @param {string} raw 分区写法。
 * @returns {string|null} 统一成 `第N区`；看不懂返回 null（由调用方决定是否追问）。
 */
export function normalizeRound(raw) {
  if (typeof raw !== 'string') return null
  const text = raw.trim()
  if (text === '') return null
  const arabic = /^(?:第\s*|round\s*|r\s*)?(\d{1,3})\s*(?:区|轮|round)?$/i.exec(text)
  if (arabic !== null) return `第${Number(arabic[1])}区`
  const chinese = /^(?:第\s*)?([一二两三四五六七八九十]{1,3})\s*(?:区|轮)?$/.exec(text)
  if (chinese !== null) {
    const value = CN_NUMERALS[chinese[1]]
    if (value !== undefined) return `第${value}区`
  }
  return null
}

/**
 * 题号排序：不带字母前缀的在前，然后按分区、再按序号。
 * @param {string} a 题号。
 * @param {string} b 题号。
 * @returns {number} 比较结果。
 */
export function comparePuzzleId(a, b) {
  const left = parsePuzzleId(a)
  const right = parsePuzzleId(b)
  if (left.prefix !== right.prefix) {
    if (left.prefix === '') return -1
    if (right.prefix === '') return 1
    return left.prefix < right.prefix ? -1 : 1
  }
  const leftBlock = left.index === null ? 0 : left.block
  const rightBlock = right.index === null ? 0 : right.block
  if (leftBlock !== rightBlock) return leftBlock - rightBlock
  return (left.index ?? left.block) - (right.index ?? right.block)
}

/**
 * 判断两条题号是否指同一道题（大小写、井号、前导零都能对上）。
 * @param {string} a 题号。
 * @param {string} b 题号。
 * @returns {boolean} 同一道题时为 true；任一写法非法时为 false（不抛错，用于路由试探）。
 */
export function samePuzzle(a, b) {
  try {
    return normalizePuzzleId(a) === normalizePuzzleId(b)
  } catch {
    return false
  }
}
