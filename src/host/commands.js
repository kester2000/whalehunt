/**
 * 指令执行器（§4.5）：确定性指令在这里落地，需要动手的指令转成结构化任务交给主循环。
 *
 * 三条规矩：
 * 1. **代码能算的不要问模型**：配置、状态、待审、审批全是本文件直接干的；
 * 2. **要浏览器/要派单的转任务**（`/新题`、`/推理`），任务文本写死动作与验收，不让模型自由发挥；
 * 3. **回执不刷屏**：一条消息一次回复，待审提醒搭在回执末尾，而不是另发主动消息。
 * @module @whalehunt/whalehunt/host/commands
 */
import {
  ambiguousTargetHint,
  findApprovalId,
  gateHint,
  helpText,
  resolveTarget,
  unknownCommandHint,
} from '../core/command.js'
import { CODES, WhaleError } from '../core/errors.js'
import { renderConfigReceipt, renderConfigView } from '../core/tenant-config.js'

/** `/待审` 一屏最多列几条（超出的只报数，避免一条消息被折叠）。 */
export const PENDING_LIST_LIMIT = 10

/** 长任务的"收到"回执（决定 19：先回收到，完成再回结果）。 */
export const ACK_NEW = '收到，正在打开链接抓题名（约 10–60 秒），完了叫你。'
export const ACK_REASON = '收到，开始跑一轮推理；派单可能要几分钟，完了叫你。'

/**
 * 本群所有主键。
 * @param {Record<string, any>} tenant 租户。
 * @returns {string[]} 主键列表。
 */
export function puzzleKeys(tenant) {
  return Object.keys(tenant.service.state.bindings ?? {})
}

/**
 * 待审记录列表。
 * @param {Record<string, any>} tenant 租户。
 * @returns {Array<Record<string, any>>} 待审。
 */
export function pendingApprovals(tenant) {
  return Object.values(tenant.service.state.approvals ?? {}).filter(record => record?.decision === null)
}

/**
 * 在推的题（既没回填也没废）。
 * @param {Record<string, any>} tenant 租户。
 * @returns {string[]} 主键列表。
 */
export function runningKeys(tenant) {
  const bindings = tenant.service.state.bindings ?? {}
  return Object.values(bindings)
    .filter(binding => binding.status !== '已回填' && binding.status !== '已废')
    .map(binding => binding.puzzleId)
}

/**
 * 待审提醒：不单发，搭在任何指令回执末尾（决定 20）。
 * @param {Record<string, any>} tenant 租户。
 * @returns {string} 提醒；没有超时待审时返回空串。
 */
export function pendingNote(tenant) {
  const status = tenant.service.status()
  const overdue = status.pendingApprovals.filter(item => item.overdue)
  if (overdue.length === 0) return ''
  const head = overdue.slice(0, 3).map(item => `${item.approvalId} ${item.puzzleId}`).join('、')
  return `（另有 ${overdue.length} 条待审超过 30 分钟：${head}${overdue.length > 3 ? '…' : ''}）`
}

/**
 * 把待审提醒拼到回执末尾。
 * @param {string} text 回执。
 * @param {Record<string, any>} tenant 租户。
 * @returns {string} 拼接后的回执。
 */
function withPendingNote(text, tenant) {
  const note = pendingNote(tenant)
  return note === '' ? text : `${text}\n${note}`
}

/**
 * `/状态` 的正文。
 * @param {Record<string, any>} tenant 租户。
 * @returns {string} 正文。
 */
export function statusText(tenant) {
  const status = tenant.service.status()
  const sheet = tenant.config?.sheet
  const lines = []
  lines.push(sheet?.url === undefined ? '本群表格：（还没配置）' : `本群表格：${sheet.url}`)
  if (status.puzzles.length === 0) {
    lines.push('还没有任何题。用 /新题 <链接> 建档。')
  } else {
    lines.push('在推：')
    for (const item of status.puzzles) {
      const budget = `派单 ${item.dispatches}｜轮次 ${item.rounds}`
      const round = item.round === '' ? '' : `（${item.round}）`
      const stuck = item.stuck ? `｜⚠️ ${item.hint}` : ''
      lines.push(`- ${item.puzzleId} ${item.title}${round}：${item.status}｜${budget}${stuck}`)
    }
  }
  const pending = status.pendingApprovals
  if (pending.length === 0) {
    lines.push('待审：无')
  } else {
    const first = pending[0]
    lines.push(`待审：${pending.length} 条（${first.approvalId} ${first.puzzleId} 已等 ${first.waitedMinutes} 分钟${first.overdue ? '，超时' : ''}）`)
  }
  for (const round of status.ledger) {
    const missing = round.missingPuzzles?.length > 0 ? `（缺 ${round.missingPuzzles.join('、')}）` : ''
    lines.push(`答案册 ${round.round}：应有 ${round.expected} / 已确认 ${round.confirmed} / 候选 ${round.candidate} / 空缺 ${round.missing}${missing}`)
  }
  lines.push(`数据目录：${status.dataDir}`)
  return lines.join('\n')
}

