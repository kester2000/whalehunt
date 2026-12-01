/**
 * 题号与主键的规范化（§4.5：题名也做主键）。
 *
 * 两套形状并存，但落库只有一种写法：
 * - **数字题号** `#3` / `#2-3` / `#M1`：老比赛的习惯写法，归一规则保持不变（`#03` → `#3`）；
 * - **题名主键** `#彩色楼梯`：没有题号的比赛靠它，只做最小归一（见 `puzzle-key.js`）。
 *
 * 数字形状优先：像题号的写法仍走数值归一，`#1234` 这种明显不是题号的数字串照旧拒绝，
 * 免得把"编号 1234"混进题号里。
 * @module @whalehunt/whalehunt/core/puzzle-id
 */
import { CODES, invariant, WhaleError } from './errors.js'
import { normalizePuzzleKey } from './puzzle-key.js'

/** 合法题号的形状：可选 `#`、可选一个字母前缀（`#M1` 这种 meta 题）、一到两段数字。 */
const ID_RE = /^#?([A-Za-z]?)(\d{1,3})(?:-(\d{1,3}))?$/

/** "看起来像题号"的数字形状：超出范围也要按题号报错，而不是当成题名。 */
const NUMERIC_LOOKING_RE = /^#?[A-Za-z]?\d+(?:-\d+)?$/

/** 中文数字到阿拉伯数字，只覆盖到 20（够一道比赛的分区数）。 */
const CN_NUMERALS = Object.freeze({
  一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10,
  十一: 11, 十二: 12, 十三: 13, 十四: 14, 十五: 15, 十六: 16, 十七: 17, 十八: 18, 十九: 19, 二十: 20,
})

/**
 * 归一化前的清洗：全角井号与破折号折半角、去掉空白、多个 `#` 压成一个。
 * @param {string} raw 任意写法。
 * @returns {string} 清洗后的写法。
 */
