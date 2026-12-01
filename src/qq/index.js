/**
 * QQ 通道插件（§4.1 + §4.5）——已在真群上验证过网关注册与事件形状（2026-12-01）。
 *
 * 负责：
 * - 配置缺 appId/appSecret 时**保持待命**，绝不去连；
 * - WebSocket 握手与 intents 订阅（`GROUP_AT_MESSAGE_CREATE` 与 `GROUP_MESSAGE_CREATE` 都接，
 *   后者只在 `mentions[].is_you` 时处理）；
 * - 入站图片"收到即落盘"并登记成原图附件；
 * - **指令层**：`/配置` `/状态` `/待审` `/新题` `/推理` `/帮助` `/过` `/驳回`；
 *   未配置表格的群只放行 `/配置` 与 `/帮助`（§4.5 的闸门）；
 * - 出站节流器（被动回复 5 次 / 60 分钟窗口，超限转主动消息）；
 * - 每群一个主循环会话（`groups/<群id指纹>/qq-session.json`），并挂进 `workspace` 对应的
 *   Workspace——挂上之后本地 GUI 侧栏能看到这条会话，可以实时围观它的执行过程。
 *
 * 这里刻意**不写假实现**：宁可让群消息收不到，也不要让主循环以为通道通了。
 * @module @whalehunt/whalehunt/qq
 */

import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { gateHint, parseCommand } from '../core/command.js'
import { normalizeInbound } from '../core/events.js'
import { executeCommand, gateFor } from '../host/commands.js'
import { attachmentRegistry, rememberImagePath } from '../host/reasoner.js'
import { defaultDataDir } from '../host/state.js'
import { peekSingleton } from '../shared/registry.js'
import { QQClient } from './client.js'
import { parseGroupAtMessage } from './protocol.js'

export const name = 'whalehunt-qq'

/**
 * 必须声明 inject 才能读 `ctx.whalehunt`：Cordis 里读未声明的服务会**抛错**，
 * 不是返回 undefined（troubleshooting #1 同一个坑）。声明后还会等 Host 服务就绪再激活，
 * 顺带避免"Host 的 async apply 还没跑完、QQ 先读不到服务"的竞态。
 */
export const inject = ['whalehunt']

/** 平台硬约束（§4.1 第 1 条）：被动回复 60 分钟内最多 5 次；主动消息群内 20 qpm。 */
export const LIMITS = Object.freeze({
  passiveRepliesPerWindow: 5,
  passiveWindowMs: 60 * 60 * 1000,
  activePerMinute: 20,
})

/** 一条群消息最多回多长（平台上限）。 */
export const MAX_REPLY_CHARS = 4500

/**
 * 出站节流器：把"一条逻辑消息"变成"一条平台能接受的发送"。
 * 逻辑与平台无关，所以可以单独测。
 */
export class OutboundThrottle {
  /**
   * @param {{now?: () => number, limits?: typeof LIMITS}} [options] 时钟与限额。
   */
  constructor(options = {}) {
    this.now = options.now ?? (() => Date.now())
    this.limits = { ...LIMITS, ...(options.limits ?? {}) }
    /** @type {Map<string, number[]>} msgId → 已用被动回复的时间戳 */
    this.passive = new Map()
    /** @type {number[]} 主动消息时间戳 */
    this.active = []
  }

  /**
   * 决定这次发送用被动回复还是主动消息。
   * @param {{msgId?: string|null}} input 被动回复要绑的消息 id。
   * @returns {{mode: 'passive'|'active', msgId: string|null, reason: string}} 发送方式。
   */
  pick(input = {}) {
    const now = this.now()
    this.active = this.active.filter(at => now - at < 60_000)
    const msgId = input.msgId ?? null
    if (msgId !== null) {
      const used = (this.passive.get(msgId) ?? []).filter(at => now - at < this.limits.passiveWindowMs)
      if (used.length < this.limits.passiveRepliesPerWindow) {
        used.push(now)
        this.passive.set(msgId, used)
        return { mode: 'passive', msgId, reason: `被动回复 ${used.length}/${this.limits.passiveRepliesPerWindow}` }
      }
      return { mode: 'active', msgId: null, reason: '被动回复超过 5 次上限，转主动消息' }
    }
    if (this.active.length >= this.limits.activePerMinute) {
      return { mode: 'active', msgId: null, reason: `主动消息已达 ${this.limits.activePerMinute} qpm，这条要合并或延后` }
    }
    this.active.push(now)
    return { mode: 'active', msgId: null, reason: '主动消息' }
  }
}

