/**
 * 编排层（§4.2）的最小强一致实现。
 *
 * 这一层**不知道谜、也不知道 QQ**：它只知道"哪道题、谁在看、这条审批在等谁"。
 * 所有领域判断都转手给 `src/core`，所有外部动作都走注入的端口
 * （board / channel / reasoner），所以它可以在 node:test 里全量跑。
 * @module @whalehunt/whalehunt/host/service
 */
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import {
  appendConclusionRow,
  assertConclusionSource,
  buildBrief,
  currentAnswer,
  appendAnswer,
  supersedeAnswer,
  answersForRound,
  summarizeRound,
  createApproval,
  decideApproval as decideApprovalRecord,
  approvalExpiry,
  approvalMessage,
  addIdea,
  appendDraft,
  rejectionHistory,
  transitionDraft,
  latestDraft,
  needsStrongerReview,
  normalizeAnswer,
  normalizePuzzleId,
  registerSource,
  noteProduction,
  normalizeRound,
  inferRoundFromLink,
  describeGuess,
  guessPuzzle,
  isDuplicate,
  markSeen,
  pruneSeen,
  createBudgetState,
  recordRound,
  recordDispatch,
  shouldDispatch,
  stuckness,
  tokenGuard,
  filterIdeasForBrief,
  sectionPolicy,
  emptySectionHint,
  checkConsistency,
  createSkillDraft,
  renderCloseSection,
  renderSkillDraftBlock,
  renderSkillFile,
  MAX_SKILLS_PER_CLOSE,
  invariant,
  WhaleError,
  CODES,
  parseDecision,
} from '../core/index.js'
import { StateStore } from './state.js'

/** 默认阈值与上限（U6 的初值）。 */
export const SERVICE_DEFAULTS = Object.freeze({
  confidenceThreshold: 0.7,
  stuckRounds: 8,
  maxDispatchesPerPuzzle: 12,
  approvalTimeoutMs: 30 * 60 * 1000,
})

/**
 * 没有接通道时的通道端口：写日志文件，群里当然什么都收不到。
 */
export class LogChannel {
  /**
   * @param {{dir: string}} options 数据目录。
   */
  constructor(options) {
    this.dir = options.dir
    this.ready = false
    this.sent = []
  }

  /**
   * 把出站消息写进 `<数据目录>/channel.log`。
   * @param {string} text 消息正文。
   * @param {{kind?: string}} [meta] 附加信息。
   * @returns {Promise<{delivered: boolean, transport: string}>} 投递结果。
   */
  async send(text, meta = {}) {
    this.sent.push(text)
    if (!this.ready) {
      await mkdir(this.dir, { recursive: true })
      this.ready = true
    }
    const line = `${new Date().toISOString()}\t${meta.kind ?? 'message'}\t${text.replace(/\n/g, '\\n')}\n`
    await appendFile(join(this.dir, 'channel.log'), line, 'utf8')
    return { delivered: false, transport: 'log' }
  }
}

/**
 * 没有接推理子会话时的端口：明确拒绝，而不是让主循环自己硬想（R15）。
 */
export class UnavailableReasoner {
  /**
   * @returns {Promise<never>} 永远抛错。
   */
  async dispatch() {
    throw new WhaleError(
      'NO_CONCLUSION_SOURCE',
      '推理子会话还没接上（U11：profile 里没有 GPT 路由，也没有可用的 provider 配置）。先别自己下结论——可以把题面和原图留在草稿区，等我接上再派单。',
    )
  }
}

/** 编排层。 */
export class WhalehuntService {
  /**
   * @param {{
   *   store: StateStore,
   *   board: {ensurePuzzlePage: Function, readPuzzleSection: Function, writePuzzleSection: Function, renderLedger: Function, renderIdeas: Function, read?: Function},
   *   channel?: {send: Function},
   *   reasoner?: {dispatch: Function},
   *   policy?: Partial<typeof SERVICE_DEFAULTS>,
   *   now?: () => number,
   * }} input 依赖。
   */
  constructor(input) {
    this.store = input.store
    this.board = input.board
    this.channel = input.channel ?? new LogChannel({ dir: input.store.dir })
    this.reasoner = input.reasoner ?? new UnavailableReasoner()
    this.policy = { ...SERVICE_DEFAULTS, ...(input.policy ?? {}) }
    this.now = input.now ?? (() => Date.now())
    this.dataDir = input.store.dir
    // 技巧库目录（§10 技巧轨）。默认放数据目录下；正式环境指向仓库里的 skills/。
    this.skillsDir = input.skillsDir ?? join(input.store.dir, 'skills')
  }

  /**
   * 换出站通道。
   *
   * QQ 通道起来之后要顶掉默认的 `LogChannel`——否则审批还是只写 channel.log，
   * 群里永远收不到。传 null/undefined 时保持原通道。
   * @param {{send: Function}|null|undefined} channel 通道。
   * @returns {void}
   */
  useChannel(channel) {
    if (channel !== null && channel !== undefined && typeof channel.send === 'function') this.channel = channel
  }

  /**
   * 组装一个可用的服务实例（打开状态存储）。
   * @param {{dir?: string, board: any, channel?: any, reasoner?: any, policy?: any}} options 依赖。
   * @returns {Promise<WhalehuntService>} 服务。
   */
  static async create(options) {
    const store = await StateStore.open({ dir: options.dir })
    return new WhalehuntService({ ...options, store })
  }

  /**
   * 当前状态的只读快照（工具读看板用）。
   * @returns {Record<string, any>} 状态。
   */
  get state() {
    return this.store.snapshot()
  }

  // ── 建档与绑定 ────────────────────────────────────────────────

