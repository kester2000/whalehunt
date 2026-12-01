/**
 * 群消息路由（D16、R1）。每条消息都要能追到"它认为这是哪道题"，并且允许一句话纠正。
 * 标签优先；无标签就**不猜**——返回 `puzzleId: null`，由主循环发一句"我暂记作 #N 未命名"。
 * 让快模型自由猜题号是本系统最便宜的失败方式，也是最贵的：两道题的推理会静默互相污染。
 * @module @whalehunt/whalehunt/core/routing
 */
import { normalizePuzzleId } from './puzzle-id.js'
import { findTargetInText } from './command.js'

/** 无标签时的依据枚举，`guess.basis` 只允许这几个值（§6.1）。 */
export const GUESS_BASIS = Object.freeze(['text_tag', 'quote', 'llm_guess', 'correction', 'none'])

/** 抓题号标签：`#3`、`#2-3`、`＃3`。 */
const TAG_RE = /[#＃]\s*(\d{1,3}(?:\s*[-－—–]\s*\d{1,3})?)/g

/** 抓"第N题"/"第N-M题"这种中文写法。 */
const CN_TAG_RE = /第\s*(\d{1,3})(?:\s*[-－—–]\s*(\d{1,3}))?\s*题/g

/**
 * 抽出文本里所有题号标签。
 * @param {string} text 群消息文本。
 * @returns {string[]} 规范化后的题号，按出现顺序，去重。
 */
export function extractPuzzleTags(text) {
  if (typeof text !== 'string') return []
  const found = []
  for (const match of text.matchAll(TAG_RE)) {
    const raw = match[1].replace(/\s*[-－—–]\s*/, '-')
    try {
      found.push(normalizePuzzleId(raw))
    } catch {
      // 形如 `#1234` 的超长串不是题号，忽略。
    }
  }
  for (const match of text.matchAll(CN_TAG_RE)) {
    const raw = match[2] === undefined ? match[1] : `${match[1]}-${match[2]}`
    try {
      found.push(normalizePuzzleId(raw))
    } catch {
      // 同上。
    }
  }
  return [...new Set(found)]
}

/**
 * 解析纠正句式："不是，是 #5" / "改到 #5" / "不对 #5" / "其实是第2题"。
 * @param {string} text 群消息文本。
 * @returns {{puzzleId: string, basis: 'correction'}|null} 纠正目标；不是纠正句式时返回 null。
 */
export function parseCorrection(text) {
  if (typeof text !== 'string') return null
  const marker = /(?:不是|不对|错了|改到|改为|纠正|其实是|应该是|其实是|换成)/.exec(text)
  if (marker === null) return null
  const tags = extractPuzzleTags(text.slice(marker.index))
  if (tags.length !== 1) return null
  return { puzzleId: tags[0], basis: 'correction' }
}

/**
 * 给一条消息一个"我认为这是哪道题"。
 * 顺序：纠正句式 > 已知题名（最长匹配）> 文本标签 > 引用消息的绑定 > 模型猜（显式传入）。都不成立就交回 null。
 * @param {{text?: string, quotedPuzzleId?: string|null, llmGuess?: string|null, knownKeys?: string[]}} input 消息与外部线索。
 * @returns {{puzzleId: string|null, confidence: number, basis: string, basisText: string}} 路由猜测。
 */
export function guessPuzzle(input) {
  const text = typeof input.text === 'string' ? input.text : ''
  const correction = parseCorrection(text)
  if (correction !== null) {
    return {
      puzzleId: correction.puzzleId,
      confidence: 1,
      basis: 'correction',
      basisText: `人明确纠正到 ${correction.puzzleId}`,
    }
  }
  // 题名做主键之后，自由文本里出现已知题名就是最强的证据（比裸数字标签更可靠）。
  const knownKeys = Array.isArray(input.knownKeys) ? input.knownKeys : []
  if (knownKeys.length > 0) {
    const named = findTargetInText(text, knownKeys)
    if (named.target !== null) {
      return { puzzleId: named.target, confidence: 1, basis: 'text_tag', basisText: `消息里提到了 ${named.matched}` }
    }
  }
  const tags = extractPuzzleTags(text)
  if (tags.length === 1) {
    return { puzzleId: tags[0], confidence: 1, basis: 'text_tag', basisText: `消息里写了 ${tags[0]}` }
  }
  if (tags.length > 1) {
    return {
      puzzleId: tags[tags.length - 1],
      confidence: 0.5,
      basis: 'text_tag',
      basisText: `消息里提到多个题号（${tags.join('、')}），暂按最后一个处理`,
    }
  }
  const quoted = input.quotedPuzzleId ?? null
  if (quoted !== null) {
    try {
      const puzzleId = normalizePuzzleId(quoted)
      return { puzzleId, confidence: 0.9, basis: 'quote', basisText: `引用的是 ${puzzleId} 的消息` }
    } catch {
      // 引用上的绑定不合法，继续往下退。
    }
  }
  const llm = input.llmGuess ?? null
  if (llm !== null) {
    try {
      const puzzleId = normalizePuzzleId(llm)
      return { puzzleId, confidence: 0.6, basis: 'llm_guess', basisText: `按内容猜是 ${puzzleId}` }
    } catch {
      // 模型给的题号不合法，按未定处理。
    }
  }
  return { puzzleId: null, confidence: 0, basis: 'none', basisText: '没有标签、没有引用，我不猜题号' }
}

/**
 * 把一次猜测转成必须先发给群、再落库的"声明"（D16 的可追溯性）。
 * @param {{puzzleId: string|null, confidence: number, basis: string, basisText: string}} guess 猜测结果。
 * @param {{provisionalId?: string}} [options] 未定题时的临时名。
 * @returns {string} 一句话声明。
 */
export function describeGuess(guess, options = {}) {
  if (guess.puzzleId === null) {
    const provisional = options.provisionalId ?? '#N'
    return `我按「${provisional} 未命名」处理（${guess.basisText}）。如果错了，回一句「是 #几」我就改绑。`
  }
  const hedge = guess.confidence < 1 ? '（不太确定）' : ''
  return `我按 ${guess.puzzleId} 处理${hedge}——${guess.basisText}。`
}
