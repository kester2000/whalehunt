#!/usr/bin/env node
/**
 * P0 可行性探针（§13）。
 *
 * 只做**当前环境能做的**验证，其余明确报"阻塞 + 缺什么"，绝不把"应该能行"写成"通过"。
 * 用法：`node scripts/p0/run.mjs`
 */
import { readFile, mkdtemp, rm } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..', '..')
const home = process.env.DSH_HOME ?? join(process.env.USERPROFILE ?? '.', '.dsh')
const profileDir = process.env.DSH_PROFILE_DIR ?? join(home, 'profiles', 'desktop')

/** @type {Array<{name: string, status: 'ok'|'fail'|'blocked'|'warn', detail: string}>} */
const results = []

/**
 * 记一条探针结果。
 * @param {string} name 探针名。
 * @param {'ok'|'fail'|'blocked'|'warn'} status 结果。
 * @param {string} detail 说明。
 */
function record(name, status, detail) {
  results.push({ name, status, detail })
}

// 1. 领域核心
try {
  const core = await import('../../src/core/index.js')
  const answered = core.normalizeAnswer('THE ANSWER IS: No Time')
  if (answered.normalized !== 'NOTIME') throw new Error('规范化结果不对')
  const round = core.answersForRound(core.createLedger(), { round: '第2区', expected: ['#2-1'] })
  if (round.missingCount !== 1) throw new Error('空答案集应报缺 1 题')
  record('领域核心', 'ok', '规范化 + 答案集契约自检通过')
} catch (error) {
  record('领域核心', 'fail', /** @type {Error} */ (error).message)
}