function clean(raw) {
  return raw
    .trim()
    .replace(/＃/g, '#')
    .replace(/[－—–]/g, '-')
    .replace(/\s+/g, '')
    .replace(/^#+/, '#')
}

/**
 * 只认数字题号的严格归一化（`parsePuzzleId` 与排序用；题名在这里是非法输入）。
 * @param {string} raw 任意写法，如 `3`、`#03`、`＃2-3`、`# 2 - 3`、`#m1`。
 * @returns {string} `#3`、`#2-3` 或 `#M1`。
 * @throws {WhaleError} 形状不合法时抛 `INVALID_PUZZLE_ID`。
 */
export function normalizeNumericPuzzleId(raw) {
  invariant(typeof raw === 'string' && raw.trim() !== '', CODES.INVALID_PUZZLE_ID, '题号不能为空，请写成 #3 或 #2-3。', { raw })
  const cleaned = clean(raw)
  const match = ID_RE.exec(cleaned)
  invariant(match !== null, CODES.INVALID_PUZZLE_ID, `看不懂题号 ${JSON.stringify(raw)}，请写成 #3 或 #2-3。`, { raw })
  const [, prefix, block, index] = match
  const tag = prefix === '' ? '' : prefix.toUpperCase()
  if (index === undefined) return `#${tag}${Number(block)}`
  return `#${tag}${Number(block)}-${Number(index)}`
}

/**
 * 把用户/模型写的题号**或题名**收敛成唯一写法。
 *
 * 数字形状（`3`、`#03`、`＃2－3`、`#m1`）沿用数值归一；其余一律当题名，
 * 走 {@link normalizePuzzleKey}（只做最小归一，`#彩色 楼梯` 的空格保留）。
 * @param {string} raw 任意写法。
 * @returns {string} `#3`、`#2-3`、`#M1` 或 `#彩色楼梯`。
 * @throws {WhaleError} 空值、超长、含控制字符、或"像题号但超出范围"时抛 `INVALID_PUZZLE_ID`。
 */
export function normalizePuzzleId(raw) {
  invariant(typeof raw === 'string' && raw.trim() !== '', CODES.INVALID_PUZZLE_ID, '题号或题名不能为空，请写成 #3 或 #彩色楼梯。', { raw })
  const cleaned = clean(raw)
  if (ID_RE.test(cleaned)) return normalizeNumericPuzzleId(raw)
  invariant(
    !NUMERIC_LOOKING_RE.test(cleaned),
    CODES.INVALID_PUZZLE_ID,
    `看不懂题号 ${JSON.stringify(raw)}，请写成 #3 或 #2-3；题名请别写成纯数字。`,
    { raw },
  )
  return normalizePuzzleKey(raw)
}

/**
 * 拆解题号（只对数字题号有意义）。
 * @param {string} raw 任意写法的题号。
 * @returns {{puzzleId: string, prefix: string, block: number, index: number|null, round: string|null}}
 *   `round` 是约定推出的分区名：`#2-3` → `第2区`。题名与未分区的题号都给 null。
 * @throws {WhaleError} 题名或非法写法时抛错。
 */
export function parsePuzzleId(raw) {
  const puzzleId = normalizeNumericPuzzleId(raw)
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
 * @returns {string|null} 分区名；题名或未分区的题号返回 null（不抛错——题名本来就没有分区约定）。
 */
export function roundOf(raw) {
  try {
    return parsePuzzleId(raw).round
  } catch {
    return null
  }
}

/**
 * 从题目链接里读分区证据（§4.5 决策 22）。
 *
 * 只在链接里出现**明确的分区标记**时才认：`/round/2/`、`/round2/`、`?round=2`、
 * `/第2区/`。纯数字路径段太常见（页码、题号），不当分区证据——宁可留空让人填。
 * @param {string} link 题目链接。
 * @returns {string|null} `第N区`；没有明确证据时返回 null。
 */
export function inferRoundFromLink(link) {
  if (typeof link !== 'string' || link.trim() === '') return null
  const text = link.trim()
  const patterns = [
    /\/(?:round|rounds|r)[-_/]?(\d{1,3})(?=[/?#]|$)/i,
    /[?&](?:round|rounds)=(\d{1,3})(?=&|$)/i,
    /\/第\s*(\d{1,3}|[一二两三四五六七八九十]{1,3})\s*区(?=[/?#]|$)/u,
  ]
  for (const pattern of patterns) {
    const match = pattern.exec(text)
    if (match === null) continue
    const round = normalizeRound(match[1])
    if (round !== null) return round
  }
  return null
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
 * 题序排序：数字题号在前（按分区、再按序号），题名在后（按中文排序）。
 *
 * 题名做主键之后这个函数必须**两种形状都能排**：答案册、题页列表都靠它保持稳定顺序。
 * @param {string} a 主键。
 * @param {string} b 主键。
 * @returns {number} 比较结果。
 */
export function comparePuzzleId(a, b) {
  const left = numericShape(a)
  const right = numericShape(b)
  if (left !== null && right !== null) {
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
  // 题名排在数字题号后面：有题号的比赛仍是"先按号看完"的阅读顺序。
  if (left !== null) return -1
  if (right !== null) return 1
  return String(a).localeCompare(String(b), 'zh-Hans-CN')
}

/**
 * 尽量按数字题号解析；不是数字题号时返回 null（排序用，不抛错）。
 * @param {string} raw 主键。
 * @returns {ReturnType<typeof parsePuzzleId>|null} 解析结果。
 */
function numericShape(raw) {
  try {
    return parsePuzzleId(raw)
  } catch {
    return null
  }
}

/**
 * 判断两条主键是否指同一道题（全角井号、`#03`、题名首尾空白都能对上）。
 * @param {string} a 主键。
 * @param {string} b 主键。
 * @returns {boolean} 同一道题时为 true；任一写法非法时为 false（不抛错，用于路由试探）。
 */
export function samePuzzle(a, b) {
  try {
    return normalizePuzzleId(a) === normalizePuzzleId(b)
  } catch {
    return false
  }
}
