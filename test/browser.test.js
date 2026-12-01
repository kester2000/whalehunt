import assert from 'node:assert/strict'
import { mkdtemp, rm, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { CdpConnection, CdpError, clickElement, readPage } from '../src/browser/cdp.js'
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

test('浏览器端口：端口不通时 probe 返回原因，不抛异常', async () => {
  const port = createBrowserPort({
    dataDir: tmpdir(),
    list: async () => { throw new CdpError('连不上 http://127.0.0.1:9222') },
  })
  const probe = await port.probe()
  assert.equal(probe.ok, false)
  assert.match(probe.message, /连不上/)
})
