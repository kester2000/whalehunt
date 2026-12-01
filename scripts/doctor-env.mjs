#!/usr/bin/env node
/**
 * 换机器部署前的环境自检（对应 docs/deploy.md）。
 *
 * 只读检查，不改任何文件：把「哪一步没做」直接指出来，而不是等人跑起来才报错。
 * 用法：
 *   node scripts/doctor-env.mjs
 *   node scripts/doctor-env.mjs --profile C:\Users\xx\.dsh\profiles\desktop
 */
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { request } from 'node:http'

const args = process.argv.slice(2)
const profileFlag = args.indexOf('--profile')
const home = homedir()
const dshHome = process.env.DSH_HOME ?? join(home, '.dsh')
const profileDir = profileFlag !== -1 ? args[profileFlag + 1] : join(dshHome, 'profiles', 'desktop')
const repo = process.cwd()

/** @type {Array<{name: string, ok: boolean, detail: string, fix?: string}>} */
const results = []
const add = (name, ok, detail, fix, optional = false) => results.push({ name, ok, detail, fix, optional })

/** 读文件，读不到给空串。 */
function read(path) {
  try {
    return readFileSync(path, 'utf8')
  } catch {
    return ''
  }
}

/** 判断一个 URL 是否可连（3 秒）。 */
function reachable(url) {
  return new Promise(resolve => {
    const req = request(url, { timeout: 3000 }, res => {
      res.resume()
      resolve(true)
    })
    req.on('error', () => resolve(false))
    req.on('timeout', () => {
      req.destroy()
      resolve(false)
    })
    req.end()
  })
}

// 1. Node 版本
const major = Number(process.versions.node.split('.')[0])
add('Node ≥ 22', major >= 22, `当前 v${process.versions.node}`, '升级 Node 到 22 以上（zstd 解压与 node:test 都要）')

// 2. 本仓库结构
for (const file of ['package.json', 'cordis.patch.yml', 'src/index.js', 'skills/README.md']) {
  add(`仓库文件 ${file}`, existsSync(join(repo, file)), existsSync(join(repo, file)) ? '存在' : '缺失', '确认在仓库根目录运行本脚本')
}

// 3. DSH profile
add('DSH profile 目录', existsSync(profileDir), profileDir, '先启动一次 DSH，让它生成 profile')
const profilePatch = read(join(profileDir, 'cordis.patch.yml'))
const bundlePatch = read(join(repo, 'cordis.patch.yml'))
const profilePackage = read(join(profileDir, 'package.json'))
add(
  'profile 依赖了本 bundle',
  /@whalehunt\/whalehunt/.test(profilePackage),
  /@whalehunt\/whalehunt/.test(profilePackage) ? '已声明' : '没声明',
  '用 DSH 的 plugin_manager install_bundle 安装本目录，或手动加 link 依赖',
)
add('权限预设含 danger-full-access', /danger-full-access/.test(profilePatch), /danger-full-access/.test(profilePatch) ? '已配置' : '未配置', '可选项：按 docs/deploy.md 的权限段补上；也可以在会话里直接选「完全权限」', true)

