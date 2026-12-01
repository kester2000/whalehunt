/**
 * 鲸寻的工具面（§4.4）。
 *
 * 这些工具是主循环**唯一的动手方式**，所以每个工具都把领域校验放在自己身上：
 * 通过就落笔，不通过就用一句话说清"该怎么改"，让快模型下一轮能自己修好。
 * 工具只依赖 `src/core` 的纯逻辑与 Host 服务，不直接碰文档 API。
 * @module @whalehunt/whalehunt/tools
 */
import { readFile } from 'node:fs/promises'
import { basename } from 'node:path'

import { CODES, WhaleError } from '../core/errors.js'
import { imageSize, mediaTypeOf } from '../core/image-size.js'
import { normalizePuzzleId } from '../core/puzzle-id.js'
import { parseConclusionRows } from '../core/template.js'
import { peekSingleton } from '../shared/registry.js'
import { defineTool, textBlock } from './dsl.js'

export const name = 'whalehunt-tools'

/**
 * 依赖声明：`tools` 用来注册工具面；`subagents` 是派单要用的子会话端口；
 * `attachments` 是 `whalehunt_attach_image` 把原图变成图像块的服务（D11）。
 *
 * 这个插件挂在 preset 里，和 `tool-subagent-control` 同一个会话作用域，
 * 所以 `ctx.subagents` 在这里可解析（Host 行在 loader 根上下文，拿不到，见 `src/host/index.js`）。
 * `attachments` 同理：不声明 inject 时，Cordis 会直接抛
 * 「cannot get property "attachments" without inject」——第一次重启后就是这么失败的。
 */
export const inject = ['tools', 'subagents', 'attachments']

/**
 * 本插件被 apply 时的上下文。派单工具把 `execute` 包一层，把它传给 Host 服务，
 * 这样推理端口就能从会话作用域取 `subagents` 和当前 agent。
 * @type {any}
 */
let pluginCtx

/**
 * 取 Host 服务；没起来就说清楚，而不是抛一个 TypeError。
 * @returns {Promise<any>} 服务实例。
 */
async function service() {
  const pending = peekSingleton('whalehunt')
  if (pending === undefined) {
    throw new WhaleError(CODES.INVALID_BRIEF, '鲸寻的 Host 插件还没启动（whalehunt-host 行）。先把 Host 行启用，工具才有地方落笔。')
  }
  return await pending
}

/**
 * 把一串「标签：值」渲染成多行文本。
 * @param {Array<[string, unknown]>} rows 行。
 * @returns {string} 文本。
 */
function lines(rows) {
  return rows
    .filter(([, value]) => value !== undefined && value !== null && value !== '')
    .map(([label, value]) => `${label}：${Array.isArray(value) ? value.join('；') : String(value)}`)
    .join('\n')
}

/** 状态工具。 */
const statusTool = defineTool({
  name: 'whalehunt_status',
  description: '看板：当前有哪些题、各自状态、待审队列、卡壳与预算告警。每轮开始时先看一眼，别靠回忆。',
  parameters: {},
  output: { schema: { type: 'string' }, render: (_args, value) => textBlock(value) },
  async execute() {
    const svc = await service()
    const status = svc.status()
    if (status.puzzles.length === 0) return `还没有任何题。收到题就用 whalehunt_new_puzzle 建档。\n数据目录：${status.dataDir}`
    const puzzleRows = status.puzzles.map(item => [
      `- ${item.puzzleId} ${item.title}（${item.kind}${item.round === '' ? '' : ` / ${item.round}`}）`,
      `状态 ${item.status}｜轮次 ${item.rounds}｜派单 ${item.dispatches}｜tokens ${item.tokens}`,
      item.stuck ? `⚠️ ${item.hint}` : '',
      item.budgetWarning === '' ? '' : `⚠️ ${item.budgetWarning}`,
    ].filter(Boolean).join('｜'))
    const pendingRows = status.pendingApprovals.map(item => `- ${item.approvalId} ${item.puzzleId} 草稿 v${item.draftVersion}：${item.summary}（已等 ${item.waitedMinutes} 分钟${item.overdue ? '，超时，记得提醒' : ''}）`)
    const ledgerRows = status.ledger.map(item => `- ${item.round}：应有 ${item.expected} / 已确认 ${item.confirmed} / 候选 ${item.candidate} / 空缺 ${item.missing}${item.missingPuzzles.length === 0 ? '' : `（缺 ${item.missingPuzzles.join('、')}）`}`)
    return [
      '## 题目',
      puzzleRows.join('\n') || '（无）',
      '## 待审',
      pendingRows.join('\n') || '（无）',
      '## 答案册',
      ledgerRows.join('\n') || '（无）',
      `数据目录：${status.dataDir}`,
    ].join('\n\n')
  },
})

