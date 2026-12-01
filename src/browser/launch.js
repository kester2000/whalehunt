/**
 * 本地 Chromium 的自动拉起（D13、U2）。
 *
 * 为什么要它：`whalehunt_browse` 只接管**已经开着**的调试实例。DSH 一重启、机器一重启，
 * 9222 就没人听了，工具只能回一句"连不上"——而使用者本机只有 Edge，不想每次手工跑脚本。
 * 所以默认配置里让插件在端点不通时自己起一个：
 *
 * 1. **先找可执行文件**：配置写死的路径 > Edge（三个常见安装位置）> Chrome；
 * 2. **必须用专用 profile**：Edge/Chrome 从 136 起对默认 profile 忽略 `--remote-debugging-port`，
 *    而且开着的浏览器会把新命令并给旧进程，端口根本不会开。默认落在
 *    `%LOCALAPPDATA%\whalehunt\edge-profile`，与 `scripts/edge-cdp.mjs` 是**同一个目录**——
 *    在那里登录过一次，之后（无论手工起还是自动起）登录态都在；
 * 3. **端点已经通就不起**：你手动起的 Chrome/Edge、或者脚本起的实例，照样直接用。
 *
 * 这个模块只做"起浏览器"这一件事，不碰 CDP 协议；网络探测、spawn、文件存在性都能注入，
 * 所以能在没有浏览器的机器上测。
 * @module @whalehunt/whalehunt/browser/launch
 */
import { spawn } from 'node:child_process'
import { access, mkdir } from 'node:fs/promises'
import { join } from 'node:path'

/**
 * 默认拉起时等待端点的上限（毫秒）。冷启动 Edge 通常 1~3 秒，15 秒足够宽。
 */
export const DEFAULT_WAIT_MS = 15000

/**
 * 默认轮询间隔（毫秒）。
 */
export const DEFAULT_POLL_MS = 300

/**
 * 把 `%NAME%` 与 `~\` 展开成真实路径。
 * @param {string} value 配置里写的路径。
 * @param {NodeJS.ProcessEnv} [env] 环境变量。
 * @returns {string} 展开后的路径。
 */
export function expandPath(value, env = process.env) {
  if (typeof value !== 'string' || value === '') return ''
  if (value.startsWith('~/') || value.startsWith('~\\')) {
    return join(env.USERPROFILE ?? env.HOME ?? '.', value.slice(2))
  }
  return value.replace(/%([^%]+)%/g, (match, name) => env[name] ?? match)
}

/**
 * 从端点里取端口（拉起的浏览器和接管的端点必须是同一个端口）。
 * @param {string} endpoint 端点，如 `http://127.0.0.1:9222`。
 * @returns {number} 端口。
 */
export function portOf(endpoint) {
  try {
    const parsed = new URL(endpoint)
    if (parsed.port !== '') return Number.parseInt(parsed.port, 10)
  } catch {
    // 端点形状不对时退回默认端口，让拉起出来的实例和默认端点一致。
  }
  return 9222
}

/**
 * 候选浏览器路径：先 Edge（本机实测可用），再 Chrome。
 * @param {NodeJS.ProcessEnv} [env] 环境变量。
 * @returns {string[]} 候选路径（按优先级）。
 */
