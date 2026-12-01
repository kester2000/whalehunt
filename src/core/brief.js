/**
 * 派单契约（§6.2）。主循环 → 推理子会话的唯一入口。
 *
 * 这张契约的价值全在**拒绝**：它替主循环挡住了五种失真——转述图片、不交代死路、
 * 不说清楚要什么形状、整页推随笔、自己抄一遍 meta 答案集。所以校验失败时给的话
 * 要能让主循环下一轮自己改对。
 * @module @whalehunt/whalehunt/core/brief
 */
import { CODES, invariant, WhaleError } from './errors.js'
import { BRIEF_DISCARDED_LIMIT, BRIEF_IDEA_LIMIT, IDEA_STATUSES } from './ideas.js'
import { normalizePuzzleId } from './puzzle-id.js'

/** 派单要什么形状的产出。不说清，它会回你一篇感想。 */
export const EXPECTS = Object.freeze(['hypothesis', 'verify_plan', 'answer_candidate', 'challenge'])

/** 材料只允许这三种；图和草稿的引用前缀区分了"原图"与"文字描述"。 */
export const MATERIAL_KINDS = Object.freeze(['text', 'image', 'draft'])

/** 每种材料的引用前缀：`附件:` 才是原图，`文档:`/`草稿:` 只能是文字。 */
export const MATERIAL_REF_PREFIX = Object.freeze({
  text: '文档:',
  image: '附件:',
  draft: '草稿:',
})

/** 默认每次派单的 token 预算。 */
export const DEFAULT_MAX_TOKENS = 20000

/**
 * 校验一条材料，重点是挡住"用文字描述代替原图"（D11/R16）。
 * @param {Record<string, any>} material 材料项。
 * @param {number} index 序号，用于报错定位。
 * @returns {Record<string, any>} 规范化后的材料项。
 * @throws {WhaleError} 形状不对时抛 `INVALID_BRIEF`。
 */
function toMaterial(material, index) {
  const where = `materials[${index}]`
  invariant(material !== null && typeof material === 'object', CODES.INVALID_BRIEF, `${where} 必须是对象。`)
  const kind = material.kind
  invariant(MATERIAL_KINDS.includes(kind), CODES.INVALID_BRIEF, `${where}.kind 只能是 ${MATERIAL_KINDS.join(' / ')}，收到 ${JSON.stringify(kind)}。`)
  const ref = material.ref
  invariant(typeof ref === 'string' && ref !== '', CODES.INVALID_BRIEF, `${where}.ref 不能为空。`)
  const prefix = MATERIAL_REF_PREFIX[kind]
  invariant(
    ref.startsWith(prefix),
    CODES.INVALID_BRIEF,
    kind === 'image'
      ? `${where} 是图片材料，ref 必须指向原图附件（${prefix}img3 这种）。一段文字描述不能代替原图——转述即失真，而且失真不会被任何人发现。`
      : `${where} 的 ref 必须以 ${prefix} 开头，收到 ${JSON.stringify(ref)}。`,
    { index, kind, ref },
  )
  invariant(
    !(kind === 'image' && typeof material.transcript === 'string' && material.transcript !== ''),
    CODES.INVALID_BRIEF,
    `${where} 不许附上主循环自己的文字转述（transcript）；子会话要的是原图，图注可以走单独的 text 材料。`,
  )
  return {
    kind,
    ref,
    note: typeof material.note === 'string' ? material.note : '',
  }
}

/**
 * 校验筛选后的随笔条目：`废` 的必须带"已排除"，有效条目受 8 条硬上限约束。
 * @param {Array<Record<string, any>>} ideas 条目列表。
 * @returns {Array<Record<string, any>>} 规范化后的条目。
 * @throws {WhaleError} 上限被突破或状态非法时抛 `INVALID_BRIEF`。
 */
function toIdeas(ideas) {
  invariant(Array.isArray(ideas), CODES.INVALID_BRIEF, 'ideas 必须是数组（哪怕是空数组）。')
  const active = ideas.filter(idea => idea?.excluded !== true)
  invariant(
    active.length <= BRIEF_IDEA_LIMIT,
    CODES.INVALID_BRIEF,
    `有效随笔最多带 ${BRIEF_IDEA_LIMIT} 条，收到 ${active.length} 条；请先按范围与状态筛掉。`,
  )
  const discarded = ideas.filter(idea => idea?.excluded === true)
  invariant(
    discarded.length <= BRIEF_DISCARDED_LIMIT,
    CODES.INVALID_BRIEF,
    `死路最多带 ${BRIEF_DISCARDED_LIMIT} 条，收到 ${discarded.length} 条。`,
  )
  return ideas.map((idea, index) => {
    invariant(IDEA_STATUSES.includes(idea?.status), CODES.INVALID_BRIEF, `ideas[${index}].status 非法：${JSON.stringify(idea?.status)}。`)
    invariant(typeof idea.body === 'string' && idea.body.trim() !== '', CODES.INVALID_BRIEF, `ideas[${index}].body 不能为空。`)
    invariant(
      idea.status !== '废' || idea.excluded === true,
      CODES.INVALID_BRIEF,
      `ideas[${index}] 是「废」的，必须标 excluded: true 并写清为什么排除。`,
    )
    return {
      id: String(idea.id ?? `i-${index}`),
      scope: String(idea.scope ?? ''),
      status: idea.status,
      author: idea.author ?? 'human',
      body: idea.body.trim(),
      excluded: idea.excluded === true,
    }
  })
}