/** 建档工具。 */
const newPuzzleTool = defineTool({
  name: 'whalehunt_new_puzzle',
  description: '给一道题建档：建题页（主区骨架 + 草稿区）并登记进状态层。建档是低风险写入，直接做，不用审批。',
  parameters: {
    puzzleId: { type: 'string', required: true, description: '题号，如 #3 或 #2-3；meta 题用 #M1。' },
    title: { type: 'string', description: '题名；不确定就写"未命名"。' },
    kind: { type: 'string', enum: ['puzzle', 'meta'], description: '题型，默认 puzzle。' },
    round: { type: 'string', description: '所属分区，如 第2区；分区的题要写。' },
    link: { type: 'string', description: '题面链接。' },
    source: { type: 'string', description: '来源（哪个平台/哪场比赛）。' },
    expected: {
      type: 'array',
      items: { type: 'string' },
      description: '本区应有的题号列表；写了对 meta 的"还缺哪几题"才有依据。',
    },
  },
  output: { schema: { type: 'string' }, render: (_args, value) => textBlock(value) },
  async execute(args) {
    const svc = await service()
    const result = await svc.registerPuzzle(args)
    return lines([
      ['已建档', `${result.puzzleId}${result.round === null ? '' : `（${result.round}）`}`],
      ['题页', result.pageRef],
      ['新建', result.created ? '是' : '已存在，沿用'],
      ['下一步', '用 whalehunt_write_section 把题面写进「题面」节；页面若另有风味文本（FT），单独写进「风味文本」节，再决定是否派单'],
    ])
  },
})

/** 读白板工具。 */
const readBoardTool = defineTool({
  name: 'whalehunt_read_board',
  description: '读白板：某道题的某一节，或整页答案册/随笔页。白板是你的外部记忆——上下文丢了也要能从这里捡回来。',
  parameters: {
    puzzleId: { type: 'string', description: '题号；读答案册/随笔页时不用给。' },
    section: { type: 'string', description: '节名，如 题面 / 风味文本 / 人的思路 / 草稿区 / 死路 / 结论候选。' },
    page: { type: 'string', enum: ['puzzle', 'ledger', 'ideas'], description: '要读哪一页，默认 puzzle。' },
  },
  output: { schema: { type: 'string' }, render: (_args, value) => textBlock(value) },
  async execute(args) {
    const svc = await service()
    if (args.page === 'ledger') {
      // 先读渲染好的整页；没渲染过（老数据）才退回到按分区给摘要。
      const rendered = typeof svc.board.read === 'function' ? await svc.board.read('ledger') : null
      if (rendered !== null) return rendered
      const state = svc.state
      const rounds = Object.values(state.rounds)
      if (rounds.length === 0) return '答案册页还没生成，也没有登记任何分区；先用 whalehunt_new_puzzle 的 round/expected 登记，或审一次回填让它落页。'
      const parts = []
      for (const round of rounds) parts.push((await svc.answersForRound({ round: round.round })).summary)
      return parts.join('\n')
    }
    if (args.page === 'ideas') {
      const items = svc.state.ideas.items
      if (items.length === 0) return '随笔页还是空的。'
      return items.slice(-30).map(item => `- ${item.id} [${item.scope}][${item.author}][${item.status}] ${item.body}`).join('\n')
    }
    if (args.puzzleId === undefined) throw new WhaleError(CODES.INVALID_BRIEF, '读题页要带 puzzleId。')
    const puzzleId = normalizePuzzleId(args.puzzleId)
    const binding = svc.state.bindings[puzzleId]
    if (binding === undefined) throw new WhaleError(CODES.INVALID_DRAFT, `${puzzleId} 还没建档。`)
    if (args.section === undefined) {
      return `题页 ${binding.pageRef}（${binding.kind}，状态 ${binding.status}）\n可用节：题面 / 风味文本 / 人的思路 / 鲸寻的理解 / 假设与验证 / 草稿区 / 结论候选 / 死路 / 收尾`
    }
    const read = await svc.board.readPuzzleSection({ puzzleId, section: args.section, kind: binding.kind })
    return read.content === null
      ? `「${args.section}」是空的，或页面里没有这个节。`
      : `## ${args.section}（${read.ref}）\n\n${read.content}`
  },
})

/** 写免审节工具。 */
const writeSectionTool = defineTool({
  name: 'whalehunt_write_section',
  description: '写题页的免审节（题面 / 风味文本 / 鲸寻的理解 / 死路 / 收尾）。「人的思路」只读，「结论候选」必须走审批——写错地方会被拒绝。题面只写文字：图要用 whalehunt_board_images 放进「题面图」，只写附件名或链接人看不到图。',
  parameters: {
    puzzleId: { type: 'string', required: true, description: '题号。' },
    section: { type: 'string', required: true, description: '节名：题面 / 风味文本 / 鲸寻的理解 / 死路 / 收尾。' },
    content: { type: 'string', required: true, description: '要写的内容（Markdown）。' },
    mode: { type: 'string', enum: ['append', 'replace'], description: '追加或替换，默认 append。' },
  },
  output: { schema: { type: 'string' }, render: (_args, value) => textBlock(value) },
  async execute(args) {
    const svc = await service()
    const result = await svc.writeSection(args)
    const looksLikeImageReference = args.section === '题面' && /附件:|https?:\/\//u.test(String(args.content ?? ''))
    return [
      lines([['已写入', `${result.section}（${result.ref}）`], ['版本', result.version]]),
      looksLikeImageReference
        ? '⚠️ 题面里出现了 附件: 或 URL——这些对人不是图（打开表格看不到）。题图要用 whalehunt_board_images 放进「题面图」块；附件名只留给派单。'
        : '',
    ].filter(Boolean).join('\n\n')
  },
})

