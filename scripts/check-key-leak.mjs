/**
 * 检查 GLM key 有没有出现在仓库（工作区 + 全部 git 对象）里。
 *
 * 只输出布尔与命中文件名，**不打印密钥本身**。
 */
import { execFileSync } from 'node:child_process'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const repo = process.argv[2] ?? 'D:/code/whalehunt'

/** 从凭据文件里取出 GLM_API_KEY 的值。 */
function readKey() {
  const candidates = [
    join(homedir(), '.dsh', '.credentials.yaml'),
    join(homedir(), '.dsh', 'credentials.yaml'),
  ]
  for (const path of candidates) {
    let text
    try {
      text = readFileSync(path, 'utf8')
    } catch {
      continue
    }
    // 只认 refs 段下的 GLM_API_KEY: <value>
    const match = /GLM_API_KEY\s*:\s*['"]?([^\s'"#]+)['"]?/.exec(text)
    if (match !== null) return { key: match[1], path }
  }
  return null
}

const found = readKey()
if (found === null) {
  console.log('没找到凭据文件里的 GLM_API_KEY，无法比对。')
  process.exit(1)
}
const { key, path } = found
console.log(`凭据来源：${path}`)
console.log(`密钥长度：${key.length}，首3位 ${key.slice(0, 3)}，末3位 ${key.slice(-3)}（不打印全文）`)

let hits = 0

// 1. 工作区：所有非 .git 文件
function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    if (name === '.git' || name === 'node_modules') continue
    const full = join(dir, name)
    const stats = statSync(full)
    if (stats.isDirectory()) walk(full, out)
    else out.push(full)
  }
  return out
}
const files = walk(repo)
const treeHits = files.filter(file => {
  try {
    return readFileSync(file, 'utf8').includes(key)
  } catch {
    return false
  }
})
console.log(`工作区文件：${files.length} 个，命中 ${treeHits.length} 个`)
for (const file of treeHits) console.log(`  ! ${file}`)
hits += treeHits.length

// 2. git 对象：所有 commit/tree/blob 的内容
const objects = execFileSync('git', ['-C', repo, 'rev-list', '--objects', '--all'], { encoding: 'utf8' })
  .split('\n')
  .filter(line => line.trim() !== '')
  .map(line => line.split(' ')[0])
let objectHits = 0
for (const sha of objects) {
  let content
  try {
    content = execFileSync('git', ['-C', repo, 'cat-file', '-p', sha], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  } catch {
    continue
  }
  if (content.includes(key)) objectHits += 1
}
console.log(`git 对象：${objects.length} 个，命中 ${objectHits} 个`)
hits += objectHits

// 3. 远端当前分支的树（如果 fetch 过）
try {
  const remoteFiles = execFileSync('git', ['-C', repo, 'ls-tree', '-r', '--name-only', 'origin/main'], { encoding: 'utf8' })
    .split('\n')
    .filter(Boolean)
  console.log(`远端 origin/main 文件数：${remoteFiles.length}`)
  console.log(`远端是否含凭据文件：${remoteFiles.some(name => /credential|\.env|secret/i.test(name)) ? '是（要查！）' : '否'}`)
} catch (error) {
  console.log(`读不到 origin/main：${error instanceof Error ? error.message : String(error)}`)
}

console.log(hits === 0 ? '\n结论：仓库（工作区 + 全部提交历史）里没有这把 key。' : `\n结论：命中 ${hits} 处，需要处理！`)
process.exit(hits === 0 ? 0 : 2)