  /**
   * 建题页并把题号登记进状态层。建档是低风险写入，**直接做、不审批**（§5.1）。
   * @param {{puzzleId: string, title?: string, kind?: 'puzzle'|'meta', round?: string, link?: string, source?: string, expected?: string[], sessionId?: string}} input 题目信息。
   * @returns {Promise<Record<string, any>>} 建档结果。
   */
  async registerPuzzle(input) {
    const puzzleId = normalizePuzzleId(input.puzzleId)
    const kind = input.kind === 'meta' ? 'meta' : 'puzzle'
    // 分区只认两种证据：人明确给的，或链接里能读出来的；都没有就留空，等人在总表里填（§4.5）。
    const round = normalizeRound(input.round ?? '') ?? inferRoundFromLink(input.link ?? '')
    const page = await this.board.ensurePuzzlePage({
      puzzleId,
      title: input.title,
      kind,
      round: round ?? '—',
      link: input.link,
      source: input.source,
      status: '起草',
    })
    await this.store.transaction(draft => {
      draft.bindings[puzzleId] = {
        ...(draft.bindings[puzzleId] ?? {}),
        puzzleId,
        title: input.title ?? draft.bindings[puzzleId]?.title ?? '未命名',
        kind,
        round: round ?? draft.bindings[puzzleId]?.round ?? '',
        status: '起草',
        pageRef: page.ref,
        sessionId: input.sessionId ?? draft.bindings[puzzleId]?.sessionId ?? null,
        updatedAt: new Date().toISOString(),
      }
      if (!draft.budgets[puzzleId]) draft.budgets[puzzleId] = createBudgetState(puzzleId)
      if (round !== null && input.expected !== undefined) {
        draft.rounds[round] = { round, expected: input.expected.map(id => normalizePuzzleId(id)) }
      }
    })
    return { puzzleId, kind, pageRef: page.ref, created: page.created, round }
  }

  /**
   * 用「题目总表」里的分区回填绑定（§4.5 决策 22）。
   *
   * 人在表格里把题分到第几区，机器人下次干活时读一遍总表就能同步过来；
   * 这是"分区由人维护"的落地方式——**只读总表、不改总表**。
   * @param {Array<{puzzleId?: string, round?: string}>} rows 总表行。
   * @returns {Promise<{changed: number}>} 改动了几条绑定。
   */
  async applyIndexRounds(rows) {
    if (!Array.isArray(rows) || rows.length === 0) return { changed: 0 }
    return this.store.transaction(draft => {
      let changed = 0
      for (const row of rows) {
        const round = normalizeRound(typeof row?.round === 'string' ? row.round : '')
        if (round === null) continue
        let key
        try {
          key = normalizePuzzleId(row.puzzleId)
        } catch {
          continue
        }
        const binding = draft.bindings[key]
        if (binding === undefined || binding.round === round) continue
        binding.round = round
        binding.updatedAt = new Date().toISOString()
        changed += 1
      }
      return { changed }
    })
  }

  /**
   * 把一道题绑定到会话（消息路由的唯一依据）。
   * @param {{puzzleId: string, sessionId?: string}} input 题号与会话。
   * @returns {Promise<Record<string, any>>} 绑定。
   */
  async bindSession(input) {
    const puzzleId = normalizePuzzleId(input.puzzleId)
    return this.store.transaction(draft => {
      const binding = draft.bindings[puzzleId]
      if (binding === undefined) throw new WhaleError(CODES.INVALID_DRAFT, `${puzzleId} 还没建档，先建档再绑定会话。`)
      binding.sessionId = input.sessionId ?? null
      binding.updatedAt = new Date().toISOString()
      return binding
    })
  }

  /**
   * 看板：所有题、待审、卡壳、预算。
   * @returns {Record<string, any>} 看板数据。
   */
  status() {
    const state = this.state
    const approvalRows = Object.values(state.approvals)
      .filter(record => record.decision === null)
      .map(record => {
        const expiry = approvalExpiry(record, { now: this.now(), timeoutMs: this.policy.approvalTimeoutMs })
        return {
          approvalId: record.approvalId,
          puzzleId: record.puzzleId,
          draftVersion: record.draftVersion,
          waitedMinutes: Math.round(expiry.waitedMs / 60000),
          overdue: expiry.expired,
          summary: record.summary,
        }
      })
    const puzzles = Object.values(state.bindings).map(binding => {
      const budget = state.budgets[binding.puzzleId] ?? createBudgetState(binding.puzzleId)
      const stuck = stuckness(budget, { stuckRounds: this.policy.stuckRounds })
      const tokens = tokenGuard(budget)
      return {
        puzzleId: binding.puzzleId,
        title: binding.title,
        kind: binding.kind,
        round: binding.round,
        status: binding.status,
        rounds: budget.rounds,
        dispatches: budget.dispatches,
        tokens: budget.tokens,
        stuck: stuck.stuck,
        hint: stuck.suggestion,
        budgetWarning: tokens.message,
      }
    })
    return {
      puzzles,
      pendingApprovals: approvalRows,
      ledger: Object.values(state.rounds).map(round => summarizeRound(state.ledger, round)),
      dataDir: this.dataDir,
    }
  }

  // ── 白板写入（按 §8.4 分级） ─────────────────────────────────

  /**
   * 写题页的某个免审节。结论节一律拒绝——结论只能走审批路径。
   * @param {{puzzleId: string, section: string, content: string, mode?: 'append'|'replace', author?: string}} input 写入。
   * @returns {Promise<{ref: string, version: string, section: string}>} 写入结果。
   */
  async writeSection(input) {
    const puzzleId = normalizePuzzleId(input.puzzleId)
    const binding = this.state.bindings[puzzleId]
    if (binding === undefined) throw new WhaleError(CODES.INVALID_DRAFT, `${puzzleId} 还没建档，先建档再写。`)
    const policy = sectionPolicy(input.section, binding.kind)
    if (policy.readonly) {
      throw new WhaleError(CODES.INVALID_DRAFT, `「${input.section}」是人写的地方，我只读。要回应人，写到「鲸寻的理解」里去。`)
    }
    if (policy.needsApproval) {
      throw new WhaleError(CODES.INVALID_APPROVAL, `「${input.section}」必须走审批：请用 propose_conclusion 生成回填提案，人在群里回「过」之后才会写进去。`)
    }
    const stamp = `写入：${input.author ?? '鲸寻'} / ${new Date().toISOString()}（${binding.kind} 页）`
    const written = await this.board.writePuzzleSection({
      puzzleId,
      section: input.section,
      content: input.content,
      mode: input.mode ?? 'append',
      kind: binding.kind,
      stamp,
    })
    await this.store.transaction(draft => {
      const target = draft.bindings[puzzleId]
      target.pageVersion = written.version
      target.updatedAt = new Date().toISOString()
    })
    return { ref: written.ref, version: written.version, section: input.section }
  }

