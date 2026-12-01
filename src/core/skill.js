/**
 * 经验沉淀（§6.7 `SkillDraft`、§10 技巧轨）。
 *
 * 这一层只认**人审得下去的形状**：可复用、有样例、有边界（§10.2 三条门槛）。
 * 它不写文件、不进 skill 目录——那是人审过之后的事（D22：工具只提提案，不自己升格）。
 * @module @whalehunt/whalehunt/core/skill
 */
import { CODES, invariant, WhaleError } from './errors.js'

/** skill 文件的三节（顺序固定，README 里也这么写）。 */
export const SKILL_SECTIONS = Object.freeze(['做法', '已验证的样例', '反例与边界'])

/** 一次收尾最多草拟几条技巧（§5.4：0~3 条）。 */
export const MAX_SKILLS_PER_CLOSE = 3

/**
 * 规范化技巧名：kebab-case，只留小写字母/数字/连字符。
 * @param {string} name 原始名字。
 * @returns {string} 规范化结果。
 */
export function normalizeSkillName(name) {
  return String(name ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64)
}

/**
 * 校验并构造一条技巧草稿。
 *
 * 三条门槛在这里强制：没有样例、没有边界、名字不可复用的，直接拒绝——
 * 放进草稿区的东西一定会被人看到，形状不对的会被当成"系统在乱写"。
 * @param {{
 *   name: string,
 *   description?: string,
 *   when?: string,
 *   steps?: string[],
 *   samples?: string[],
 *   boundaries?: string[],
 * }} input 技巧草稿。
 * @returns {{name: string, description: string, when: string, steps: string[], samples: string[], boundaries: string[], at: string}} 规范化后的草稿。
 * @throws {WhaleError} 形状不合格时抛 `INVALID_SKILL`。
 */
export function createSkillDraft(input) {
  const name = normalizeSkillName(input?.name)
  invariant(
    /^[a-z][a-z0-9-]*$/.test(name) && name.length >= 3,
    CODES.INVALID_SKILL,
    `技巧名要能当文件名用（小写字母开头、只含字母数字连字符、至少 3 个字符），收到 ${JSON.stringify(input?.name)}。`,
  )
  const description = String(input?.description ?? '').trim()
  invariant(
    description !== '',
    CODES.INVALID_SKILL,
    '技巧必须有 description：一句话说清"什么情况下用"，没有它就没人会想起来用它。',
  )
  const when = String(input?.when ?? '').trim()
  invariant(
    when !== '',
    CODES.INVALID_SKILL,
    '技巧必须写 when（题型特征 / 触发条件）——不写触发条件，模型就不知道什么时候该 load 它。',
  )
  const steps = toTextList(input?.steps, 'steps')
  invariant(
    steps.length > 0,
    CODES.INVALID_SKILL,
    '技巧必须写做法（steps）：至少一条可执行的步骤，否则它只是感想。',
  )
  const samples = toTextList(input?.samples, 'samples')
  invariant(
    samples.length > 0,
    CODES.INVALID_SKILL,
    '技巧必须有样例（samples）：至少一道题的验证记录。§10.2 的门槛是"可复用 + 有样例 + 有边界"，缺一条就不许进。',
  )
  const boundaries = toTextList(input?.boundaries, 'boundaries')
  invariant(
    boundaries.length > 0,
    CODES.INVALID_SKILL,
    '技巧必须写边界（boundaries）：写清什么时候不适用，否则它会在不该用的时候被用上。',
  )
  return {
    name,
    description,
    when,
    steps,
    samples,
    boundaries,
    at: new Date().toISOString(),
  }
}

/**
 * 把任意输入折成"非空字符串列表"；非数组按单条处理，空串丢弃。
 * @param {unknown} value 输入。
 * @param {string} field 字段名（报错定位用）。
 * @returns {string[]} 文本列表。
 * @throws {WhaleError} 类型不对时抛 `INVALID_SKILL`。
 */
function toTextList(value, field) {
  if (value === undefined || value === null) return []
  const items = Array.isArray(value) ? value : [value]
  const out = []
  for (const item of items) {
    invariant(
      typeof item === 'string',
      CODES.INVALID_SKILL,
      `${field} 里的每一条都得是字符串，收到 ${JSON.stringify(item)}。`,
    )
    const text = item.trim()
    if (text !== '') out.push(text)
  }
  return out
}

/**
 * 渲染成草稿区里的一段文本（给人审的版本，不是最终 skill 文件）。
 * @param {ReturnType<typeof createSkillDraft>} draft 技巧草稿。
 * @param {{puzzleId?: string}} [context] 来源题目。
 * @returns {string} Markdown。
 */
export function renderSkillDraftBlock(draft, context = {}) {
  const lines = [
    `**技巧草稿**：\`${draft.name}\``,
    `- description：${draft.description}`,
    `- when：${draft.when}`,
    '',
    '**做法**',
    ...draft.steps.map((step, index) => `${index + 1}. ${step}`),
    '',
    '**已验证的样例**',
    ...draft.samples.map(sample => `- ${sample}`),
    '',
    '**反例与边界**',
    ...draft.boundaries.map(boundary => `- ${boundary}`),
    '',
    `> 状态：未审。人在群里回「过」之后才会进 \`skills/${draft.name}.md\`（§10.2、D22）。${context.puzzleId === undefined ? '' : `来源：${context.puzzleId}。`}`,
  ]
  return lines.join('\n')
}

/**
 * 渲染「收尾」节（§5.4 过程轨）。
 *
 * 和技巧轨分开：这一节是给人复盘看的，允许长、允许带情绪；技巧轨要过三条门槛。
 * @param {{
 *   summary?: string,
 *   path?: string[],
 *   turningPoints?: string[],
 *   deadEnds?: string[],
 *   toolProposal?: string,
 * }} input 收尾内容。
 * @returns {string} Markdown。
 */
export function renderCloseSection(input) {
  const lines = []
  const summary = String(input.summary ?? '').trim()
  lines.push('### 收尾复盘', '')
  if (summary !== '') lines.push(summary, '')
  const block = (title, items, ordered) => {
    const list = (items ?? []).map(item => String(item).trim()).filter(item => item !== '')
    if (list.length === 0) return
    lines.push(`**${title}**`)
    list.forEach((item, index) => lines.push(ordered ? `${index + 1}. ${item}` : `- ${item}`))
    lines.push('')
  }
  block('解题路径', input.path, true)
  block('关键转折', input.turningPoints, false)
  block('死路', input.deadEnds, false)
  const proposal = String(input.toolProposal ?? '').trim()
  if (proposal !== '') lines.push('**建议做成工具**', proposal, '')
  return lines.join('\n').trim()
}

/**
 * 渲染成最终的 skill 文件（§6.7 格式）。**只在人审过之后调用**。
 * @param {ReturnType<typeof createSkillDraft>} draft 技巧草稿。
 * @returns {string} 文件内容。
 */
export function renderSkillFile(draft) {
  return [
    '---',
    `name: ${draft.name}`,
    `description: ${draft.description}`,
    `when: ${draft.when}`,
    '---',
    '',
    '## 做法',
    '',
    ...draft.steps.map((step, index) => `${index + 1}. ${step}`),
    '',
    '## 已验证的样例',
    '',
    ...draft.samples.map(sample => `- ${sample}`),
    '',
    '## 反例与边界',
    '',
    ...draft.boundaries.map(boundary => `- ${boundary}`),
    '',
  ].join('\n')
}