/**
 * 校验 meta 题带进来的答案集：必须是 `answers_for_round()` 的原样返回（D25）。
 * @param {Record<string, any>|null} roundAnswers 答案集。
 * @returns {Record<string, any>|null} 原样返回。
 * @throws {WhaleError} 形状不对时抛 `INVALID_BRIEF`。
 */
function toRoundAnswers(roundAnswers) {
  if (roundAnswers === null || roundAnswers === undefined) return null
  invariant(
    roundAnswers.kind === 'answers_for_round',
    CODES.INVALID_BRIEF,
    'roundAnswers 必须是 answers_for_round() 的原样返回（kind: "answers_for_round"），不许主循环自己抄一份——抄是这条链路里第二大的失真源。',
  )
  invariant(Array.isArray(roundAnswers.answers), CODES.INVALID_BRIEF, 'roundAnswers.answers 必须是数组。')
  invariant(typeof roundAnswers.missingCount === 'number', CODES.INVALID_BRIEF, 'roundAnswers 必须带 missingCount——缺几题和答案是啥一样重要。')
  return roundAnswers
}

/**
 * 组装并校验一份 Brief。
 * @param {{
 *   puzzleId: string,
 *   question: string,
 *   materials: Array<Record<string, any>>,
 *   ideas?: Array<Record<string, any>>,
 *   priorAttempts: string[],
 *   expect: string,
 *   roundAnswers?: Record<string, any>|null,
 *   budget?: {maxTokens?: number},
 *   kind?: 'puzzle'|'meta',
 * }} input 主循环给的原始参数。
 * @returns {Record<string, any>} 可发给子会话的 Brief。
 * @throws {WhaleError} 任一条硬约束不满足时抛 `INVALID_BRIEF`。
 */
export function buildBrief(input) {
  const puzzleId = normalizePuzzleId(input.puzzleId)
  const question = typeof input.question === 'string' ? input.question.trim() : ''
  invariant(question !== '', CODES.INVALID_BRIEF, 'question 不能为空：这一轮到底要它判断什么，一两句话说清楚。')
  invariant(Array.isArray(input.materials) && input.materials.length > 0, CODES.INVALID_BRIEF, 'materials 不能为空：至少要有题面或原图。')
  const materials = input.materials.map(toMaterial)
  invariant(
    Array.isArray(input.priorAttempts),
    CODES.INVALID_BRIEF,
    'priorAttempts 必填（可以是空数组）：不告诉它死过的路，它会高高兴兴重走一遍。',
  )
  const priorAttempts = input.priorAttempts.map(item => {
    invariant(typeof item === 'string' && item.trim() !== '', CODES.INVALID_BRIEF, 'priorAttempts 的每一项都必须是非空字符串。')
    return item.trim()
  })
  invariant(EXPECTS.includes(input.expect), CODES.INVALID_BRIEF, `expect 必填，且只能是 ${EXPECTS.join(' / ')}，收到 ${JSON.stringify(input.expect)}。`)
  const roundAnswers = toRoundAnswers(input.roundAnswers ?? null)
  const kind = input.kind ?? (roundAnswers === null ? 'puzzle' : 'meta')
  invariant(
    (kind === 'meta') === (roundAnswers !== null),
    CODES.INVALID_BRIEF,
    kind === 'meta'
      ? 'meta 题必须带 roundAnswers（本区答案集），否则它只能人肉抄答案。'
      : '只有 meta 题才带 roundAnswers；这题不是 meta。',
  )
  const maxTokens = input.budget?.maxTokens ?? DEFAULT_MAX_TOKENS
  invariant(Number.isInteger(maxTokens) && maxTokens > 0, CODES.INVALID_BRIEF, 'budget.maxTokens 必须是正整数。')
  return {
    puzzleId,
    kind,
    question,
    materials,
    ideas: toIdeas(input.ideas ?? []),
    roundAnswers,
    priorAttempts,
    expect: input.expect,
    budget: { maxTokens },
    createdAt: input.createdAt ?? new Date().toISOString(),
  }
}