export function browserCandidates(env = process.env) {
  const programFilesX86 = env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)'
  const programFiles = env.ProgramFiles ?? 'C:\\Program Files'
  const localAppData = env.LOCALAPPDATA ?? join(env.USERPROFILE ?? '.', 'AppData', 'Local')
  return [
    join(programFilesX86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    join(programFiles, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    join(localAppData, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    join(programFiles, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    join(programFilesX86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    join(localAppData, 'Google', 'Chrome', 'Application', 'chrome.exe'),
  ]
}

/**
 * 专用 profile 的默认目录。和 `scripts/edge-cdp.mjs` 共用，登录态不用重做。
 * @param {NodeJS.ProcessEnv} [env] 环境变量。
 * @param {string} [executable] 可执行文件路径（用来区分 Edge / Chrome）。
 * @returns {string} profile 目录。
 */
export function defaultProfileDir(env = process.env, executable = '') {
  const localAppData = env.LOCALAPPDATA ?? join(env.USERPROFILE ?? '.', 'AppData', 'Local')
  const family = /chrome/i.test(executable) ? 'chrome' : 'edge'
  return join(localAppData, 'whalehunt', `${family}-profile`)
}

/**
 * 默认的"文件在不在"判断。
 * @param {string} path 路径。
 * @returns {Promise<boolean>} 是否存在。
 */
async function defaultExists(path) {
  try {
    await access(path)
    return true
  } catch {
    return false
  }
}

/**
 * 找一个本地 Chromium 可执行文件。
 * @param {{env?: NodeJS.ProcessEnv, exists?: (path: string) => Promise<boolean>}} [options] 依赖。
 * @returns {Promise<string|null>} 找到的路径（找不到是 null）。
 */
export async function detectExecutable(options = {}) {
  const env = options.env ?? process.env
  const exists = options.exists ?? defaultExists
  for (const candidate of browserCandidates(env)) {
    if (await exists(candidate)) return candidate
  }
  return null
}

/**
 * 拉起参数。和脚本保持同一组开关：专用 profile + 不弹首次运行向导。
 * @param {{port: number, profileDir: string, extraArgs?: string[], url?: string}} options 参数。
 * @returns {string[]} 命令行参数。
 */
export function buildLaunchArgs(options) {
  return [
    `--remote-debugging-port=${options.port}`,
    `--user-data-dir=${options.profileDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-sync',
    ...(options.extraArgs ?? []),
    options.url === undefined || options.url === '' ? 'about:blank' : options.url,
  ]
}

/**
 * 把配置里的 `launch` 段归一成内部形状。`true` 等价于"全默认的开启"，`false`/缺省是关。
 * @param {boolean|Record<string, any>|undefined} launch 配置里的 `launch`。
 * @param {NodeJS.ProcessEnv} [env] 环境变量。
 * @returns {{enabled: boolean, executable: string, profileDir: string, waitMs: number, pollMs: number, extraArgs: string[], url: string}} 归一结果。
 */
export function resolveLaunchConfig(launch, env = process.env) {
  if (launch === undefined || launch === null || launch === false) {
    return { enabled: false, executable: '', profileDir: '', waitMs: DEFAULT_WAIT_MS, pollMs: DEFAULT_POLL_MS, extraArgs: [], url: '' }
  }
  const raw = launch === true ? {} : launch
  return {
    enabled: raw.enabled !== false,
    executable: expandPath(raw.executable ?? '', env),
    profileDir: expandPath(raw.profileDir ?? '', env),
    waitMs: Number.isFinite(raw.waitMs) ? raw.waitMs : DEFAULT_WAIT_MS,
    pollMs: Number.isFinite(raw.pollMs) ? raw.pollMs : DEFAULT_POLL_MS,
    extraArgs: Array.isArray(raw.args) ? raw.args.map(String) : [],
    url: typeof raw.url === 'string' ? raw.url : '',
  }
}

/**
 * 探一下端点通不通（`/json/version` 是 Chromium 的调试版本接口）。
 * @param {string} endpoint 端点。
 * @param {number} [timeoutMs] 超时。
 * @param {typeof fetch} [fetchImpl] 注入用。
 * @returns {Promise<Record<string, any>>} 版本信息。
 */
export async function probeEndpoint(endpoint, timeoutMs = 1500, fetchImpl = fetch) {
  const response = await fetchImpl(`${endpoint}/json/version`, { signal: AbortSignal.timeout(timeoutMs) })
  if (!response.ok) throw new Error(`HTTP ${response.status}`)
  return await response.json()
}

/**
 * 建一个"按需拉起本地浏览器"的执行器。
 *
 * 除了 `ensure()`，这里不暴露别的方法：调用方只需要"确保端点可用"，
 * 起没起、起的是谁，写在返回值里。
 * @param {{
 *   launch?: boolean|Record<string, any>,
 *   endpoint: string,
 *   env?: NodeJS.ProcessEnv,
 *   exists?: (path: string) => Promise<boolean>,
 *   mkdir?: (path: string, options: {recursive: boolean}) => Promise<any>,
 *   spawnImpl?: typeof spawn,
 *   probe?: (endpoint: string) => Promise<Record<string, any>>,
 *   sleep?: (ms: number) => Promise<void>,
 *   now?: () => number,
 *   log?: (message: string) => void,
 * }} options 依赖与配置。
 * @returns {{enabled: boolean, ensure: () => Promise<Record<string, any>>}} 执行器。
 */
export function createLauncher(options) {
  const env = options.env ?? process.env
  const endpoint = options.endpoint
  const config = resolveLaunchConfig(options.launch, env)
  const exists = options.exists ?? defaultExists
  const mkdirImpl = options.mkdir ?? mkdir
  const spawnImpl = options.spawnImpl ?? spawn
  const probe = options.probe ?? (async target => await probeEndpoint(target))
  const sleep = options.sleep ?? (async ms => { await new Promise(resolve => setTimeout(resolve, ms)) })
  const now = options.now ?? Date.now
  const log = options.log ?? (() => {})

  // 并发调用（比如同一个回合里 open + read）只起一个实例。
  let pending = null

  /**
   * 端点现在通不通。探测失败不抛，只回 false。
   * @returns {Promise<boolean>} 通不通。
   */
  const isUp = async () => {
    try {
      await probe(endpoint)
      return true
    } catch {
      return false
    }
  }

  /**
   * 等端点通，最多 `waitMs`。spawn 自己报错（比如路径不对）时立刻收手，不白等满。
   * @param {string} executable 已拉起的可执行文件（报错用）。
   * @param {string} profileDir 已用的 profile 目录（报错用）。
   * @param {() => Error|null} spawnFailure 取 spawn 的异步错误。
   * @returns {Promise<void>}
   */
  const waitUntilUp = async (executable, profileDir, spawnFailure) => {
    const deadline = now() + config.waitMs
    while (now() < deadline) {
      await sleep(config.pollMs)
      const spawnError = spawnFailure()
      if (spawnError !== null) throw new Error(`拉起 ${executable} 失败：${spawnError.message}`)
      if (await isUp()) return
    }
    throw new Error(
      `已尝试拉起 ${executable}（profile ${profileDir}），但 ${endpoint} 在 ${config.waitMs}ms 内没通：`
      + '端口可能被别的进程占着，或者这个 profile 已经被你手动打开的窗口占用（同一个 profile 只能有一个浏览器进程）。',
    )
  }

  /**
   * 起一次实例。
   * @returns {Promise<Record<string, any>>} 结果。
   */
  const launchOnce = async () => {
    const executable = config.executable !== ''
      ? config.executable
      : await detectExecutable({ env, exists })
    if (executable === null) {
      throw new Error(`找不到本地浏览器，找过这些位置：${browserCandidates(env).join('、')}。装好 Edge/Chrome，或在 launch.executable 里写绝对路径。`)
    }
    const profileDir = config.profileDir !== '' ? config.profileDir : defaultProfileDir(env, executable)
    await mkdirImpl(profileDir, { recursive: true })
    const args = buildLaunchArgs({ port: portOf(endpoint), profileDir, extraArgs: config.extraArgs, url: config.url })
    log(`拉起 ${executable}（profile ${profileDir}）`)
    /** @type {Error|null} */
    let spawnError = null
    const child = spawnImpl(executable, args, { detached: true, stdio: 'ignore' })
    child.on?.('error', error => { spawnError = error })
    child.unref?.()
    await waitUntilUp(executable, profileDir, () => spawnError)
    return { launched: true, executable, profileDir, at: new Date(now()).toISOString() }
  }

  return {
    enabled: config.enabled,

    /**
     * 确保端点可用：已经通就什么都不做，不通就起一个（并发调用共用同一个启动过程）。
     * @returns {Promise<Record<string, any>>} `{launched: false}` 或 `{launched: true, executable, profileDir, at}`。
     */
    async ensure() {
      if (!config.enabled) throw new Error('自动拉起没开（launch.enabled=false）')
      if (await isUp()) return { launched: false }
      if (pending !== null) return await pending
      pending = launchOnce().finally(() => { pending = null })
      return await pending
    },
  }
}