/**
 * 激活 QQ 通道。
 *
 * 没凭据时只登记状态、不产生任何网络行为；有凭据时连网关，把每条消息分到：
 * 指令（确定性快车道）、审批（裸词「过/驳回」）、自由文本（交给主循环）。
 * @param {any} ctx 插件上下文。
 * @param {{appId?: string, appSecret?: string, sandbox?: boolean, workspace?: string, agentPreset?: string}} config 行配置。
 * @returns {void|(() => void)} 清理函数。
 */
export function apply(ctx, config = {}) {
  // 凭据优先取配置，其次取环境变量——两者都不进仓库（凭据在 profile 覆盖层或进程环境里）。
  const appId = typeof config.appId === 'string' && config.appId !== '' ? config.appId : (process.env.QQ_APP_ID ?? '')
  const appSecret = typeof config.appSecret === 'string' && config.appSecret !== ''
    ? config.appSecret
    : (process.env.QQ_APP_SECRET ?? '')
  const configured = appId !== '' && appSecret !== ''
  const throttle = new OutboundThrottle()
  getState().configured = configured
  getState().throttle = throttle

  /**
   * 运行期状态：写进 `<数据目录>/qq-runtime.json`。
   *
   * 为什么要落盘：通道是**静默失败**的（没连上就不吭声），出问题时人只能干猜。
   * 这份文件把"插件加载了没有 / 服务拿到没有 / 网关连上没有 / 每个群的会话起来没有"写清楚。
   */
  const statusPath = join(process.env.WHALEHUNT_DATA_DIR ?? defaultDataDir(), 'qq-runtime.json')
  const runtime = {
    at: null,
    configured,
    serviceReady: false,
    clientState: 'idle',
    sessionId: null,
    lastError: null,
    lastEventAt: null,
    lastEventType: null,
    lastGroupOpenid: null,
    lastReplyAt: null,
    agentReady: false,
    agentSessionId: null,
    /** 会话有没有挂进 Workspace——没挂上，本地 GUI 的侧栏就看不到它。 */
    agentVisibleInGui: null,
    agentVisibilityError: null,
    lastAgentTurnAt: null,
    lastWakeAt: null,
    agentError: null,
    /** @type {Record<string, {configured: boolean, agentReady: boolean, lastEventAt: string|null}>} 群指纹 → 摘要 */
    groups: {},
  }
  const flushStatus = () => {
    runtime.at = new Date().toISOString()
    const text = `${JSON.stringify(runtime, null, 2)}\n`
    // 状态文件是诊断用的，写失败不能影响通道本身。
    return writeFile(statusPath, text, 'utf8').catch(() => undefined)
  }

  if (!configured) {
    ctx.logger?.info?.('whalehunt-qq: 没有配置 appId/appSecret，通道待命（不会去连 QQ）。用 `node scripts/p0/qq-token.mjs` 验凭据。')
    void flushStatus()
    return
  }

  // 服务代理把自己挂在 `whalehunt` 上；真正的租户表在 `whalehunt:tenants`。
  const registry = peekSingleton('whalehunt:tenants') ?? ctx.whalehunt?.registry ?? ctx.whalehunt?.tenants
  if (registry === undefined || typeof registry.ensure !== 'function') {
    runtime.lastError = '编排层服务还没就绪（拿不到租户表）'
    ctx.logger?.warn?.('whalehunt-qq: 编排层还没就绪（拿不到租户表），通道待命。')
    void flushStatus()
    return
  }
  runtime.serviceReady = true
  void flushStatus()

  /** 每个 msg_id 已用过的被动回复序号：同一个 msg_id + msg_seq 重复发会被平台判重。 */
  const sequences = new Map()
  const nextSeq = msgId => {
    const used = sequences.get(msgId) ?? 0
    sequences.set(msgId, used + 1)
    return used + 1
  }

  /** 给某个群发一条（节流 + 记录状态）。 */
  const sendToGroup = async (groupOpenid, content, msgId = null) => {
    const decision = throttle.pick({ msgId })
    try {
      await client.sendGroupMessage({
        groupOpenid,
        content: String(content).slice(0, MAX_REPLY_CHARS),
        msgId: decision.mode === 'passive' ? msgId : null,
        ...(decision.mode === 'passive' ? { msgSeq: nextSeq(msgId) } : {}),
      })
      runtime.lastReplyAt = new Date().toISOString()
      return { delivered: true, transport: 'qq', mode: decision.mode }
    } catch (error) {
      runtime.lastError = `回复失败：${error instanceof Error ? error.message : String(error)}`
      void flushStatus()
      return { delivered: false, transport: 'qq', reason: runtime.lastError }
    }
  }

  /** 回一条群消息（被动回复优先）。 */
  const sendReply = (parsed, content) => sendToGroup(parsed.groupOpenid, content, parsed.msgId)

  /**
   * 主循环回合的串行队列。
   *
   * 为什么串行：工具面靠"当前租户"落到正确的表上，两个群的回合交错时这个指针会漂。
   * 一个机器人进程一次只跑一个回合，换来的是"绝不写错表"。
   */
  const turnQueue = { tail: Promise.resolve() }

  /**
   * 取（必要时创建）本群的出站通道，并让编排层改用它。
   * @param {Record<string, any>} tenant 租户。
   * @returns {void}
   */
  const ensureTenantChannel = tenant => {
    if (tenant.qqChannel !== undefined) return
    tenant.qqChannel = {
      async send(text) {
        const decision = throttle.pick({ msgId: null })
        if (decision.reason.includes('已达')) return { delivered: false, transport: 'qq', reason: decision.reason }
        const result = await sendToGroup(tenant.groupId, text)
        return result
      },
    }
    tenant.service.useChannel(tenant.qqChannel)
  }

  /**
   * 取本群的主循环桥；没有就建一个（失败不阻塞通道）。
   * @param {Record<string, any>} tenant 租户。
   * @returns {Promise<{agent: any}|null>} 桥。
   */
  const ensureAgentBridge = async tenant => {
    if (tenant.agent !== null && tenant.agent !== undefined) return tenant.agent
    if (tenant.agentPromise !== undefined) return tenant.agentPromise
    tenant.agentPromise = setupAgentBridge({
      ctx,
      config,
      tenant,
      registry,
      runtime,
      flushStatus,
      send: text => sendToGroup(tenant.groupId, text).then(result => result.delivered ? { delivered: true } : result),
    })
      .then(bridge => {
        tenant.agent = bridge
        return bridge
      })
      .finally(() => {
        tenant.agentPromise = undefined
      })
    return tenant.agentPromise
  }

  /**
   * 把一段文本交给本群的主循环，回合结束后由 bridge 的 turn/end 回群。
   * @param {Record<string, any>} tenant 租户。
   * @param {string} text 要喂给 agent 的文本。
   * @param {Array<Record<string, any>>} [attachments] 落盘后的附件（原图块一起送）。
   * @returns {Promise<boolean>} 是否成功唤醒。
   */
  const wakeAgent = async (tenant, text, attachments = []) => {
    const bridge = await ensureAgentBridge(tenant)
    if (bridge === null || bridge === undefined) return false
    const content = [{ type: 'text', text }]
    for (const image of attachments) {
      const ref = attachmentRegistry().get(`qq-${image.sha256.slice(0, 12)}`)
      if (ref !== undefined) content.push({ type: 'image', attachment: ref })
    }
    const message = buildUserMessage(content)
    const run = async () => {
      registry.setCurrent(tenant.groupId)
      runtime.lastWakeAt = new Date().toISOString()
      try {
        await bridge.agent.followup(message)
      } catch (error) {
        registry.setCurrent(null)
        runtime.agentError = `唤醒主循环失败：${error instanceof Error ? error.message : String(error)}`
        void flushStatus()
        throw error
      }
      void flushStatus()
      return true
    }
    const next = turnQueue.tail.then(run, run)
    turnQueue.tail = next.then(() => undefined, () => undefined)
    try {
      return await next
    } catch {
      return false
    }
  }

  /**
   * 处理一条指令。
   * @param {Record<string, any>} tenant 租户。
   * @param {ReturnType<typeof parseCommand>} command 指令。
   * @param {Record<string, any>} parsed 入站原料。
   * @returns {Promise<void>} 完成。
   */
  const handleCommand = async (tenant, command, parsed) => {
    const gate = gateFor(command, registry.isConfigured(tenant.groupId))
    if (!gate.allowed) {
      await sendReply(parsed, gate.reply)
      return
    }
    // 指令也要去重：平台重投会让 `/过` 落两次账。
    const claimed = await tenant.service.claimEvent({ eventId: parsed.eventId, msgId: parsed.msgId })
    if (claimed.duplicate) return
    let result
    try {
      result = await executeCommand({
        registry,
        tenant,
        command,
        event: { ...parsed, receivedAt: parsed.receivedAt },
      })
    } catch (error) {
      // 指令失败要说清原因（链接不对、权限、白板连不上），不能静默。
      await sendReply(parsed, error instanceof Error ? error.message : String(error))
      return
    }
    if (result.ack !== undefined) await sendReply(parsed, result.ack)
    if (result.reply !== undefined && result.reply !== '') await sendReply(parsed, result.reply)
    if (result.task !== undefined) {
      const woke = await wakeAgent(tenant, result.task)
      if (!woke && result.ack === undefined) {
        await sendReply(parsed, '主循环没起来（qq-runtime.json 里有 agentError），这条指令没执行。')
      }
    }
  }

  const client = new QQClient({
    appId,
    appSecret,
    logger: ctx.logger,
    onDispatch: async payload => {
      runtime.lastEventAt = new Date().toISOString()
      runtime.lastEventType = String(payload?.t ?? '')
      const parsed = parseGroupAtMessage(payload)
      if (parsed === null) return
      runtime.lastGroupOpenid = parsed.groupOpenid
      getState().lastGroupOpenid = parsed.groupOpenid
      runtime.groups[hashGroup(parsed.groupOpenid)] = {
        configured: false,
        agentReady: false,
        lastEventAt: runtime.lastEventAt,
      }
      void flushStatus()
      let tenant
      try {
        tenant = await registry.ensure(parsed.groupOpenid)
      } catch (error) {
        runtime.lastError = `租户初始化失败：${error instanceof Error ? error.message : String(error)}`
        void flushStatus()
        return
      }
      ensureTenantChannel(tenant)
      const summary = runtime.groups[hashGroup(parsed.groupOpenid)]
      summary.configured = registry.isConfigured(parsed.groupOpenid)

      const command = parseCommand(parsed.text)
      if (command !== null) {
        await handleCommand(tenant, command, parsed)
        summary.agentReady = tenant.agent !== null && tenant.agent !== undefined
        void flushStatus()
        return
      }

      // 自由文本：未配置的群一律拦在闸门外面（决定 4）。
      if (!registry.isConfigured(parsed.groupOpenid)) {
        await sendReply(parsed, gateHint())
        return
      }

      const attachments = []
      for (const image of parsed.images) {
        try {
          attachments.push(await landImage(image, tenant.dir, ctx))
        } catch (error) {
          ctx.logger?.warn?.(`whalehunt-qq: 入站图片落盘失败：${error instanceof Error ? error.message : String(error)}`)
        }
      }
      let event
      try {
        event = normalizeInbound({ ...parsed, attachments })
      } catch {
        // 既没有文字也没有附件的空事件不进气。
        return
      }
      const result = await tenant.service.handleInbound(event)
      if (result.ignored === true) return
      // 审批答复由编排层直接落账，不需要叫醒主循环。
      if (result.approval !== null && result.approval !== undefined) {
        const reply = composeReply(result)
        if (reply !== '') await sendReply(parsed, reply)
        return
      }
      const woke = await wakeAgent(tenant, formatGroupMessage(parsed, attachments), attachments)
      if (!woke) {
        const reply = composeReply(result)
        await sendReply(parsed, reply === '' ? '主循环没起来，这条先记着（qq-runtime.json 里有 agentError）。' : reply)
      }
      summary.agentReady = tenant.agent !== null && tenant.agent !== undefined
      void flushStatus()
    },
  })

  client.start().then(() => {
    runtime.clientState = client.state
    runtime.sessionId = typeof client.session?.id === 'string' ? client.session.id.slice(0, 8) : null
    void flushStatus()
  }).catch(error => {
    runtime.lastError = error instanceof Error ? error.message : String(error)
    runtime.clientState = client.state
    void flushStatus()
    ctx.logger?.warn?.(`whalehunt-qq: 连接失败（通道保持待命，不会假装已连）：${runtime.lastError}`)
  })
  getState().client = client

  return () => {
    client.stop()
    getState().client = null
  }
}