// 3.1 派单路由：provider 名不写死——profile 覆盖优先、仓库 patch 兜底，
//     再用运行期自检 `whalehunt/doctor.json` 判定它到底注册上没有（补丁只在进程启动时组装）。
const pick = (pattern, text) => pattern.exec(text)?.[1] ?? ''
const patchText = `${profilePatch}\n${bundlePatch}`
const provider = pick(/reasonerProvider:\s*['"]?([\w-]+)/, patchText)
const model = pick(/reasonerModel:\s*['"]?([\w.-]+)/, patchText)
const credentialRef = pick(/credentialRef:\s*['"]?([\w-]+)/, patchText) || 'GLM_API_KEY'
const dataDir = join(dshHome, 'whalehunt')
const doctorText = read(join(dataDir, 'doctor.json'))
let doctorDoc = null
try {
  doctorDoc = doctorText === '' ? null : JSON.parse(doctorText)
} catch {
  doctorDoc = null
}
const route = doctorDoc?.routes?.[`${provider}/${model}`]
const catalog = doctorDoc?.models?.[provider] ?? []
const catalogBacked = (doctorDoc?.providers ?? []).some(item => item.id === provider)
add(
  '派单路由已注册',
  route?.ok === true,
  route === undefined
    ? doctorDoc === null
      ? '还没有 doctor.json：DSH 没带这份配置启动过'
      : `${provider}/${model} 不在自检结果里`
    : `已注册（${doctorDoc.at} 的启动自检）`,
  '重启 DSH 后再跑本脚本（补丁在进程启动时组装，不重启不生效）',
)
add(
  '推理模型在目录里',
  catalog.includes(model),
  catalog.length === 0 ? `没查到 ${provider} 的模型目录` : `可用：${catalog.join(' / ')}`,
  '改 whalehunt-host 的 reasonerModel，或换一个内置 provider',
)
add(
  '推理模型收图（D11）',
  (route?.input ?? []).includes('image'),
  (route?.input ?? []).includes('image') ? `input: ${route.input.join('+')}` : '这个模型只收文字，原图派单会退化',
  '选 input 含 image 的模型（zai-coding-cn 的 glm-4.6v / glm-5.3-flash 都收图）',
)
add(
  '自定义 provider 的上下文窗',
  catalogBacked || /contextWindow:\s*\d+/.test(profilePatch),
  catalogBacked ? '内置目录自带，无需手写' : /contextWindow:\s*\d+/.test(profilePatch) ? '已写' : '没写（会退回默认 1,000,000）',
  '自定义 provider 要在 llm-pi-ai.models 下写 contextWindow: 131072',
)

// 4. 凭据（只看有没有，不打印值）：订阅型 provider（openai-codex 这类）不用 env key，
//    它的登录态是 .credentials.yaml 里的一条 records 记录。
const credentials = read(join(dshHome, '.credentials.yaml'))
const hasKey = new RegExp(`${credentialRef}\\s*:\\s*\\S+`).test(credentials)
const hasGrant = new RegExp(`^\\s{2}llm-pi-ai/${provider}:`, 'm').test(credentials)
add(
  `凭据 ${provider} 已登记`,
  hasKey || hasGrant,
  hasGrant
    ? `OAuth 记录 llm-pi-ai/${provider}（订阅登录，不用 env key）`
    : hasKey
      ? `${join(dshHome, '.credentials.yaml')} 里有 ${credentialRef}（值不显示）`
      : `既没有 ${credentialRef}，也没有 llm-pi-ai/${provider} 记录`,
  `把 key 写进 refs.${credentialRef}，或让 ${provider} 走一次订阅登录（记录落在 records.llm-pi-ai/${provider}）`,
)

// 5. 数据目录与白板
add('数据目录', existsSync(dataDir), dataDir, '跑一次 whalehunt_status 会自动创建')
const stateText = read(join(dataDir, 'state.json'))
let stateOk = false
let stateDetail = '还没有 state.json（第一次运行会建）'
if (stateText !== '') {
  try {
    const parsed = JSON.parse(stateText)
    stateOk = typeof parsed === 'object' && parsed !== null
    stateDetail = stateOk ? `可解析，版本 ${parsed.version}，题数 ${Object.keys(parsed.bindings ?? {}).length}` : '不是对象'
  } catch (error) {
    stateDetail = `解析失败：${error instanceof Error ? error.message : String(error)}`
  }
}
add('state.json 可解析', stateText === '' ? true : stateOk, stateDetail, 'state.json 坏了会被备份成 .broken-* 并重建；先看备份')

// 6. 技巧库
add('技巧库目录', existsSync(join(repo, 'skills')), join(repo, 'skills'), '缺了就建一个空目录（skill-filesystem 会加载它）')
add(
  'skillsDir 指向仓库',
  /skillsDir:\s*['"]?\S*skills/.test(bundlePatch),
  /skillsDir:/.test(bundlePatch) ? '已配置' : '没配置（会落到数据目录下的 skills/）',
  '在 cordis.patch.yml 的 whalehunt-host.config 里写 skillsDir',
)

// 7. QQ（可选）
const qqId = /appId:\s*['"]?([^'"\s]*)/.exec(bundlePatch)?.[1] ?? ''
add('QQ 凭据（可选）', qqId !== '', qqId === '' ? '没填：通道保持待命，群里收不到消息' : '已填 appId', '填 whalehunt-qq.appId / appSecret，再跑 scripts/p0/qq-token.mjs', true)

// 8. 浏览器调试端口（可选）
const cdp = await reachable('http://127.0.0.1:9222/json/version')
add(
  '浏览器调试端口 9222（可选）',
  cdp,
  cdp ? '可连' : '当下没起（第一次 whalehunt_browse 会按默认配置自动拉起本地 Edge）',
  '调一次 whalehunt_browse（probe）会自己拉起；手工兜底 node scripts/edge-cdp.mjs',
  true,
)

// 9. git 钩子（本仓库的保密闸门）
const hooksPath = (() => {
  try {
    return readFileSync(join(repo, '.git', 'config'), 'utf8').includes('hooksPath = .githooks')
  } catch {
    return false
  }
})()
add('git 钩子已启用', hooksPath, hooksPath ? '.githooks' : '未启用', 'git config core.hooksPath .githooks')

const width = Math.max(...results.map(item => item.name.length))
console.log('鲸寻环境自检\n' + '─'.repeat(width + 30))
for (const item of results) {
  console.log(`${item.ok ? '✅' : '❌'} ${item.name.padEnd(width)}  ${item.detail}`)
  if (!item.ok && item.fix !== undefined) console.log(`${' '.repeat(width + 4)}→ ${item.fix}`)
}
const failed = results.filter(item => !item.ok)
const blocking = failed.filter(item => item.optional !== true)
console.log('─'.repeat(width + 30))
console.log(`通过 ${results.length - failed.length} / ${results.length}` + (blocking.length === 0 && failed.length > 0 ? `（其余 ${failed.length} 项是可选项，不影响开工）` : ''))
process.exit(blocking.length === 0 ? 0 : 1)