/**
 * 子会话必须返回的字段，写进派单正文：不写清楚，它会回你一篇感想。
 *
 * 2026-12-01 实测教训：只写"返回一个 JSON"时，子会话可能改用 `send_message` 把结论发给父会话，
 * 而父会话只读 `structured_output`（`started.result.structured`）——于是白板上只剩"这一单白跑了"。
 * 所以这里必须把**提交渠道**也钉死，而不是只说内容形状。
 */
export const REPLY_CONTRACT = `请只返回一个 JSON 对象，字段如下（缺字段会被打回重来）：
{
  "expect": "与上面的 expect 相同",
  "sawWhat": ["依据：图 img3 第 3 行第 2 格是…（自报你看到了什么，人能核对）"],
  "hypotheses": [{"claim": "假设", "basis": "依据", "howToVerify": "验证方式", "confidence": 0.0}],
  "answerCandidate": {"answer": "候选答案", "confidence": 0.0, "basis": "为什么"} | null,
  "usedAnswers": ["meta 题必填：我用了哪几条答案（题号）"],
  "priorAttemptsStatus": [{"attempt": "原样抄回的死路", "status": "已排除 | 仍可能", "why": "判断依据"}],
  "anomalies": ["这次分析里哪里有缺口、哪里没看清"]
}

**提交渠道（必须照做）**：用 \`structured_output\` 工具把这个 JSON 交上去。
不要调用 \`send_message\`、不要给父会话发消息、也不要用普通文本回复——父会话只读
\`structured_output\`；走其它渠道等于没有提交，这一单会被当成白跑。`

/**
 * 把子会话的结构化产出渲染成人类可读的 Markdown。
 *
 * 为什么需要它：子会话用 `structured_output` 交结论时，**整个回合不会产生任何文字消息**——
 * 界面里看不到"回复"，父会话也取不到文本块。不把它渲染出来，白板上就只剩一句占位，
 * 人会以为子会话什么都没说，而其实结论就在那个 JSON 里。
 * @param {Record<string, any>|null} structured 结构化产出。
 * @returns {string} Markdown；没有可用内容时返回空串。
 */
export function renderStructuredReply(structured) {
  if (structured === null || typeof structured !== 'object') return ''
  const lines = []
  const candidate = structured.answerCandidate
  if (candidate !== null && typeof candidate === 'object' && typeof candidate.answer === 'string' && candidate.answer !== '') {
    const confidence = typeof candidate.confidence === 'number' ? candidate.confidence : '未给'
    lines.push(`**结论候选**：${candidate.answer}（置信度 ${confidence}）`)
    if (typeof candidate.basis === 'string' && candidate.basis !== '') lines.push(`- 依据：${candidate.basis}`)
  }
  if (Array.isArray(structured.sawWhat) && structured.sawWhat.length > 0) {
    lines.push('', '**它说它看到了什么**：')
    for (const item of structured.sawWhat) lines.push(`- ${item}`)
  }
  const hypotheses = Array.isArray(structured.hypotheses) ? structured.hypotheses : []
  if (hypotheses.length > 0) {
    lines.push('', '**假设**：')
    hypotheses.forEach((item, index) => {
      const claim = typeof item?.claim === 'string' ? item.claim : JSON.stringify(item)
      const confidence = typeof item?.confidence === 'number' ? `（${item.confidence}）` : ''
      lines.push(`${index + 1}. ${claim}${confidence}`)
      if (typeof item?.basis === 'string' && item.basis !== '') lines.push(`   - 依据：${item.basis}`)
      if (typeof item?.howToVerify === 'string' && item.howToVerify !== '') lines.push(`   - 怎么验：${item.howToVerify}`)
    })
  }
  if (Array.isArray(structured.priorAttemptsStatus) && structured.priorAttemptsStatus.length > 0) {
    lines.push('', '**对已有死路的判断**：')
    for (const item of structured.priorAttemptsStatus) {
      lines.push(`- ${item?.attempt ?? '（未注明）'}：${item?.status ?? '未判断'}${item?.why === undefined ? '' : `——${item.why}`}`)
    }
  }
  if (Array.isArray(structured.usedAnswers) && structured.usedAnswers.length > 0) {
    lines.push('', `**用到的答案**：${structured.usedAnswers.join('、')}`)
  }
  if (Array.isArray(structured.anomalies) && structured.anomalies.length > 0) {
    lines.push('', '**它自己报的缺口**：')
    for (const item of structured.anomalies) lines.push(`- ${item}`)
  }
  return lines.join('\n')
}

/**
 * 把 Brief 渲染成子会话看到的那段文字。图片材料另以图像块发送，这里只留引用与说明。
 * @param {Record<string, any>} brief 已校验的 Brief。
 * @returns {string} 派单正文。
 */
