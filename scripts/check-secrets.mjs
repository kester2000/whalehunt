#!/usr/bin/env node
/**
 * 密钥泄露扫描（规范见 docs/secrets.md）。
 *
 * 三种模式：
 *   node scripts/check-secrets.mjs            扫「已跟踪文件」（CI / 手动）
 *   node scripts/check-secrets.mjs --staged   扫「暂存区」（pre-commit 钩子用）
 *   node scripts/check-secrets.mjs --all      扫全部 git 对象（历史审计）
 *
 * 规则分三类：
 *   1. 文件名：凭据类文件根本不该被跟踪；
 *   2. 内容：赋值形态的密钥、`sk-…`、`Bearer …`；
 *   3. 精确比对：把真实凭据读进内存，逐文件比对（**不打印密钥**）。
 *
 * 故意只输出「哪个文件第几行命中哪条规则」，永远不输出命中的内容——
 * 一份会打印密钥的检查脚本，本身就是新的泄露面。
 */
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const repo = execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8', cwd: process.cwd() }).trim()
const mode = process.argv.includes('--staged') ? 'staged' : process.argv.includes('--all') ? 'all' : 'tracked'

/** 凭据类文件名：出现即违规，不看内容。 */
const FORBIDDEN_NAMES = [
  /(^|\/)\.credentials?$/i,
  /(^|\/)credentials?\.(ya?ml|json|txt|ini)$/i,
  /(^|\/)secrets?\.(ya?ml|json|txt|env)$/i,
  /(^|\/)\.env(\.|$)/i,
  /\.pem$/i,
  /\.key$/i,
  /(^|\/)id_(rsa|ed25519|ecdsa)(\.|$)/i,
]

/**
 * 内容规则：只认「看起来真的是一把钥匙」的形态。
 *
 * 每条是 `test(line) => boolean`。宁可漏一条边界形态，也不要天天误报——
 * 误报多了人就会加 `--no-verify`，那道闸就等于不存在。
 */
const CONTENT_RULES = [
  { id: 'sk-key', test: line => /sk-[A-Za-z0-9_-]{16,}/.test(line) },
  { id: 'bearer', test: line => /Bearer\s+[A-Za-z0-9._-]{20,}/.test(line) },
  {
    id: 'assigned-secret',
    test: line => {
      const match = /(?:api[_-]?key|secret|token|passwd|password)\s*[:=]\s*['"]?([A-Za-z0-9._\-/+=]{16,})['"]?/i.exec(line)
      if (match === null) return false
      const value = match[1]
      // `process.env.XXX` 这类是引用，不是密钥本身
      if (/^(process|import|os|env|require|globalThis|this)/i.test(value)) return false
      // 真密钥几乎一定同时含字母与数字；纯字母的大写常量多半是变量名
      return /\d/.test(value) && /[A-Za-z]/.test(value)
    },
  },
  {
    // 智谱/OpenAI 一类长随机串：32+ 位十六进制或 base64 风格，且被引号括起来
    id: 'long-random',
    test: line => /['"](?:[A-Za-z0-9]{32,}|[A-Za-z0-9+/=]{40,})['"]/.test(line),
  },
]

/** 允许出现的例外（必须在这里写清理由）。 */
const ALLOWLIST = [
  // 规范文档里会举例说明"长什么样算密钥"，但不会写真的。
  'docs/secrets.md',
]

/**
 * 例外是否覆盖某个路径。
 * @param {string} path 相对路径。
 * @returns {boolean} true 表示这次跳过它。
 */
function allowed(path) {
  return ALLOWLIST.includes(path)
}

/** 从凭据文件读真实密钥（读不到就跳过精确比对）。 */
function realKeys() {
  const keys = []
  for (const name of ['.credentials.yaml', 'credentials.yaml']) {
    let text
    try {
      text = readFileSync(join(homedir(), '.dsh', name), 'utf8')
    } catch {
      continue
    }
    for (const match of text.matchAll(/^\s*[A-Z0-9_]+\s*:\s*['"]?([^\s'"#]+)['"]?\s*$/gm)) {
      if (match[1].length >= 16) keys.push(match[1])
    }
  }
  return keys
}

/** 取出本模式要扫的文件：路径 → 内容。 */
function collect() {
  const files = new Map()
  if (mode === 'tracked') {
    // `-z`：路径按原样给（不转义）。否则中文文件名会被 git 输出成 "\351..." 的引号形式，
    // 再喂回 `git show :<path>` 就报 unknown revision——设计书文件名就是中文的。
    const list = execFileSync('git', ['ls-files', '-z'], { encoding: 'utf8', cwd: repo }).split('\0').filter(Boolean)
    for (const path of list) files.set(path, safeRead(path))
  } else if (mode === 'staged') {
    const list = execFileSync('git', ['diff', '--cached', '--name-only', '-z', '--diff-filter=ACMR'], { encoding: 'utf8', cwd: repo })
      .split('\0').filter(Boolean)
    for (const path of list) {
      // 暂存区的内容才是"将要进库"的那一份，不能读工作区。
      files.set(path, execFileSync('git', ['show', `:${path}`], { encoding: 'utf8', cwd: repo, maxBuffer: 32 * 1024 * 1024 }))
    }
  } else {
    const list = execFileSync('git', ['-c', 'core.quotepath=false', 'rev-list', '--objects', '--all'], { encoding: 'utf8', cwd: repo })
      .split('\n').filter(Boolean)
    for (const line of list) {
      const [sha, ...rest] = line.split(' ')
      const path = rest.join(' ')
      files.set(path === '' ? sha : path, execFileSync('git', ['cat-file', '-p', sha], { encoding: 'utf8', cwd: repo, maxBuffer: 64 * 1024 * 1024 }))
    }
  }
  return files
}

/**
 * 读工作区文件；二进制或读不了按空处理。
 * @param {string} path 相对路径。
 * @returns {string} 内容。
 */
function safeRead(path) {
  try {
    return readFileSync(join(repo, path), 'utf8')
  } catch {
    return ''
  }
}

const keys = realKeys()
const files = collect()
const findings = []

for (const [path, content] of files) {
  if (allowed(path)) continue
  if (FORBIDDEN_NAMES.some(re => re.test(path))) {
    findings.push({ path, line: 0, rule: '文件名是凭据类' })
  }
  const lines = content.split('\n')
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]
    for (const rule of CONTENT_RULES) {
      if (rule.test(line)) findings.push({ path, line: index + 1, rule: rule.id })
    }
    for (const key of keys) {
      if (line.includes(key)) findings.push({ path, line: index + 1, rule: '与真实凭据完全一致' })
    }
  }
}

console.log(`扫描模式：${mode}；文件 ${files.size} 个；真实凭据 ${keys.length} 把（只用于比对）`)
if (findings.length === 0) {
  console.log('没有发现密钥泄露迹象。')
  process.exit(0)
}
console.error(`发现 ${findings.length} 处疑似泄露：`)
for (const item of findings) {
  console.error(`  ${item.path}:${item.line}  ${item.rule}`)
}
console.error('处理：从文件里删掉密钥、换成 ref 名（见 docs/secrets.md）。若已经提交过，先轮换密钥，再改历史。')
process.exit(2)