/** 写草稿工具。 */
const writeDraftTool = defineTool({
  name: 'whalehunt_write_draft',
  description: '往「草稿区」追加一个草稿块（版本号每题递增）。回填审批指的就是某个草稿版本。',
  parameters: {
    puzzleId: { type: 'string', required: true, description: '题号。' },
    content: { type: 'string', required: true, description: '草稿正文（Markdown）。子会话原文照录，不要改写。' },
    author: { type: 'string', enum: ['mainloop', 'subagent', 'human'], description: '作者，默认 mainloop。' },
    source: { type: 'string', description: '来源：子会话 id、人或派单问题。' },
  },
  output: { schema: { type: 'string' }, render: (_args, value) => textBlock(value) },
  async execute(args) {
    const svc = await service()
    const draft = await svc.writeDraft(args)
    return lines([['草稿', `${draft.id}`], ['版本', `v${draft.version}`], ['状态', draft.status]])
  },
})

/** 派单工具。 */
const dispatchTool = defineTool({
  name: 'whalehunt_dispatch',
  description: '把题连同原图派给推理子会话（唯一允许"动脑"的地方）。meta 题只要给 metaRound，答案集会由工具自己取，不要手抄。',
  parameters: {
    puzzleId: { type: 'string', required: true, description: '题号。' },
    question: { type: 'string', required: true, description: '这一轮到底要它判断什么，一到三句。' },
    expect: { type: 'string', required: true, enum: ['hypothesis', 'verify_plan', 'answer_candidate', 'challenge'], description: '期望产出形状。' },
    materials: {
      type: 'array',
      required: true,
      description: '材料。图片必须是 附件:名称（原图），文字用 文档:题号/节，草稿用 草稿:vN。',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          kind: { type: 'string', required: true, enum: ['text', 'image', 'draft'] },
          ref: { type: 'string', required: true },
          note: { type: 'string' },
        },
      },
    },
    priorAttempts: { type: 'array', required: true, items: { type: 'string' }, description: '已试过但无效的方向（可以空数组，但必须给）。' },
    kind: { type: 'string', enum: ['puzzle', 'meta'], description: '题型，默认 puzzle。' },
    metaRound: { type: 'string', description: 'meta 题必填：本区名称，如 第2区。答案集由工具取，保证是原样返回。' },
    trigger: { type: 'string', enum: ['new_puzzle', 'new_clue', 'human_idea', 'human_forced'], description: '命中的派单规则；不给就按预算规则判断。' },
    includeGlobalIdeas: { type: 'boolean', description: '是否把通用范围与鲸寻自产的随笔也带上，默认否。' },
  },
  output: { schema: { type: 'string' }, render: (_args, value) => textBlock(value) },
  async execute(args, exec) {
    const svc = await service()
    const kind = args.kind ?? 'puzzle'
    let roundAnswers = null
    if (kind === 'meta') {
      if (args.metaRound === undefined) throw new WhaleError(CODES.INVALID_BRIEF, 'meta 题的派单必须给 metaRound，否则答案集得手抄——手抄是第二大的失真源。')
      roundAnswers = await svc.answersForRound({ round: args.metaRound })
      if (roundAnswers.missingCount > 0) {
        // 允许继续推，但必须把"还缺几题"顶到最前面，不能让它硬拼。
        roundAnswers = { ...roundAnswers, summary: `${roundAnswers.summary}（⚠️ 还缺 ${roundAnswers.missingCount} 题）` }
      }
    }
    const wanted = await svc.prepareIdeas({
      puzzleId: args.puzzleId,
      includeGlobal: args.includeGlobalIdeas === true,
      round: svc.state.bindings[normalizePuzzleId(args.puzzleId)]?.round,
    })
    const result = await svc.dispatch({
      puzzleId: args.puzzleId,
      question: args.question,
      expect: args.expect,
      materials: args.materials,
      priorAttempts: args.priorAttempts,
      kind,
      roundAnswers,
      ideas: [...wanted.active, ...wanted.discarded],
      trigger: args.trigger ?? null,
    }, { agent: exec.agent, signal: exec.signal, ctx: pluginCtx })
    if (!result.dispatched) {
      return lines([
        ['没有派单', result.reason],
        ['要汇报', result.mustReport ? '是（先汇报再决定）' : '否'],
      ])
    }
    return [
      lines([
        ['已派单', `${result.rule} → 子会话 ${result.sourceId}`],
        ['草稿', `${result.draftId}（v${result.draftVersion}）`],
      ]),
      result.structured === null ? '' : `结构化产出：\n${JSON.stringify(result.structured, null, 2)}`,
      result.anomalies.length === 0 ? '' : `⚠️ 不干净的地方：${result.anomalies.join('；')}`,
      result.notes.length === 0 ? '' : `备注：${result.notes.join('；')}`,
      '下一步：有 answerCandidate 就调 whalehunt_submit_conclusion（带上面那个子会话 id）。',
    ].filter(Boolean).join('\n\n')
  },
})

