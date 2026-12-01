/**
 * CDP 客户端（D13、U2）。
 *
 * 只做两件事：连上**你已经登录的** Chrome，和把一页读成"文字 + 交互元素 + 截图"。
 * 协议层与网络层分开：`Transport` 可以是真 WebSocket，也可以是测试里的假管道，
 * 所以消息关联、错误传播、事件分发都能在没有 Chrome 的情况下测。
 * @module @whalehunt/whalehunt/browser/cdp
 */

/** 默认调试端点（Chrome 需带 `--remote-debugging-port=9222` 启动）。 */
export const DEFAULT_ENDPOINT = 'http://127.0.0.1:9222'

/**
 * CDP 错误。
 */
export class CdpError extends Error {
  /**
   * @param {string} message 说明。
   * @param {{method?: string, code?: number, data?: string}} [details] 协议细节。
   */
  constructor(message, details = {}) {
    super(message)
    this.name = 'CdpError'
    this.method = details.method
    this.code = details.code
  }
}

/**
 * 一条 CDP 连接：负责消息关联与事件分发。
 */
export class CdpConnection {
  /**
   * @param {{send: (text: string) => void, close: () => void}} transport 已连通的传输层。
   */
  constructor(transport) {
    this.transport = transport
    this.nextId = 1
    /** @type {Map<number, {resolve: Function, reject: Function, method: string}>} */
    this.pending = new Map()
    /** @type {Map<string, Array<Function>>} */
    this.listeners = new Map()
    this.closed = false
  }

  /**
   * 处理一条来自浏览器的消息（响应或事件）。
   * @param {string} text 原始消息。
   * @returns {void}
   */
  handleMessage(text) {
    let message
    try {
      message = JSON.parse(text)
    } catch {
      return
    }
    if (typeof message.id === 'number') {
      const entry = this.pending.get(message.id)
      if (entry === undefined) return
      this.pending.delete(message.id)
      if (message.error !== undefined) {
        entry.reject(new CdpError(`${entry.method} 失败：${message.error.message ?? '未知错误'}`, {
          method: entry.method,
          code: message.error.code,
          data: message.error.data,
        }))
      } else {
        entry.resolve(message.result ?? {})
      }
      return
    }
    if (typeof message.method === 'string') {
      for (const handler of this.listeners.get(message.method) ?? []) {
        try {
          handler(message.params ?? {})
        } catch {
          // 事件处理不该把连接弄崩。
        }
      }
    }
  }

  /**
   * 发一条命令并等结果。
   * @param {string} method CDP 方法名，如 `Runtime.evaluate`。
   * @param {Record<string, unknown>} [params] 参数。
   * @returns {Promise<Record<string, any>>} 结果。
   */
  request(method, params = {}) {
    if (this.closed) return Promise.reject(new CdpError(`连接已关闭，无法执行 ${method}`))
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject, method })
      try {
        this.transport.send(JSON.stringify({ id, method, params }))
      } catch (error) {
        this.pending.delete(id)
        reject(new CdpError(`${method} 发送失败：${/** @type {Error} */ (error).message}`, { method }))
      }
    })
  }

  /**
   * 订阅一个 CDP 事件。
   * @param {string} method 事件名。
   * @param {(params: Record<string, any>) => void} handler 处理函数。
   * @returns {() => void} 取消订阅。
   */
  on(method, handler) {
    const list = this.listeners.get(method) ?? []
    list.push(handler)
    this.listeners.set(method, list)
    return () => {
      this.listeners.set(method, (this.listeners.get(method) ?? []).filter(item => item !== handler))
    }
  }

  /**
   * 关闭连接，未完成的请求一律失败。
   * @returns {void}
   */
  close() {
    this.closed = true
    for (const [, entry] of this.pending) entry.reject(new CdpError('连接已关闭'))
    this.pending.clear()
    try {
      this.transport.close()
    } catch {
      // 关不上就算了。
    }
  }
}

/**
 * 用全局 WebSocket 建一条连接。
 * @param {string} wsUrl 浏览器给的 webSocketDebuggerUrl。
 * @param {{WebSocketImpl?: any, timeoutMs?: number}} [options] 注入实现与超时。
 * @returns {Promise<CdpConnection>} 连接。
 */
