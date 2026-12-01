import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { QQClient } from '../src/qq/client.js'
import * as qqPlugin from '../src/qq/index.js'
import { buildUserMessage, composeReply, extractAssistantText, formatGroupMessage, setupAgentBridge } from '../src/qq/index.js'
import {
  GROUP_AT_MESSAGE_CREATE,
  GROUP_INTENTS,
  OP,
  buildGroupMessageBody,
  buildHeartbeat,
  buildIdentify,
  buildResume,
  parseAccessToken,
  parseGateway,
  parseGroupAtMessage,
} from '../src/qq/protocol.js'

test('插件入口必须 inject whalehunt：Cordis 读未声明的服务会抛错，插件会整行加载失败', () => {
  assert.ok(Array.isArray(qqPlugin.inject), 'inject 必须是数组')
  assert.ok(qqPlugin.inject.includes('whalehunt'), '不 inject 就读不到 ctx.whalehunt')
})

test('群消息转给主循环：带出处；没有文字时说明图在附件里', () => {
  const text = formatGroupMessage({ senderName: '容', text: '这题怎么解' }, [])
  assert.match(text, /来自 容/)
  assert.match(text, /这题怎么解/)
  const imageOnly = formatGroupMessage({ senderName: '', text: '' }, [{}, {}])
  assert.match(imageOnly, /图在附件里/)
  assert.match(imageOnly, /附图 2 张/)
})

test('主循环回复提取：只取 text 块，忽略 reasoning', () => {
  assert.equal(extractAssistantText({ content: [{ type: 'text', text: 'a' }, { type: 'reasoning', text: 'r' }, { type: 'text', text: 'b' }] }), 'a\nb')
  assert.equal(extractAssistantText(undefined), '')
})

test('协议：Identify 带 QQBot 前缀与群事件 intents', () => {
  const payload = buildIdentify({ accessToken: 'tok' })
  assert.equal(payload.op, OP.IDENTIFY)
  assert.equal(payload.d.token, 'QQBot tok')
  assert.equal(payload.d.intents, GROUP_INTENTS)
  assert.equal(GROUP_INTENTS, 1 << 25)})

test('协议：首帧心跳必须是 null，不是 0', () => {
  assert.deepEqual(buildHeartbeat(null), { op: OP.HEARTBEAT, d: null })
  assert.deepEqual(buildHeartbeat(42), { op: OP.HEARTBEAT, d: 42 })
})

test('协议：Resume 带 session 与 seq', () => {
  const payload = buildResume({ accessToken: 'tok', sessionId: 's-1', seq: 7 })
  assert.equal(payload.op, OP.RESUME)
  assert.equal(payload.d.session_id, 's-1')
  assert.equal(payload.d.seq, 7)
})

test('协议：gateway / token 解析', () => {
  assert.deepEqual(parseGateway({ url: 'wss://x', shards: 2 }), { url: 'wss://x', shards: 2 })
  assert.throws(() => parseGateway({}), /没有返回 url/)
  const { token, expiresAt } = parseAccessToken({ access_token: 't', expires_in: 7200 }, { now: 1000 })
  assert.equal(token, 't')
  assert.equal(expiresAt, 1000 + 7200_000 - 60_000)
})

test('协议：群消息体必须走被动回复锚点', () => {
  assert.deepEqual(buildGroupMessageBody({ content: '过', msgId: 'm-1' }), { msg_type: 0, content: '过', msg_id: 'm-1', msg_seq: 1 })
  assert.deepEqual(buildGroupMessageBody({ content: '过', msgId: 'm-1', msgSeq: 3 }), { msg_type: 0, content: '过', msg_id: 'm-1', msg_seq: 3 })
  // 主动消息没有 msg_id 也允许（平台有独立频控）
  assert.deepEqual(buildGroupMessageBody({ content: '过' }), { msg_type: 0, content: '过' })
  assert.throws(() => buildGroupMessageBody({ content: '  ' }), /不能发空消息/)
  assert.throws(() => buildGroupMessageBody({ content: 'x'.repeat(4600) }), /太长/)
})