/** 提交结论工具。 */
const submitConclusionTool = defineTool({
  name: 'whalehunt_submit_conclusion',
  description: '提交一条结论候选。必须带推理子会话 id（人给的用 human:<openid>）——没有来源的结论会被拒绝写入。',
  parameters: {
    puzzleId: { type: 'string', required: true, description: '题号。' },
    answer: { type: 'string', required: true, description: '候选答案原文。' },
    subagentId: { type: 'string', required: true, description: '产出这条结论的推理子会话 id，或 human:<openid>。' },
    confidence: { type: 'number', description: '置信度 0~1。' },
    basis: { type: 'string', description: '为什么是它。' },
    evidence: { type: 'array', items: { type: 'string' }, description: '依据引用：哪张图哪一格、哪段草稿。' },
  },
  output: { schema: { type: 'string' }, render: (_args, value) => textBlock(value) },
  async execute(args) {
    const svc = await service()
    const result = await svc.submitConclusion(args)
    return [
      lines([
        ['已写入草稿', `${result.draftId}（v${result.draftVersion}）`],
        ['答案', `${result.answer} → ${result.normalized}（${result.len}）`],
        ['下一步', result.next],
      ]),
      result.notes.length === 0 ? '' : `注意：\n- ${result.notes.join('\n- ')}`,
    ].filter(Boolean).join('\n')
  },
})

/** 生成回填提案工具。 */
const proposeConclusionTool = defineTool({
  name: 'whalehunt_propose_conclusion',
  description: '生成回填提案并发到通道上等人回"过/驳回"。通过后主区与答案册会在同一次审批里一起落笔。',
  parameters: {
    puzzleId: { type: 'string', required: true, description: '题号。' },
    summary: { type: 'string', required: true, description: '一句话摘要：改哪几节、结论是什么。' },
    answer: { type: 'string', description: '要写进答案册的答案；不写就只回填主区。' },
    revealAnswer: { type: 'boolean', description: '是否允许在群里贴答案全文（已提交的题才开）。' },
  },
  output: { schema: { type: 'string' }, render: (_args, value) => textBlock(value) },
  async execute(args) {
    const svc = await service()
    const record = await svc.proposeConclusion(args)
    return lines([
      ['已提审', `${record.approvalId}（${record.puzzleId}，草稿 v${record.draftVersion}）`],
      ['摘要', record.summary],
      ['等', '人在群里回「过」或「驳回+理由」；超时要提醒'],
    ])
  },
})

/** 审批落账工具。 */
const answerApprovalTool = defineTool({
  name: 'whalehunt_answer_approval',
  description: '把群里的审批答复落账。幂等：同一条审批第二次判不会重复写。驳回必须带理由。',
  parameters: {
    approvalId: { type: 'string', required: true, description: '审批 id，如 ap-3。' },
    decisionText: { type: 'string', required: true, description: '人说的原话，如 "过" 或 "驳回，第三格看错了"。' },
    decidedBy: { type: 'string', required: true, description: '判定人 openid；人自己说的用 human:<openid> 也行。' },
  },
  output: { schema: { type: 'string' }, render: (_args, value) => textBlock(value) },
  async execute(args) {
    const svc = await service()
    const result = await svc.answerApproval({ approvalId: args.approvalId, text: args.decisionText, decidedBy: args.decidedBy })
    if (!result.changed) return `没改动：${result.note}`
    if (result.skillId !== undefined) {
      if (result.decision === 'reject') {
        return lines([['已驳回', result.skillId], ['下一步', '理由已记下，下次收尾别再原样提同一条']])
      }
      return lines([['已批准', result.skillId], ['文件', result.file ?? '（没写）']])
    }
    if (result.decision === 'reject') return lines([['驳回', result.reason], ['下一步', '理由已进草稿区，下一轮派单要带上它']])
    /** @type {Array<[string, unknown]>} */
    const rows = [
      ['已回填', result.approvalId],
      ['答案册', result.ledgerNote],
      ['主区版本', result.appliedVersion],
    ]
    if (result.ledgerPage !== undefined) {
      rows.push([
        '答案册页',
        result.ledgerPage.ok
          ? `${result.ledgerPage.ref}（版本 ${result.ledgerPage.version}）`
          : `没写成功：${result.ledgerPage.error}（账本已落，下次审批会重试）`,
      ])
    }
    return lines(rows)
  },
})

/** 答案集工具。 */
const answersForRoundTool = defineTool({
  name: 'whalehunt_answers_for_round',
  description: '取一个分区的答案集：应有几题、已确认/候选/空缺、缺哪几题。meta 推理的输入只认这个。',
  parameters: {
    round: { type: 'string', required: true, description: '分区，如 第2区。' },
    expected: { type: 'array', items: { type: 'string' }, description: '覆盖"应有"的题号列表。' },
  },
  output: { schema: { type: 'string' }, render: (_args, value) => textBlock(value) },
  async execute(args) {
    const svc = await service()
    const round = await svc.answersForRound(args)
    const rows = round.answers.map(item => `- ${item.puzzleId} ${item.title}：${item.raw} → ${item.normalized}（${item.len}）${item.status === '候选' ? '〔候选，可能是错的〕' : ''}`)
    return [
      round.summary,
      round.missingCount === 0 ? '' : `还缺 ${round.missingCount} 题：${round.missing.map(item => item.puzzleId).join('、')}。缺答案必须显式说出来，不许硬拼。`,
      rows.join('\n') || '（这个分区还没有任何答案）',
    ].filter(Boolean).join('\n\n')
  },
})