export function renderBrief(brief) {
  const lines = []
  lines.push(`# 派单：${brief.puzzleId}（${brief.kind === 'meta' ? 'meta 题' : '普通题'}）`)
  lines.push('')
  lines.push('## 这一轮要你判断什么')
  lines.push(brief.question)
  lines.push('')
  lines.push('## 材料')
  const attached = new Set((brief.resolvedMaterials ?? []).filter(item => item.ok === true).map(item => item.ref))
  for (const material of brief.materials) {
    const note = material.note === '' ? '' : `（${material.note}）`
    const marker = attached.has(material.ref) ? '（正文已附在下文）' : ''
    lines.push(`- [${material.kind}] ${material.ref}${note}${marker}`)
  }
  lines.push('')
  if (brief.kind === 'meta' && brief.roundAnswers !== null) {
    const round = brief.roundAnswers
    lines.push(`## 本区答案集（${round.summary}）`)
    for (const answer of round.answers ?? []) {
      const flag = answer.status === '候选' ? '〔候选，可能是错的〕' : ''
      lines.push(`- ${answer.puzzleId}${answer.title === '' ? '' : ` ${answer.title}`}：${answer.raw} → ${answer.normalized}（${answer.len}）${flag}`)
    }
    if ((round.missing ?? []).length > 0) {
      lines.push(`- 还缺 ${round.missingCount} 题：${round.missing.map(item => item.puzzleId).join('、')}`)
      lines.push('缺答案必须显式说出来，不许拿现有答案硬拼一句话。')
    }
    lines.push('')
  }
  if (brief.ideas.length > 0) {
    lines.push('## 随笔（已按范围与状态筛过）')
    for (const idea of brief.ideas) {
      const tag = idea.excluded ? '〔已排除〕' : `〔${idea.status}〕`
      lines.push(`- ${tag}[${idea.scope}][${idea.author}] ${idea.body}`)
    }
    lines.push('')
  }
  lines.push('## 已经试过、但无效的方向')
  if (brief.priorAttempts.length === 0) lines.push('- （还没有，这是第一轮）')
  else for (const attempt of brief.priorAttempts) lines.push(`- ${attempt}`)
  lines.push('')
  lines.push(`## 期望产出：${brief.expect}`)
  lines.push(REPLY_CONTRACT)
  return lines.join('\n')
}

/**
 * 解析子会话回来的结构化产出。宽容：先找 ```json 代码块，再退到整段解析。
 * @param {string} text 子会话的原始回复。
 * @returns {Record<string, any>} 解析出的对象。
 * @throws {WhaleError} 找不到 JSON 或不是对象时抛 `INVALID_BRIEF`，消息里说明期望形状。
 */
export function parseReply(text) {
  invariant(typeof text === 'string' && text.trim() !== '', CODES.INVALID_BRIEF, '子会话没有返回内容。')
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text)
  const candidates = []
  if (fenced !== null) candidates.push(fenced[1])
  candidates.push(text)
  for (const candidate of candidates) {
    const start = candidate.indexOf('{')
    const end = candidate.lastIndexOf('}')
    if (start === -1 || end <= start) continue
    try {
      const parsed = JSON.parse(candidate.slice(start, end + 1))
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed
    } catch {
      // 试下一个候选。
    }
  }
  throw new WhaleError(CODES.INVALID_BRIEF, '子会话的回复里找不到 JSON 对象；请按派单里约定的字段返回。', { preview: text.slice(0, 400) })
}

/**
 * 把一份 Brief 与它的产出折成 `Outcome`（§6.3）。`anomalies` 必填，工具必须说出哪里不干净。
 * @param {{
 *   ok?: boolean,
 *   summary?: string,
 *   evidence?: Array<Record<string, any>>,
 *   written?: Array<Record<string, any>>,
 *   cost?: {tokens?: number, wallMs?: number},
 *   anomalies: string[],
 * }} input 执行结果。
 * @returns {Record<string, any>} Outcome。
 * @throws {WhaleError} 缺 anomalies 时抛 `INVALID_BRIEF`。
 */
export function buildOutcome(input) {
  invariant(Array.isArray(input.anomalies), CODES.INVALID_BRIEF, 'anomalies 是必填字段：工具必须说出"这次执行哪里不干净"，否则主循环会把半成品当成品。')
  const summary = typeof input.summary === 'string' ? input.summary : ''
  return {
    ok: input.ok !== false,
    summary: [...summary].slice(0, 200).join(''),
    evidence: Array.isArray(input.evidence) ? input.evidence : [],
    written: Array.isArray(input.written) ? input.written : [],
    cost: {
      tokens: input.cost?.tokens ?? 0,
      wallMs: input.cost?.wallMs ?? 0,
    },
    anomalies: input.anomalies,
  }
}