test('协议：群@事件折成入站原料，非图片附件被过滤', () => {
  const payload = {
    id: 'ev-1',
    t: GROUP_AT_MESSAGE_CREATE,
    d: {
      id: 'm-1',
      content: ' #3 我猜 RED ',
      group_openid: 'g-1',
      author: { member_openid: 'u-1', username: '张' },
      timestamp: '2026-12-01T12:00:00+08:00',
      attachments: [
        { content_type: 'image/png', filename: 'a.png', url: 'https://img/a', width: 10, height: 20, size: 30 },
        { content_type: 'video/mp4', filename: 'b.mp4', url: 'https://v/b' },
      ],
    },
  }
  const parsed = parseGroupAtMessage(payload)
  assert.equal(parsed.eventId, 'ev-1')
  assert.equal(parsed.msgId, 'm-1')
  assert.equal(parsed.groupOpenid, 'g-1')
  assert.equal(parsed.senderOpenid, 'u-1')
  assert.equal(parsed.text, '#3 我猜 RED')
  assert.equal(parsed.images.length, 1)
  assert.equal(parsed.images[0].url, 'https://img/a')
  assert.equal(parseGroupAtMessage({ t: 'OTHER' }), null)
})

test('协议：接收所有消息时走 GROUP_MESSAGE_CREATE——只处理 @ 了机器人的，并剥掉 @ 标记', () => {
  const atBot = {
    id: 'ev-2',
    t: 'GROUP_MESSAGE_CREATE',
    d: {
      id: 'm-2',
      content: '<@test-bot-openid> 你好',
      group_openid: 'g-1',
      author: { member_openid: 'u-1', username: '容' },
      mentions: [{ bot: true, id: 'test-bot-openid', is_you: true }],
    },
  }
  const parsed = parseGroupAtMessage(atBot)
  assert.notEqual(parsed, null)
  assert.equal(parsed.text, '你好', '@ 标记要从正文里剥掉')
  assert.equal(parsed.groupOpenid, 'g-1')

  // 没 @ 机器人的普通群消息：不接话。
  const plain = { ...atBot, d: { ...atBot.d, content: '随便聊聊', mentions: [{ is_you: false }] } }
  assert.equal(parseGroupAtMessage(plain), null)
})

/** 假 socket：记录 send，测试里手动触发事件。 */
class FakeSocket {
  constructor() {
    this.sent = []
    this.handlers = {}
    this.closed = false
  }

  addEventListener(name, handler) {
    this.handlers[name] = handler
  }

  send(text) {
    this.sent.push(JSON.parse(text))
  }

  close() {
    this.closed = true
  }

  emit(name, event) {
    this.handlers[name]?.(event)
  }
}

/** 造一个把 URL 分发到固定响应的 fetch 替身。 */
function makeFetch(calls) {
  return async (url, init) => {
    calls.push({ url, init })
    if (String(url).includes('getAppAccessToken')) {
      return { ok: true, json: async () => ({ access_token: 'tok', expires_in: 7200 }) }
    }
    if (String(url).endsWith('/gateway')) {
      return { ok: true, json: async () => ({ url: 'wss://gw' }) }
    }
    if (String(url).includes('/v2/groups/')) {
      return { ok: true, json: async () => ({ id: 'ROBOT1.0_x' }) }
    }
    return { ok: false, status: 404, json: async () => ({}) }
  }
}

test('客户端：token → gateway → hello 后 Identify，READY 后派发事件', async () => {
  const calls = []
  const sockets = []
  const dispatched = []
  const client = new QQClient({
    appId: 'app',
    appSecret: 'secret',
    fetchImpl: makeFetch(calls),
    wsFactory: url => {
      const socket = new FakeSocket()
      socket.url = url
      sockets.push(socket)
      return socket
    },
    onDispatch: payload => dispatched.push(payload),
  })

  await client.start()
  assert.equal(sockets.length, 1)
  assert.equal(sockets[0].url, 'wss://gw')

  // 网关下发 Hello → 客户端应当发 Identify
  sockets[0].emit('message', { data: JSON.stringify({ op: OP.HELLO, d: { heartbeat_interval: 45000 } }) })
  assert.equal(sockets[0].sent[0].op, OP.IDENTIFY)
  assert.equal(sockets[0].sent[0].d.token, 'QQBot tok')

  // READY → 记住 session
  sockets[0].emit('message', { data: JSON.stringify({ op: OP.DISPATCH, s: 1, t: 'READY', d: { session_id: 's-1' } }) })
  assert.equal(client.session.id, 's-1')

  // 群@消息 → onDispatch 收到
  sockets[0].emit('message', {
    data: JSON.stringify({ op: OP.DISPATCH, s: 2, t: GROUP_AT_MESSAGE_CREATE, d: { id: 'm-1', content: '过', group_openid: 'g', author: { member_openid: 'u' } } }),
  })
  await new Promise(resolve => setTimeout(resolve, 5))
  assert.equal(dispatched.length, 1)
  assert.equal(dispatched[0].t, GROUP_AT_MESSAGE_CREATE)

  client.stop()
  assert.equal(sockets[0].closed, true)
})