  /**
   * 把题图放进题页（人打开白板能看见，不是一段 `附件:` 或 URL）。
   *
   * 这是"记录"而不是"结论"，所以走免审直写；写入失败不假装成功——返回里带 `failed`，
   * 由工具层原样报给主循环。白板后端的图片能力不是每个都有显式检查：
   * 没有 `insertPuzzleImages` 就直接说清楚，不去写一段没人看得见的文字。
   * @param {{puzzleId: string, heading?: string, note?: string, images: Array<Record<string, any>>}} input 参数。
   * @returns {Promise<Record<string, any>>} 结果。
   */
  async addPuzzleImages(input) {
    const puzzleId = normalizePuzzleId(input.puzzleId)
    const binding = this.state.bindings[puzzleId]
    if (binding === undefined) throw new WhaleError(CODES.INVALID_DRAFT, `${puzzleId} 还没建档，先建档再放图。`)
    if (typeof this.board?.insertPuzzleImages !== 'function') {
      throw new WhaleError('BOARD_UNAVAILABLE', `${this.board?.constructor?.name ?? '这个白板后端'} 还不支持把图片放进白板；当前只有在线表格（tencent-sheet）能让人真正看见图。`)
    }
    const result = await this.board.insertPuzzleImages({
      puzzleId,
      ...(input.heading === undefined ? {} : { heading: input.heading }),
      ...(input.note === undefined ? {} : { note: input.note }),
      images: Array.isArray(input.images) ? input.images : [],
    })
    await this.store.transaction(draft => {
      const target = draft.bindings[puzzleId]
      if (target !== undefined && typeof result.version === 'string' && result.version !== '') {
        target.pageVersion = result.version
        target.updatedAt = new Date().toISOString()
      }
    })
    return { puzzleId, ...result }
  }

  /**
   * 追加一个草稿块（免费写，随便写）。
   * @param {{puzzleId: string, content: string, author?: 'subagent'|'human'|'mainloop', source?: string, toBoard?: boolean}} input 草稿。
   * @returns {Promise<Record<string, any>>} 草稿块。
   */
  async writeDraft(input) {
    const puzzleId = normalizePuzzleId(input.puzzleId)
    if (this.state.bindings[puzzleId] === undefined) {
      throw new WhaleError(CODES.INVALID_DRAFT, `${puzzleId} 还没建档，先建档再写草稿。`)
    }
    const block = await this.store.transaction(draft => {
      const result = appendDraft(draft.drafts, {
        puzzleId,
        author: input.author ?? 'mainloop',
        source: input.source ?? '',
        content: input.content,
      })
      draft.drafts = result.book
      return result.block
    })
    if (input.toBoard !== false) {
      const written = await this.board.writePuzzleSection({
        puzzleId,
        section: '草稿区',
        content: `### ${block.id}（${block.author}）\n\n${block.content}`,
        mode: 'append',
        kind: this.state.bindings[puzzleId].kind,
      })
      await this.store.transaction(draft => {
        draft.bindings[puzzleId].pageVersion = written.version
      })
    }
    return { id: block.id, version: block.version, status: block.status }
  }

  // ── 结论：唯一必须带来源的写入（D23） ────────────────────────

  /**
   * 提交一条结论候选。**没有子会话 id 就写不进去**（§7.5）——这一步是结构约束，不是提示词。
   * @param {{
   *   puzzleId: string,
   *   answer: string,
   *   confidence?: number,
   *   basis?: string,
   *   evidence?: string[],
   *   subagentId: string,
   * }} input 结论。
   * @returns {Promise<Record<string, any>>} 草稿块与提示。
   */
  async submitConclusion(input) {
    const puzzleId = normalizePuzzleId(input.puzzleId)
    const binding = this.state.bindings[puzzleId]
    if (binding === undefined) throw new WhaleError(CODES.INVALID_DRAFT, `${puzzleId} 还没建档。`)
    const sources = Object.values(this.state.sources)
    const source = assertConclusionSource({ subagentId: input.subagentId, sources, puzzleId })
    const { raw, normalized, len } = normalizeAnswer(input.answer)
    const confidence = typeof input.confidence === 'number' ? input.confidence : 0
    const evidence = input.evidence ?? []
    const body = [
      `**结论候选**：${raw}（规范化 ${normalized}，${len} 字）`,
      `- 置信度：${confidence}`,
      `- 依据：${evidence.length === 0 ? '⚠️ 无依据（人可见）' : evidence.join('；')}`,
      `- 来源：${source.subagentId}`,
      `- 说明：${input.basis ?? ''}`,
    ].join('\n')
    const draft = await this.writeDraft({ puzzleId, content: body, author: source.kind === 'human' ? 'human' : 'subagent', source: source.subagentId })
    const notes = []
    if (needsStrongerReview(confidence, this.policy.confidenceThreshold)) {
      notes.push(`置信度 ${confidence} 低于阈值 ${this.policy.confidenceThreshold}：按派单规则应该让推理子会话复核，再提交审批。`)
    }
    if (evidence.length === 0) notes.push('这条结论没有依据引用，人看到会当成猜测；建议补上"哪张图哪一格、哪段草稿"。')
    return {
      puzzleId,
      draftId: draft.id,
      draftVersion: draft.version,
      answer: raw,
      normalized,
      len,
      confidence,
      next: `回填需要审批：调用 propose_conclusion（草稿 v${draft.version}）。`,
      notes,
    }
  }

