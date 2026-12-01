#!/usr/bin/env node
/**
 * 看一个会话（尤其是推理子会话）到底收到了什么。
 *
 * 用途：D11 的验收——「原图是不是真的以**图像块**进了子会话请求」。
 * 会话日志是 `~/.dsh/sessions/<项目目录>/<sessionId>/session.v4.jsonl.zstd`，
 * 需要 zstd 解压（Node 22.15+ 自带）。
 *
 * 用法：
 *   node scripts/inspect-session.mjs <sessionId>
 *   node scripts/inspect-session.mjs --file <path/to/session.v4.jsonl.zstd>
 *   node scripts/inspect-session.mjs <sessionId> --json     # 机器可读
 *
 * 退出码：0 = 有图像块（或没要求）；2 = 明确没有图像块；1 = 找不到会话/解析失败。
 */
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { zstdDecompressSync } from 'node:zlib'
import { homedir } from 'node:os'
import { join } from 'node:path'

const SESSIONS_ROOT = join(homedir(), '.dsh', 'sessions')
const LOG_NAME = 'session.v4.jsonl.zstd'

/**
 * 在 sessions 目录下按会话 id 找日志文件。
 * @param {string} sessionId 会话 id（或其片段）。
 * @returns {string|null} 日志路径。
 */
function findLog(sessionId) {
  const stack = [SESSIONS_ROOT]
  while (stack.length > 0) {
    const dir = stack.pop()
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const full = join(dir, entry.name)
      if (entry.name.includes(sessionId)) {
        const candidate = join(full, LOG_NAME)
        try {
          if (statSync(candidate).isFile()) return candidate
        } catch {
          // 目录名匹配但日志不在，继续找。
        }
      }
      stack.push(full)
    }
  }
  return null
}

/**
 * 解压并切成事件列表。
 *
 * 会话日志是**追加写**的 zstd：每一批事件自己一帧，`zstdDecompressSync` 只出第一帧
 * （踩过：94KB 的日志只解出 1 个事件）。所以走流式解压，逐帧吐完。
 * @param {string} path 日志路径。
 * @returns {Array<Record<string, any>>} 事件。
 */
function readEvents(path) {
  const decompressed = zstdDecompressAll(readFileSync(path))
  const text = decompressed.toString('utf8')
  const events = []
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue
    try {
      events.push(JSON.parse(line))
    } catch {
      // 半行/损坏行直接跳过，不让它挡住整体结论。
    }
  }
  return events
}

/**
 * 把多帧 zstd 全部解开（同步，靠手动切帧）。
 * @param {Buffer} buffer 文件内容。
 * @returns {Buffer} 解压后的数据。
 */
function zstdDecompressAll(buffer) {
  const magic = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])
  const starts = []
  let from = 0
  for (;;) {
    const at = buffer.indexOf(magic, from)
    if (at === -1) break
    starts.push(at)
    from = at + magic.length
  }
  if (starts.length === 0) return zstdDecompressOne(buffer)
  const parts = []
  for (let index = 0; index < starts.length; index += 1) {
    const begin = starts[index]
    const end = index + 1 < starts.length ? starts[index + 1] : buffer.length
    parts.push(zstdDecompressOne(buffer.subarray(begin, end)))
  }
  return Buffer.concat(parts)
}

/**
 * 解一帧。
 * @param {Buffer} chunk 一帧数据。
 * @returns {Buffer} 解压结果。
 */
function zstdDecompressOne(chunk) {
  return zstdDecompressSync(chunk)
}

/**
 * 事件里出现的图像块。
 * @param {Array<Record<string, any>>} events 事件。
 * @returns {Array<{event: string, detail: string}>} 命中。
 */
function findImageBlocks(events) {
  const hits = []
  events.forEach((event, index) => {
    const seen = new Set()
    const walk = node => {
      if (node === null || typeof node !== 'object') return
      if (Array.isArray(node)) {
        for (const item of node) walk(item)
        return
      }
      if (node.type === 'image') {
        const key = JSON.stringify(node).slice(0, 200)
        if (!seen.has(key)) {
          seen.add(key)
          hits.push({ event: `${event.type ?? 'event'}@${index}`, detail: key })
        }
      }
      for (const value of Object.values(node)) walk(value)
    }
    walk(event.data ?? event)
  })
  return hits
}