test('回复合成：审批歧义/驳回/回填各有话说，普通消息回声明', () => {
  assert.equal(composeReply({ approval: { ambiguous: true, note: '同时有多条待审，请带上题号再回一次。' } }), '同时有多条待审，请带上题号再回一次。')
  assert.equal(composeReply({ approval: { changed: false, note: '这条已经判过了' } }), '没改动：这条已经判过了')
  assert.equal(composeReply({ approval: { decision: 'reject', approvalId: 'ap-1', reason: '看错了' } }), 'ap-1 已驳回：看错了')
  assert.equal(composeReply({ approval: { decision: 'approve', approvalId: 'ap-2' } }), 'ap-2 已回填。')
  assert.equal(composeReply({ declaration: '我按 #3 处理' }), '我按 #3 处理')
  assert.equal(composeReply({}), '')
})

test('客户端：发群消息带被动回复锚点，且复用同一个 token', async () => {
  const calls = []
  const client = new QQClient({
    appId: 'app',
    appSecret: 'secret',
    fetchImpl: makeFetch(calls),
    wsFactory: () => new FakeSocket(),
    now: () => 1000,
  })
  await client.start()
  const tokenCalls = calls.filter(call => call.url.includes('getAppAccessToken')).length
  assert.equal(tokenCalls, 1)

  const response = await client.sendGroupMessage({ groupOpenid: 'g-1', content: '过', msgId: 'm-1' })
  assert.equal(response.id, 'ROBOT1.0_x')
  const post = calls.find(call => call.url.includes('/v2/groups/g-1/messages'))
  const body = JSON.parse(post.init.body)
  assert.equal(body.msg_id, 'm-1')
  assert.equal(body.msg_seq, 1)
  assert.equal(body.content, '过')
  // token 没到期不该再换一次
  assert.equal(calls.filter(call => call.url.includes('getAppAccessToken')).length, 1)
  client.stop()
})

/**
 * 造一个只提供「主循环桥」要用的三个服务的假 ctx：
 * sessionController（建/恢复会话）、workspaceRegistry（挂工作区）、sessionTitle（起名字）。
 * @param {{created: any[], attached: string[], titles: any[], agent: any, conflicts?: number}} port 记录器。
 * @returns {{get: (name: string) => any}} 假 ctx。
 */
function makeBridgeCtx({ created, attached, titles, agent, conflicts = 0 }) {
  let conflictLeft = conflicts
  return {
    get(name) {
      if (name === 'sessionController') {
        return {
          async create(request) {
            created.push(request)
            if (request.sessionId !== undefined && conflictLeft > 0) {
              conflictLeft -= 1
              const error = new Error('session belongs to another directory')
              error.code = 'session/conflict'
              throw error
            }
            return { sessionId: request.sessionId ?? 'session-qq', agentPreset: request.agentPreset }
          },
          async resolveAgent(sessionId) {
            return { agent }
          },
        }
      }
      if (name === 'workspaceRegistry') {
        return {
          async resolveByPath(path) {
            return path === 'D:/code/whalehunt' ? { async attachSession(id) { attached.push(id) } } : undefined
          },
        }
      }
      if (name === 'sessionTitle') {
        return {
          get: () => undefined,
          rename: (session, title) => { titles.push(title) },
        }
      }
      return undefined
    },
  }
}

/** 造一个能捕获 session/event 订阅、记录 followup 的假 agent。 */
function makeBridgeAgent() {
  const agent = {
    session: { header: { id: 'session-qq' } },
    followedUp: [],
    followup(message) { agent.followedUp.push(message) },
    ctx: { handlers: {}, on(name, handler) { agent.ctx.handlers[name] = handler } },
  }
  return agent
}