/**
 * 群 openid 的短指纹（只用于诊断文件，不参与业务）。
 * @param {string} groupOpenid 群 id。
 * @returns {string} 8 位十六进制。
 */
function hashGroup(groupOpenid) {
  return createHash('sha256').update(String(groupOpenid), 'utf8').digest('hex').slice(0, 8)
}

/**
 * 把一张入站图片落盘，并尽量登记成「原图附件」。
 *
 * 平台图片 URL 有时效（R9），所以收到就下载；`sha256` 既用于去重也用于文件名。
 * @param {{url: string, filename: string, contentType: string}} image 图片。
 * @param {string} dir 本群的数据目录。
 * @param {any} ctx 插件上下文（可能没有 attachments 服务）。
 * @returns {Promise<{kind: 'image', localPath: string, sha256: string, mime: string}>} 附件。
 */
async function landImage(image, dir, ctx) {
  const response = await fetch(image.url)
  if (!response.ok) throw new Error(`下载图片失败：HTTP ${response.status}`)
  const bytes = Buffer.from(await response.arrayBuffer())
  const sha = createHash('sha256').update(bytes).digest('hex')
  const attachmentsDir = join(dir, 'attachments')
  await mkdir(attachmentsDir, { recursive: true })
  const localPath = join(attachmentsDir, `${sha.slice(0, 16)}.png`)
  await writeFile(localPath, bytes)
  // 登记原图附件：读 ctx.attachments 在 Cordis 里可能抛错，所以整段包 try。
  const name = `qq-${sha.slice(0, 12)}`
  // 路径先记：没有 attachments 服务时图进不了派单，但仍然可以放进白板给人看。
  rememberImagePath(name, localPath)
  try {
    const attachments = ctx?.attachments
    const saveImage = attachments?.saveImage
    if (typeof saveImage === 'function') {
      const ref = await saveImage.call(attachments, { data: new Uint8Array(bytes), mediaType: image.contentType, name })
      attachmentRegistry().set(name, ref)
    }
  } catch {
    // 没有 attachments 服务：图已落盘，但这一张不能作为原图进派单
  }
  return { kind: 'image', localPath, sha256: sha, mime: image.contentType }
}

