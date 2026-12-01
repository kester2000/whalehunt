/**
 * 腾讯文档托管 MCP 的最小客户端（Streamable HTTP + JSON-RPC 2.0）。
 *
 * 为什么不用官方连接器：`@deepseek-ai/dsh-tencent-docs` 依赖 DSH 0.2.3 的
 * `mcpManager` OAuth；本机是 0.2.2（管理器明确没有 OAuth 流程），而腾讯文档的
 * 托管 MCP 必须带 Bearer token。授权由 `scripts/tencent-oauth.mjs` 一次性完成，
 * 这里只负责拿着 token 调工具。
 *
 * 服务器是无状态 Streamable HTTP：每次 POST 一个 JSON-RPC，响应可能是
 * `application/json`，也可能是 `text/event-stream`（SSE）；两种都解析。
 * @module @whalehunt/whalehunt/board/tencent-mcp
 */
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

export const TENCENT_MCP_URL = 'https://docs.qq.com/openapi/mcp'
export const DEFAULT_TOKEN_FILE = join(homedir(), '.dsh', 'whalehunt', 'tencent-oauth.json')

/**
 * 从 SSE 或纯 JSON 文本里取 JSON-RPC 消息（可能有多条）。
 * @param {string} text 响应正文。
 * @returns {Array<Record<string, any>>} 消息列表。
 */
export function parseRpcMessages(text) {
  const messages = []
  let sawEvent = false
  for (const block of String(text).split(/\r?\n\r?\n/)) {
    const dataLines = block.split(/\r?\n/).filter(line => line.startsWith('data:'))
    if (dataLines.length === 0) continue
    sawEvent = true
    const data = dataLines.map(line => line.slice(5).trim()).join('')
    if (data === '') continue
    try {
      messages.push(JSON.parse(data))
    } catch {
      // 单条坏事件不该挡住其它消息。
    }
  }
  if (sawEvent) return messages
  try {
    messages.push(JSON.parse(text))
  } catch {
    // 不是 JSON 就返回空；调用方会拿原文报错。
  }
  return messages
}

/**
 * 读 token 文件；读不到给出可执行的下一步。
 * @param {string} [path] token 文件路径。
 * @returns {Promise<{accessToken: string, raw: Record<string, any>}>} token。
 * @throws {Error} 文件不存在或没有 access_token。
 */
export async function loadTencentToken(path = DEFAULT_TOKEN_FILE) {
  let text
  try {
    text = await readFile(path, 'utf8')
  } catch (error) {
    if (/** @type {any} */ (error)?.code === 'ENOENT') {
      throw new Error(`没有腾讯文档授权文件 ${path}：先跑一次 node scripts/tencent-oauth.mjs 完成 OAuth。`)
    }
    throw error
  }
  const raw = JSON.parse(text)
  if (typeof raw.access_token !== 'string' || raw.access_token === '') {
    throw new Error(`${path} 里没有 access_token：重新跑 node scripts/tencent-oauth.mjs。`)
  }
  return { accessToken: raw.access_token, raw }
}

/** MCP 调用失败。 */
export class McpError extends Error {
  /**
   * @param {string} message 说明。
   * @param {{tool?: string, code?: number, detail?: any}} [info] 细节。
   */
  constructor(message, info = {}) {
    super(message)
    this.name = 'McpError'
    this.tool = info.tool
    this.code = info.code
    this.detail = info.detail
  }
}

/**
 * 一个最小的腾讯文档 MCP 客户端。
 */
export class TencentMcpClient {
  /**
   * @param {{url?: string, accessToken: string, fetchImpl?: typeof fetch, timeoutMs?: number, clientName?: string}} options 连接参数。
   */
  constructor(options) {
    this.url = options.url ?? TENCENT_MCP_URL
    this.accessToken = options.accessToken
    this.fetchImpl = options.fetchImpl ?? fetch
    this.timeoutMs = options.timeoutMs ?? 60_000
    this.clientName = options.clientName ?? 'whalehunt'
    this.sessionId = null
    this.nextId = 0
    this.initialized = false
  }

  /**
   * 发一条 JSON-RPC；通知（没有 id）不期待响应。
   * @param {string} method 方法名。
   * @param {Record<string, any>} [params] 参数。
   * @param {{notification?: boolean}} [options] 选项。
   * @returns {Promise<Record<string, any>|null>} 结果消息。
   */
  async rpc(method, params = {}, options = {}) {
    const id = options.notification === true ? undefined : ++this.nextId
    const headers = {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      authorization: `Bearer ${this.accessToken}`,
    }
    if (this.sessionId !== null) headers['mcp-session-id'] = this.sessionId
    /** @type {Record<string, any>} */
    const body = id === undefined
      ? { jsonrpc: '2.0', method, params }
      : { jsonrpc: '2.0', id, method, params }
    const response = await this.fetchImpl(this.url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(this.timeoutMs),
    })
    const session = response.headers.get?.('mcp-session-id')
    if (typeof session === 'string' && session !== '') this.sessionId = session
    const text = await response.text()
    if (!response.ok) {
      throw new McpError(`MCP ${method} HTTP ${response.status}：${text.slice(0, 300)}`, { detail: text })
    }
    if (id === undefined) return null
    const messages = parseRpcMessages(text)
    const answer = messages.find(message => message.id === id) ?? messages[0] ?? null
    if (answer === null) throw new McpError(`MCP ${method} 没有返回 JSON-RPC 消息：${text.slice(0, 300)}`)
    if (answer.error !== undefined) {
      throw new McpError(`MCP ${method} 失败：${answer.error.message ?? JSON.stringify(answer.error)}`, {
        code: answer.error.code,
        detail: answer.error,
      })
    }
    return answer
  }

  /**
   * 建立会话（幂等）。
   * @returns {Promise<void>} 完成。
   */
  async initialize() {
    if (this.initialized) return
    await this.rpc('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: this.clientName, version: '0.1.0' },
    })
    await this.rpc('notifications/initialized', {}, { notification: true })
    this.initialized = true
  }

  /**
   * 调一个工具。
   *
   * 腾讯文档的工具把结果放在 `content[0].text` 里，且**内部错误也放在 JSON 的
   * `error` 字段**（不是 JSON-RPC error），所以这里两层都要查。
   * @param {string} name 工具名。
   * @param {Record<string, any>} args 参数。
   * @returns {Promise<Record<string, any>|string>} 解析后的结果；不是 JSON 就返回原文。
   */
  async callTool(name, args = {}) {
    await this.initialize()
    const answer = await this.rpc('tools/call', { name, arguments: args })
    const result = answer?.result
    if (result === undefined) throw new McpError(`工具 ${name} 没有 result`, { tool: name, detail: answer })
    if (result.isError === true) {
      const text = result.content?.find?.(item => item.type === 'text')?.text ?? JSON.stringify(result)
      throw new McpError(`工具 ${name} 返回错误：${text.slice(0, 400)}`, { tool: name, detail: text })
    }
    const text = result.content?.find?.(item => item.type === 'text')?.text ?? ''
    let payload
    try {
      payload = JSON.parse(text)
    } catch {
      return text
    }
    if (typeof payload?.error === 'string' && payload.error !== '') {
      throw new McpError(`工具 ${name} 业务错误：${payload.error}`, { tool: name, detail: payload })
    }
    return payload
  }

  /**
   * 列出工具（排查用）。
   * @returns {Promise<Array<Record<string, any>>>} 工具定义。
   */
  async listTools() {
    await this.initialize()
    const answer = await this.rpc('tools/list', {})
    return answer?.result?.tools ?? []
  }
}
