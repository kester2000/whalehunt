import assert from 'node:assert/strict'
import test from 'node:test'

import { QQClient } from '../src/qq/client.js'
import * as qqPlugin from '../src/qq/index.js'
import { composeReply, extractAssistantText, formatGroupMessage } from '../src/qq/index.js'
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
