import assert from 'node:assert/strict'
import { mkdtemp, rm, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { CdpConnection, CdpError, attachToPage, clickElement, readPage, waitForLoad, waitForTextStable } from '../src/browser/cdp.js'
import { createBrowserPort } from '../src/browser/index.js'

/**
 * 造一条三条腿的假传输：记下发出的命令，按剧本回包。
 * @param {(message: Record<string, any>) => Record<string, any>|undefined} script 回包剧本。
 * @returns {{connection: CdpConnection, sent: Array<Record<string, any>>}} 连接与发送记录。
 */
function fakeTransport(script) {
  const sent = []
  const connection = new CdpConnection({
    send(text) {
      const message = JSON.parse(text)
      sent.push(message)
      const reply = script(message)
      if (reply !== undefined) queueMicrotask(() => connection.handleMessage(JSON.stringify({ id: message.id, ...reply })))
    },
    close() {},
  })
  return { connection, sent }
}

test('CDP 消息关联：按 id 把结果还给对应的请求', async () => {
  const { connection, sent } = fakeTransport(message => ({ result: { echo: message.params.value } }))
  const [first, second] = await Promise.all([
    connection.request('Runtime.evaluate', { value: 'a' }),
    connection.request('Runtime.evaluate', { value: 'b' }),
  ])
  assert.equal(sent.length, 2)
  assert.equal(sent[0].id, 1)
  assert.equal(sent[1].id, 2)
  assert.deepEqual(first, { echo: 'a' })
  assert.deepEqual(second, { echo: 'b' })
})

test('CDP 错误会带方法名抛出，而不是静默成功', async () => {
  const { connection } = fakeTransport(() => ({ error: { code: -32601, message: 'method not found' } }))
  await assert.rejects(
    () => connection.request('Page.nope'),
    (error) => error instanceof CdpError && /Page\.nope 失败/.test(error.message) && error.code === -32601,
  )
})

test('CDP 事件按方法名分发，且不影响未完成的请求', async () => {
  const { connection } = fakeTransport(message => (message.method === 'Page.loadEventFired' ? undefined : { result: {} }))
  const seen = []
  connection.on('Page.loadEventFired', params => seen.push(params))
  connection.handleMessage(JSON.stringify({ method: 'Page.loadEventFired', params: { timestamp: 1 } }))
  connection.handleMessage(JSON.stringify({ method: 'Page.loadEventFired', params: { timestamp: 2 } }))
  assert.deepEqual(seen, [{ timestamp: 1 }, { timestamp: 2 }])
  assert.deepEqual(await connection.request('Page.enable'), {})
})

test('读页面：把 JSON 结果解析出来，并带 iframe 数量（R4 的"页面不干净"）', async () => {
  const { connection } = fakeTransport(() => ({
    result: {
      result: {
        value: JSON.stringify({
          url: 'https://example.com/p/3',
          title: '第 3 题',
          text: '图上写了 NO TIME',
          truncated: false,
          iframes: 2,
          interactive: [{ tag: 'a', text: '下一层', href: '/next', selector: 'a:nth-child(1)' }],
        }),
      },
    },
  }))
  const page = await readPage(connection)
  assert.equal(page.title, '第 3 题')
  assert.equal(page.iframes, 2)
  assert.equal(page.interactive[0].text, '下一层')
})

test('页面里抛异常时报错，不把空页面当成品', async () => {
  const { connection } = fakeTransport(() => ({ result: { exceptionDetails: { text: 'ReferenceError' } } }))
  await assert.rejects(() => readPage(connection), (error) => error instanceof CdpError && /页面执行出错/.test(error.message))
})

test('点击：先选择器、再文字，失败要明说没点到', async () => {
  const { connection } = fakeTransport(() => ({ result: { result: { value: JSON.stringify({ clicked: false, how: '', url: 'https://example.com' }) } } }))
  assert.equal((await clickElement(connection, { text: '下一层' })).clicked, false)
})

test('浏览器端口：截图落盘，且没有 attachments 服务时明确说没登记', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'whalehunt-browser-'))
  try {
    const port = createBrowserPort({
      dataDir: dir,
      connect: async () => ({
        target: { url: 'about:blank' },
        connection: {
          request: async () => ({ data: Buffer.from('PNGDATA').toString('base64') }),
          close: () => {},
        },
      }),
      list: async () => [],
    })
    const shot = await port.screenshot({ name: 'img3' })
    assert.equal(shot.registered, false)
    assert.equal(shot.ref, '附件:img3')
    const bytes = await readFile(shot.path)
    assert.equal(bytes.toString(), 'PNGDATA')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('新开标签页后连的是新开的那个，不是列表里的第一个页面（U2）', async () => {
  const stale = { id: 'OLD', type: 'page', url: 'https://example.com/old', webSocketDebuggerUrl: 'ws://old' }
  const created = { id: 'NEW', type: 'page', url: 'https://example.com/puzzle', webSocketDebuggerUrl: 'ws://new' }
  const fetchImpl = async (url) => {
    if (url.endsWith('/json/list')) return { ok: true, json: async () => [stale] }
    if (url.includes('/json/new')) return { ok: true, json: async () => created }
    throw new Error(`意外的请求：${url}`)
  }
  const sockets = []
  class FakeSocket {
    constructor(url) {
      sockets.push(url)
      queueMicrotask(() => this.emit('open'))
    }
    addEventListener(type, handler) { (this.handlers ??= {}), ((this.handlers[type] ??= []).push(handler)) }
    emit(type, event = {}) { for (const handler of this.handlers?.[type] ?? []) handler(event) }
    send() {}
    close() {}
  }
  const { connection, target } = await attachToPage({
    endpoint: 'http://127.0.0.1:9222',
    pageUrl: 'https://example.com/puzzle',
    fetchImpl,
    WebSocketImpl: FakeSocket,
  })
  try {
    assert.equal(target.id, 'NEW')
    assert.deepEqual(sockets, ['ws://new'])
  } finally {
    connection.close()
  }
})

test('等加载：about:blank 不算加载完，别把空白页当成品', async () => {
  let round = 0
  const { connection } = fakeTransport(() => {
    round += 1
    const snapshot = round === 1
      ? { state: 'complete', url: 'about:blank' }
      : { state: 'complete', url: 'https://example.com/p/3' }
    return { result: { result: { value: JSON.stringify(snapshot) } } }
  })
  const loaded = await waitForLoad(connection, { notBlank: true, timeoutMs: 2000, pollMs: 1 })
  assert.equal(loaded, true)
  assert.equal(round, 2)
})

test('正文稳定后才算打开：SPA 先吐占位、再填真题面', async () => {
  const lengths = [99, 929, 929]
  let index = 0
  const { connection } = fakeTransport(() => {
    const value = lengths[Math.min(index, lengths.length - 1)]
    index += 1
    return { result: { result: { value: JSON.stringify(value) } } }
  })
  const stable = await waitForTextStable(connection, { timeoutMs: 3000, intervalMs: 1 })
  assert.equal(stable, true)
  assert.ok(index >= 3)
})

test('正文一直变也不无限等：超时返回 false，后面照读', async () => {
  let length = 0
  const { connection } = fakeTransport(() => ({ result: { result: { value: JSON.stringify((length += 2)) } } }))
  const stable = await waitForTextStable(connection, { timeoutMs: 30, intervalMs: 5 })
  assert.equal(stable, false)
})

test('浏览器端口：端口不通时 probe 返回原因，不抛异常', async () => {
  const port = createBrowserPort({
    dataDir: tmpdir(),
    list: async () => { throw new CdpError('连不上 http://127.0.0.1:9222') },
  })
  const probe = await port.probe()
  assert.equal(probe.ok, false)
  assert.match(probe.message, /连不上/)
})

test('没有 urlIncludes 时跳过 about:blank（自动拉起后浏览器里先有一张空白页）', async () => {
  const fetchImpl = async (url) => {
    if (url.endsWith('/json/list')) {
      return {
        ok: true,
        json: async () => [
          { id: 'BLANK', type: 'page', url: 'about:blank', webSocketDebuggerUrl: 'ws://blank' },
          { id: 'PUZZLE', type: 'page', url: 'https://example.com/puzzle', webSocketDebuggerUrl: 'ws://puzzle' },
        ],
      }
    }
    throw new Error(`意外的请求：${url}`)
  }
  const sockets = []
  class FakeSocket {
    constructor(url) {
      sockets.push(url)
      queueMicrotask(() => this.emit('open'))
    }
    addEventListener(type, handler) { (this.handlers ??= {}), ((this.handlers[type] ??= []).push(handler)) }
    emit(type, event = {}) { for (const handler of this.handlers?.[type] ?? []) handler(event) }
    send() {}
    close() {}
  }
  const { connection, target } = await attachToPage({
    endpoint: 'http://127.0.0.1:9222',
    fetchImpl,
    WebSocketImpl: FakeSocket,
  })
  try {
    assert.equal(target.id, 'PUZZLE')
    assert.deepEqual(sockets, ['ws://puzzle'])
  } finally {
    connection.close()
  }
})