/**
 * `/待审` 的正文。
 * @param {Record<string, any>} tenant 租户。
 * @returns {string} 正文。
 */
export function pendingText(tenant) {
  const rows = pendingApprovals(tenant)
  if (rows.length === 0) return '现在没有待审。'
  const status = tenant.service.status()
  const overdueOf = new Map(status.pendingApprovals.map(item => [item.approvalId, item]))
  const lines = [`待审 ${rows.length} 条：`]
  for (const record of rows.slice(0, PENDING_LIST_LIMIT)) {
    const info = overdueOf.get(record.approvalId)
    const waited = info === undefined ? '' : `｜已等 ${info.waitedMinutes} 分钟${info.overdue ? '（超时）' : ''}`
    lines.push(`- ${record.approvalId} ${record.puzzleId} 草稿 v${record.draftVersion}：${record.summary}${waited}`)
  }
  if (rows.length > PENDING_LIST_LIMIT) lines.push(`…还有 ${rows.length - PENDING_LIST_LIMIT} 条`)
  lines.push('回「过」，或 /驳回 <理由>；目标不唯一时要带题名。')
  return lines.join('\n')
}

/**
 * 找这次审批要动哪一条。
 *
 * 顺序：显式审批号 > 题名/题号 > 只有一条待审。多条又没指明就报歧义，**不猜**。
 * @param {Array<Record<string, any>>} rows 待审。
 * @param {string} argText 参数原文。
 * @returns {{record: Record<string, any>|null, rest: string, ambiguous: string[]}} 结果。
 */
export function pickApproval(rows, argText) {
  const approvalId = findApprovalId(argText)
  if (approvalId !== null) {
    const record = rows.find(item => item.approvalId === approvalId) ?? null
    return { record, rest: String(argText).replace(approvalId, '').trim(), ambiguous: [] }
  }
  const keys = [...new Set(rows.map(item => item.puzzleId))]
  const resolved = resolveTarget(argText, keys)
  if (resolved.target !== null) {
    const matched = rows.filter(item => item.puzzleId === resolved.target)
    // 同一道题有多条待审：按最早的一条处理，剩下的下一句再说。
    const record = matched.sort((a, b) => String(a.requestedAt).localeCompare(String(b.requestedAt)))[0] ?? null
    return { record, rest: resolved.rest, ambiguous: [] }
  }
  if (rows.length === 1) return { record: rows[0], rest: String(argText).trim(), ambiguous: [] }
  return { record: null, rest: String(argText).trim(), ambiguous: keys }
}

/**
 * 执行一条指令。
 *
 * @param {{
 *   registry: import('./tenants.js').TenantRegistry,
 *   tenant: Record<string, any>|null,
 *   command: {id: string, name: string, argText: string, raw: string},
 *   event?: Record<string, any>,
 * }} input 依赖与指令。
 * @returns {Promise<{reply?: string, ack?: string, task?: string}>} 回执 / 先回一句 / 交给 agent 的任务。
 */
export async function executeCommand(input) {
  const { registry, tenant, command, event } = input
  const service = tenant?.service ?? null

  if (command.id === 'unknown') return { reply: unknownCommandHint(command.name) }

  if (command.id === 'help') {
    const configured = tenant !== null && registry.isConfigured(tenant.groupId)
    return {
      reply: helpText({
        configured,
        sheetUrl: tenant?.config?.sheet?.url ?? null,
        puzzleCount: tenant === null ? 0 : Object.keys(tenant.service.state.bindings ?? {}).length,
      }),
    }
  }

  if (command.id === 'config') {
    if (command.argText === '') {
      return { reply: renderConfigView({ ...(tenant?.config ?? {}), sheetUrl: tenant?.config?.sheet?.url ?? null }) }
    }
    if (tenant === null) throw new WhaleError(CODES.NOT_CONFIGURED, '还没有本群租户，先发一条任意消息建立租户。')
    const result = await registry.configure(tenant.groupId, {
      url: command.argText,
      by: senderNameOf(event),
      at: event?.receivedAt,
    })
    return { reply: renderConfigReceipt({ before: result.before, after: result.after, configuredBy: senderNameOf(event) }) }
  }

  // 以下都需要已配置的租户；闸门在通道层已经拦过，这里再兜一次底。
  if (tenant === null || service === null) return { reply: gateHint() }

  if (command.id === 'status') {
    await syncRounds(tenant)
    return { reply: withPendingNote(statusText(tenant), tenant) }
  }

  if (command.id === 'pending') {
    await syncRounds(tenant)
    return { reply: withPendingNote(pendingText(tenant), tenant) }
  }

  if (command.id === 'approve' || command.id === 'reject') {
    return { reply: withPendingNote(await decideFromGroup(registry, tenant, command, event), tenant) }
  }

  if (command.id === 'new') return { ack: ACK_NEW, task: buildNewPuzzleTask(command.argText) }

  if (command.id === 'reason') return buildReasonCommand(tenant, command.argText)

  return { reply: unknownCommandHint(command.name) }
}

