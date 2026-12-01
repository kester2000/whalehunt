/**
 * 白板（腾讯文档）的信息结构（§8）。这里只做**纯文本**：把领域对象渲染成一页 Markdown，
 * 以及校验页面骨架有没有被人手改坏（R4）。
 *
 * 工具写入前先校验骨架，缺节就拒绝写并报"请恢复模板"——因为写错位置比写失败更糟：
 * 结论落在"草稿区"里，人就以为它还没想清楚。
 * @module @whalehunt/whalehunt/core/template
 */
import { CODES, invariant, WhaleError } from './errors.js'
import { currentEntries, summarizeRound } from './ledger.js'
import { comparePuzzleId } from './puzzle-id.js'
import { GLOBAL_SCOPE, IDEA_STATUSES } from './ideas.js'

/** 题页固定骨架；节名由工具维护，人能改内容但不改节名。 */
export const PUZZLE_SECTIONS = Object.freeze([
  '风味文本',
  '题面',
  '人的思路',
  '鲸寻的理解',
  '假设与验证',
  '草稿区',
  '结论候选',
  '死路',
  '收尾',
])

/** meta 题的骨架：没有「题面」，换成「答案集」。 */
export const META_SECTIONS = Object.freeze([
  '答案集',
  '人的思路',
  '鲸寻的理解',
  '假设与验证',
  '草稿区',
  '结论候选',
  '死路',
  '收尾',
])

/**
 * 按 §8.4 的写入分级，把节归到"免审"与"必审"两档。
 * 判据只有一句：**人会不会因为这条内容而改变行动？会，就必须审。**
 */
export const SECTION_POLICY = Object.freeze({
  题面: 'free',
  风味文本: 'free',
  答案集: 'free',
  人的思路: 'readonly',
  鲸寻的理解: 'free',
  假设与验证: 'free',
  草稿区: 'free',
  死路: 'free',
  收尾: 'free',
  结论候选: 'approval',
})

/** 题页状态枚举（§8.1）。 */
export const PUZZLE_STATUSES = Object.freeze(['起草', '待审', '已回填', '暂停', '已解'])

/** 「结论候选」表的表头与分隔行；占位提示与逐行追加共用同一份，免得表头漂移。 */
export const CONCLUSION_TABLE_HEADER = Object.freeze([
  '| 答案 | 置信度 | 依据 | 状态 |',
  '|---|---|---|---|',
])

/**
 * 往「结论候选」表里**追加一行**，而不是再贴一整张表（§8.5）。
 *
 * 为什么要有它：`setSection` 的 append 是「空行 + 内容」，直接追加一整张表会让页面上
 * 留下两张表（第一张是建档时的空表头）；而只追加一行又会被空行截断、渲染不出表格。
 * 所以这里重排整节：表头 + 所有数据行 + 原有的非表格内容（审批戳等）。
 * @param {string|null} existing 该节现有正文。
 * @param {string} row 要追加的数据行。
 * @returns {string} 新的该节正文。
 */
export function appendConclusionRow(existing, row) {
  const rows = []
  const others = []
  for (const line of String(existing ?? '').split(/\r?\n/)) {
    const trimmed = line.trim()
    if (trimmed === '') continue
    if (!trimmed.startsWith('|')) {
      others.push(trimmed)
      continue
    }
    if (/^\|\s*答案\s*\|/.test(trimmed)) continue
    if (/^\|[\s:|-]+\|$/.test(trimmed)) continue
    rows.push(trimmed)
  }
  const added = String(row).trim()
  if (added !== '') rows.push(added)
  const table = [...CONCLUSION_TABLE_HEADER, ...rows].join('\n')
  return others.length === 0 ? table : `${table}\n\n${others.join('\n')}`
}

/**
 * 取某类题页应有的节列表。
 * @param {'puzzle'|'meta'} kind 题型。
 * @returns {readonly string[]} 节名列表。
 */
export function sectionsFor(kind) {
  return kind === 'meta' ? META_SECTIONS : PUZZLE_SECTIONS
}

/**
 * 校验一页 Markdown 的骨架是否完整。缺节就返回缺了哪些，由调用方拒绝写入。
 * @param {string} markdown 页面正文。
 * @param {'puzzle'|'meta'} kind 题型。
 * @returns {{ok: boolean, missing: string[], unexpected: string[]}} 校验结果。
 */
