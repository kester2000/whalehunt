/**
 * 答案规范化（§6.8）。规则必须写死：**转大写 → 去空格、连字符、标点 → 去 `THE ANSWER IS` 前缀**。
 * 规则一改，历史答案长度就不可比，meta 取字母会整体错位，所以这里是常量而不是配置项。
 *
 * 两条附加决定（记在 docs/status.md 的 U13 条目下）：
 * 1. 全角 ASCII 先折成半角，再走规则——中文输入法打出的 `ＮＯ　ＴＩＭＥ` 与 `NO TIME` 必须同答案。
 * 2. 长度按**码点**算（`[...s].length`），不按 UTF-16 单元，中文答案才不会翻倍。
 * @module @whalehunt/whalehunt/core/answer
 */
import { CODES, invariant } from './errors.js'

/** 答案前缀：`THE ANSWER IS`、`ANSWER:`、`答案是`、`答案：`。 */
const PREFIX_RE = /^(?:the\s+answer\s+is|answer|答案)\s*[:：]?\s*/i

/**
 * 规范化时剥掉的字符：空白、标点、符号。用 Unicode 类别而不是逐个列举，
 * 否则全角逗号、弯引号、省略号这些"看起来像标点"的字符总会漏掉一两个，而漏掉一个就错一位。
 */
const STRIP_RE = /[\s\p{P}\p{S}]+/gu

/** 全角 ASCII（U+FF01–U+FF5E）折成半角。 */
function foldFullWidth(text) {
  return text.replace(/[\uff01-\uff5e]/g, char => String.fromCharCode(char.charCodeAt(0) - 0xfee0))
}

/**
 * 按固定规则规范化一条答案。
 * @param {string} raw 人/模型提交的原始答案。
 * @returns {{raw: string, normalized: string, len: number}} 原始形态、规范化形态、规范化后的码点长度。
 * @throws {import('./errors.js').WhaleError} 空答案或非字符串时抛 `INVALID_ANSWER`。
 */
export function normalizeAnswer(raw) {
  invariant(typeof raw === 'string', CODES.INVALID_ANSWER, '答案必须是字符串。', { raw })
  const rawTrimmed = raw.trim()
  invariant(rawTrimmed !== '', CODES.INVALID_ANSWER, '答案不能为空。')
  const normalized = foldFullWidth(rawTrimmed)
    .replace(PREFIX_RE, '')
    .toUpperCase()
    .replace(STRIP_RE, '')
  invariant(normalized !== '', CODES.INVALID_ANSWER, `答案 ${JSON.stringify(raw)} 去掉标点后什么都不剩，请检查是否贴错了内容。`, { raw })
  return { raw: rawTrimmed, normalized, len: [...normalized].length }
}

/**
 * 只做规范化、不做校验的宽松版本，用于比对历史答案（失败时返回 null 而不是抛错）。
 * @param {string} raw 原始答案。
 * @returns {string|null} 规范化结果，无法规范化时为 null。
 */
export function normalizeAnswerSafe(raw) {
  try {
    return normalizeAnswer(raw).normalized
  } catch {
    return null
  }
}

/**
 * 取规范化答案的第 n 个字符（从 1 开始），meta 取字母时用。
 * @param {string} raw 原始答案。
 * @param {number} index 1 起的位序。
 * @returns {string} 该位字符；越界返回空串。
 */
export function letterAt(raw, index) {
  const { normalized } = normalizeAnswer(raw)
  const chars = [...normalized]
  return chars[index - 1] ?? ''
}