/**
 * 把编排层的处理结果压成一条群消息（一轮最多一条，不刷屏）。
 * @param {Record<string, any>} result `service.handleInbound` 的返回。
 * @returns {string} 消息正文；没话说时返回空串。
 */
export function composeReply(result) {
  const approval = result?.approval
  if (approval !== null && approval !== undefined) {
    if (approval.ambiguous === true) return approval.note ?? '同时有多条待审，请带上题号再回一次。'
    if (approval.changed === false) return `没改动：${approval.note ?? '这条已经判过了'}`
    if (approval.decision === 'reject') return `${approval.approvalId ?? ''} 已驳回：${approval.reason ?? ''}`.trim()
    if (approval.decision === 'approve') return `${approval.approvalId ?? ''} 已回填。`.trim()
  }
  const declaration = typeof result?.declaration === 'string' ? result.declaration : ''
  return declaration
}

/**
 * 把入站群消息压成主循环 agent 能读的一段话。
 * @param {Record<string, any>} parsed 入站原料。
 * @param {Array<Record<string, any>>} [attachments] 落盘后的附件。
 * @returns {string} 有出处的消息正文。
 */
export function formatGroupMessage(parsed, attachments = []) {
  const who = typeof parsed?.senderName === 'string' && parsed.senderName !== '' ? parsed.senderName : '群友'
  const body = typeof parsed?.text === 'string' && parsed.text !== '' ? parsed.text : '（没有文字，图在附件里）'
  const names = attachments
    .map(item => (typeof item?.sha256 === 'string' && item.sha256 !== '' ? `附件:qq-${item.sha256.slice(0, 12)}` : ''))
    .filter(name => name !== '')
  const imageNote = attachments.length === 0
    ? ''
    : names.length === 0
      ? `\n（附图 ${attachments.length} 张，原图已登记成附件）`
      : `\n（附图 ${attachments.length} 张，原图已登记成附件：${names.join('、')}；要放进白板就传给 whalehunt_board_images）`
  const commandNote = parsed?.command === true ? '\n（这是一条指令，按指令要求执行）' : ''
  return `（QQ 群消息，来自 ${who}）\n${body}${imageNote}${commandNote}`
}