  // ── 审批（§5.3、D24：两处落笔） ──────────────────────────────

  /**
   * 生成回填提案并把它发到通道上等人回。
   * @param {{puzzleId: string, summary: string, sections?: string[], answer?: string, writeLedger?: boolean, requestedBy?: string, revealAnswer?: boolean}} input 提案。
   * @returns {Promise<Record<string, any>>} 审批记录。
   */
  async proposeConclusion(input) {
    const puzzleId = normalizePuzzleId(input.puzzleId)
    const binding = this.state.bindings[puzzleId]
    if (binding === undefined) throw new WhaleError(CODES.INVALID_DRAFT, `${puzzleId} 还没建档。`)
    const draft = latestDraft(this.state.drafts, puzzleId)
    if (draft === null) throw new WhaleError(CODES.INVALID_DRAFT, `${puzzleId} 还没有草稿，没有可回填的内容。`)
    const answer = input.answer === undefined ? null : normalizeAnswer(input.answer).raw
    const record = await this.store.transaction(data => {
      data.seq += 1
      const created = createApproval({
        approvalId: `ap-${data.seq}`,
        puzzleId,
        draftVersion: draft.version,
        summary: input.summary,
        answer,
        ledgerEntry: input.writeLedger === true || answer !== null,
        requestedBy: input.requestedBy ?? 'executor',
        requestedAt: new Date(this.now()).toISOString(),
      })
      data.approvals[created.approvalId] = created
      data.bindings[puzzleId].status = '待审'
      data.bindings[puzzleId].updatedAt = new Date().toISOString()
      // 提审 = 草稿进入 proposed；不先走这一步，审批通过时就没有合法的状态流转。
      const target = data.drafts.blocks.find(block => block.puzzleId === puzzleId && block.version === draft.version)
      if (target !== undefined && target.status === 'scratch') {
        const moved = transitionDraft(data.drafts, { id: target.id, to: 'proposed' })
        data.drafts = moved.book
      }
      return created
    })
    await this.channel.send(approvalMessage(record, { revealAnswer: input.revealAnswer === true }), { kind: 'approval' })
    return record
  }

  /**
   * 落一次审批结论。通过时**一次事务写两处**：主区结论 + 答案册。
   * @param {{approvalId: string, text: string, decidedBy: string, sourceMsgId?: string}} input 群里那句话。
   * @returns {Promise<Record<string, any>>} 处理结果。
   */
  async answerApproval(input) {
    const pending = this.state.approvals[input.approvalId]
    if (pending === undefined) throw new WhaleError(CODES.INVALID_APPROVAL, `找不到审批 ${input.approvalId}。`)
    const decided = decideApprovalRecord(pending, {
      decidedBy: input.decidedBy,
      text: input.text,
      at: new Date(this.now()).toISOString(),
      sourceMsgId: input.sourceMsgId,
    })
    if (!decided.changed) {
      return { approvalId: input.approvalId, changed: false, note: '这条审批已经判定过了，这次什么也没做（幂等）。', record: decided.record }
    }
    const record = decided.record
    const puzzleId = record.puzzleId
    if (record.kind === 'skill') {
      // 技巧审批：不碰主区、不碰答案册，只决定这份 skill 落不落盘。
      const outcome = await this.reviewSkill({
        skillId: record.skillId,
        decision: record.decision,
        decidedBy: record.decidedBy,
        reason: record.reason,
      })
      await this.store.transaction(draft => {
        draft.approvals[record.approvalId] = record
      })
      return {
        approvalId: record.approvalId,
        changed: true,
        decision: record.decision,
        skillId: record.skillId,
        file: outcome.file ?? null,
        note: outcome.note ?? '',
      }
    }
    const binding = this.state.bindings[puzzleId]
    if (record.decision === 'reject') {
      const rejectedPage = await this.board.writePuzzleSection({
        puzzleId,
        section: '草稿区',
        content: `### 驳回（${record.decidedBy} / ${record.decidedAt}）\n\n${record.reason}`,
        mode: 'append',
        kind: binding.kind,
      })
      await this.store.transaction(draft => {
        draft.approvals[record.approvalId] = record
        draft.bindings[puzzleId].status = '起草'
        draft.bindings[puzzleId].pageVersion = rejectedPage.version
        draft.bindings[puzzleId].updatedAt = new Date().toISOString()
        const target = draft.drafts.blocks.find(block => block.puzzleId === puzzleId && block.version === record.draftVersion)
        if (target !== undefined) {
          const result = transitionDraft(draft.drafts, { id: target.id, to: 'rejected', reason: record.reason })
          draft.drafts = result.book
        }
      })
      await this.channel.send(`${puzzleId} 被驳回：${record.reason}\n理由已写进草稿区，下一轮派单会带上它。`, { kind: 'approval-result' })
      return { approvalId: record.approvalId, changed: true, decision: 'reject', reason: record.reason }
    }

    // 通过：先把主区写实，再一次性落账（顺序保证"宁可多一条待校对，也不让答案册指向不存在的主区"）。
    const stamp = `审批：${record.decidedBy} / ${record.decidedAt} / 草稿 v${record.draftVersion} / 来源 ${latestDraft(this.state.drafts, puzzleId)?.source ?? '—'}`
    const row = renderConclusionRow(record)
    const previousPage = await this.board.readPuzzleSection({ puzzleId, section: '结论候选', kind: binding.kind })
    // 追加**一行**而不是一整张表：setSection 的 append 会插空行，整表追加会让页面上留下两张表。
    const written = await this.board.writePuzzleSection({
      puzzleId,
      section: '结论候选',
      content: appendConclusionRow(previousPage.content, row),
      mode: 'replace',
      kind: binding.kind,
      stamp,
    })
    let applied
    try {
      applied = await this.store.transaction(draft => {
        draft.approvals[record.approvalId] = { ...record, appliedVersion: written.version }
        draft.bindings[puzzleId].status = '已回填'
        draft.bindings[puzzleId].pageVersion = written.version
        draft.bindings[puzzleId].updatedAt = new Date().toISOString()
        const target = draft.drafts.blocks.find(block => block.puzzleId === puzzleId && block.version === record.draftVersion)
        if (target !== undefined) {
          const result = transitionDraft(draft.drafts, { id: target.id, to: 'approved', approvalId: record.approvalId })
          draft.drafts = result.book
        }
        let ledgerNote = '未写入答案册'
        if (record.answer !== null && record.answer !== '') {
          const existing = currentAnswer(draft.ledger, puzzleId)
          const entryInput = {
            puzzleId,
            round: draft.bindings[puzzleId].round ?? '',
            title: draft.bindings[puzzleId].title ?? '',
            raw: record.answer,
            status: '已确认',
            at: record.decidedAt,
            provenance: {
              subagentId: latestDraft(draft.drafts, puzzleId)?.source ?? null,
              approvalId: record.approvalId,
              decidedBy: record.decidedBy,
            },
          }
          const result = existing === null ? appendAnswer(draft.ledger, entryInput) : supersedeAnswer(draft.ledger, entryInput)
          draft.ledger = result.ledger
          ledgerNote = existing === null ? `答案册新增 ${result.entry.normalized}` : `答案册更正为 ${result.entry.normalized}`
        }
        return { ledgerNote }
      })
    } catch (error) {
      // 状态没落成，把主区改回去，别留下"主区有、答案册没有"的漂移。
      if (previousPage.content !== null) {
        await this.board.writePuzzleSection({
          puzzleId,
          section: '结论候选',
          content: previousPage.content === '' ? '（回滚）' : previousPage.content,
          mode: 'replace',
          kind: binding.kind,
        })
      }
      throw error
    }
    // 账本只在 state 里；重建白板整页，否则"答案册"在页面上是空的（§8.5、D24 的页面侧）。
    const ledgerPage = await this.syncLedgerPage()
    await this.channel.send(`${puzzleId} 已回填：${record.answer ?? '（仅主区）'}，${applied.ledgerNote}。`, { kind: 'approval-result' })
    return {
      approvalId: record.approvalId,
      changed: true,
      decision: 'approve',
      appliedVersion: written.version,
      ledgerNote: applied.ledgerNote,
      ledgerPage,
    }
  }