// 2. 白板与编排（临时目录，不碰真实数据）
try {
  const { StateStore } = await import('../../src/host/state.js')
  const { LocalBoard } = await import('../../src/board/local.js')
  const { WhalehuntService } = await import('../../src/host/service.js')
  const dir = await mkdtemp(join(tmpdir(), 'whalehunt-p0-'))
  try {
    const store = await StateStore.open({ dir })
    const service = new WhalehuntService({
      store,
      board: new LocalBoard({ dir }),
      reasoner: { dispatch: async () => ({ sourceId: 'sa-p0', text: '探针产出', structured: { answerCandidate: { answer: 'TEST' } }, produced: 'answer_candidate' }) },
    })
    await service.registerPuzzle({ puzzleId: '#P0', title: '探针', round: '第1区', expected: ['#P0'] })
    const dispatched = await service.dispatch({
      puzzleId: '#P0', question: '探针题', expect: 'answer_candidate',
      materials: [{ kind: 'text', ref: '文档:#P0/题面' }], priorAttempts: [], trigger: 'new_puzzle',
    })
    await service.submitConclusion({ puzzleId: '#P0', answer: 'test', confidence: 0.9, subagentId: dispatched.sourceId })
    const approval = await service.proposeConclusion({ puzzleId: '#P0', summary: '探针回填', answer: 'TEST' })
    const applied = await service.answerApproval({ approvalId: approval.approvalId, text: '过', decidedBy: 'p0' })
    if (applied.decision !== 'approve') throw new Error('审批没通过')
    const round = await service.answersForRound({ round: '第1区' })
    if (round.confirmed !== 1) throw new Error('答案册没落账')
    record('编排闭环（本机）', 'ok', '建档 → 派单(mock) → 结论 → 提审 → 通过 → 主区+答案册')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
} catch (error) {
  record('编排闭环（本机）', 'fail', /** @type {Error} */ (error).message)
}

// 3. bundle 是否装进 profile
try {
  const manifest = JSON.parse(await readFile(join(profileDir, 'package.json'), 'utf8'))
  const linked = manifest?.dependencies?.['@whalehunt/whalehunt']
  if (linked === undefined) throw new Error('profile 里没有 @whalehunt/whalehunt')
  const stateFile = join(home, 'whalehunt', 'state.json')
  if (!existsSync(stateFile)) throw new Error('状态文件还没生成：Host 行可能没激活')
  JSON.parse(await readFile(stateFile, 'utf8'))
  record('bundle 与 Host 行', 'ok', `profile 已链接 ${linked}，状态文件就绪`)
} catch (error) {
  record('bundle 与 Host 行', 'fail', /** @type {Error} */ (error).message)
}

// 4. 推理子会话路由（U11）
// 只认进程内自检产物：`list_subagent_models` 会按会话授权路由过滤，读 patch 文本更不可靠。
try {
  const doctorPath = join(home, 'whalehunt', 'doctor.json')
  if (!existsSync(doctorPath)) throw new Error('没有 doctor.json：whalehunt-doctor 行没起来，或数据目录不对')
  const doctor = JSON.parse(await readFile(doctorPath, 'utf8'))
  const ids = (doctor.providers ?? []).map(provider => provider.id)
  const glm = doctor.routes?.['glm/glm-5.4']
  if (glm?.ok === true) {
    record('推理子会话路由（U11）', 'ok', `glm/glm-5.4 已注册，input=${JSON.stringify(glm.input)}；provider：${ids.join('、')}；凭据 ${doctor.credential?.configured === true ? `已配置（${doctor.credential.source}）` : '未配置'}`)
  } else {
    record('推理子会话路由（U11）', 'blocked', `glm/glm-5.4 解析失败：${glm?.error ?? '不在自检报告里'}。已注册：${ids.join('、') || '(none)'}`)
  }
} catch (error) {
  record('推理子会话路由（U11）', 'blocked', /** @type {Error} */ (error).message)
}

// 5. QQ 凭据（§4.1）
try {
  const patch = await readFile(join(root, 'cordis.patch.yml'), 'utf8')
  const hasCreds = /whalehunt-qq[\s\S]{0,200}?appId:\s*['"]?\d+/.test(patch)
  record('QQ 凭据（§4.1）', hasCreds ? 'ok' : 'blocked', hasCreds
    ? '已填 appId；跑 node scripts/p0/qq-token.mjs 再确认能换到 access_token'
    : 'cordis.patch.yml 里 whalehunt-qq.appId 还是空的；填上 appId/appSecret 再验')
} catch (error) {
  record('QQ 凭据（§4.1）', 'fail', /** @type {Error} */ (error).message)
}

// 6. 腾讯文档连接器（U1）
try {
  const installed = existsSync(join(profileDir, 'node_modules', '@deepseek-ai', 'dsh-tencent-docs'))
  record('腾讯文档（U1）', installed ? 'warn' : 'blocked', installed
    ? '连接器已安装，但 MCP server 当前是 disconnected：需要在 DSH 里登录/授权一次。接上后再定节点粒度（U1）'
    : '连接器没装')
} catch (error) {
  record('腾讯文档（U1）', 'fail', /** @type {Error} */ (error).message)
}

// 7. 浏览器 CDP 接管（D13/U2，Chrome/Edge 都行）
try {
  const { createBrowserPort } = await import('../../src/browser/index.js')
  const port = createBrowserPort({ dataDir: tmpdir() })
  const probe = await port.probe()
  if (probe.ok) record('浏览器 CDP（D13）', 'ok', `${probe.message}${probe.pages.slice(0, 3).map(page => `\n   · ${page.title} ${page.url}`).join('')}`)
  else record('浏览器 CDP（D13）', 'blocked', `${probe.message} 在 DSH 里调 whalehunt_browse 会按默认配置自动拉起本地 Edge；命令行兜底 node scripts/edge-cdp.mjs`)
} catch (error) {
  record('浏览器 CDP（D13）', 'fail', /** @type {Error} */ (error).message)
}

// 8. 审批能否长时间挂起（U3）
record('审批挂起（U3）', 'warn', '代码路径上可以（approval/request 无内部超时，只有 signal 能中止）；要实测一次 5 分钟以上的挂起。注意 Web 端 ui-approval 会先抢走请求，外部应答者要 prepend')

// 输出
const icon = { ok: '✅', fail: '❌', blocked: '⛔', warn: '⚠️ ' }
console.log('\n鲸寻 P0 探针\n' + '─'.repeat(60))
for (const item of results) {
  console.log(`${icon[item.status]} ${item.name}\n   ${item.detail}`)
}
const counts = results.reduce((acc, item) => ({ ...acc, [item.status]: (acc[item.status] ?? 0) + 1 }), {})
console.log('─'.repeat(60))
console.log(`通过 ${counts.ok ?? 0} / 阻塞 ${counts.blocked ?? 0} / 待验 ${counts.warn ?? 0} / 失败 ${counts.fail ?? 0}`)
if ((counts.fail ?? 0) > 0) process.exitCode = 1

/**
 * 读 profile 的 cordis.patch.yml 猜一下有哪些 LLM provider。
 * @returns {Promise<string[]>} provider 名。
 */
async function probeLlmProviders() {
  const patchPath = join(profileDir, 'cordis.patch.yml')
  if (!existsSync(patchPath)) return []
  const text = await readFile(patchPath, 'utf8')
  const names = [...text.matchAll(/^\s{6}([a-z0-9-]+):\s*$/gim)].map(match => match[1])
  if (names.length > 0) return [...new Set(names)]
  if (text.includes('deepseek')) return ['deepseek-account']
  return []
}

/**
 * 带超时的 JSON 请求。
 * @param {string} url 地址。
 * @param {number} timeoutMs 超时。
 * @returns {Promise<any>} JSON。
 */async function fetchJson(url, timeoutMs) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetch(url, { signal: controller.signal })
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    return await response.json()
  } finally {
    clearTimeout(timer)
  }
}
