import assert from 'node:assert/strict'
import test from 'node:test'

import {
  browserCandidates,
  buildLaunchArgs,
  createLauncher,
  detectExecutable,
  expandPath,
  portOf,
  resolveLaunchConfig,
} from '../src/browser/launch.js'
import { createBrowserPort } from '../src/browser/index.js'

/** 假的环境变量：固定盘符，不依赖本机装了什么。 */
const ENV = {
  ProgramFiles: 'C:\\Program Files',
  'ProgramFiles(x86)': 'C:\\Program Files (x86)',
  LOCALAPPDATA: 'C:\\Users\\tester\\AppData\\Local',
  USERPROFILE: 'C:\\Users\\tester',
}

/**
 * 造一个记录调用的假 spawn。
 * @returns {{calls: Array<Record<string, any>>, spawnImpl: Function}} 记录与实现。
 */
function fakeSpawn() {
  const calls = []
  const spawnImpl = (executable, args, options) => {
    calls.push({ executable, args, options })
    return { on() {}, unref() {} }
  }
  return { calls, spawnImpl }
}

/** 记录 mkdir 但不碰真实磁盘（测试里 profile 目录是编的）。 */
const noMkdir = async () => {}

/**
 * 造一个"第 n 次之后才通"的端点探测。
 * @param {number} failures 前几次失败。
 * @returns {{probe: Function, calls: number}} 探测函数与调用次数。
 */
function flakyProbe(failures) {
  const state = { calls: 0 }
  const probe = async () => {
    state.calls += 1
    if (state.calls <= failures) throw new Error('fetch failed')
    return { Browser: 'Edg/158' }
  }
  return { probe, get calls() { return state.calls } }
}

test('路径展开：%NAME% 与 ~\\ 都能认，认不出的原样留着', () => {
  assert.equal(expandPath('%LOCALAPPDATA%\\whalehunt\\edge-profile', ENV), 'C:\\Users\\tester\\AppData\\Local\\whalehunt\\edge-profile')
  assert.equal(expandPath('~\\bin\\msedge.exe', ENV), 'C:\\Users\\tester\\bin\\msedge.exe')
  assert.equal(expandPath('%NOPE%\\x.exe', ENV), '%NOPE%\\x.exe')
  assert.equal(expandPath('', ENV), '')
})

test('候选路径：Edge 三个位置在前，Chrome 在后', () => {
  const candidates = browserCandidates(ENV)
  assert.equal(candidates.length, 6)
  assert.match(candidates[0], /Program Files \(x86\).*Microsoft.*Edge.*msedge\.exe$/)
  assert.match(candidates[1], /Program Files\\Microsoft.*Edge.*msedge\.exe$/)
  assert.match(candidates[2], /AppData.*Local.*Microsoft.*Edge.*msedge\.exe$/)
  assert.match(candidates[3], /Program Files\\Google.*Chrome.*chrome\.exe$/)
})

test('找可执行文件：按优先级取第一个存在的，都没有就是 null', async () => {
  const present = new Set([browserCandidates(ENV)[4]])
  const found = await detectExecutable({ env: ENV, exists: async path => present.has(path) })
  assert.equal(found, browserCandidates(ENV)[4])
  assert.equal(await detectExecutable({ env: ENV, exists: async () => false }), null)
})

test('配置归一：不写 launch 是关；true 是默认开；显式 enabled:false 还是关', () => {
  assert.equal(resolveLaunchConfig(undefined, ENV).enabled, false)
  assert.equal(resolveLaunchConfig(false, ENV).enabled, false)
  assert.equal(resolveLaunchConfig(true, ENV).enabled, true)
  assert.equal(resolveLaunchConfig({ enabled: false }, ENV).enabled, false)
  const custom = resolveLaunchConfig({ enabled: true, executable: '%LOCALAPPDATA%\\msedge.exe', profileDir: '~\\p', waitMs: 5000 }, ENV)
  assert.equal(custom.executable, 'C:\\Users\\tester\\AppData\\Local\\msedge.exe')
  assert.equal(custom.profileDir, 'C:\\Users\\tester\\p')
  assert.equal(custom.waitMs, 5000)
})

test('拉起参数：专用 profile + 端口 + 首启开关，附加参数放最后', () => {
  const args = buildLaunchArgs({ port: 9223, profileDir: 'C:\\p', extraArgs: ['--headless'], url: 'https://example.com' })
  assert.ok(args.includes('--remote-debugging-port=9223'))
  assert.ok(args.includes('--user-data-dir=C:\\p'))
  assert.ok(args.includes('--no-first-run'))
  assert.equal(args.at(-2), '--headless')
  assert.equal(args.at(-1), 'https://example.com')
  assert.equal(portOf('http://127.0.0.1:9333'), 9333)
  assert.equal(portOf('不是 URL'), 9222)
})

test('自动拉起：端点已经通就一个实例都不起（旧行为不被改掉）', async () => {
  const { calls, spawnImpl } = fakeSpawn()
  const launcher = createLauncher({
    launch: true,
    endpoint: 'http://127.0.0.1:9222',
    env: ENV,
    probe: async () => ({ Browser: 'Edg/158' }),
    spawnImpl,
  })
  const result = await launcher.ensure()
  assert.equal(result.launched, false)
  assert.equal(calls.length, 0)
})

