/**
 * 题目主键（题名做主键，§4.5 决策）。
 *
 * 为什么要换掉 `#3`：有的比赛压根没有题号。题名是唯一人人都有的东西，
 * 所以主键 = `#题名` 原文。数字题号仍然合法（`#3`、`#2-3` 就是名为 "3"/"2-3" 的键），
 * 但**不再从题号里推导分区**——分区靠证据或人在题目总表里填。
 *
 * 两条硬约束：
 * 1. 主键一旦落库不再改变（题名来自页面标题，不是人打出来的，因此不存在打错）；
 * 2. 页签名最长 31 字符（腾讯在线表格），超长题名必须截断且不能撞车。
 * @module @whalehunt/whalehunt/core/puzzle-key
 */
import { createHash } from 'node:crypto'

import { CODES, invariant } from './errors.js'

/** 主键长度上限：够一整个页面标题，又不至于让日志与页签无法阅读。 */
export const PUZZLE_KEY_MAX = 120

/** 腾讯在线表格的页签名上限。 */
export const TAB_NAME_MAX = 31

/** 数字题号的形状（`#3`、`#2-3`、`#M1`）；仅用于判断"这题有没有题号"。 */
const NUMERIC_KEY_RE = /^#[A-Za-z]?\d{1,3}(?:-\d{1,3})?$/

/** 控制字符：落进文件名与表格单元格都会出事。 */
const CONTROL_RE = /[\u0000-\u001f\u007f]/u

/**
 * 把任意写法收敛成主键：`#彩色楼梯`。
 *
 * 只做最小归一：全角 `＃`/`／` 折半角、连续空白压成一个、去掉首尾空白与多余的 `#`。
 * 数字题号（`#03` → `#03`）**不做数值归一**——题名就是题名，`#03` 与 `#3` 是两道题。
 * @param {string} raw 人写的键，如 `彩色楼梯`、`#彩色楼梯`、`＃3`。
 * @returns {string} 规范化主键。
 * @throws {import('./errors.js').WhaleError} 空键、超长、含控制字符时抛 `INVALID_PUZZLE_ID`。
 */
export function normalizePuzzleKey(raw) {
  invariant(typeof raw === 'string', CODES.INVALID_PUZZLE_ID, '题目主键必须是字符串。', { raw })
  const cleaned = raw
    .replace(/＃/g, '#')
    .replace(/／/g, '/')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^#+/, '')
    .trim()
  invariant(cleaned !== '', CODES.INVALID_PUZZLE_ID, '题目主键不能为空：写成 `#题名` 或 `#3`。', { raw })
  invariant(!CONTROL_RE.test(cleaned), CODES.INVALID_PUZZLE_ID, '题目主键里不能有控制字符。', { raw })
  invariant(
    [...cleaned].length <= PUZZLE_KEY_MAX,
    CODES.INVALID_PUZZLE_ID,
    `题目主键太长（${[...cleaned].length} 字，上限 ${PUZZLE_KEY_MAX}）。`,
    { raw },
  )
  return `#${cleaned}`
}

/**
 * 主键的展示名（去掉井号）。
 * @param {string} key 主键。
 * @returns {string} 题名。
 */
