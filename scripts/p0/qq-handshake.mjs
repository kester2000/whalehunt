#!/usr/bin/env node
/**
 * QQ 网关握手探针：验「凭据能用 + 网关能连 + Identify 被接受」。
 *
 * 只做握手，不订阅业务事件、不读群消息；收到 READY 就断开。
 * 凭据从 profile 覆盖层或环境变量读，**不打印 token 与 secret**。
 *
 * 用法：
 *   node scripts/p0/qq-handshake.mjs
 *   node scripts/p0/qq-handshake.mjs --profile C:\Users\xx\.dsh\profiles\desktop
 */
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

import { QQClient } from '../../src/qq/client.js'

/**
 * 从 profile 的 cordis.patch.yml 里读 whalehunt-qq 的凭据。
 * @param {string} profileDir profile 目录。
 * @returns {{appId: string, appSecret: string}|null} 凭据。
 */
function readProfileCredentials(profileDir) {
  let text
  try {
    text = readFileSync(join(profileDir, 'cordis.patch.yml'), 'utf8')
  } catch {
    return null
  }
  const appId = /appId:\s*['"]?([^'"\s]+)['"]?/.exec(text)?.[1] ?? ''
  const appSecret = /appSecret:\s*['"]?([^'"\s]+)['"]?/.exec(text)?.[1] ?? ''
  if (appId === '' || appSecret === '') return null
  return { appId, appSecret }
}

const args = process.argv.slice(2)
const profileFlag = args.indexOf('--profile')
const dshHome = process.env.DSH_HOME ?? join(homedir(), '.dsh')
const profileDir = profileFlag !== -1 ? args[profileFlag + 1] : join(dshHome, 'profiles', 'desktop')

const fromProfile = readProfileCredentials(profileDir)
const appId = process.env.QQ_APP_ID ?? fromProfile?.appId ?? ''
const appSecret = process.env.QQ_APP_SECRET ?? fromProfile?.appSecret ?? ''
if (appId === '' || appSecret === '') {
  console.error('没有凭据：填 profile 的 whalehunt-qq.config，或设 QQ_APP_ID / QQ_APP_SECRET。')
  process.exit(1)
}

const client = new QQClient({ appId, appSecret })
const startedAt = Date.now()
let ready = false

const done = (code, message) => {
  console.log(message)
  client.stop()
  process.exit(code)
}

// 把 onDispatch 挂上：READY 是生命周期事件，客户端不会派发它，所以这里看 state + session
const watcher = setInterval(() => {
  if (ready) return
  if (client.state === 'ready' && client.session !== null) {
    ready = true
    clearInterval(watcher)
    done(0, `握手成功：READY（session ${client.session.id.slice(0, 8)}…），耗时 ${Date.now() - startedAt}ms`)
  }
}, 100)

const timeout = setTimeout(() => {
  if (ready) return
  clearInterval(watcher)
  const detail = client.errors.length === 0 ? '' : `；最近的错误：${client.errors.at(-1)?.message}`
  done(1, `握手超时（15s）：状态 ${client.state}，socket ${client.socket === null ? '未建立' : '已建立'}${detail}`)
}, 15_000)
timeout.unref?.()

client.start().catch(error => {
  clearInterval(watcher)
  done(1, `握手失败：${error instanceof Error ? error.message : String(error)}`)
})