/**
 * 从 `assistant/message` 里取文本块。
 * @param {Record<string, any>} message assistant 消息。
 * @returns {string} 文本。
 */
export function extractAssistantText(message) {
  const content = Array.isArray(message?.content) ? message.content : []
  return content
    .filter(block => block?.type === 'text')
    .map(block => String(block.text ?? ''))
    .join('\n')
    .trim()
}

/**
 * 把一段内容包成 DSH 认识的一条用户消息。
 *
 * `agent.followup()` 收的是完整 `UserMessage`（契约里有 `id` 与 `role`），
 * 只给 `{content, source}` 会在收件箱去重时撞成同一个 `undefined` id。
 * DSH 自身用 `createUserMessage()` 生成，但那是 `@deepseek-ai/dsh-llm` 的导出，
 * 鲸寻是链接进 profile 的外部包、没有那个依赖，所以按契约自己填。
 *
 * `source.kind: 'user'` 与设计一致：QQ 群消息是人发的，审批等人类权限按人算。
 * @param {Array<Record<string, any>>} content 内容块（文字/原图）。
 * @returns {{id: string, role: 'user', content: Array<Record<string, any>>, source: {kind: 'user'}}} 用户消息。
 */
export function buildUserMessage(content) {
  return { id: randomUUID(), role: 'user', content, source: { kind: 'user' } }
}