export function validateSkeleton(markdown, kind = 'puzzle') {
  const expected = sectionsFor(kind)
  const present = new Set()
  for (const line of String(markdown ?? '').split(/\r?\n/)) {
    const match = /^##\s+(.+?)\s*$/.exec(line)
    if (match !== null) present.add(match[1].trim())
  }
  const missing = expected.filter(name => !present.has(name))
  const unexpected = [...present].filter(name => !expected.includes(name))
  return { ok: missing.length === 0, missing, unexpected }
}

/**
 * 断言骨架完整，否则拒绝写入（R4）。
 * @param {string} markdown 页面正文。
 * @param {'puzzle'|'meta'} kind 题型。
 * @returns {void}
 * @throws {WhaleError} 缺节时抛 `SKELETON_MISSING`。
 */
export function assertSkeleton(markdown, kind = 'puzzle') {
  const result = validateSkeleton(markdown, kind)
  if (result.ok) return
  throw new WhaleError(
    CODES.SKELETON_MISSING,
    `页面缺少这些节：${result.missing.join('、')}。我不往结构坏掉的页面上写——请先恢复模板，否则结论可能落进「草稿区」，人就会以为我还没想清楚。`,
    result,
  )
}

/**
 * 判断某个节是否允许免审写入。
 * @param {string} section 节名。
 * @param {'puzzle'|'meta'} kind 题型。
 * @returns {{allowed: boolean, needsApproval: boolean, readonly: boolean}} 写权限。
 * @throws {WhaleError} 节名不存在时抛 `SKELETON_MISSING`。
 */
export function sectionPolicy(section, kind = 'puzzle') {
  const sections = sectionsFor(kind)
  invariant(sections.includes(section), CODES.SKELETON_MISSING, `「${section}」不是 ${kind} 题页的节；可选：${sections.join('、')}。`)
  const policy = SECTION_POLICY[section]
  return {
    allowed: policy !== 'readonly',
    needsApproval: policy === 'approval',
    readonly: policy === 'readonly',
  }
}

/**
 * 从页面里读某一节的内容。
 * @param {string} markdown 页面正文。
 * @param {string} section 节名。
 * @returns {string|null} 节内容（不含标题行）；节不存在时 null。
 */
