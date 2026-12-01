/**
 * 语料层契约（§6.6、§9）。一条铁律：**每条结果都要能追到"哪个库、哪个版本"**，
 * 丢了 `source` 就丢了离线语料的一半价值（可复现）。
 *
 * 另一条同样重要：查不到时**明确说查不到**并给替代方案，不许编一个像样的结果（R10）。
 * @module @whalehunt/whalehunt/core/corpus
 */
import { CODES, invariant, WhaleError } from './errors.js'

/** 支持的检索模式。新库只注册 `kind`，不新增工具名。 */
export const MODES = Object.freeze(['exact', 'prefix', 'pattern', 'fuzzy'])

/** 默认命中上限。 */
export const DEFAULT_LIMIT = 20

/**
 * 校验一次语料查询。
 * @param {{kind?: string, query?: string, mode?: string, limit?: number}} input 原始参数。
 * @param {{kinds?: string[]}} [registry] 已注册的库，传入则校验 kind 是否存在。
 * @returns {{kind: string, query: string, mode: string, limit: number}} 规范化后的查询。
 * @throws {WhaleError} 字段非法时抛 `INVALID_CORPUS_QUERY`。
 */
export function validateQuery(input, registry = {}) {
  const kind = typeof input.kind === 'string' ? input.kind.trim() : ''
  invariant(kind !== '', CODES.INVALID_CORPUS_QUERY, `kind 不能为空；现有：${(registry.kinds ?? []).join(' / ') || '(还没建库)'}。`)
  if (Array.isArray(registry.kinds) && registry.kinds.length > 0) {
    invariant(
      registry.kinds.includes(kind),
      CODES.UNKNOWN_KIND,
      `没有 ${kind} 这个库；现有：${registry.kinds.join(' / ')}。用目录查询看看每个库支持什么。`,
      { kind, kinds: registry.kinds },
    )
  }
  const query = typeof input.query === 'string' ? input.query.trim() : ''
  invariant(query !== '', CODES.INVALID_CORPUS_QUERY, 'query 不能为空。')
  const mode = input.mode ?? 'exact'
  invariant(MODES.includes(mode), CODES.INVALID_CORPUS_QUERY, `mode 只能是 ${MODES.join(' / ')}，收到 ${JSON.stringify(mode)}。`)
  const limit = input.limit ?? DEFAULT_LIMIT
  invariant(Number.isInteger(limit) && limit > 0 && limit <= 200, CODES.INVALID_CORPUS_QUERY, 'limit 必须是 1~200 的整数。')
  return { kind, query, mode, limit }
}

/**
 * 组装一条命中。
 * @param {{key: string, value: string, attrs?: Record<string, unknown>}} hit 命中原样。
 * @param {string} source `库名@版本`。
 * @returns {{key: string, value: string, attrs: Record<string, unknown>, source: string}} 带来源的命中。
 * @throws {WhaleError} 缺 key/value 或 source 不合法时抛 `INVALID_CORPUS_QUERY`。
 */
export function toHit(hit, source) {
  invariant(typeof source === 'string' && /^[^@\s]+@[^@\s]+$/.test(source), CODES.INVALID_CORPUS_QUERY, `source 必须写成「库名@版本」，收到 ${JSON.stringify(source)}。`)
  invariant(hit !== null && typeof hit === 'object', CODES.INVALID_CORPUS_QUERY, '命中必须是对象。')
  invariant(typeof hit.key === 'string' && hit.key !== '', CODES.INVALID_CORPUS_QUERY, '命中缺少 key。')
  invariant(typeof hit.value === 'string', CODES.INVALID_CORPUS_QUERY, '命中缺少 value（字符串）。')
  return { key: hit.key, value: hit.value, attrs: hit.attrs ?? {}, source }
}

/**
 * 组装一次查询结果。
 * @param {{
 *   kind: string,
 *   query: string,
 *   hits: Array<Record<string, any>>,
 *   source: string,
 *   truncated?: boolean,
 *   notes?: string,
 * }} input 结果。
 * @returns {{hits: Array<Record<string, any>>, truncated: boolean, notes: string, kind: string, query: string}} 契约化的结果。
 * @throws {WhaleError} 命中为空却没写 notes 时抛 `INVALID_CORPUS_QUERY`——空结果必须解释。
 */
export function shapeResult(input) {
  const hits = (input.hits ?? []).map(hit => toHit(hit, hit.source ?? input.source))
  const notes = typeof input.notes === 'string' ? input.notes.trim() : ''
  if (hits.length === 0) {
    invariant(
      notes !== '',
      CODES.INVALID_CORPUS_QUERY,
      '查不到时必须写 notes 说明为什么、以及替代方案（拆词、换 mode、建议联网），不许静默返回空。',
    )
  }
  return {
    kind: input.kind,
    query: input.query,
    hits,
    truncated: input.truncated === true,
    notes,
  }
}

/**
 * 查不到时给的标准说法（§9.4）。
 * @param {{kind: string, query: string, suggestions?: string[]}} input 查询与建议。
 * @returns {string} 说明文本。
 */
export function emptyNote(input) {
  const suggestions = input.suggestions ?? ['拆成更短的词再查', '换成 fuzzy 模式', '这条可能不在离线库里，建议联网确认']
  return `库里没有「${input.query}」（${input.kind}）。别硬猜，可以试：${suggestions.join('；')}。`
}

/**
 * 渲染目录查询结果：告诉模型现在有哪些 kind、每个支持什么 mode。没有这个，模型会瞎猜工具。
 * @param {Array<{kind: string, source: string, modes?: string[], description?: string, count?: number}>} kinds 已注册的库。
 * @returns {string} 目录文本。
 */
export function describeCatalog(kinds) {
  if (!Array.isArray(kinds) || kinds.length === 0) {
    return '现在还没有可用的语料库。需要查语料时直接说"库里没有"，并用模型知识或联网搜索代替。'
  }
  const lines = ['可用语料库：']
  for (const item of kinds) {
    const modes = (item.modes ?? MODES).join('/')
    const count = item.count === undefined ? '' : `，${item.count} 条`
    lines.push(`- ${item.kind}（${item.source}${count}）：${item.description ?? '无说明'}；支持 ${modes}`)
  }
  lines.push('每条结果都会带 source（库名@版本），便于复现。')
  return lines.join('\n')
}

/**
 * 断言一条语料库注册项合法。
 * @param {{kind: string, source: string, modes?: string[]}} entry 注册项。
 * @returns {void}
 * @throws {WhaleError} 缺 kind 或 source 时抛 `INVALID_CORPUS_QUERY`。
 */
export function assertRegistration(entry) {
  invariant(typeof entry?.kind === 'string' && entry.kind.trim() !== '', CODES.INVALID_CORPUS_QUERY, '语料库必须有 kind。')
  invariant(
    typeof entry.source === 'string' && /^[^@\s]+@[^@\s]+$/.test(entry.source),
    CODES.INVALID_CORPUS_QUERY,
    `语料库 ${entry.kind} 必须登记「库名@版本」，否则结果不可复现。`,
  )
  for (const mode of entry.modes ?? []) {
    invariant(MODES.includes(mode), CODES.INVALID_CORPUS_QUERY, `语料库 ${entry.kind} 声明了不支持的 mode：${mode}。`)
  }
}