/**
 * 取一个 DSH 宿主服务：先 `ctx.get`（DSH 自己的插件都这么拿），退回 `ctx.reflect.get`。
 *
 * 为什么不直接写 `ctx.sessionController`：Cordis 里读未 inject 的服务属性会抛错。
 * 这两种显式查询拿不到就给 `undefined`，正好用来做「有就用、没有就降级」。
 * @param {any} ctx 插件上下文。
 * @param {string} name 服务名。
 * @returns {any} 服务对象或 `undefined`。
 */
function serviceOf(ctx, name) {
  try {
    const viaGet = typeof ctx?.get === 'function' ? ctx.get(name) : undefined
    if (viaGet !== undefined) return viaGet
  } catch {
    // 这个版本没有这个服务或不允许这么查：换下一种查法。
  }
  try {
    return ctx?.reflect?.get?.(name, false)
  } catch {
    return undefined
  }
}

/**
 * 把一个会话挂到 `cwd` 对应的 Workspace 上——**本地 GUI 里能不能看见它，就看这一步**。
 *
 * 会话建出来时不属于任何 Workspace；DSH 自己的定时任务和聊天导入也是用
 * `workspace.attachSession()` 让会话出现在侧栏里。挂不上不影响 QQ 主循环，
 * 但要在 `qq-runtime.json` 里写清原因（否则又是一次静默失败）。
 * @param {{ctx: any, cwd: string, sessionId: string, runtime: Record<string, any>}} input 依赖。
 * @returns {Promise<boolean>} 是否挂上了。
 */