/**
 * 从消息里取人名（没有就写"群友"）。
 * @param {Record<string, any>|undefined} event 入站事件。
 * @returns {string} 操作人。
 */
function senderNameOf(event) {
  const name = typeof event?.senderName === 'string' ? event.senderName.trim() : ''
  return name === '' ? '群友' : name
}

/**
 * 读题目总表，把分区同步进绑定（分区由人维护，机器只读）。
 * @param {Record<string, any>} tenant 租户。
 * @returns {Promise<void>} 完成。
 */
export async function syncRounds(tenant) {
  try {
    if (typeof tenant.board?.readIndex !== 'function') return
    const rows = await tenant.board.readIndex()
    if (rows.length === 0) return
    await tenant.service.applyIndexRounds(rows)
  } catch {
    // 总表读失败不影响指令本身：分区只是"更好的上下文"，不是硬依赖。
  }
}

/**
 * 处理 `/过` 与 `/驳回`。
 * @param {import('./tenants.js').TenantRegistry} registry 租户表。
 * @param {Record<string, any>} tenant 租户。
 * @param {{id: string, argText: string}} command 指令。
 * @param {Record<string, any>|undefined} event 入站事件。
 * @returns {Promise<string>} 回执。
 */
async function decideFromGroup(registry, tenant, command, event) {
  const rows = pendingApprovals(tenant)
  if (rows.length === 0) return '现在没有待审。'
  const picked = pickApproval(rows, command.argText)
  if (picked.record === null) {
    if (picked.ambiguous.length > 0) return ambiguousTargetHint(picked.ambiguous)
    return `找不到这条待审：${command.argText}。发 /待审 看有哪些。`
  }
  const reason = picked.rest.trim()
  if (command.id === 'reject' && reason === '') {
    return '驳回必须带理由，否则下一轮还是不知道错在哪：/驳回 <理由>。'
  }
  const text = command.id === 'approve' ? '过' : `驳回 ${reason}`
  const result = await tenant.service.answerApproval({
    approvalId: picked.record.approvalId,
    text,
    decidedBy: senderNameOf(event),
    sourceMsgId: event?.msgId,
  })
  return describeApprovalResult(result, picked.record)
}

/**
 * 审批结果 → 一句人话。
 * @param {Record<string, any>} result `answerApproval` 的返回。
 * @param {Record<string, any>} record 原待审记录。
 * @returns {string} 回执。
 */
export function describeApprovalResult(result, record) {
  if (result?.changed === false) return `没改动：${result.note ?? '这条已经判过了'}`
  if (result?.decision === 'reject') return `${record.puzzleId} 已驳回：${result.reason}`
  if (result?.decision === 'approve') {
    const ledger = result.ledgerNote === undefined ? '' : `，${result.ledgerNote}`
    return `${record.puzzleId} 已通过${ledger}。`
  }
  if (result?.kind === 'skill') return `技巧 ${result.skillId ?? ''} 已处理。`
  return `${record.approvalId} 已处理。`
}

/**
 * `/新题` → 交给主循环的任务文本。
 *
 * 题名从页面标题抓；抓不到就**拒绝建档**并让人补题名（决定 9），不许自己起名。
 * 这一步只建档，不派单——要推就 /推理。
 * @param {string} argText 参数原文。
 * @returns {string} 任务文本。
 */
