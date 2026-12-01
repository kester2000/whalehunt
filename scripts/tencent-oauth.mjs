#!/usr/bin/env node
/**
 * 腾讯文档 MCP 的 OAuth 授权（一次性）。
 *
 * 为什么需要它：官方连接器 `@deepseek-ai/dsh-tencent-docs` 依赖 DSH 0.2.3 的
 * `mcpManager` OAuth 能力；本机 DSH 是 0.2.2（管理器明确没有 OAuth 流程）。
 * 腾讯文档托管 MCP 又必须带 Bearer token。所以这里自己做一次标准 MCP OAuth：
 *
 *   1. 动态客户端注册（POST /openapi/mcp/oauth/register，public client）；
 *   2. 授权码 + PKCE（S256），本机 127.0.0.1:8765 接收回调；
 *   3. 用 code 换 token，连同 client_id 存到 ~/.dsh/whalehunt/tencent-oauth.json。
 *
 * 用法：
 *   node scripts/tencent-oauth.mjs            # 只授权
 *   node scripts/tencent-oauth.mjs --probe    # 授权后顺便 MCP initialize + tools/list
 *
 * 授权必须在本机浏览器完成（回调地址是 127.0.0.1）。脚本会打印授权 URL，
 * 15 分钟内没完成就退出（不写半截 token）。
 */
import { createHash, randomBytes } from 'node:crypto'
import { createServer } from 'node:http'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

const MCP_URL = 'https://docs.qq.com/openapi/mcp'
const REGISTER_URL = 'https://docs.qq.com/openapi/mcp/oauth/register'
const TOKEN_URL = 'https://docs.qq.com/openapi/mcp/oauth/token'
const AUTHORIZE_URL = 'https://docs.qq.com/scenario/open-claw.html'
const REDIRECT = 'http://127.0.0.1:8765/callback'
const SCOPE = 'docs:read docs:write'
const DATA_DIR = join(homedir(), '.dsh', 'whalehunt')
const TOKEN_FILE = join(DATA_DIR, 'tencent-oauth.json')
const PENDING_FILE = join(DATA_DIR, 'tencent-oauth.pending.json')

const probe = process.argv.includes('--probe')

/** 读 JSON，读不到给 null。 */
async function readJson(path) {
  try {
    return JSON.parse(await readFile(path, 'utf8'))
  } catch {
    return null
  }
}

/** 写 JSON（只给本人读）。 */
async function writeJson(path, value) {
  await mkdir(DATA_DIR, { recursive: true })
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
}

/** 动态注册一个 public client；已有的注册会被复用。 */
async function ensureClient() {
  const saved = await readJson(TOKEN_FILE)
  if (saved?.client_id !== undefined) return saved.client_id
  const response = await fetch(REGISTER_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      client_name: 'whalehunt',
      redirect_uris: [REDIRECT],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
      scope: SCOPE,
    }),
  })
  if (!response.ok) throw new Error(`客户端注册失败：HTTP ${response.status} ${await response.text()}`)
  const client = await response.json()
  if (typeof client.client_id !== 'string') throw new Error(`客户端注册返回里没有 client_id：${JSON.stringify(client)}`)
  return client.client_id
}

/** 拼授权 URL。 */
function buildAuthorizeUrl(clientId, challenge, state) {
  const url = new URL(AUTHORIZE_URL)
  url.searchParams.set('authType', '2')
  url.searchParams.set('response_type', 'code')
  url.searchParams.set('client_id', clientId)
  url.searchParams.set('redirect_uri', REDIRECT)
  url.searchParams.set('scope', SCOPE)
  url.searchParams.set('state', state)
  url.searchParams.set('code_challenge', challenge)
  url.searchParams.set('code_challenge_method', 'S256')
  return url.toString()
}

/** 用授权码换 token。 */
async function exchange(clientId, code, verifier) {
  const response = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: REDIRECT,
      client_id: clientId,
      code_verifier: verifier,
    }).toString(),
  })
  const text = await response.text()
  if (!response.ok) throw new Error(`换 token 失败：HTTP ${response.status} ${text}`)
  return JSON.parse(text)
}