test('主循环消息：followup 必须收到完整 UserMessage（id / role / source 都齐）', () => {
  const message = buildUserMessage([{ type: 'text', text: '这题怎么解' }])
  assert.equal(message.role, 'user')
  assert.equal(message.source.kind, 'user')
  assert.match(message.id, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
  assert.deepEqual(message.content, [{ type: 'text', text: '这题怎么解' }])
  // 每条消息的 id 必须不同：收件箱拿 id 去重，撞了就会报 "already pending"。
  assert.notEqual(buildUserMessage([]).id, buildUserMessage([]).id)
})

test('主循环桥：create + resolveAgent 建会话，挂进 Workspace，并把回合终稿发回群', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'whalehunt-qq-'))
  try {
    const created = []
    const attached = []
    const titles = []
    const agent = makeBridgeAgent()
    const ctx = makeBridgeCtx({ created, attached, titles, agent })
    const bound = []
    const registry = { bindSession: (sessionId, groupId) => bound.push([sessionId, groupId]), setCurrent() {} }
    const sent = []
    const runtime = {}
    const bridge = await setupAgentBridge({
      ctx,
      config: { workspace: 'D:/code/whalehunt', agentPreset: 'whalehunt' },
      tenant: { dir, groupId: 'C5040540' },
      registry,
      runtime,
      flushStatus: async () => {},
      send: async text => sent.push(text),
    })

    assert.ok(bridge?.agent, '桥必须起来')
    assert.equal(bridge.sessionId, 'session-qq')
    assert.deepEqual(created[0], { cwd: 'D:/code/whalehunt', agentPreset: 'whalehunt' }, '第一次不带 sessionId，参数是 cwd + agentPreset')
    assert.deepEqual(attached, ['session-qq'], '会话要挂进 cwd 对应的 Workspace，否则本地侧栏看不到')
    assert.equal(runtime.agentReady, true)
    assert.equal(runtime.agentVisibleInGui, true)
    assert.equal(runtime.agentVisibilityError, null)
    assert.equal(runtime.agentSessionId, 'session-qq')
    assert.deepEqual(bound, [['session-qq', 'C5040540']])
    assert.match(titles[0], /^QQ · C5040540/, '侧栏里要能一眼认出这是哪个群')
    const saved = JSON.parse(await readFile(join(dir, 'qq-session.json'), 'utf8'))
    assert.equal(saved.sessionId, 'session-qq')

    // 模拟一个回合：先出 assistant 文本，再 turn/end —— 最终文本要回群。
    agent.ctx.handlers['session/event'](agent.session, { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '收到，我先建档' }] } } })
    agent.ctx.handlers['session/event'](agent.session, { type: 'turn/end', data: { reason: { kind: 'ok' } } })
    assert.deepEqual(sent, ['收到，我先建档'])
    assert.equal(runtime.lastAgentTurnAt !== null, true)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('主循环桥：重启后按 qq-session.json 续接旧会话（create 带 sessionId）', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'whalehunt-qq-'))
  try {
    await writeFile(join(dir, 'qq-session.json'), JSON.stringify({ sessionId: 'session-old' }), 'utf8')
    const created = []
    const attached = []
    const agent = makeBridgeAgent()
    const ctx = makeBridgeCtx({ created, attached, titles: [], agent })
    const bridge = await setupAgentBridge({
      ctx,
      config: { workspace: 'D:/code/whalehunt' },
      tenant: { dir, groupId: 'g-1' },
      registry: { bindSession() {} },
      runtime: {},
      flushStatus: async () => {},
      send: async () => {},
    })
    assert.equal(bridge.sessionId, 'session-old')
    assert.equal(created[0].sessionId, 'session-old')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('主循环桥：旧会话目录对不上（session/conflict）时新建一个，不让桥一直起不来', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'whalehunt-qq-'))
  try {
    await writeFile(join(dir, 'qq-session.json'), JSON.stringify({ sessionId: 'session-moved' }), 'utf8')
    const created = []
    const agent = makeBridgeAgent()
    const ctx = makeBridgeCtx({ created, attached: [], titles: [], agent, conflicts: 1 })
    const bridge = await setupAgentBridge({
      ctx,
      config: { workspace: 'D:/code/whalehunt' },
      tenant: { dir, groupId: 'g-1' },
      registry: { bindSession() {} },
      runtime: {},
      flushStatus: async () => {},
      send: async () => {},
    })
    assert.ok(bridge, '冲突后应当新建成功')
    assert.equal(created.length, 2)
    assert.equal(created[0].sessionId, 'session-moved')
    assert.deepEqual(created[1], { cwd: 'D:/code/whalehunt', agentPreset: 'whalehunt' })
    assert.equal(bridge.sessionId, 'session-qq')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('主循环桥：没有 sessionController 就明说降级，不假装主循环起来了', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'whalehunt-qq-'))
  try {
    const runtime = {}
    const bridge = await setupAgentBridge({
      ctx: { get: () => undefined },
      tenant: { dir, groupId: 'g-1' },
      registry: {},
      runtime,
      flushStatus: async () => {},
      send: async () => {},
    })
    assert.equal(bridge, null)
    assert.match(runtime.agentError, /没有 sessionController/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