export async function connectWebSocket(wsUrl, options = {}) {
  const Impl = options.WebSocketImpl ?? globalThis.WebSocket
  if (typeof Impl !== 'function') {
    throw new CdpError('这个运行时没有 WebSocket，接不了 CDP（需要 Node 22+ / Electron 带 WebSocket 的版本）。')
  }
  const timeoutMs = options.timeoutMs ?? 5000
  const socket = new Impl(wsUrl)
  const connection = new CdpConnection({
    send: text => socket.send(text),
    close: () => socket.close(),
  })
  socket.addEventListener('message', event => connection.handleMessage(typeof event.data === 'string' ? event.data : String(event.data)))
  socket.addEventListener('close', () => { connection.closed = true })
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new CdpError(`连接 ${wsUrl} 超时`)), timeoutMs)
    socket.addEventListener('open', () => { clearTimeout(timer); resolve(undefined) }, { once: true })
    socket.addEventListener('error', () => { clearTimeout(timer); reject(new CdpError(`连接 ${wsUrl} 失败`)) }, { once: true })
  })
  return connection
}

/**
 * 列出现有页面目标。
 * @param {{endpoint?: string, fetchImpl?: any, timeoutMs?: number}} [options] 端点与实现。
 * @returns {Promise<Array<{id: string, type: string, url: string, title: string, webSocketDebuggerUrl?: string}>>} 目标列表。
 */
export async function listTargets(options = {}) {
  const endpoint = options.endpoint ?? DEFAULT_ENDPOINT
  const fetchImpl = options.fetchImpl ?? globalThis.fetch
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 2000)
  try {
    const response = await fetchImpl(`${endpoint}/json/list`, { signal: controller.signal })
    if (!response.ok) throw new CdpError(`列目标失败：HTTP ${response.status}`, { code: response.status })
    return await response.json()
  } catch (error) {
    if (error instanceof CdpError) throw error
    throw new CdpError(`连不上 ${endpoint}：${/** @type {Error} */ (error).message}。Chrome 需要以 --remote-debugging-port 启动，且那个窗口是你已登录的那个。`)
  } finally {
    clearTimeout(timer)
  }
}

/**
 * 新开一个标签页。
 * @param {{endpoint?: string, url: string, fetchImpl?: any}} options 端点与地址。
 * @returns {Promise<Record<string, any>>} 新目标。
 */
export async function openTab(options) {
  const endpoint = options.endpoint ?? DEFAULT_ENDPOINT
  const fetchImpl = options.fetchImpl ?? globalThis.fetch
  const target = `${endpoint}/json/new?${encodeURIComponent(options.url)}`
  // 新版 Chrome 只接受 PUT，老版只接受 GET；两个顺序试，谁通用谁。
  for (const method of ['PUT', 'GET']) {
    try {
      const response = await fetchImpl(target, { method })
      if (response.ok) return await response.json()
    } catch {
      // 试下一个方法。
    }
  }
  throw new CdpError(`新开标签页失败：${options.url}`)
}

/**
 * 连上一个页面目标（默认取第一个 `page`，或按 url 片段挑）。
 * @param {{endpoint?: string, urlIncludes?: string, pageUrl?: string, WebSocketImpl?: any}} options 选择条件。
 * @returns {Promise<{connection: CdpConnection, target: Record<string, any>}>} 连接与目标。
 */
export async function attachToPage(options = {}) {
  const targets = await listTargets({ endpoint: options.endpoint })
  if (options.pageUrl !== undefined) {
    const created = await openTab({ endpoint: options.endpoint, url: options.pageUrl })
    targets.push(created)
  }
  const pages = targets.filter(target => target.type === 'page' && typeof target.webSocketDebuggerUrl === 'string')
  const picked = options.urlIncludes === undefined
    ? pages[0]
    : pages.find(target => target.url.includes(options.urlIncludes))
  if (picked === undefined) {
    throw new CdpError(
      pages.length === 0
        ? '这个 Chrome 里没有可调试的页面目标。确认它是以 --remote-debugging-port 启动的。'
        : `没有 url 含 ${options.urlIncludes} 的页面。现有：${pages.map(target => target.url).join('、')}`,
    )
  }
  const connection = await connectWebSocket(picked.webSocketDebuggerUrl, { WebSocketImpl: options.WebSocketImpl })
  return { connection, target: picked }
}

/**
 * 在页面里求值并取回 JSON 结果。
 * @param {CdpConnection} connection 连接。
 * @param {string} expression 表达式（返回值需可 JSON 序列化）。
 * @returns {Promise<any>} 结果值。
 */