export function buildNewPuzzleTask(argText) {
  const text = String(argText ?? '').trim()
  if (text === '') {
    return '【指令失败】/新题 需要链接：/新题 <链接> [题名]。'
  }
  const [link, ...titleParts] = text.split(/\s+/u)
  const title = titleParts.join(' ').trim()
  const lines = [
    '【指令】新建题目。按下面步骤做，做完回群一条。',
    `链接：${link}`,
    title === ''
      ? '题名：从页面标题抓（去掉 "- 站点名"、"| 比赛名" 这类后缀）；标题只是站点名/赛事名（比如就一个数字）时，改从正文里找真正的题目名（通常是风味文本前那行大标题）。'
      : `题名：用这个——${title}（不要改写成别的）。`,
    '步骤：',
    '1) whalehunt_browse action=open 打开链接；再 action=read 抓标题、风味文本与题面，顺便看页面里有几张图（read 会报「⚠️ 页面里有 N 张图」）。',
    '2) 题名拿不到（登录墙 / 纯 JS / 只有图片）就不要自己起名：回群一句「抓不到题名，把题名一起发我：/新题 <链接> <题名>」，然后结束。',
    title === ''
      ? '3) 建档：whalehunt_new_puzzle，puzzleId 用 "#" + 抓到的题名（题名从链接里读出的分区证据有就填 round，没有就留空）。'
      : '3) 建档：whalehunt_new_puzzle，puzzleId 用 "#" + 上面的题名；round 有证据才填。',
    '4) 用 whalehunt_write_section 抄原文：正文写进「题面」节；页面另有风味文本（FT——题面之外那段叙述，常藏提示）就单独写进「风味文本」节，别和正文混在一起。分不清哪段是 FT 就都写进题面，并在回执里说一句。题面里**只写文字**：不要写 附件:名、图片 URL 或「图见下」——人打开表格看不懂这些。',
    '5) 把题图**真正放进白板**（人看得见）：有 <img> 题图就 whalehunt_browse action=images 下载（name 用短前缀），再 whalehunt_board_images(puzzleId, images: ["附件:...", ...])，顺序按页面从上到下；纯图题 / 图在 iframe/背景图里就 action=screenshot 截一张再同样放进去。只把附件名写进题面不算放图。',
    '6) 回群一条：#题名 已建档 ＋ 链接 ＋ 你判断的题型（一句话）＋ 题图 N 张已放在题页末尾。',
    '这一步只建档，不要派单——要开推就等群里发 /推理。',
  ]
  return lines.join('\n')
}

/**
 * `/推理` → 交给主循环的任务文本；目标不唯一时直接回话，不猜。
 * @param {Record<string, any>} tenant 租户。
 * @param {string} argText 参数原文。
 * @returns {{reply?: string, ack?: string, task?: string}} 结果。
 */
export function buildReasonCommand(tenant, argText) {
  const keys = puzzleKeys(tenant)
  if (keys.length === 0) return { reply: '本群还没有任何题。先用 /新题 <链接> 建档。' }
  const resolved = resolveTarget(argText, keys)
  let target = resolved.target
  let extra = resolved.rest
  if (target === null && resolved.rest.trim() !== '') {
    // 参数像目标但没匹配上：别猜，也别把"不存在的题名"当成补充说明。
    if (/^[#＃]/u.test(resolved.rest.trim())) {
      return { reply: `没有这道题：${resolved.rest.trim().split(/\s+/u)[0]}。发 /状态 看现在有哪些。` }
    }
    extra = resolved.rest
  }
  if (target === null) {
    const running = runningKeys(tenant)
    if (running.length === 1) target = running[0]
    else if (running.length > 1) return { reply: ambiguousTargetHint(running) }
    else return { reply: '没有正在推的题；说清是哪一道：/推理 <题名>。' }
  }
  const binding = tenant.service.state.bindings?.[target] ?? null
  const budget = tenant.service.state.budgets?.[target] ?? null
  const max = tenant.service.policy?.maxDispatchesPerPuzzle ?? 12
  const dispatches = typeof budget?.dispatches === 'number' ? budget.dispatches : 0
  const lines = [
    '【指令】跑一轮推理（§5.2），做完回群一条摘要。',
    `目标：${target}${binding?.title === undefined ? '' : `（${binding.title}）`}`,
    `补充说明：${extra === '' ? '无' : extra}`,
    '步骤：',
    '1) 先 whalehunt_status 看这题的预算与卡壳；再 whalehunt_read_board 读「题面 / 人的思路 / 草稿区」。',
    '2) 用 whalehunt_dispatch 派单：brief 里带题面原文、需要参与推理的原图（附件:名）、筛过的随笔。',
    '3) 子会话结果用 whalehunt_write_draft 写进草稿区；不要自己写「结论候选」。',
    `4) 回群一条摘要：假设 / 置信度 / 下一步或死路。这题已派 ${dispatches} 次（默认上限 ${max}）。`,
    '预算：手动指令可以超出上限，但摘要里必须明说"已第 N 次派单，超过阈值 M"。',
  ]
  return { ack: ACK_REASON, task: lines.join('\n') }
}

/**
 * 供通道层做闸门判断：这条指令在未配置的群里能不能用。
 * @param {{id: string}} command 指令。
 * @param {boolean} configured 本群是否已配置。
 * @returns {{allowed: boolean, reply: string}} 判定与拦话。
 */
export function gateFor(command, configured) {
  if (configured) return { allowed: true, reply: '' }
  if (command.id === 'config' || command.id === 'help') return { allowed: true, reply: '' }
  return { allowed: false, reply: gateHint() }
}