/** 随笔工具。 */
const noteIdeaTool = defineTool({
  name: 'whalehunt_note_idea',
  description: '记一条随笔（想法/死路）。必须带范围与状态——没有范围就没法筛，没法筛就只能整页推，等于没这个页。',
  parameters: {
    scope: { type: 'string', required: true, description: '范围：#3、第2区 或 通用。' },
    body: { type: 'string', required: true, description: '一句话想法。' },
    author: { type: 'string', enum: ['human', '鲸寻'], description: '谁记的，默认 human。' },
    status: { type: 'string', enum: ['生', '验', '废', '已升skill'], description: '状态，默认 生。已经排除了用 废。' },
  },
  output: { schema: { type: 'string' }, render: (_args, value) => textBlock(value) },
  async execute(args) {
    const svc = await service()
    const idea = await svc.recordIdea(args)
    return `记了 ${idea.id}，挂 ${idea.scope}（${idea.status}）。`
  },
})

/** 浏览器取题工具。 */
const browseTool = defineTool({
  name: 'whalehunt_browse',
  description: '接管已登录的浏览器（Chrome/Edge，CDP）取题：新开/切换页面并读文字与交互元素、点下一层、下载题图登记成原图附件、截图。端点没开时会按默认配置自动拉起本地 Edge，不用先跑脚本。',
  parameters: {
    action: { type: 'string', required: true, enum: ['probe', 'open', 'read', 'click', 'images', 'screenshot'], description: '要做什么。' },
    url: { type: 'string', description: 'open 用的地址。' },
    urlIncludes: { type: 'string', description: 'read/click/images/screenshot 时按 url 片段选页面。' },
    selector: { type: 'string', description: 'click 用的 CSS 选择器，优先于 text。' },
    text: { type: 'string', description: 'click 用的可见文字。' },
    name: { type: 'string', description: 'images/screenshot 的附件名前缀，派单里写 附件:<name>（images 会加 -01 后缀）。' },
    minWidth: { type: 'integer', description: 'images 时只取宽度 ≥ 这个值的图，默认 120（挡掉头像和图标）。' },
    maxChars: { type: 'integer', description: '正文上限，默认 12000。' },
  },
  output: { schema: { type: 'string' }, render: (_args, value) => textBlock(value) },
  async execute(args) {
    const port = peekSingleton('whalehunt:browser')
    if (port === undefined) throw new WhaleError(CODES.INVALID_BRIEF, '浏览器插件还没启动（whalehunt-browser 行）。')
    if (args.action === 'probe') {
      const probe = await port.probe()
      return probe.ok
        ? `可用。${probe.message}\n${probe.pages.map(page => `- ${page.title} ${page.url}`).join('\n')}`
        : `不可用：${probe.message}`
    }
    if (args.action === 'open') {
      if (args.url === undefined) throw new WhaleError(CODES.INVALID_BRIEF, 'open 需要 url。')
      return renderPageSnapshot(await port.open({ url: args.url, maxChars: args.maxChars }), '新开页面')
    }
    if (args.action === 'read') return renderPageSnapshot(await port.read({ urlIncludes: args.urlIncludes, maxChars: args.maxChars }), '当前页面')
    if (args.action === 'click') {
      const result = await port.click({ selector: args.selector, text: args.text, urlIncludes: args.urlIncludes })
      return result.clicked
        ? `点到了（${result.how}），现在在 ${result.url}。要取内容就再 action=read。`
        : `没点到：${result.url} 里没有匹配的元素。先 read 看一眼交互元素清单，别猜。`
    }
    if (args.action === 'images') {
      const saved = await port.saveImages({ urlIncludes: args.urlIncludes, name: args.name, minWidth: args.minWidth })
      if (saved.length === 0) {
        return '这页没有可取的图（宽 ≥ 阈值的 img 一个都没有）。要么题面是纯文字，要么图在 iframe/背景图里——先 action=read 看 iframes 数，再决定要不要截图。'
      }
      const ok = saved.filter(item => item.error === undefined)
      const failed = saved.filter(item => item.error !== undefined)
      return lines([
        ['取图', `${ok.length} 张成功，${failed.length} 张失败`],
        ...ok.map(item => [`#${item.name}`, `${item.width}×${item.height} → ${item.ref}${item.registered ? '（已登记原图）' : '（没登记上原图，只有文件）'}\n    文件：${item.path}`]),
        ...failed.map(item => [`#${item.name}`, `失败：${item.error}　${item.src}`]),
        ['派单写法', ok.length === 0 ? '没有可派单的图' : ok.map(item => `附件:${item.name}`).join('、')],
        ['放进白板', ok.length === 0 ? '' : `whalehunt_board_images（puzzleId, images: ${ok.map(item => `"附件:${item.name}"`).join(', ')}）——只写附件名，人打开表格看不到图`],
      ])
    }
    const shot = await port.screenshot({ urlIncludes: args.urlIncludes, name: args.name })
    return lines([
      ['截图', `${shot.bytes} 字节 → ${shot.path}`],
      ['附件名', shot.ref],
      ['能进派单', shot.registered ? '可以（已登记原图附件）' : '不行：当前没有 attachments 服务，这张图只能自己看，别当原图派单'],
      ['放进白板', `whalehunt_board_images（puzzleId, images: ["${shot.ref}"]）——只写附件名，人打开表格看不到图`],
    ])
  },
})

/**
 * 把页面快照渲染成模型能读的文本，并把"不干净的地方"顶出来。
 * @param {Record<string, any>} page 页面快照。
 * @param {string} label 标题。
 * @returns {string} 文本。
 */