export function keyTitle(key) {
  return String(key).replace(/^#/, '')
}

/**
 * 这道题有没有数字题号。
 * @param {string} key 主键。
 * @returns {boolean} 是数字题号时为 true。
 */
export function isNumericKey(key) {
  return NUMERIC_KEY_RE.test(String(key))
}

/**
 * 主键的短指纹：页签截断后用它防撞。
 * @param {string} key 主键。
 * @returns {string} 4 位十六进制。
 */
function shortHash(key) {
  return createHash('sha256').update(String(key), 'utf8').digest('hex').slice(0, 4)
}

/**
 * 主键 → 表格页签名。
 *
 * 不超过 31 字符时原样用（`#彩色楼梯`）；超长时截断并附 `~哈希`，
 * 保证"长题的页签名短、但仍是确定性的、且两道长题不会撞成一张页签"。
 * @param {string} key 主键。
 * @param {{taken?: Iterable<string>}} [options] 已占用的页签名。
 * @returns {string} 页签名（≤31 字符）。
 */
export function tabLabelOf(key, options = {}) {
  const taken = new Set(options.taken ?? [])
  const label = `#${keyTitle(key)}`
  const chars = [...label]
  if (chars.length <= TAB_NAME_MAX) return label
  const suffix = `~${shortHash(key)}`
  const head = chars.slice(0, TAB_NAME_MAX - [...suffix].length).join('')
  const candidate = `${head}${suffix}`
  if (!taken.has(candidate)) return candidate
  // 哈希都撞了（几乎不可能）：继续用更短的前缀 + 计数器，仍然 ≤31。
  for (let n = 2; n < 100; n += 1) {
    const tail = `~${shortHash(key)}${n}`
    const next = `${chars.slice(0, TAB_NAME_MAX - [...tail].length).join('')}${tail}`
    if (!taken.has(next)) return next
  }
  return candidate
}

/**
 * 题名 → 表格页签名（页签给人看，所以直接用题名）。
 *
 * 规则：不带 `#`、不加主键前缀；题名是空/"未命名"时退回 `tabLabelOf`（`#3`），
 * 让没有题名的老流程照样能开页。长度与撞名口径和 `tabLabelOf` 一致：
 * 超 31 字截断 + `~哈希`；同名不同题依次 `-2`、`-3`。
 * @param {string} title 题名。
 * @param {string} key 主键（算哈希、兜底用）。
 * @param {{taken?: Iterable<string>}} [options] 已被其它页签占用的名字。
 * @returns {string} 页签名（≤31 字符）。
 */
export function tabTitleOf(title, key, options = {}) {
  const taken = new Set(options.taken ?? [])
  const cleaned = String(title ?? '')
    .replace(/[\u0000-\u001f\u007f]/gu, ' ')
    .replace(/[:\\/?*[\]]/gu, '_')
    .replace(/\s+/gu, ' ')
    .trim()
  if (cleaned === '' || cleaned === '未命名') return tabLabelOf(key)
  const chars = [...cleaned]
  const suffix = `~${shortHash(key)}`
  const base = chars.length <= TAB_NAME_MAX
    ? cleaned
    : `${chars.slice(0, TAB_NAME_MAX - [...suffix].length).join('')}${suffix}`
  if (!taken.has(base)) return base
  for (let n = 2; n < 1000; n += 1) {
    const tail = `-${n}`
    const candidate = `${[...base].slice(0, TAB_NAME_MAX - [...tail].length).join('')}${tail}`
    if (!taken.has(candidate)) return candidate
  }
  return `${[...base].slice(0, TAB_NAME_MAX - [...suffix].length).join('')}${suffix}`
}

/**
 * 重名兜底：已被占用时依次尝试 `#名-2`、`#名-3`…
 * @param {string} key 规范化后的主键。
 * @param {Iterable<string>} existing 已存在的主键。
 * @returns {string} 可用的主键。
 */
export function uniquePuzzleKey(key, existing) {
  const taken = new Set(existing)
  if (!taken.has(key)) return key
  for (let n = 2; n < 1000; n += 1) {
    const candidate = `${key}-${n}`
    if (!taken.has(candidate)) return candidate
  }
  return `${key}-${shortHash(key)}`
}

/**
 * 主键里有没有路径分隔符（本地白板会把它折成文件路径）。
 * @param {string} key 主键。
 * @returns {boolean} 含分隔符时为 true。
 */
export function hasPathSeparator(key) {
  return /[\\/]/u.test(String(key))
}

/**
 * 把主键折成安全的文件名片段（本地白板用）。
 * @param {string} key 主键。
 * @returns {string} 不含路径分隔符的片段。
 */
export function fileSafeKey(key) {
  return keyTitle(key).replace(/[\\/:*?"<>|]/g, '_').replace(/\s+/g, '_')
}