test('自动拉起：不通时起一次 Edge，参数对，并等端点通', async () => {
  const { calls, spawnImpl } = fakeSpawn()
  const endpointProbe = flakyProbe(1)
  const launcher = createLauncher({
    launch: true,
    endpoint: 'http://127.0.0.1:9222',
    env: ENV,
    exists: async path => path === browserCandidates(ENV)[0],
    probe: endpointProbe.probe,
    spawnImpl,
    mkdir: noMkdir,
    sleep: async () => {},
  })
  const result = await launcher.ensure()
  assert.equal(result.launched, true)
  assert.equal(result.executable, browserCandidates(ENV)[0])
  assert.equal(calls.length, 1)
  assert.equal(calls[0].options.detached, true)
  assert.equal(calls[0].options.stdio, 'ignore')
  assert.ok(calls[0].args.includes('--remote-debugging-port=9222'))
  assert.ok(calls[0].args.some(arg => arg.endsWith('whalehunt\\edge-profile')))
})

test('自动拉起：并发调用只起一个实例', async () => {
  const { calls, spawnImpl } = fakeSpawn()
  const endpointProbe = flakyProbe(1)
  const launcher = createLauncher({
    launch: true,
    endpoint: 'http://127.0.0.1:9222',
    env: ENV,
    exists: async () => true,
    probe: endpointProbe.probe,
    spawnImpl,
    mkdir: noMkdir,
    sleep: async () => {},
  })
  await Promise.all([launcher.ensure(), launcher.ensure()])
  assert.equal(calls.length, 1)
})

test('自动拉起：找不到浏览器时把找过的路径都列出来', async () => {
  const launcher = createLauncher({
    launch: true,
    endpoint: 'http://127.0.0.1:9222',
    env: ENV,
    exists: async () => false,
    probe: async () => { throw new Error('fetch failed') },
    spawnImpl: fakeSpawn().spawnImpl,
  })
  await assert.rejects(
    () => launcher.ensure(),
    error => /找不到本地浏览器/.test(error.message) && /msedge\.exe/.test(error.message) && /chrome\.exe/.test(error.message),
  )
})

test('自动拉起：起了但端点一直不通，要报出可执行文件与 profile，别让人猜', async () => {
  const launcher = createLauncher({
    launch: true,
    endpoint: 'http://127.0.0.1:9222',
    env: ENV,
    exists: async () => true,
    probe: async () => { throw new Error('fetch failed') },
    spawnImpl: fakeSpawn().spawnImpl,
    mkdir: noMkdir,
    sleep: async () => {},
    now: (() => { let t = 0; return () => (t += 100) })(),
  })
  await assert.rejects(
    () => launcher.ensure(),
    error => /没通/.test(error.message) && /msedge\.exe/.test(error.message) && /edge-profile/.test(error.message),
  )
})

test('自动拉起：spawn 自己报错（路径不对）时立刻收手，不白等满 waitMs', async () => {
  const launcher = createLauncher({
    launch: { enabled: true, waitMs: 60000, pollMs: 1 },
    endpoint: 'http://127.0.0.1:9222',
    env: ENV,
    exists: async () => true,
    probe: async () => { throw new Error('fetch failed') },
    spawnImpl: () => ({
      on(type, handler) { if (type === 'error') queueMicrotask(() => handler(new Error('ENOENT'))) },
      unref() {},
    }),
    mkdir: noMkdir,
    sleep: async ms => { await new Promise(resolve => setTimeout(resolve, ms)) },
  })
  const started = Date.now()
  await assert.rejects(
    () => launcher.ensure(),
    error => /拉起 .* 失败/.test(error.message) && /ENOENT/.test(error.message),
  )
  assert.ok(Date.now() - started < 5000)
})

test('浏览器端口：连不上先拉起再重试一次，probe 报出"已自动拉起"', async () => {
  let listed = 0
  const port = createBrowserPort({
    dataDir: '.',
    list: async () => {
      listed += 1
      if (listed === 1) throw new Error('连不上 http://127.0.0.1:9222：fetch failed')
      return [{ type: 'page', url: 'https://example.com', title: '题目' }]
    },
    ensureReady: async () => ({ launched: true, executable: 'msedge.exe' }),
  })
  const probe = await port.probe()
  assert.equal(probe.ok, true)
  assert.equal(probe.launched, true)
  assert.match(probe.message, /已自动拉起本地浏览器/)
  assert.equal(listed, 2)
})

test('浏览器端口：拉起也失败时，两句原因都要带上（原错误 + 拉起原因）', async () => {
  const port = createBrowserPort({
    dataDir: '.',
    list: async () => { throw new Error('连不上 http://127.0.0.1:9222：fetch failed') },
    ensureReady: async () => { throw new Error('找不到本地浏览器') },
  })
  const probe = await port.probe()
  assert.equal(probe.ok, false)
  assert.match(probe.message, /连不上/)
  assert.match(probe.message, /自动拉起失败：找不到本地浏览器/)
})

test('浏览器端口：第二次还连不上就停手，不再重试', async () => {
  let listed = 0
  const port = createBrowserPort({
    dataDir: '.',
    list: async () => {
      listed += 1
      throw new Error('还是连不上')
    },
    ensureReady: async () => ({ launched: true }),
  })
  const probe = await port.probe()
  assert.equal(probe.ok, false)
  assert.equal(listed, 2)
  assert.match(probe.message, /刚自动拉起过/)
})

test('浏览器端口：没配自动拉起时行为照旧，错误原样传出来', async () => {
  const port = createBrowserPort({
    dataDir: '.',
    list: async () => { throw new Error('连不上 http://127.0.0.1:9222：fetch failed') },
  })
  const probe = await port.probe()
  assert.equal(probe.ok, false)
  assert.equal(probe.message, '连不上 http://127.0.0.1:9222：fetch failed')
})
