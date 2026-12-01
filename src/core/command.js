/**
 * 群里指令的解析层（§4.5）。
 *
 * 定位：**确定性的快车道**，不是唯一入口。不是指令的 @ 消息照旧交给主循环；
 * 指令只负责那些"不该让模型猜"的动作——配置表格、看状态、审、查待审。
 *
 * 语法：斜杠 + 中文动词（`/配置`），全角 `／` 也收；指令名后面是参数原文。
 * 题目引用用「最长匹配已知题名」：`/推理 彩色楼梯 重点看第三行` 里，
 * `彩色楼梯` 命中本题库的题名，剩下的字当补充说明，不需要引号。
 * @module @whalehunt/whalehunt/core/command
 */
import { keyTitle } from './puzzle-key.js'

/**
 * 指令表。`executor` 决定谁来干：
 * - `code`：Host 代码直接执行（确定、便宜、可测）；
 * - `agent`：转成结构化任务交给主循环 agent（要开浏览器 / 要派单）。
 *
 * `gateExempt`：群还没配表格时是否放行。只有配置与帮助放行，其余一律回同一句提示。
 */
export const COMMANDS = Object.freeze([
  {
    id: 'config',
    name: '配置',
    executor: 'code',
    gateExempt: true,
    usage: '/配置 <腾讯文档表格链接>（不带参数=看当前配置）',
    summary: '绑定本群的腾讯文档表格；换表要回显旧→新并留痕。',
  },
  {
    id: 'status',
    name: '状态',
    executor: 'code',
    gateExempt: false,
    usage: '/状态',
    summary: '当前题、待审、预算、卡壳、表格链接，一屏看完。',
  },
  {
    id: 'pending',
    name: '待审',
    executor: 'code',
    gateExempt: false,
    usage: '/待审',
    summary: '列出所有待审（题名、摘要、等了多久、审批号）。',
  },
  {
    id: 'new',
    name: '新题',
    executor: 'agent',
    gateExempt: false,
    usage: '/新题 <链接> [题名]',
    summary: '从链接打开题目、抓题名并建档；抓不到题名会要求补题名。',
  },
  {
    id: 'reason',
    name: '推理',
    executor: 'agent',
    gateExempt: false,
    usage: '/推理 [题名] [补充说明]',
    summary: '跑完整一轮：派单给推理子会话、写草稿区、回群摘要。',
  },
  {
    id: 'approve',
    name: '过',
    executor: 'code',
    gateExempt: false,
    usage: '/过 [题名|审批号]',
    summary: '通过一条待审；只有一条待审时可以不带目标。',
  },
  {
    id: 'reject',
    name: '驳回',
    executor: 'code',
    gateExempt: false,
    usage: '/驳回 [题名|审批号] <理由>',
    summary: '驳回一条待审，理由必填（否则下一轮还是不知道错在哪）。',
  },
  {
    id: 'help',
    name: '帮助',
    executor: 'code',
    gateExempt: true,
    usage: '/帮助',
    summary: '指令总表与当前群的状态。',
  },
])

/** 指令名 → 定义。 */
const BY_NAME = new Map(COMMANDS.map(command => [command.name, command]))