function renderPageSnapshot(page, label) {
  const interactive = (page.interactive ?? []).slice(0, 30).map(item => `- ${item.tag}「${item.text}」${item.href === '' ? '' : ` → ${item.href}`}　(${item.selector})`)
  const images = page.images ?? []
  return [
    `${label}：${page.title}`,
    page.url,
    page.truncated ? `（正文超过 ${page.text.length} 字，已截断——需要更多就再让 read 一次或直接截图）` : '',
    page.iframes > 0 ? `⚠️ 页面里有 ${page.iframes} 个 iframe：题面可能在里面，正文可能不全（anomalies）。` : '',
    images.length > 0 ? `⚠️ 页面里有 ${images.length} 张图（≥60px）：文字读不到它们，题面可能在图里。要原图就 action=images 下载登记成附件，别用文字转述代替。` : '',
    '',
    page.text,
    images.length === 0 ? '' : `\n## 图片\n${images.map(image => `- ${image.width}×${image.height} ${image.alt === '' ? '(无 alt)' : image.alt}　${image.src}`).join('\n')}`,
    interactive.length === 0 ? '' : `\n## 可交互元素\n${interactive.join('\n')}`,
  ].filter(Boolean).join('\n')
}

/** 语料检索工具。 */
const corpusQueryTool = defineTool({
  name: 'whalehunt_corpus_query',
  description: '查离线语料库（诗词/成语/字典/词频等）。每条结果都带 source（库名@版本）；查不到就说查不到，别编。',
  parameters: {
    kind: { type: 'string', required: true, description: '库名，先用 whalehunt_corpus_catalog 看有哪些。' },
    query: { type: 'string', required: true, description: '查询内容。' },
    mode: { type: 'string', enum: ['exact', 'prefix', 'pattern', 'fuzzy'], description: '检索模式，默认 exact。' },
    limit: { type: 'integer', description: '命中上限，默认 20。' },
  },
  output: { schema: { type: 'string' }, render: (_args, value) => textBlock(value) },
  async execute(args) {
    const { corpusRegistry } = await import('../corpus/index.js')
    const registry = corpusRegistry()
    const kinds = registry.list()
    if (kinds.length === 0) {
      return '现在还没有可用的语料库（U7：数据源清单还没出）。这条要么用你的知识判断，要么联网确认——库里确实没有，不是我查失败。'
    }
    const { validateQuery } = await import('../core/corpus.js')
    const query = validateQuery(args, { kinds: kinds.map(item => item.kind) })
    const entry = kinds.find(item => item.kind === query.kind)
    const runner = entry?.query
    if (typeof runner !== 'function') {
      return `库 ${query.kind}（${entry?.source}）还没接上检索实现。别硬猜，先联网或换查法。`
    }
    const result = await runner(query)
    const rows = result.hits.map(hit => `- ${hit.key}：${hit.value}（${hit.source}）`)
    return [rows.join('\n') || '（没有命中）', result.notes].filter(Boolean).join('\n\n')
  },
})

/** 语料目录工具。 */
const corpusCatalogTool = defineTool({
  name: 'whalehunt_corpus_catalog',
  description: '列出有哪些离线语料库、各自支持什么检索模式。查语料前先看这个，别瞎猜库名。',
  parameters: {},
  output: { schema: { type: 'string' }, render: (_args, value) => textBlock(value) },
  async execute() {
    const { corpusRegistry } = await import('../corpus/index.js')
    return corpusRegistry().catalog()
  },
})

/** 登记原图附件工具。 */
const attachImageTool = defineTool({
  name: 'whalehunt_attach_image',
  description: '把一张本地图片登记成「原图附件」，之后就能写进 whalehunt_dispatch 的 materials（附件:名称）。这是让推理子会话看到原图的唯一方式——直接给文件路径它读不到。',
  parameters: {
    path: { type: 'string', required: true, description: '本地图片路径（png / jpg / webp / gif）。' },
    name: { type: 'string', description: '附件名；不给就自动生成。派单里写 附件:<name>。' },
  },
  output: { schema: { type: 'string' }, render: (_args, value) => textBlock(value) },
  async execute(args) {
    if (pluginCtx === undefined) throw new WhaleError(CODES.INVALID_BRIEF, '插件上下文还没就绪，登记不了图片。')
    const { saveLocalImage } = await import('../host/reasoner.js')
    const saved = await saveLocalImage(pluginCtx, { path: args.path, name: args.name })
    return [
      lines([
        ['已登记', `${saved.ref}（${saved.mediaType}，${saved.bytes} 字节）`],
        ['下一步', `派单时 materials 里写 {"kind":"image","ref":"${saved.ref}","note":"原图直发"}`],
        ['放进白板', `whalehunt_board_images（puzzleId, images: ["${saved.ref}"]）——只登记附件，人打开表格看不到图`],
      ]),
      '提醒：这一张现在是真的图像块，不是文字描述。派单后从子会话日志能看到 image 块。',
    ].join('\n')
  },
})

/**
 * 把题图放进白板（人看得见的那种）。
 *
 * 为什么单独一个工具：写节只写文字，`附件:名` 与 URL 对人不是图——他们打开表格看到的是
 * 一串认不出的引用。图片得走表格的插图接口，并且按行的像素尺寸排版，才能看清。
 */