const args = process.argv.slice(2)
const asJson = args.includes('--json')
const fileIndex = args.indexOf('--file')
const fileArg = fileIndex === -1 ? null : args[fileIndex + 1]
const sessionArg = args.find((arg, index) => !arg.startsWith('--') && (fileIndex === -1 || index !== fileIndex + 1))

const path = fileArg ?? (sessionArg === undefined ? null : findLog(sessionArg))
if (path === null) {
  console.error('找不到会话日志。给一个 session id（可只给前 8 位），或 --file <路径>。')
  process.exit(1)
}

let events
try {
  events = readEvents(path)
} catch (error) {
  console.error(`读不了 ${path}：${error instanceof Error ? error.message : String(error)}`)
  process.exit(1)
}

const session = events.find(event => event.type === 'session') ?? {}
const descriptor = events.find(event => event.type === 'subagent/descriptor')?.data ?? {}
const header = events.find(event => event.type === 'request/header')?.data ?? {}
const context = events.find(event => event.type === 'request/context')?.data ?? {}
const message = events.find(event => event.type === 'assistant/message')?.data ?? {}
const usage = message.message?.usage ?? message.usage ?? {}
// 应答来源：这是**模型返回时写进消息里的来源**，不是请求里写的路由。
// 判断"这次到底谁回的"要看它；把请求路由当证据，等于自己证明自己。
const source = message.message?.source ?? message.source ?? null
const response = source?.replayState?.response ?? null
const answeredBy = source === null ? null : `${source.provider ?? '?'}/${source.model ?? '?'}`
const images = findImageBlocks(events)

const summary = {
  path,
  sessionId: session.id ?? null,
  agentPreset: session.agentPreset ?? null,
  delegationDepth: session.delegationDepth ?? null,
  provider: header.header?.config?.provider ?? header.provider ?? descriptor.agentProvider ?? null,
  model: header.header?.config?.model ?? header.model ?? descriptor.agentModel ?? null,
  answeredBy,
  api: response?.api ?? null,
  responseId: response?.responseId ?? null,
  contextWindow: context.contextWindow ?? null,
  inputTokens: usage.inputTokens ?? usage.input ?? null,
  outputTokens: usage.outputTokens ?? usage.output ?? null,
  events: events.length,
  imageBlocks: images.length,
  images: images.slice(0, 5),
}

if (asJson) {
  console.log(JSON.stringify(summary, null, 2))
} else {
  console.log(`会话      ${summary.sessionId}`)
  console.log(`日志      ${summary.path}`)
  console.log(`preset    ${summary.agentPreset}（delegationDepth=${summary.delegationDepth}）`)
  console.log(`路由      ${summary.provider}/${summary.model}（请求）`)
  console.log(`应答来源  ${summary.answeredBy ?? '未记录（本会话没有 assistant/message）'}`)
  if (summary.answeredBy !== null) {
    console.log(`API       ${summary.api ?? '未记录'}${summary.responseId ? `，响应 id ${summary.responseId}` : ''}`)
    if (summary.provider !== null && summary.answeredBy !== `${summary.provider}/${summary.model}`) {
      console.log('⚠️ 请求路由与应答来源不一致——中间可能被换过模型')
    }
  }
  console.log(`上下文窗  ${summary.contextWindow ?? '未记录'}`)
  console.log(`token     入 ${summary.inputTokens} / 出 ${summary.outputTokens}`)
  console.log(`事件      ${summary.events}`)
  console.log(`图像块    ${summary.imageBlocks} ${summary.imageBlocks === 0 ? '❌（D11 未通过）' : '✅'}`)
  for (const hit of summary.images) console.log(`          ${hit.event} ${hit.detail}`)
}

process.exit(summary.imageBlocks === 0 ? 2 : 0)