export function readSection(markdown, section) {
  const lines = String(markdown ?? '').split(/\r?\n/)
  const start = lines.findIndex(line => new RegExp(`^##\\s+${escapeRegExp(section)}\\s*$`).test(line))
  if (start === -1) return null
  const rest = lines.slice(start + 1)
  const end = rest.findIndex(line => /^##\s+/.test(line))
  const body = end === -1 ? rest : rest.slice(0, end)
  return body.join('\n').trim()
}

/**
 * 写入某一节，支持追加与替换；其余节原样保留。
 * 写之前先校验骨架——结构坏掉的页面上，写入位置是不可信的（R4）。
 * @param {string} markdown 页面正文。
 * @param {string} section 节名。
 * @param {string} content 要写入的内容。
 * @param {{mode?: 'append'|'replace', kind?: 'puzzle'|'meta'}} [options] 写入模式与题型。
 * @returns {string} 新页面正文。
 * @throws {WhaleError} 骨架缺节时抛 `SKELETON_MISSING`。
 */
export function setSection(markdown, section, content, options = {}) {
  const kind = options.kind ?? 'puzzle'
  assertSkeleton(markdown, kind)
  const lines = String(markdown).split(/\r?\n/)
  const start = lines.findIndex(line => new RegExp(`^##\\s+${escapeRegExp(section)}\\s*$`).test(line))
  const head = lines.slice(0, start + 1)
  const rest = lines.slice(start + 1)
  const end = rest.findIndex(line => /^##\s+/.test(line))
  const tail = end === -1 ? [] : rest.slice(end)
  const existing = (end === -1 ? rest : rest.slice(0, end)).join('\n').trim()
  const hint = emptySectionHint(section).trim()
  // 占位提示不是内容：第一节真内容进来时应把它换掉，而不是把提示留在页面上。
  // 表格类占位（以 | 开头）例外——它是表头，得留着。
  const onlyPlaceholder = existing === hint && !hint.startsWith('|')
  const nextBody = options.mode === 'append' && existing !== '' && !onlyPlaceholder
    ? `${existing}\n\n${content.trim()}`
    : content.trim()
  const spacer = tail.length === 0 ? [] : ['']
  return [...head, '', nextBody, ...spacer, ...tail].join('\n').replace(/\n{3,}/g, '\n\n')
}

/**
 * 转义正则里的特殊字符（节名可能带括号）。
 * @param {string} text 原文。
 * @returns {string} 转义后的文本。
 */
function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * 渲染一页新的题页。
 * @param {{
 *   puzzleId: string,
 *   title?: string,
 *   kind?: 'puzzle'|'meta',
 *   link?: string,
 *   source?: string,
 *   difficulty?: string,
 *   status?: string,
 *   draftRef?: string,
 * }} input 题页信息。
 * @returns {string} Markdown 页面。
 */
export function renderPuzzlePage(input) {
  const kind = input.kind ?? 'puzzle'
  const title = input.title ?? '未命名'
  const status = input.status ?? '起草'
  const header = [
    `# ${input.puzzleId} ${title}`,
    '',
    `- 类型：${kind === 'meta' ? 'meta（输入是答案册，不是题面）' : 'puzzle'}`,
    `- 链接 / 来源 / 难度 / 状态：${input.link ?? '—'} / ${input.source ?? '—'} / ${input.difficulty ?? '—'} / ${status}`,
    input.draftRef === undefined ? null : `- 草稿区：${input.draftRef}`,
    '',
  ].filter(line => line !== null)
  const body = sectionsFor(kind).map(section => `## ${section}\n\n${emptySectionHint(section)}\n`)
  return [...header, ...body].join('\n')
}

/**
 * 每节的占位说明：既告诉人该写什么，也告诉模型别往这儿糊东西。
 * @param {string} section 节名。
 * @returns {string} 占位文本。
 */
export function emptySectionHint(section) {
  switch (section) {
    case '题面': return '（原文；题图用 whalehunt_board_images 放到页末「题面图」，这里只写文字，别写附件名或链接）'
    case '风味文本': return '（FT / flavor text：题面之外那段叙述，常藏解题提示；与正文分开抄，别把两段混在一起）'
    case '答案集': return '（本区答案由 answers_for_round() 注入，不需要人抄）'
    case '人的思路': return '（人写；按时间追加，不覆盖。鲸寻只读）'
    case '鲸寻的理解': return '（它对「人的思路」的复述 + 它不同意的地方 + 它的疑问）'
    case '假设与验证': return '| # | 假设 | 依据 | 验证方式 | 结果 | 状态 |\n|---|---|---|---|---|---|'
    case '草稿区': return '（长推理，按 DraftBlock 追加）'
    case '结论候选': return CONCLUSION_TABLE_HEADER.join('\n')
    case '死路': return '（试过但无效的方向 + 为什么无效——这一节比「正确路径」更值钱）'
    case '收尾': return '（解题路径复盘、沉了哪些技巧、提了什么工具提案）'
    default: return ''
  }
}

/**
 * 从「结论候选」节正文里解析出主区读到的结论行（R18 一致性校验的输入）。
 *
 * 只认数据行：跳过表头、分隔行、空行与占位 `—`。返回的是**人看得懂的原文**，
 * 不做规范化——规范化由 `checkConsistency` 自己做，免得两处规则漂移。
 * @param {string|null} markdown 「结论候选」节正文。
 * @returns {Array<{raw: string, cells: string[]}>} 数据行。
 */
export function parseConclusionRows(markdown) {
  const rows = []
  for (const line of String(markdown ?? '').split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed.startsWith('|')) continue
    if (/^\|\s*答案\s*\|/.test(trimmed)) continue
    if (/^\|[\s:|-]+\|$/.test(trimmed)) continue
    const cells = trimmed
      .replace(/^\|/, '')
      .replace(/\|$/, '')
      .split('|')
      .map(cell => cell.trim())
    if (cells.length === 0) continue
    const raw = cells[0]
    if (raw === '' || raw === '—') continue
    rows.push({ raw, cells })
  }
  return rows
}

/**
 * 渲染答案册整页（§8.5）。空缺必须显式留行——meta 时"缺哪几题"和"答案是啥"一样重要。
 * @param {{
 *   ledger: ReturnType<typeof import('./ledger.js').createLedger>,
 *   expected?: Array<{puzzleId: string, title?: string, round?: string}>,
 *   rounds?: Array<{round: string, expected?: string[]}>,
 * }} input 账本与"应有"清单。
 * @returns {string} 答案册 Markdown。
 */
export function renderLedgerPage(input) {
  const current = currentEntries(input.ledger)
  const rows = []
  const seen = new Set()
  for (const item of input.expected ?? []) {
    const entry = current.get(item.puzzleId)
    seen.add(item.puzzleId)
    if (entry === undefined) {
      rows.push(`| ${item.round ?? '—'} | ${item.puzzleId} | ${item.title ?? '—'} | —（未解） |  |  |  |  |  |`)
      continue
    }
    rows.push(ledgerRow(entry, item.title))
  }
  const rest = [...current.values()]
    .filter(entry => !seen.has(entry.puzzleId))
    .sort((a, b) => comparePuzzleId(a.puzzleId, b.puzzleId))
  for (const entry of rest) rows.push(ledgerRow(entry))
  const lines = [
    '# 答案册',
    '',
    '| 分区 | 题号 | 题名 | 原始答案 | 规范化 | 长度 | 状态 | 谁定的 | 何时 |',
    '|---|---|---|---|---|---|---|---|---|',
    ...rows,
    '',
    '## 分区小结',
  ]
  for (const round of input.rounds ?? []) {
    const summary = summarizeRound(input.ledger, round)
    lines.push(`- ${summary.round}：应有 ${summary.expected} / 已确认 ${summary.confirmed} / 候选 ${summary.candidate} / 空缺 ${summary.missing}`)
  }
  lines.push('', '## 历史（已推翻，只增不改）')
  const retired = input.ledger.entries.filter(entry => entry.status === '已推翻')
  if (retired.length === 0) lines.push('- （暂无）')
  else {
    for (const entry of retired) {
      lines.push(`- ${entry.puzzleId}：${entry.raw}（${entry.at}，被 ${entry.supersededBy ?? '新答案'} 推翻）`)
    }
  }
  return lines.join('\n')
}

/**
 * 渲染答案册的一行。
 * @param {Record<string, any>} entry 现役条目。
 * @param {string} [title] 覆盖题名。
 * @returns {string} 表格行。
 */
function ledgerRow(entry, title = undefined) {
  const name = title ?? entry.title ?? '—'
  return `| ${entry.round || '—'} | ${entry.puzzleId} | ${name === '' ? '—' : name} | ${entry.raw} | ${entry.normalized} | ${entry.len} | ${entry.status} | ${entry.provenance?.decidedBy ?? '鲸寻'} | ${entry.at} |`
}

/**
 * 渲染随笔页（§8.6）。分组顺序固定，`已升skill` 的移到最后并标明去了哪个 skill。
 * @param {ReturnType<typeof import('./ideas.js').createIdeaBook>} book 随笔本。
 * @returns {string} 随笔页 Markdown。
 */
export function renderIdeaPage(book) {
  /** @type {Record<string, string[]>} */
  const groups = { 生: [], 验: [], 废: [], 已升skill: [] }
  for (const idea of book.items) {
    const scope = idea.scope === GLOBAL_SCOPE ? '通用' : idea.scope
    const line = `- [${scope}][${idea.author}][${idea.at}] ${idea.body}`
    groups[idea.status]?.push(line)
  }
  const titles = {
    生: '## 待验证（生）',
    验: '## 已验证（验）',
    废: '## 已排除（废）',
    已升skill: '## 已升格（已归档）',
  }
  const lines = ['# 随笔', '']
  for (const status of IDEA_STATUSES) {
    lines.push(titles[status] ?? `## ${status}`)
    const items = groups[status] ?? []
    if (items.length === 0) lines.push('- （暂无）')
    else lines.push(...items)
    lines.push('')
  }
  return lines.join('\n').trimEnd() + '\n'
}

/**
 * 渲染"待审提案"摘要的一段 Markdown，供群里发（短）与文档里挂（长）共用。
 * @param {{
 *   approval: Record<string, any>,
 *   sections: string[],
 *   ledgerPlan?: {answer: string, normalized: string, len: number}|null,
 *   draftRef?: string,
 * }} input 提案。
 * @returns {string} 摘要。
 */
export function renderProposal(input) {
  const lines = [`# 回填提案 ${input.approval.puzzleId}（草稿 v${input.approval.draftVersion}）`, '']
  lines.push(`- 改哪几节：${input.sections.join('、')}`)
  if (input.ledgerPlan != null) {
    lines.push(`- 答案册：新增一条 ${input.ledgerPlan.answer} → ${input.ledgerPlan.normalized}（${input.ledgerPlan.len}）`)
  } else {
    lines.push('- 答案册：不写入')
  }
  if (input.draftRef !== undefined) lines.push(`- 草稿链接：${input.draftRef}`)
  lines.push('', input.approval.summary)
  return lines.join('\n')
}