/** 参数边界：题名后面跟这些字符就算题名结束。 */
const TARGET_BOUNDARY = /[\s,，。；;：:！!？?、（）()「」“”"'`~]/u

/**
 * 找一条指令定义。
 * @param {string} id 指令 id 或中文名。
 * @returns {Record<string, any>|null} 定义；不认识时返回 null。
 */
export function commandById(id) {
  const byId = COMMANDS.find(command => command.id === id)
  if (byId !== undefined) return byId
  return BY_NAME.get(id) ?? null
}

/**
 * 解析一条群消息是不是指令。
 *
 * 只认"消息开头就是斜杠"：`@鲸寻 /状态` 去掉 @ 之后以 `/` 开头才算，
 * `这个 /配置 有问题` 不算——指令必须是想让它执行的句子，不是讨论。
 * @param {string} text 去掉 @ 之后的正文。
 * @returns {{id: string, name: string, argText: string, raw: string}|null} 解析结果；不是指令时返回 null。
 */
export function parseCommand(text) {
  if (typeof text !== 'string') return null
  const body = text.replace(/／/g, '/').trim()
  if (!body.startsWith('/')) return null
  const withoutSlash = body.slice(1).trim()
  if (withoutSlash === '') return { id: 'unknown', name: '', argText: '', raw: body }
  const match = /^(\S+)\s*([\s\S]*)$/u.exec(withoutSlash)
  const name = match?.[1] ?? ''
  const argText = (match?.[2] ?? '').trim()
  const defined = BY_NAME.get(name)
  if (defined === undefined) return { id: 'unknown', name, argText, raw: body }
  return { id: defined.id, name: defined.name, argText, raw: body }
}

/**
 * 在参数里找题目引用：最长匹配已知题名，`#` 可省。
 *
 * 为什么用最长匹配而不是要求引号：题名是从页面标题抓来的，
 * 可能带空格与标点；让人每句都加引号，指令就没人用了。
 * @param {string} argText 指令后面的原文。
 * @param {Iterable<string>} keys 本群已知主键。
 * @returns {{target: string|null, rest: string, matched: string}} 目标、剩余文字、命中的字面。
 */
export function resolveTarget(argText, keys) {
  const text = String(argText ?? '')
  if (text.trim() === '') return { target: null, rest: '', matched: '' }
  /** @type {{key: string, candidate: string}[]} */
  const candidates = []
  for (const key of keys) {
    candidates.push({ key, candidate: key })
    const bare = keyTitle(key)
    if (bare !== key) candidates.push({ key, candidate: bare })
  }
  candidates.sort((left, right) => right.candidate.length - left.candidate.length)
  const trimmed = text.replace(/^[\s,，]+/u, '')
  const leadingHash = trimmed.startsWith('#')
  const probe = leadingHash ? trimmed.slice(1) : trimmed
  for (const item of candidates) {
    const candidate = item.candidate
    const matched = leadingHash ? `#${candidate}` : candidate
    const source = leadingHash ? probe : trimmed
    if (!source.startsWith(candidate)) continue
    const rest = source.slice(candidate.length)
    if (rest !== '' && !TARGET_BOUNDARY.test(rest[0])) continue
    return { target: item.key, rest: rest.replace(/^[\s,，。；;：:]+/u, '').trim(), matched }
  }
  return { target: null, rest: text.trim(), matched: '' }
}

/**
 * 从参数里取一个审批号（`ap-12`）。
 * @param {string} text 参数原文。
 * @returns {string|null} 审批号；没有时返回 null。
 */
export function findApprovalId(text) {
  const match = /(?:^|\s)(ap-\d+)(?=$|\s)/u.exec(String(text ?? ''))
  return match === null ? null : match[1]
}

/**
 * 在一段自由文本里找题目引用（可以在中间）：最长匹配已知题名。
 *
 * 与 {@link resolveTarget} 的差别：那个是"指令参数开头必须是目标"，
 * 这个是"群里随便聊时的一句话里提到了哪道题"——路由用。
 * @param {string} text 群消息正文。
 * @param {Iterable<string>} keys 本群已知主键。
 * @returns {{target: string|null, matched: string}} 命中的主键与字面。
 */
export function findTargetInText(text, keys) {
  const source = String(text ?? '')
  if (source === '') return { target: null, matched: '' }
  /** @type {{key: string, candidate: string}[]} */
  const candidates = []
  for (const key of keys) {
    candidates.push({ key, candidate: key })
    const bare = keyTitle(key)
    if (bare !== key) candidates.push({ key, candidate: bare })
  }
  candidates.sort((left, right) => right.candidate.length - left.candidate.length)
  for (const item of candidates) {
    const at = source.indexOf(item.candidate)
    if (at === -1) continue
    const before = at === 0 ? '' : source[at - 1]
    const after = source[at + item.candidate.length] ?? ''
    if (before !== '' && !TARGET_BOUNDARY.test(before)) continue
    if (after !== '' && !TARGET_BOUNDARY.test(after)) continue
    return { target: item.key, matched: item.candidate }
  }
  return { target: null, matched: '' }
}

/**
 * 指令总表（群里发 /帮助 用）。
 * @param {{configured?: boolean, sheetUrl?: string|null, puzzleCount?: number}} [context] 当前群上下文。
 * @returns {string} 帮助正文。
 */
export function helpText(context = {}) {
  const lines = ['我听得懂的指令：']
  for (const command of COMMANDS) {
    lines.push(`- ${command.usage}　${command.summary}`)
  }
  lines.push('')
  lines.push('题目这样引用：#题名 或直接写题名，写错它会拿已知题名做最长匹配；后面多写的字当补充说明。')
  lines.push('不是指令的 @ 消息照旧当讨论处理；审批也可以直接回「过」或「驳回+理由」。')
  lines.push(
    context.configured === true
      ? `本群表格：${context.sheetUrl ?? '（已配置）'}；已建题 ${context.puzzleCount ?? 0} 道。`
      : '本群还没配置表格：先发 /配置 <腾讯文档表格链接>。没配置之前我只回配置与帮助。',
  )
  return lines.join('\n')
}

/**
 * 未配置时的统一拦话。放行 /配置 与 /帮助 之外的一切指令都回这一句。
 * @returns {string} 提示。
 */
export function gateHint() {
  return '本群还没配置腾讯文档表格，先发：/配置 <腾讯文档表格链接>。配好之前只认 /配置 与 /帮助。'
}

/**
 * 不认识的指令。
 * @param {string} name 指令名。
 * @returns {string} 提示。
 */
export function unknownCommandHint(name) {
  return `不认识的指令：/${name || '（空）'}。发 /帮助 看全部指令。`
}

/**
 * 目标列不出来时的提示（多道题同时可推）。
 * @param {string[]} keys 候选主键。
 * @returns {string} 提示。
 */
export function ambiguousTargetHint(keys) {
  return `有好几道题可以动，说清是哪一道：${keys.join('、')}。`
}
