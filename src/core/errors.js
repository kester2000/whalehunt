/**
 * 领域错误的唯一出口。所有对模型可见的拒绝都从这里抛，`message` 是写给模型看的一句话，
 * `code` 是给测试和 Host 分支用的稳定标识。
 * @module @whalehunt/whalehunt/core/errors
 */

/** 领域错误基类：`code` 稳定、`message` 面向模型。 */
export class WhaleError extends Error {
  /**
   * @param {string} code 稳定错误码，测试与上层分支依赖它。
   * @param {string} message 面向模型的一句话，说明拒绝原因与怎么补救。
   * @param {Record<string, unknown>} [details] 结构化细节，供日志与 UI 使用。
   */
  constructor(code, message, details = undefined) {
    super(message)
    this.name = 'WhaleError'
    this.code = code
    this.details = details
  }
}

/**
 * 断言条件成立，否则以给定错误码拒绝。
 * @param {unknown} condition 任意真值判断。
 * @param {string} code 失败时的错误码。
 * @param {string} message 失败时的模型可见说明。
 * @param {Record<string, unknown>} [details] 附带细节。
 * @returns {void}
 */
export function invariant(condition, code, message, details = undefined) {
  if (!condition) throw new WhaleError(code, message, details)
}

/** 稳定错误码表，避免各处手写字符串。 */
export const CODES = Object.freeze({
  INVALID_PUZZLE_ID: 'INVALID_PUZZLE_ID',
  INVALID_ANSWER: 'INVALID_ANSWER',
  INVALID_IDEA: 'INVALID_IDEA',
  INVALID_DRAFT: 'INVALID_DRAFT',
  INVALID_SKILL: 'INVALID_SKILL',
  INVALID_BRIEF: 'INVALID_BRIEF',
  INVALID_APPROVAL: 'INVALID_APPROVAL',
  INVALID_CORPUS_QUERY: 'INVALID_CORPUS_QUERY',
  NO_CONCLUSION_SOURCE: 'NO_CONCLUSION_SOURCE',
  UNKNOWN_CONCLUSION_SOURCE: 'UNKNOWN_CONCLUSION_SOURCE',
  SKELETON_MISSING: 'SKELETON_MISSING',
  UNKNOWN_KIND: 'UNKNOWN_KIND',
  INVALID_COMMAND: 'INVALID_COMMAND',
  NOT_CONFIGURED: 'NOT_CONFIGURED',
})
