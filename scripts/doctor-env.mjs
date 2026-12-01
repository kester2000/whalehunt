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
add(
  'profile 里有 glm 路由',
  /id:\s*llm-pi-ai/.test(profilePatch) && /glm-5\.4/.test(profilePatch),
  profilePatch === '' ? '读不到 cordis.patch.yml' : '已配置',
  '按 docs/deploy.md 第 3 步合并 deploy/profile.patch.example.yml',
)
add(
  'glm 模型写了 contextWindow',
  /contextWindow:\s*131072/.test(profilePatch),
  /contextWindow:\s*[\d]+/.test(profilePatch) ? '已写' : '没写（会退回默认 1,000,000）',
  '在 profile 的 llm-pi-ai.models[glm-5.4] 下加 contextWindow: 131072',
)
const profilePackage = read(join(profileDir, 'package.json'))
add(
  'profile 依赖了本 bundle',
  /@whalehunt\/whalehunt/.test(profilePackage),
  /@whalehunt\/whalehunt/.test(profilePackage) ? '已声明' : '没声明',
  '用 DSH 的 plugin_manager install_bundle 安装本目录，或手动加 link 依赖',
)
add('权限预设含 danger-full-access', /danger-full-access/.test(profilePatch), /danger-full-access/.test(profilePatch) ? '已配置' : '未配置', '可选项：按 docs/deploy.md 的权限段补上')

// 4. 凭据（只看有没有，不打印值）
const credentials = read(join(dshHome, '.credentials.yaml'))
const hasKey = /GLM_API_KEY\s*:\s*\S+/.test(credentials)
add('GLM 凭据已写入', hasKey, hasKey ? `${join(dshHome, '.credentials.yaml')} 里有 GLM_API_KEY（值不显示）` : '没找到 GLM_API_KEY', '把 coding-plan key 写进 refs.GLM_API_KEY')

// 5. 数据目录与白板
const dataDir = join(dshHome, 'whalehunt')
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
const bundlePatch = read(join(repo, 'cordis.patch.yml'))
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
add('Chrome 调试端口 9222（可选）', cdp, cdp ? '可连' : '连不上：whalehunt_browse 用不了', '用 --remote-debugging-port=9222 重启 Chrome，并保持登录态', true)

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