const boardImagesTool = defineTool({
  name: 'whalehunt_board_images',
  description: '把题图真正放进题页末尾的「题面图」块，人打开白板就能看见。只把 附件:名 或 URL 写进题面等于没放——那是给派单用的引用，人看不见图。',
  parameters: {
    puzzleId: { type: 'string', required: true, description: '题号。' },
    images: {
      type: 'array',
      required: true,
      items: { type: 'string' },
      description: '按显示顺序给：附件:名（whalehunt_browse 的 images / whalehunt_attach_image 产出），或本地绝对路径。',
    },
    note: { type: 'string', description: '图块上方的补充说明（可选）。' },
  },
  output: { schema: { type: 'string' }, render: (_args, value) => textBlock(value) },
  async execute(args) {
    const svc = await service()
    const entries = Array.isArray(args.images) ? args.images : []
    if (entries.length === 0) throw new WhaleError(CODES.INVALID_BRIEF, '至少要给一张图：附件:名，或本地绝对路径。')
    if (entries.length > 40) throw new WhaleError(CODES.INVALID_BRIEF, `一次最多放 40 张（现在 ${entries.length} 张）：分批放，别把一次请求撑爆。`)
    const { imagePathRegistry, resolveImagePath } = await import('../host/reasoner.js')
    const prepared = []
    const problems = []
    for (const entry of entries) {
      const text = String(entry ?? '').trim()
      if (text === '') {
        problems.push('（空字符串）')
        continue
      }
      const attachmentName = text.startsWith('附件:') ? text.slice('附件:'.length).trim() : null
      const path = attachmentName === null ? text : resolveImagePath(attachmentName)
      if (path === null || path === '') {
        problems.push(`${text}：没有登记本地文件（先 whalehunt_browse action=images 下载，或直接给绝对路径）`)
        continue
      }
      let data
      try {
        data = await readFile(path)
      } catch (error) {
        problems.push(`${text}：读不了 ${path}（${/** @type {any} */ (error)?.code ?? error}）`)
        continue
      }
      const size = imageSize(data)
      if (size === null) {
        problems.push(`${text}：读不出图片尺寸（支持 png/jpeg/gif/webp/bmp）`)
        continue
      }
      prepared.push({
        name: attachmentName ?? basename(path).replace(/\.[^.]+$/u, ''),
        data,
        mediaType: mediaTypeOf(path),
        width: size.width,
        height: size.height,
      })
    }
    if (problems.length > 0) {
      const known = [...imagePathRegistry().keys()].slice(0, 12)
      throw new WhaleError(
        CODES.INVALID_BRIEF,
        `有 ${problems.length} 张没法放：${problems.join('；')}。${known.length === 0 ? '' : `现在登记过的附件名：${known.join('、')}。`}`,
      )
    }
    const result = await svc.addPuzzleImages({
      puzzleId: args.puzzleId,
      images: prepared,
      ...(args.note === undefined ? {} : { note: args.note }),
    })
    return [
      lines([
        ['已放上白板', `${result.inserted} 张 → ${result.ref}`],
        ['重复跳过', result.skipped === 0 ? '' : `${result.skipped} 张（同名图只放一次）`],
        ['图块位置', result.headingRow === null ? '' : `第 ${result.headingRow + 1} 行「题面图」往下`],
      ]),
      result.failed.length === 0
        ? ''
        : `⚠️ 这几张没放成：${result.failed.map(item => `${item.name}（${item.error}）`).join('；')}。同名重试即可，已放进去的不会重复。`,
      '人打开表格往下翻就能看到图；派单仍写 附件:名，不要用文字转述。',
    ].filter(Boolean).join('\n\n')
  },
})

/** 一致性校验工具（R18）。 */
const checkConsistencyTool = defineTool({
  name: 'whalehunt_check_consistency',
  description: '核对主区「结论候选」与答案册是否一致（R18）。有人绕过审批直接改页面时，这里会把漂移揪出来。',
  parameters: {
    puzzleId: { type: 'string', description: '只查一道题；不给就查全部已建档的题。' },
  },
  output: { schema: { type: 'string' }, render: (_args, value) => textBlock(value) },
  async execute(args) {
    const svc = await service()
    const state = svc.state
    /** @type {Array<Record<string, any>>} */
    let bindings
    if (args.puzzleId === undefined) {
      bindings = Object.values(state.bindings)
    } else {
      const id = normalizePuzzleId(args.puzzleId)
      const binding = state.bindings[id]
      if (binding === undefined) throw new WhaleError(CODES.INVALID_DRAFT, `${id} 还没建档。`)
      bindings = [binding]
    }
    /** @type {Array<{puzzleId: string, raw: string}>} */
    const mainArea = []
    const skipped = []
    for (const binding of bindings) {
      const read = await svc.board.readPuzzleSection({ puzzleId: binding.puzzleId, section: '结论候选', kind: binding.kind })
      const rows = parseConclusionRows(read.content)
      if (rows.length === 0) skipped.push(binding.puzzleId)
      for (const row of rows) mainArea.push({ puzzleId: binding.puzzleId, raw: row.raw })
    }
    const diffs = await svc.consistency(mainArea)
    if (diffs.length === 0) {
      const tail = skipped.length === 0 ? '' : `（${skipped.join('、')} 还没有结论行，跳过）`
      return `一致：${mainArea.length} 条主区结论与答案册逐条对上${tail}。`
    }
    const label = {
      mismatch: '说法不一致',
      'missing-in-ledger': '主区有、答案册没有',
      'missing-in-main': '答案册有、主区没有',
    }
    return [
      `发现 ${diffs.length} 处漂移：`,
      ...diffs.map(diff => `- ${diff.puzzleId}：${label[diff.kind] ?? diff.kind}（主区 ${diff.main ?? '—'} / 答案册 ${diff.ledger ?? '—'}）`),
      '下一步：主区有而答案册没有，说明有人绕过审批改了主区；答案册有而主区没有，说明回填没落到页上。两种都别自己改，先问人。',
    ].join('\n')
  },
})