async function attachSessionToWorkspace({ ctx, cwd, sessionId, runtime }) {
  const registry = serviceOf(ctx, 'workspaceRegistry')
  if (registry === undefined || typeof registry.resolveByPath !== 'function') {
    runtime.agentVisibilityError = '没有 workspaceRegistry 服务：会话不会出现在本地 GUI 侧栏'
    return false
  }
  try {
    const workspace = await registry.resolveByPath(cwd)
    if (workspace === undefined || typeof workspace.attachSession !== 'function') {
      runtime.agentVisibilityError = `cwd 没有对应的 Workspace：${cwd}（先在 GUI 里把 ${cwd} 加为工作区）`
      return false
    }
    await workspace.attachSession(sessionId)
    runtime.agentVisibilityError = null
    return true
  } catch (error) {
    runtime.agentVisibilityError = `挂进 Workspace 失败：${error instanceof Error ? error.message : String(error)}`
    return false
  }
}

/**
 * 给会话起一个一眼能找到的名字（GUI 侧栏显示）。失败不算错——只是不好找。
 * @param {any} ctx 插件上下文。
 * @param {any} agent 活的 agent。
 * @param {Record<string, any>} tenant 租户。
 * @returns {void}
 */
function nameSession(ctx, agent, tenant) {
  const titles = serviceOf(ctx, 'sessionTitle')
  if (titles === undefined || typeof titles.rename !== 'function') return
  try {
    const named = typeof titles.get === 'function' ? titles.get(agent.session) : undefined
    if (named !== undefined && named !== null) return
    const group = typeof tenant.groupId === 'string' && tenant.groupId !== '' ? tenant.groupId.slice(0, 8) : '群'
    titles.rename(agent.session, `QQ · ${group}`)
  } catch {
    // 标题只是方便找，失败不影响主循环。
  }
}

/**
 * 把一个群接进一个真正的「主循环」agent（鲸寻 preset）。
 *
 * 每个群一份会话（存在该群目录下的 `qq-session.json`），重启后按 id 续接；
 * 会话挂进 `workspace` 对应的 Workspace，本地 GUI 侧栏能看到并实时围观；
 * agent 每个回合的最终文本发回**这个群**。
 * @param {{
 *   ctx: any,
 *   config?: Record<string, any>,
 *   tenant: Record<string, any>,
 *   registry: Record<string, any>,
 *   runtime: Record<string, any>,
 *   flushStatus: () => Promise<void>|void,
 *   send: (text: string) => Promise<any>,
 * }} input 依赖。
 * @returns {Promise<{agent: any, sessionId: string}|null>} 桥接对象；失败返回 null。
 */
