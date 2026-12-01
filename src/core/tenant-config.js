/**
 * 每群的腾讯文档表格配置（§4.5 的 `/配置`）。
 *
 * 只收腾讯在线表格：白板是"一题一页签"，表格是这个形状最合适的载体。
 * 机器人与人是**同一个腾讯账号**（`docs:read docs:write`），所以人在自己账号里建好的表格
 * 给个链接就能读写，不需要加协作者。
 * @module @whalehunt/whalehunt/core/tenant-config
 */
import { CODES, invariant, WhaleError } from './errors.js'

/** 腾讯文档的合法主机。 */
const DOCS_HOST = /(^|\.)docs\.qq\.com$/i

/** 裸文件 id 的形状（腾讯文档的 id 是大小写混合的短串）。 */
const BARE_ID_RE = /^[A-Za-z0-9_-]{8,64}$/u

/**
 * 把群里的表格链接折成 `{fileId, url}`。
 *
 * 接受三种写法：完整的 `https://docs.qq.com/sheet/<id>`（可带 `?tab=`）、
 * 只有 id、或带首尾空格/中文标点的链接（群里复制粘贴经常带）。
 * @param {string} raw 链接或 id。
 * @returns {{fileId: string, url: string}} 文件 id 与规范链接。
 * @throws {import('./errors.js').WhaleError} 不是腾讯在线表格时抛 `INVALID_COMMAND`。
 */
export function parseSheetLink(raw) {
  invariant(typeof raw === 'string' && raw.trim() !== '', CODES.INVALID_COMMAND, '要给出腾讯文档表格链接，例如 https://docs.qq.com/sheet/XXXX。', { raw })
  const text = raw.trim().replace(/^[<（(「“"']+/u, '').replace(/[>）)」”"'」，。；;]+$/u, '').trim()
  if (BARE_ID_RE.test(text) && !text.includes('/')) return { fileId: text, url: `https://docs.qq.com/sheet/${text}` }
  let parsed
  try {
    parsed = new URL(text)
  } catch {
    throw new WhaleError(CODES.INVALID_COMMAND, `看不懂这个链接：${text}。要腾讯在线表格的链接（docs.qq.com/sheet/...）。`, { raw })
  }
  invariant(DOCS_HOST.test(parsed.hostname), CODES.INVALID_COMMAND, `只支持腾讯文档（docs.qq.com）的链接，收到的是 ${parsed.hostname}。`, { raw })
  const segments = parsed.pathname.split('/').filter(Boolean)
  const kind = segments[0] ?? ''
  invariant(kind === 'sheet', CODES.INVALID_COMMAND, `这张是「${kind || '未知类型'}」，不是在线表格；白板要的是 docs.qq.com/sheet/... 的表格。`, { raw })
  const fileId = segments[1] ?? ''
  invariant(
    /^[A-Za-z0-9_-]{4,64}$/u.test(fileId),
    CODES.INVALID_COMMAND,
    `链接里没有表格 id：${text}。把表格页签地址整条复制过来。`,
    { raw },
  )
  return { fileId, url: `https://docs.qq.com/sheet/${fileId}` }
}

/**
 * 渲染 `/配置` 的回执：换表必须回显旧→新，并写清是谁改的。
 * @param {{
 *   before?: {url?: string, fileId?: string}|null,
 *   after: {url: string, fileId: string},
 *   configuredBy?: string,
 *   at?: string,
 * }} input 变更信息。
 * @returns {string} 回执正文。
 */
export function renderConfigReceipt(input) {
  const lines = []
  const changed = input.before !== null && input.before !== undefined && input.before.fileId !== input.after.fileId
  if (changed) {
    lines.push(`本群表格已换：${input.before?.url ?? input.before?.fileId ?? '（旧表）'} → ${input.after.url}`)
  } else if (input.before !== null && input.before !== undefined) {
    lines.push(`本群表格没变：${input.after.url}`)
  } else {
    lines.push(`本群表格已配置：${input.after.url}`)
  }
  lines.push('一题一页签，第一次用到时会自动建「题目总表 / 答案册 / 随笔」页签。')
  if (typeof input.configuredBy === 'string' && input.configuredBy !== '') {
    lines.push(`改的人：${input.configuredBy}${typeof input.at === 'string' ? `（${input.at}）` : ''}；已记进本群配置的变更记录。`)
  }
  return lines.join('\n')
}

/**
 * 渲染当前配置（`/配置` 不带参数）。
 * @param {{sheetUrl?: string|null, configuredBy?: string, configuredAt?: string, history?: Array<Record<string, any>>}} config 配置。
 * @returns {string} 正文。
 */
export function renderConfigView(config) {
  if (typeof config?.sheetUrl !== 'string' || config.sheetUrl === '') {
    return '本群还没配置表格。发 /配置 <腾讯文档表格链接>。'
  }
  const lines = [`本群表格：${config.sheetUrl}`]
  if (typeof config.configuredBy === 'string' && config.configuredBy !== '') {
    lines.push(`配置人：${config.configuredBy}（${config.configuredAt ?? '时间未知'}）`)
  }
  const history = Array.isArray(config.history) ? config.history.slice(-3) : []
  if (history.length > 0) {
    lines.push('最近改动：')
    for (const item of history) {
      lines.push(`- ${item.at ?? '?'} ${item.by ?? '?'}：${item.fromUrl ?? '（空）'} → ${item.toUrl ?? '（空）'}`)
    }
  }
  return lines.join('\n')
}