export async function evaluateJson(connection, expression) {
  const result = await connection.request('Runtime.evaluate', {
    expression,
    returnByValue: true,
    awaitPromise: true,
  })
  if (result.exceptionDetails !== undefined) {
    throw new CdpError(`页面执行出错：${result.exceptionDetails.text ?? '未知异常'}`)
  }
  const value = result.result?.value
  if (typeof value !== 'string') return value
  // 页面里我们用 JSON.stringify 回传，这里解开；解不开说明页面返回了别的东西。
  try {
    return JSON.parse(value)
  } catch {
    return value
  }
}

/**
 * 抓一页：地址、标题、正文、交互元素、iframe 数量。
 *
 * `maxChars` 是为了防止把一页几万字的站点整页塞进上下文——题面通常很短，
 * 太长的部分是导航和评论，反而会稀释推理。
 * @param {CdpConnection} connection 连接。
 * @param {{maxChars?: number, maxInteractive?: number}} [options] 上限。
 * @returns {Promise<{url: string, title: string, text: string, interactive: Array<Record<string, string>>, iframes: number, truncated: boolean}>} 页面快照。
 */
export async function readPage(connection, options = {}) {
  const maxChars = options.maxChars ?? 12000
  const maxInteractive = options.maxInteractive ?? 80
  const expression = `(() => {
    const path = (el) => {
      const parts = [];
      let node = el;
      while (node && node.nodeType === 1 && parts.length < 5) {
        const tag = node.tagName.toLowerCase();
        const index = node.parentElement ? [...node.parentElement.children].indexOf(node) + 1 : 1;
        parts.unshift(tag + ':nth-child(' + index + ')');
        node = node.parentElement;
      }
      return parts.join(' > ');
    };
    const body = document.body ? document.body.innerText : '';
    const interactive = [...document.querySelectorAll('a,button,input,select,textarea,[onclick],[role=button]')]
      .slice(0, ${maxInteractive})
      .map((el) => ({
        tag: el.tagName.toLowerCase(),
        text: (el.innerText || el.value || el.getAttribute('aria-label') || '').trim().slice(0, 60),
        href: el.getAttribute('href') || '',
        selector: path(el),
      }))
      .filter((item) => item.text !== '' || item.href !== '');
    return JSON.stringify({
      url: location.href,
      title: document.title,
      text: body.slice(0, ${maxChars}),
      truncated: body.length > ${maxChars},
      iframes: document.querySelectorAll('iframe').length,
      interactive,
    });
  })()`
  return evaluateJson(connection, expression)
}

/**
 * 点一个元素：先按 CSS 选择器，失败再按可见文字。
 * @param {CdpConnection} connection 连接。
 * @param {{selector?: string, text?: string}} target 目标。
 * @returns {Promise<{clicked: boolean, how: string, url: string}>} 结果。
 */
export async function clickElement(connection, target) {
  const payload = JSON.stringify({ selector: target.selector ?? null, text: target.text ?? null })
  const expression = `(() => {
    const target = ${payload};
    let el = null;
    let how = '';
    if (target.selector) {
      el = document.querySelector(target.selector);
      how = 'selector';
    }
    if (!el && target.text) {
      const wanted = target.text.trim();
      const candidates = [...document.querySelectorAll('a,button,[role=button],input[type=submit]')];
      el = candidates.find((item) => (item.innerText || item.value || '').trim() === wanted)
        || candidates.find((item) => (item.innerText || item.value || '').includes(wanted));
      how = 'text';
    }
    if (!el) return JSON.stringify({ clicked: false, how: '', url: location.href });
    el.scrollIntoView({ block: 'center' });
    el.click();
    return JSON.stringify({ clicked: true, how, url: location.href });
  })()`
  return evaluateJson(connection, expression)
}

/**
 * 截图（PNG base64）。要看清局部时应裁剪后再发，别整张丢进推理（§7.4 第 3 条）。
 * @param {CdpConnection} connection 连接。
 * @param {{clip?: {x: number, y: number, width: number, height: number}}} [options] 裁剪区域。
 * @returns {Promise<{base64: string, bytes: number}>} 截图。
 */
export async function captureScreenshot(connection, options = {}) {
  const params = { format: 'png', ...(options.clip === undefined ? {} : { clip: { ...options.clip, scale: 1 } }) }
  const result = await connection.request('Page.captureScreenshot', params)
  const base64 = String(result.data ?? '')
  if (base64 === '') throw new CdpError('截图返回空数据')
  return { base64, bytes: Math.floor((base64.length * 3) / 4) }
}