export async function setupAgentBridge(input) {
  const { ctx, config = {}, tenant, registry, runtime, flushStatus, send } = input
  const controller = serviceOf(ctx, 'sessionController')
  if (controller === undefined
    || typeof controller.create !== 'function'
    || typeof controller.resolveAgent !== 'function') {
    runtime.agentError = '没有 sessionController 服务（或该版本没有 create/resolveAgent）：QQ 只做通道，不唤醒主循环'
    await flushStatus()
    return null
  }
  const cwd = typeof config.workspace === 'string' && config.workspace !== '' ? config.workspace : tenant.dir
  const agentPreset = typeof config.agentPreset === 'string' && config.agentPreset !== '' ? config.agentPreset : 'whalehunt'
  const sessionFile = join(tenant.dir, 'qq-session.json')
  let saved = null
  try {
    saved = JSON.parse(await readFile(sessionFile, 'utf8'))
  } catch {
    // 第一次：没有历史会话。
  }
  try {
    const savedId = typeof saved?.sessionId === 'string' && saved.sessionId !== '' ? saved.sessionId : undefined
    // 公开接口是 `create()`，不是 `createSession()`；它同时负责「复用空会话 / 恢复旧会话」。
    let created
    try {
      created = await controller.create({
        ...(savedId === undefined ? {} : { sessionId: savedId }),
        cwd,
        agentPreset,
      })
    } catch (error) {
      // 旧会话的目录跟现在配置的对不上（换过 workspace）时报 session/conflict：
      // 丢掉旧 id 新建一个，别让整座桥一直起不来。
      if (savedId === undefined || error?.code !== 'session/conflict') throw error
      created = await controller.create({ cwd, agentPreset })
    }
    const sessionId = typeof created?.sessionId === 'string' && created.sessionId !== '' ? created.sessionId : savedId
    if (sessionId === undefined) throw new Error('sessionController.create 没有返回 sessionId')
    const resolved = await controller.resolveAgent(sessionId)
    if (resolved?.error !== undefined && resolved?.error !== null) {
      throw new Error(`会话 ${sessionId} 没能唤醒：${resolved.error?.message ?? String(resolved.error)}`)
    }
    const agent = resolved?.agent
    if (agent === undefined) throw new Error('sessionController.resolveAgent 没有返回 agent')

    await writeFile(sessionFile, `${JSON.stringify({ sessionId, at: new Date().toISOString() }, null, 2)}\n`, 'utf8')
    runtime.agentSessionId = sessionId
    // 工具面靠这个映射把调用落到本群的租户上（见 tenants.createServiceProxy 的 current）。
    registry.bindSession(sessionId, tenant.groupId)
    // 挂进 cwd 对应的 Workspace：这一步决定「本地 GUI 里看不看得见」。
    runtime.agentVisibleInGui = await attachSessionToWorkspace({ ctx, cwd, sessionId, runtime })
    nameSession(ctx, agent, tenant)

    runtime.agentReady = true
    runtime.agentError = null
    // 把 agent 每个回合的最终文本发回群；工具调用（propose_conclusion 等）自己走通道。
    let pendingText = ''
    agent.ctx?.on?.('session/event', (session, event) => {
      if (session !== agent.session) return
      if (event?.type === 'assistant/message') {
        const text = extractAssistantText(event.data?.message)
        if (text !== '') pendingText = pendingText === '' ? text : `${pendingText}\n\n${text}`
        return
      }
      if (event?.type !== 'turn/end') return
      const text = pendingText.trim()
      pendingText = ''
      runtime.lastAgentTurnAt = new Date().toISOString()
      const kind = event.data?.reason?.kind
      runtime.lastError = kind === 'error' ? String(event.data?.reason?.error?.message ?? 'agent 回合失败') : null
      // 回合结束：把"当前租户"清掉，避免下一条别的群的消息落到这个群。
      registry.setCurrent(null)
      void flushStatus()
      if (text !== '') void send(text)
    })
    return { agent, sessionId }
  } catch (error) {
    runtime.agentError = error instanceof Error ? error.message : String(error)
    return null
  }
}

/** @type {{configured: boolean, throttle: OutboundThrottle|null, client: QQClient|null, lastGroupOpenid: string|null}} */
const state = { configured: false, throttle: null, client: null, lastGroupOpenid: null }

/**
 * 取通道状态（工具与探针用）。
 * @returns {{configured: boolean, throttle: OutboundThrottle|null}} 状态。
 */
export function getState() {
  return state
}
