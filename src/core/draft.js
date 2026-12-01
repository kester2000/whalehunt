/**
 * 草稿块（§6.4）。草稿区是主循环的私人工作区，随便写；主区才是给人看的结论。
 * 版本号每题独立递增，审批就是指着某个版本号说"过"。
 * @module @whalehunt/whalehunt/core/draft
 */
import { CODES, invariant } from './errors.js'
import { normalizePuzzleId } from './puzzle-id.js'

/** 草稿状态机：`scratch → proposed → approved | rejected → archived`。 */
export const DRAFT_STATUSES = Object.freeze(['scratch', 'proposed', 'approved', 'rejected', 'archived'])

/** 允许的流转。任何不在表里的跳转都会被拒绝，免得出现"没提审就通过"。 */
const TRANSITIONS = Object.freeze({
  scratch: ['proposed', 'archived'],
  proposed: ['approved', 'rejected', 'scratch'],
  approved: ['archived'],
  rejected: ['scratch', 'archived'],
  archived: [],
})

/** 空草稿本。 */
export function createDraftBook() {
  return { version: 1, blocks: [] }
}

/**
 * 某道题下一个草稿版本号。
 * @param {ReturnType<typeof createDraftBook>} book 草稿本。
 * @param {string} puzzleId 题号。
 * @returns {number} 下一个版本号（从 1 开始）。
 */
export function nextVersion(book, puzzleId) {
  const id = normalizePuzzleId(puzzleId)
  const versions = book.blocks.filter(block => block.puzzleId === id).map(block => block.version)
  return versions.length === 0 ? 1 : Math.max(...versions) + 1
}

/**
 * 追加一个草稿块。
 * @param {ReturnType<typeof createDraftBook>} book 草稿本。
 * @param {{puzzleId: string, author?: 'subagent'|'human'|'mainloop', source?: string, content: string, status?: string}} input 草稿内容。
 * @returns {{book: ReturnType<typeof createDraftBook>, block: Record<string, any>}} 新本子与新块。
 * @throws {import('./errors.js').WhaleError} 内容和作者非法时抛 `INVALID_DRAFT`。
 */
export function appendDraft(book, input) {
  const puzzleId = normalizePuzzleId(input.puzzleId)
  const content = typeof input.content === 'string' ? input.content : ''
  invariant(content.trim() !== '', CODES.INVALID_DRAFT, '草稿内容不能为空。')
  const author = input.author ?? 'mainloop'
  invariant(
    ['subagent', 'human', 'mainloop'].includes(author),
    CODES.INVALID_DRAFT,
    `草稿作者只能是 subagent / human / mainloop，收到 ${JSON.stringify(author)}。`,
  )
  const status = input.status ?? 'scratch'
  invariant(DRAFT_STATUSES.includes(status), CODES.INVALID_DRAFT, `草稿状态只能是 ${DRAFT_STATUSES.join(' / ')}。`)
  const version = nextVersion(book, puzzleId)
  const block = {
    id: `${puzzleId}#v${version}`,
    puzzleId,
    version,
    author,
    source: typeof input.source === 'string' ? input.source : '',
    content,
    status,
    createdAt: input.createdAt ?? new Date().toISOString(),
    decidedAt: null,
    approvalId: null,
    reason: '',
  }
  return { book: { ...book, blocks: [...book.blocks, block] }, block }
}

/**
 * 流转一个草稿块的状态。
 * @param {ReturnType<typeof createDraftBook>} book 草稿本。
 * @param {{id: string, to: string, approvalId?: string, reason?: string, at?: string}} input 目标块与目标状态。
 * @returns {{book: ReturnType<typeof createDraftBook>, block: Record<string, any>}} 新本子与新块。
 * @throws {import('./errors.js').WhaleError} 非法流转或缺审批凭据时抛 `INVALID_DRAFT`。
 */
export function transitionDraft(book, input) {
  invariant(DRAFT_STATUSES.includes(input.to), CODES.INVALID_DRAFT, `草稿状态只能是 ${DRAFT_STATUSES.join(' / ')}。`)
  const target = book.blocks.find(block => block.id === input.id)
  invariant(target !== undefined, CODES.INVALID_DRAFT, `找不到草稿 ${JSON.stringify(input.id)}。`)
  const allowed = TRANSITIONS[target.status] ?? []
  invariant(
    allowed.includes(input.to),
    CODES.INVALID_DRAFT,
    `草稿 ${target.id} 现在 ${target.status}，不能直接变成 ${input.to}（允许：${allowed.join(' / ') || '无'}）。`,
  )
  if (input.to === 'approved') {
    invariant(typeof input.approvalId === 'string' && input.approvalId !== '', CODES.INVALID_DRAFT, '草稿通过必须带审批 id。')
  }
  if (input.to === 'rejected') {
    invariant(typeof input.reason === 'string' && input.reason.trim() !== '', CODES.INVALID_DRAFT, '驳回必须带理由，理由会写进草稿区「驳回记录」。')
  }
  const block = {
    ...target,
    status: input.to,
    approvalId: input.approvalId ?? target.approvalId,
    reason: input.reason ?? target.reason,
    decidedAt: input.at ?? new Date().toISOString(),
  }
  return { book: { ...book, blocks: book.blocks.map(item => (item.id === block.id ? block : item)) }, block }
}

/**
 * 取某道题最新一版草稿。
 * @param {ReturnType<typeof createDraftBook>} book 草稿本。
 * @param {string} puzzleId 题号。
 * @returns {Record<string, any>|null} 最新块，没有则 null。
 */
export function latestDraft(book, puzzleId) {
  const id = normalizePuzzleId(puzzleId)
  const blocks = book.blocks.filter(block => block.puzzleId === id)
  if (blocks.length === 0) return null
  return blocks.reduce((latest, block) => (block.version > latest.version ? block : latest))
}

/**
 * 取某道题的驳回记录，供下一轮派单时写进 `priorAttempts`。
 * @param {ReturnType<typeof createDraftBook>} book 草稿本。
 * @param {string} puzzleId 题号。
 * @returns {string[]} 一行一条的驳回理由。
 */
export function rejectionHistory(book, puzzleId) {
  const id = normalizePuzzleId(puzzleId)
  return book.blocks
    .filter(block => block.puzzleId === id && block.status === 'rejected')
    .sort((a, b) => a.version - b.version)
    .map(block => `v${block.version} 被驳回：${block.reason}`)
}