  /**
   * 重建答案册整页（§8.5）。
   *
   * 账本只活在 state 里，白板上的「答案册」是一张渲染出来的页。不重建它，就出现
   * 「主区有、答案册页没有」——和 D24 要防的漂移是同一件事，只是方向相反。
   * 失败不吞：返回带 `ok: false` 与错误原文，由工具把它顶到人眼前。
   * @returns {Promise<{ok: boolean, ref?: string, version?: string, error?: string}>} 结果。
   */
  async syncLedgerPage() {
    const state = this.state
    const rounds = Object.values(state.rounds)
    const expected = []
    for (const round of rounds) {
      for (const puzzleId of round.expected ?? []) {
        expected.push({ puzzleId, title: state.bindings[puzzleId]?.title ?? '', round: round.round })
      }
    }
    try {
      const written = await this.board.renderLedger({ ledger: state.ledger, expected, rounds })
      return { ok: true, ref: written.ref, version: written.version }
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
  }

  // ── meta 与随笔 ───────────────────────────────────────────────

  /**
   * 取一个分区的答案集（meta 题的 Brief 只能原样引用它）。
   * @param {{round: string, expected?: string[]}} input 分区。
   * @returns {Promise<Record<string, any>>} 答案集。
   */
  async answersForRound(input) {
    const state = this.state
    const round = normalizeRound(input.round) ?? input.round
    const configured = state.rounds[round]
    const expected = input.expected ?? configured?.expected ?? []
    return answersForRound(state.ledger, { round, expected })
  }

  /**
   * 按"范围 + 状态"筛出这次派单要带的随笔（D26）。
   * @param {{puzzleId: string, round?: string, includeGlobal?: boolean}} input 筛选条件。
   * @returns {Promise<{active: Array<Record<string, any>>, discarded: Array<Record<string, any>>, notes: string[]}>} 筛选结果。
   */
  async prepareIdeas(input) {
    const puzzleId = normalizePuzzleId(input.puzzleId)
    const binding = this.state.bindings[puzzleId]
    const round = input.round ?? binding?.round ?? undefined
    const filtered = filterIdeasForBrief(this.state.ideas, {
      puzzleId,
      round: round === undefined || round === '' ? undefined : round,
      includeGlobal: input.includeGlobal === true,
    })
    const shape = idea => ({
      id: idea.id,
      scope: idea.scope,
      status: idea.status,
      author: idea.author,
      body: idea.body,
      excluded: idea.excluded === true,
    })
    return {
      active: filtered.active.map(shape),
      discarded: filtered.discarded.map(shape),
      notes: filtered.notes,
    }
  }

  /**
   * 记一条随笔。
   * @param {{scope: string, body: string, author?: 'human'|'鲸寻', status?: string, links?: string[]}} input 随笔。
   * @returns {Promise<Record<string, any>>} 条目。
   */
  async recordIdea(input) {
    const idea = await this.store.transaction(draft => {
      const result = addIdea(draft.ideas, { ...input, at: new Date(this.now()).toISOString() })
      draft.ideas = result.book
      return result.idea
    })
    await this.board.renderIdeas({ book: this.state.ideas })
    return idea
  }

  /**
   * 一题收尾（§5.4）：过程轨写进「收尾」节，0~3 条技巧草拟进草稿区。
   *
   * 这里**只草拟**，不写 skill 文件、不改随笔状态——那些要人审过（D22）。
   * @param {{
   *   puzzleId: string,
   *   summary?: string,
   *   path?: string[],
   *   turningPoints?: string[],
   *   deadEnds?: string[],
   *   skills?: Array<Record<string, any>>,
   *   toolProposal?: string,
   * }} input 收尾内容。
   * @returns {Promise<Record<string, any>>} 收尾结果。
   */
  async closePuzzle(input) {
    const puzzleId = normalizePuzzleId(input.puzzleId)
    const binding = this.state.bindings[puzzleId]
    if (binding === undefined) throw new WhaleError(CODES.INVALID_DRAFT, `${puzzleId} 还没建档，不能收尾。`)
    const skills = (input.skills ?? []).map(skill => createSkillDraft(skill))
    invariant(
      skills.length <= MAX_SKILLS_PER_CLOSE,
      CODES.INVALID_SKILL,
      `一次收尾最多草拟 ${MAX_SKILLS_PER_CLOSE} 条技巧，收到 ${skills.length} 条；先挑最值得留下的。`,
    )
    const at = new Date(this.now()).toISOString()
    const content = renderCloseSection({ ...input, puzzleId, at })
    const written = await this.board.writePuzzleSection({
      puzzleId,
      section: '收尾',
      content,
      mode: 'append',
      kind: binding.kind,
      stamp: `收尾：${at}`,
    })
    const draftBlocks = []
    for (const skill of skills) {
      draftBlocks.push(await this.writeDraft({
        puzzleId,
        author: 'mainloop',
        source: `收尾 ${puzzleId}`,
        content: renderSkillDraftBlock(skill, { puzzleId }),
      }))
    }
    const skillRecords = draftBlocks.map((block, index) => ({
      ...skills[index],
      id: block.id,
      puzzleId,
      status: '草稿',
      decidedBy: null,
      decidedAt: null,
      reason: '',
      file: null,
    }))
    await this.store.transaction(draft => {
      for (const record of skillRecords) draft.skills[record.id] = record
      const target = draft.bindings[puzzleId]
      target.status = '已解'
      target.pageVersion = written.version
      target.updatedAt = at
    })
    // 技巧审也走审批队列：群里（或通道上）回「过」才落盘，和结论回填同一套幂等与词表。
    const skillApprovals = await this.store.transaction(draft => {
      const created = []
      for (const record of skillRecords) {
        draft.seq += 1
        const approval = createApproval({
          approvalId: `ap-${draft.seq}`,
          puzzleId,
          draftVersion: 0,
          summary: `技巧草稿 ${record.name}：${record.description}（when：${record.when}）`,
          kind: 'skill',
          skillId: record.id,
          requestedAt: at,
        })
        draft.approvals[approval.approvalId] = approval
        created.push(approval)
      }
      return created
    })
    for (const approval of skillApprovals) {
      await this.channel.send(approvalMessage(approval), { kind: 'approval' })
    }
    const pending = this.pendingApprovals().length
    await this.channel.send(
      `${puzzleId} 收尾：沉了 ${draftBlocks.length} 条技巧${input.toolProposal === undefined ? '' : '，另有 1 条「建议做成工具」的提案'}，已提审（${skillApprovals.map(item => item.approvalId).join('、') || '无'}）${pending > 0 ? `；当前待审共 ${pending} 条` : ''}。`,
      { kind: 'close' },
    )
    return {
      puzzleId,
      status: '已解',
      ref: written.ref,
      pageVersion: written.version,
      skillDrafts: draftBlocks.map((block, index) => ({
        id: block.id,
        version: block.version,
        name: skills[index].name,
        approvalId: skillApprovals[index]?.approvalId ?? null,
      })),
      toolProposal: input.toolProposal ?? null,
    }
  }

  /**
   * 技巧审（§10.2 的"人审过才落盘"）。
   *
   * 通过：**先写文件、再改状态**——文件写失败就当作没批，不留下"状态说批准了、磁盘上没有"的谎话。
   * 驳回：必须有理由，理由留在状态里，下次收尾能看到为什么被退。
   * @param {{skillId: string, decision: 'approve'|'reject', decidedBy?: string, reason?: string}} input 判定。
   * @returns {Promise<Record<string, any>>} 结果。
   */
  async reviewSkill(input) {
    const skillId = String(input.skillId ?? '')
    const record = this.state.skills[skillId]
    if (record === undefined) {
      throw new WhaleError(CODES.INVALID_SKILL, `找不到技巧草稿 ${skillId}：先收尾（whalehunt_close_puzzle），它会给出草稿 id。`)
    }
    const decision = input.decision === 'approve' || input.decision === 'reject' ? input.decision : null
    if (decision === null) throw new WhaleError(CODES.INVALID_SKILL, 'decision 只能是 approve（过）或 reject（驳回）。')
    if (record.status !== '草稿') {
      return { skillId, changed: false, status: record.status, note: `这条已经判过了（${record.status}），这次什么也没做（幂等）。` }
    }
    const decidedBy = String(input.decidedBy ?? 'human')
    const at = new Date(this.now()).toISOString()
    if (decision === 'reject') {
      const reason = String(input.reason ?? '').trim()
      invariant(reason !== '', CODES.INVALID_SKILL, '驳回必须带理由——没写理由，下次收尾还会把同一条原样提上来。')
      await this.store.transaction(draft => {
        draft.skills[skillId] = { ...draft.skills[skillId], status: '已驳回', decidedBy, decidedAt: at, reason }
      })
      return { skillId, changed: true, decision: 'reject', reason }
    }
    const file = join(this.skillsDir, `${record.name}.md`)
    // 同名技巧不覆盖：已经有人审过一版的东西，不能被后来的同名草稿静默顶掉。
    let exists = false
    try {
      await readFile(file, 'utf8')
      exists = true
    } catch {
      exists = false
    }
    invariant(
      !exists,
      CODES.INVALID_SKILL,
      `skills/${record.name}.md 已经存在：同名技巧不覆盖。要么换名字，要么先人工决定要不要改那一份。`,
    )
    await mkdir(this.skillsDir, { recursive: true })
    await writeFile(file, renderSkillFile(record), 'utf8')
    await this.store.transaction(draft => {
      draft.skills[skillId] = { ...draft.skills[skillId], status: '已批准', decidedBy, decidedAt: at, file }
    })
    await this.channel.send(`技巧 \`${record.name}\` 已批准，写入 ${file}。`, { kind: 'skill' })
    return { skillId, changed: true, decision: 'approve', name: record.name, file }
  }

  /**
   * 把 `文档:` / `草稿:` 引用解析成正文（U16）。
   *
   * 以前这些引用只是标签：子会话拿到「文档:pT1/题面」只能自己去调读白板的工具，
   * 而它未必会调——于是"材料在手上"变成一句空话。这里在派单前把正文取出来附上，
   * 取不到就明确记一笔异常，让子会话知道这一块是空的。
   * @param {Record<string, any>} brief 已校验的 Brief。
   * @returns {Promise<Array<{ref: string, kind: string, ok: boolean, text?: string, note?: string}>>} 解析结果。
   */
  async resolveMaterials(brief) {
    const state = this.state
    const resolved = []
    for (const material of brief.materials) {
      if (material.kind === 'image') continue
      try {
        if (material.kind === 'text') {
          resolved.push(await this.#resolveTextMaterial(material, state))
        } else {
          resolved.push(this.#resolveDraftMaterial(material, brief, state))
        }
      } catch (error) {
        resolved.push({ ref: material.ref, kind: material.kind, ok: false, note: error instanceof Error ? error.message : String(error) })
      }
    }
    return resolved
  }

  /**
   * 解析一条 `文档:页/节` 材料。
   * @param {{ref: string}} material 材料。
   * @param {Record<string, any>} state 状态快照。
   * @returns {Promise<{ref: string, kind: string, ok: boolean, text?: string, note?: string}>} 结果。
   */
  async #resolveTextMaterial(material, state) {
    const rest = material.ref.slice('文档:'.length)
    const slash = rest.indexOf('/')
    const head = slash === -1 ? rest : rest.slice(0, slash)
    const section = slash === -1 ? '' : rest.slice(slash + 1).trim()
    if (section === '') {
      return { ref: material.ref, kind: 'text', ok: false, note: '引用里没写节名，写成 文档:p3/题面 这种。' }
    }
    let binding = Object.values(state.bindings).find(item => item.pageRef === `文档:${head}`)
    if (binding === undefined) {
      try {
        const id = normalizePuzzleId(head)
        binding = state.bindings[id]
      } catch {
        binding = undefined
      }
    }
    if (binding === undefined) {
      return { ref: material.ref, kind: 'text', ok: false, note: `${head} 还没建档，读不到这一节。` }
    }
    const read = await this.board.readPuzzleSection({ puzzleId: binding.puzzleId, section, kind: binding.kind })
    const body = (read.content ?? '').trim()
    if (body === '' || read.content === null) {
      return { ref: material.ref, kind: 'text', ok: false, note: `${binding.puzzleId} 的「${section}」还是空的。` }
    }
    // 只有建档时的占位提示（「（解题路径复盘…）」这类）也算空——它不是内容。
    if (body === emptySectionHint(section).trim()) {
      return { ref: material.ref, kind: 'text', ok: false, note: `${binding.puzzleId} 的「${section}」只有占位提示，还没人填。` }
    }
    return { ref: material.ref, kind: 'text', ok: true, ...truncateMaterial(read.content) }
  }

  /**
   * 解析一条 `草稿:vN` 材料。
   * @param {{ref: string}} material 材料。
   * @param {Record<string, any>} brief 已校验的 Brief。
   * @param {Record<string, any>} state 状态快照。
   * @returns {{ref: string, kind: string, ok: boolean, text?: string, note?: string}} 结果。
   */
  #resolveDraftMaterial(material, brief, state) {
    const match = /^草稿:v?(\d+)$/.exec(material.ref.trim())
    if (match === null) {
      return { ref: material.ref, kind: 'draft', ok: false, note: '草稿引用要写成 草稿:v1。' }
    }
    const version = Number(match[1])
    const block = state.drafts.blocks.find(item => item.puzzleId === brief.puzzleId && item.version === version)
    if (block === undefined) {
      return { ref: material.ref, kind: 'draft', ok: false, note: `${brief.puzzleId} 没有 v${version} 这一版草稿。` }
    }
    return { ref: material.ref, kind: 'draft', ok: true, ...truncateMaterial(block.content) }
  }

  /**
   * 一致性校验：主区结论 vs 答案册（R18）。
   * @param {Array<{puzzleId: string, raw: string}>} mainArea 主区读到的结论。
   * @returns {Promise<Array<Record<string, any>>>} 差异。
   */
  async consistency(mainArea) {
    return checkConsistency(this.state.ledger, mainArea)
  }

  // ── 派单 ──────────────────────────────────────────────────────

  /**
   * 组一份 Brief 并派给推理子会话；派单成功后把来源登记进状态层。
   * @param {Record<string, any>} input Brief 参数（见 `buildBrief`）。
   * @param {{agent?: any, signal?: any, ctx?: any}} [context] 调用方 agent、中止信号与会话作用域上下文。
   * @returns {Promise<Record<string, any>>} 派单结果。
   */
  async dispatch(input, context = {}) {
    const brief = buildBrief(input)
    const binding = this.state.bindings[brief.puzzleId]
    if (binding === undefined) throw new WhaleError(CODES.INVALID_DRAFT, `${brief.puzzleId} 还没建档。`)
    const budget = this.state.budgets[brief.puzzleId] ?? createBudgetState(brief.puzzleId)
    const decision = shouldDispatch(budget, {
      trigger: input.trigger ?? null,
      confidence: input.confidence ?? null,
      task: input.task ?? null,
      policy: { confidenceThreshold: this.policy.confidenceThreshold, stuckRounds: this.policy.stuckRounds, maxDispatchesPerPuzzle: this.policy.maxDispatchesPerPuzzle },
    })
    if (!decision.dispatch && input.force !== true) {
      return { dispatched: false, rule: decision.rule, reason: decision.reason, mustReport: decision.mustReport, brief }
    }
    const reply = await this.reasoner.dispatch({
      // 把引用解析出来的正文一并交下去：Brief 自己不含白板内容，子会话不该为它多跑一轮工具。
      brief: { ...brief, resolvedMaterials: await this.resolveMaterials(brief) },
      agent: context.agent,
      signal: context.signal,
      ctx: context.ctx,
    })
    const source = await this.store.transaction(draft => {
      const existing = draft.sources[reply.sourceId]
      const next = existing === undefined
        ? registerSource({ id: reply.sourceId, puzzleId: brief.puzzleId })
        : existing
      next.produced = noteProduction(next, reply.produced ?? 'answer_candidate').produced
      draft.sources[reply.sourceId] = next
      draft.budgets[brief.puzzleId] = recordDispatch(recordRound(budget, { newHypothesis: reply.newHypothesis !== false }), {
        tokens: reply.tokens ?? 0,
        at: new Date(this.now()).toISOString(),
      })
      return next
    })
    const draftBlock = await this.writeDraft({
      puzzleId: brief.puzzleId,
      content: reply.text,
      author: 'subagent',
      source: reply.sourceId,
    })
    return {
      dispatched: true,
      rule: decision.rule,
      sourceId: source.id,
      draftId: draftBlock.id,
      draftVersion: draftBlock.version,
      structured: reply.structured ?? null,
      anomalies: reply.anomalies ?? [],
      notes: reply.notes ?? [],
    }
  }

  // ── 群消息入口（通道插件调这里） ─────────────────────────────

  /**
   * 认领一条平台事件：没处理过就记下来，处理过就报告重复。
   *
   * 指令层与自由文本层都要先过这里：平台会重投事件，`/过` 被重投两次就会两次落账。
   * @param {{eventId?: string, msgId?: string}} event 平台事件（只需要去重键）。
   * @returns {Promise<{duplicate: boolean, key: string}>} 认领结果。
   */
  async claimEvent(event) {
    const duplicate = isDuplicate(this.state.seen, event, { now: this.now() })
    if (duplicate.seen) return { duplicate: true, key: duplicate.key }
    await this.store.transaction(draft => {
      draft.seen = pruneSeen(markSeen(draft.seen, event, { at: new Date(this.now()).toISOString() }), { now: this.now() })
    })
    return { duplicate: false, key: duplicate.key }
  }

  /**
   * 处理一条入站事件：去重 → 路由 → 若是审批答复就落账。
   * @param {Record<string, any>} event 归一化事件（§6.1）。
   * @returns {Promise<Record<string, any>>} 处理结果。
   */
  async handleInbound(event) {
    const state = this.state
    const claimed = await this.claimEvent(event)
    if (claimed.duplicate) return { ignored: true, reason: '重复事件（平台重投）' }
    const guess = guessPuzzle({
      text: event.text,
      quotedPuzzleId: event.guess?.puzzleId ?? null,
      knownKeys: Object.keys(state.bindings),
    })
    const parsed = parseDecision(event.text)
    let approval = null
    if (parsed.decision !== null) {
      const pending = Object.values(state.approvals)
        .filter(record => record.decision === null)
        .filter(record => guess.puzzleId === null || record.puzzleId === guess.puzzleId)
      if (pending.length === 1) {
        approval = await this.answerApproval({
          approvalId: pending[0].approvalId,
          text: event.text,
          decidedBy: event.senderOpenid,
          sourceMsgId: event.msgId,
        })
      } else if (pending.length > 1) {
        approval = { ambiguous: true, candidates: pending.map(record => record.approvalId), note: '同时有多条待审，请带上题号再回一次。' }
      }
    }
    return {
      ignored: false,
      guess,
      declaration: describeGuess(guess),
      approval,
      route: guess.puzzleId === null ? null : { puzzleId: guess.puzzleId, binding: state.bindings[guess.puzzleId] ?? null },
      rejectionHistory: guess.puzzleId === null ? [] : rejectionHistory(this.state.drafts, guess.puzzleId),
    }
  }

  /**
   * 当前所有待审（通道重启后要能把提醒补上）。
   * @returns {Array<Record<string, any>>} 待审列表。
   */
  pendingApprovals() {
    return Object.values(this.state.approvals).filter(record => record.decision === null)
  }
}

/**
 * 材料正文的硬上限：一份材料超过这个长度就截断并说明，免得一份长草稿把上下文顶爆。
 * @param {string} text 正文。
 * @param {number} [max] 上限字符数。
 * @returns {{text: string, note?: string}} 结果。
 */
function truncateMaterial(text, max = 8000) {
  const body = String(text ?? '').trim()
  if (body.length <= max) return { text: body }
  return { text: body.slice(0, max), note: `正文过长（${body.length} 字符），已截到前 ${max} 字符。` }
}

/**
 * 渲染"结论候选"表的**一行**（表头由 `appendConclusionRow` 统一维护）。
 * @param {Record<string, any>} record 审批记录。
 * @returns {string} Markdown 表格行。
 */
function renderConclusionRow(record) {
  return `| ${record.answer ?? '—'} | 见草稿 v${record.draftVersion} | 审批 ${record.approvalId} | 已确认（${record.decidedBy}） |`
}
