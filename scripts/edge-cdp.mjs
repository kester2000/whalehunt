#!/usr/bin/env node
/**
 * 带调试端口起一个 Edge（Chromium 通用），让 `whalehunt_browse` 能接管取题（U2）。
 *
 * 为什么必须是**专用 profile 目录**：
 * 1. Edge / Chrome 从 136 起，对默认 profile 一律忽略 `--remote-debugging-port`（安全策略），
 *    所以"带端口重启一下、登录态还在"这条路现在走不通了。
 * 2. 已经开着的浏览器会把新命令并给旧进程，端口根本不会开。
 *
 * 于是：固定一个专用目录，第一次进去登录一次，之后一直记得。
 * 想省掉重新登录，加 `--clone` 把主 Edge 的 Cookie / Local Storage 搬过来。
 *
 * 用法：
 *   node scripts/edge-cdp.mjs                      # 起来，端点 9222
 *   node scripts/edge-cdp.mjs --url <题目地址>      # 起来并新开一页
 *   node scripts/edge-cdp.mjs --clone              # 首次创建 profile 时搬登录态
 *   node scripts/edge-cdp.mjs --stop               # 关掉这个调试实例（不碰你自己的 Edge）
 */
import { spawn } from 'node:child_process'
import { access, copyFile, cp, mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import process from 'node:process'

const args = process.argv.slice(2)

/**
 * 读一个 `--key value` 参数。
 * @param {string} key 参数名（不含 `--`）。
 * @param {string} [fallback] 缺省值。
 * @returns {string} 值。
 */
function value(key, fallback) {
  const index = args.indexOf(`--${key}`)
  if (index === -1) return fallback
  const next = args[index + 1]
  if (next === undefined || next.startsWith('--')) return fallback
  return next
}

const port = Number.parseInt(value('port', '9222'), 10)
const profileDir = value('profile', join(process.env.LOCALAPPDATA ?? '.', 'whalehunt', 'edge-profile'))
const sourceProfile = value('source', join(process.env.LOCALAPPDATA ?? '.', 'Microsoft', 'Edge', 'User Data'))
const url = value('url', '')
const clone = args.includes('--clone')
const stop = args.includes('--stop')
const endpoint = `http://127.0.0.1:${port}`

/**
 * 查端点版本；不通返回 null。
 * @returns {Promise<Record<string, any>|null>} 版本信息。
 */
async function version() {
  try {
    const response = await fetch(`${endpoint}/json/version`, { signal: AbortSignal.timeout(3000) })
    if (!response.ok) return null
    return await response.json()
  } catch {
    return null
  }
}

/**
 * 新开一页。
 * @param {string} target 地址。
 * @returns {Promise<Record<string, any>|null>} 新目标。
 */
async function openTab(target) {
  for (const method of ['PUT', 'GET']) {
    try {
      const response = await fetch(`${endpoint}/json/new?${encodeURIComponent(target)}`, { method })
      if (response.ok) return await response.json()
    } catch {
      // 试下一个方法。
    }
  }
  return null
}

/**
 * 找用这个 profile 目录起的 msedge 进程。
 * 走 powershell -Command 而不是 .ps1：本机执行策略禁止跑脚本文件，但 -Command 可以。
 * @returns {Promise<number[]>} 进程号。
 */
async function findInstances() {
  const script = `Get-CimInstance Win32_Process -Filter "Name='msedge.exe'" | Where-Object { $_.CommandLine -and $_.CommandLine.Contains('${profileDir.replace(/'/g, "''")}') } | ForEach-Object { $_.ProcessId }`
  return new Promise(resolve => {
    const child = spawn('powershell.exe', ['-NoProfile', '-Command', script], { stdio: ['ignore', 'pipe', 'ignore'] })
    let out = ''
    child.stdout.on('data', chunk => { out += chunk })
    child.on('close', () => resolve(out.split(/\r?\n/).map(line => Number.parseInt(line.trim(), 10)).filter(Number.isFinite)))
    child.on('error', () => resolve([]))
  })
}

/**
 * 找一个 Edge 可执行文件。
 * @returns {Promise<string>} 路径。
 */
async function findEdge() {
  const candidates = [
    join(process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    join(process.env.LOCALAPPDATA ?? '.', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
  ]
  for (const candidate of candidates) {
    try {
      await access(candidate)
      return candidate
    } catch {
      // 试下一个。
    }
  }
  throw new Error('找不到 msedge.exe。装了 Edge 的话，确认路径：C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe')
}

/**
 * 把主 Edge 的登录态搬到专用 profile。只搬登录相关的那几个文件。
 * `Local State` 里放着解 cookie 的钥匙，缺了它搬过来的 cookie 全是乱码。
 * @param {string} to 目标 profile 目录。
 * @returns {Promise<void>}
 */
async function cloneLoginState(to) {
  const fromDefault = join(sourceProfile, 'Default')
  const toDefault = join(to, 'Default')
  await mkdir(join(toDefault, 'Network'), { recursive: true })
  const files = [
    [join(sourceProfile, 'Local State'), join(to, 'Local State')],
    [join(fromDefault, 'Network', 'Cookies'), join(toDefault, 'Network', 'Cookies')],
    [join(fromDefault, 'Login Data'), join(toDefault, 'Login Data')],
    [join(fromDefault, 'Preferences'), join(toDefault, 'Preferences')],
  ]
  for (const [from, to_] of files) {
    try {
      await copyFile(from, to_)
      console.log(`  复制 ${from}`)
    } catch (error) {
      console.warn(`  跳过 ${from}：${/** @type {Error} */ (error).message}`)
    }
  }
  for (const name of ['Local Storage', 'Session Storage']) {
    try {
      await cp(join(fromDefault, name), join(toDefault, name), { recursive: true })
      console.log(`  复制 ${name}`)
    } catch (error) {
      console.warn(`  跳过 ${name}：${/** @type {Error} */ (error).message}`)
    }
  }
}

async function main() {
  if (stop) {
    const pids = await findInstances()
    if (pids.length === 0) {
      console.log(`没有用 ${profileDir} 起的实例。`)
      return
    }
    for (const pid of pids) {
      try {
        process.kill(pid)
      } catch {
        // 已经退了。
      }
    }
    console.log(`已关闭 ${pids.length} 个调试实例（你自己的 Edge 没动）。`)
    return
  }

  const running = await version()
  if (running !== null) {
    console.log(`端口 ${port} 已经通了：${running.Browser}（协议 ${running['Protocol-Version']}）`)
    console.log('whalehunt_browse 可以直接用，不用再开窗口。')
    if (url !== '') {
      const target = await openTab(url)
      console.log(target === null ? `新开标签页失败，手动打开：${url}` : `已新开：${target.url}`)
    }
    return
  }

  const edge = await findEdge()
  let existed = true
  try {
    await access(profileDir)
  } catch {
    existed = false
  }
  await mkdir(profileDir, { recursive: true })
  if (clone && !existed) {
    console.log(`从 ${sourceProfile} 搬登录态到 ${profileDir} ...`)
    await cloneLoginState(profileDir)
  }

  console.log(`启动 ${edge}`)
  const child = spawn(edge, [
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${profileDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-sync',
    'about:blank',
  ], { detached: true, stdio: 'ignore' })
  child.unref()

  const deadline = Date.now() + 15000
  let info = null
  while (Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 400))
    info = await version()
    if (info !== null) break
  }
  if (info === null) {
    throw new Error(`Edge 起来了但 ${endpoint} 还不通：端口可能被占，换个 --port 并同步改 cordis.patch.yml。`)
  }

  console.log(`通了：${info.Browser}，端点 ${endpoint}，profile ${profileDir}`)
  if (!existed && !clone) {
    console.log('这是新 profile：在这个窗口里登录一次题目站，之后一直记得。')
  }
  if (url !== '') {
    const target = await openTab(url)
    console.log(target === null ? `新开标签页失败，手动打开：${url}` : `已新开：${target.url}`)
  }
}

await main()