/** 收尾工具（§5.4）：过程轨 + 0~3 条技巧草稿。 */
const closePuzzleTool = defineTool({
  name: 'whalehunt_close_puzzle',
  description: '一题收尾：把解题路径/死路/转折写进「收尾」节，0~3 条技巧草拟进草稿区，题目状态转「已解」。只草拟，不写 skill 文件（那要人审）。',
  parameters: {
    puzzleId: { type: 'string', required: true, description: '题号。' },
    summary: { type: 'string', description: '一两句复盘：这题到底怎么解出来的（或为什么放弃）。' },
    path: { type: 'array', items: { type: 'string' }, description: '解题路径，按发生顺序。' },
    turningPoints: { type: 'array', items: { type: 'string' }, description: '关键转折——哪一步之后方向变了。' },
    deadEnds: { type: 'array', items: { type: 'string' }, description: '走过的死路，从题页「死路」节抄。' },
    skills: {
      type: 'array',
      description: '0~3 条技巧草稿。三条门槛（可复用/有样例/有边界）缺一条会被拒。',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          name: { type: 'string', required: true, description: 'kebab-case，能当文件名。' },
          description: { type: 'string', required: true, description: '一句话：什么情况下用。' },
          when: { type: 'string', required: true, description: '题型特征 / 触发条件。' },
          steps: { type: 'array', required: true, items: { type: 'string' }, description: '做法，可执行的步骤。' },
          samples: { type: 'array', required: true, items: { type: 'string' }, description: '至少一道题的验证记录。' },
          boundaries: { type: 'array', required: true, items: { type: 'string' }, description: '什么时候不适用。' },
        },
      },
    },
    toolProposal: { type: 'string', description: '「建议做成工具」的提案（§5.4、D22）：写清输入/输出/调用示例/测试样例。' },
  },
  output: { schema: { type: 'string' }, render: (_args, value) => textBlock(value) },
  async execute(args) {
    const svc = await service()
    const result = await svc.closePuzzle(args)
    return [
      lines([
        ['已收尾', `${result.puzzleId} → ${result.status}`],
        ['收尾节', `${result.ref}（版本 ${result.pageVersion}）`],
        ['技巧草稿', result.skillDrafts.length === 0 ? '这一题没沉技巧（0 条）' : result.skillDrafts.map(item => `${item.id}（${item.name}）`).join('；')],
        ['工具提案', result.toolProposal === null ? '无' : '已写进收尾节，等人工审'],
      ]),
      result.skillDrafts.length === 0 ? '' : '下一步：把技巧草稿念给人听，人回「过」之后才进 skills/ 目录（我不会自己升格）。',
    ].filter(Boolean).join('\n\n')
  },
})

/** 技巧审工具（§10.2）：人回「过」之后把草稿落成 skills/<name>.md。 */
const reviewSkillTool = defineTool({
  name: 'whalehunt_review_skill',
  description: '把收尾时草拟的技巧草稿落账：通过才写 skills/<name>.md，驳回必须带理由。人没说「过」之前不许调用 approve。',
  parameters: {
    skillId: { type: 'string', required: true, description: '技巧草稿 id，形如 #T1#v6（收尾工具会给）。' },
    decision: { type: 'string', required: true, enum: ['approve', 'reject'], description: 'approve=过，reject=驳回（必须带 reason）。' },
    decidedBy: { type: 'string', description: '判定人；人自己说的用 human:<openid> 也行。' },
    reason: { type: 'string', description: '驳回理由（reject 必填）。' },
  },
  output: { schema: { type: 'string' }, render: (_args, value) => textBlock(value) },
  async execute(args) {
    const svc = await service()
    const result = await svc.reviewSkill(args)
    if (result.changed === false) return `没改动：${result.note}`
    if (result.decision === 'reject') {
      return lines([['已驳回', result.skillId], ['理由', result.reason], ['下一步', '理由已记下，下次收尾别再原样提同一条']])
    }
    return lines([
      ['已批准', `${result.skillId}（${result.name}）`],
      ['文件', result.file],
      ['下一步', '重启或下一次会话后，这条 skill 会被 skill-filesystem 当作可选技巧加载'],
    ])
  },
})

/** 全部工具，供 apply 统一注册。 */
export const TOOLS = Object.freeze([
  statusTool,
  newPuzzleTool,
  readBoardTool,
  writeSectionTool,
  writeDraftTool,
  closePuzzleTool,
  reviewSkillTool,
  dispatchTool,
  submitConclusionTool,
  proposeConclusionTool,
  answerApprovalTool,
  answersForRoundTool,
  noteIdeaTool,
  browseTool,
  attachImageTool,
  boardImagesTool,
  checkConsistencyTool,
  corpusQueryTool,
  corpusCatalogTool,
])

/**
 * 注册鲸寻的工具面。
 * @param {any} ctx 插件上下文。
 * @returns {void}
 */
export function apply(ctx) {
  pluginCtx = ctx
  for (const tool of TOOLS) ctx.tools.register(tool)
}