/** MCP initialize + tools/list，只挑看得懂的工具名打出来。 */
async function probeTools(accessToken) {
  const headers = {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    authorization: `Bearer ${accessToken}`,
  }
  const init = {
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'whalehunt-oauth', version: '0.1.0' },
    },
  }
  const first = await fetch(MCP_URL, { method: 'POST', headers, body: JSON.stringify(init) })
  console.log(`initialize HTTP ${first.status}${first.headers.get('mcp-session-id') ? ` session=${first.headers.get('mcp-session-id')}` : ''}`)
  const sessionId = first.headers.get('mcp-session-id')
  const withSession = sessionId === null ? headers : { ...headers, 'mcp-session-id': sessionId }
  // initialize 的响应可能是 SSE；不解析内容，只确认连上了。
  await first.text().catch(() => undefined)
  const note = { jsonrpc: '2.0', method: 'notifications/initialized' }
  await fetch(MCP_URL, { method: 'POST', headers: withSession, body: JSON.stringify(note) }).catch(() => undefined)
  const list = { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }
  const response = await fetch(MCP_URL, { method: 'POST', headers: withSession, body: JSON.stringify(list) })
  const raw = await response.text()
  const tools = parseSseJson(raw)
  if (tools?.result?.tools === undefined) {
    console.log(`tools/list HTTP ${response.status}，未拿到工具清单：${raw.slice(0, 400)}`)
    return
  }
  const names = tools.result.tools.map(tool => tool.name)
  console.log(`工具 ${names.length} 个：`)
  for (const name of names) console.log(`  ${name}`)
}

/** 从 SSE 或纯 JSON 里取 JSON-RPC 消息。 */
function parseSseJson(text) {
  const lines = text.split('\n')
  for (const line of lines) {
    if (!line.startsWith('data:')) continue
    try {
      return JSON.parse(line.slice(5).trim())
    } catch {
      // 继续找下一行。
    }
  }
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

const clientId = await ensureClient()
const verifier = randomBytes(32).toString('base64url')
const challenge = createHash('sha256').update(verifier).digest('base64url')
const state = randomBytes(16).toString('base64url')
const authorizeUrl = buildAuthorizeUrl(clientId, challenge, state)

await writeJson(PENDING_FILE, { at: new Date().toISOString(), clientId, state, url: authorizeUrl, pid: process.pid })
console.log('AUTHORIZE_URL')
console.log(authorizeUrl)
console.log('WAITING_FOR_CALLBACK')

/** 等回调，换 token。 */
const server = createServer(async (request, response) => {
  const url = new URL(request.url ?? '/', REDIRECT)
  if (url.pathname !== '/callback') {
    response.writeHead(404).end('not found')
    return
  }
  try {
    if (url.searchParams.get('state') !== state) throw new Error('state 不匹配，可能是伪造回调')
    const error = url.searchParams.get('error')
    if (error !== null) throw new Error(`授权失败：${error} ${url.searchParams.get('error_description') ?? ''}`)
    const code = url.searchParams.get('code')
    if (code === null) throw new Error('回调里没有 code')
    const token = await exchange(clientId, code, verifier)
    await writeJson(TOKEN_FILE, {
      client_id: clientId,
      redirect_uri: REDIRECT,
      scope: token.scope ?? SCOPE,
      token_type: token.token_type ?? 'Bearer',
      access_token: token.access_token,
      refresh_token: token.refresh_token ?? null,
      expires_in: token.expires_in ?? null,
      obtained_at: new Date().toISOString(),
    })
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    response.end('<h2>鲸寻：腾讯文档授权完成，可以回 DSH 了。</h2>')
    console.log('TOKEN_SAVED')
    console.log(TOKEN_FILE)
    if (probe) await probeTools(token.access_token)
    server.close()
    process.exit(0)
  } catch (error) {
    response.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' })
    response.end(String(error?.message ?? error))
    console.error(`FAILED ${error?.message ?? error}`)
    server.close()
    process.exit(1)
  }
})

server.listen(8765, '127.0.0.1')
setTimeout(() => {
  console.error('TIMEOUT 15 分钟内没有完成授权')
  server.close()
  process.exit(2)
}, 15 * 60 * 1000)
