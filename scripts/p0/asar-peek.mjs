/**
 * 临时小工具：从 Electron 的 app.asar 里按路径片段列出/抽取文件。
 *
 * 实测布局（DSH 0.2.2-rc.5 的 app.asar）：
 *   0..4   uint32 = 4
 *   4..8   uint32 = headerBuf 长度（含 jsonLen 字段与尾部 padding）
 *   8..12  uint32 = headerBuf 长度 - 4
 *   12..16 uint32 = JSON 字节长度
 *   16..   JSON 头
 *   8 + headerBufLen 起是内容区，entry.offset 相对这里。
 * 用法：
 *   node asar-peek.mjs list <asar> <子串>
 *   node asar-peek.mjs cat  <asar> <完整路径>
 * @module scripts/p0/asar-peek
 */
import { readFileSync } from 'node:fs'

const [mode, asarPath, arg] = process.argv.slice(2)
if (!mode || !asarPath || !arg) {
  console.error('usage: node asar-peek.mjs <list|cat> <asar> <arg>')
  process.exit(2)
}

const buf = readFileSync(asarPath)
const headerBufLen = buf.readUInt32LE(4)
const jsonLen = buf.readUInt32LE(12)
const headerJson = JSON.parse(buf.subarray(16, 16 + jsonLen).toString('utf8'))
const contentBase = 8 + headerBufLen

/** @param {Record<string, any>} node @param {string} prefix @param {string} needle @param {Array<Record<string, any>>} out */
function walk(node, prefix, needle, out) {
  for (const [name, entry] of Object.entries(node.files ?? {})) {
    if (entry.files) {
      walk(entry, `${prefix}${name}/`, needle, out)
    } else if (`${prefix}${name}`.includes(needle)) {
      out.push({ path: `${prefix}${name}`, offset: Number(entry.offset), size: Number(entry.size) })
    }
  }
}

const found = []
walk(headerJson, '', arg, found)
if (mode === 'list') {
  for (const row of found) console.log(`${row.size}\t${row.path}`)
} else if (mode === 'cat') {
  const row = found.find(candidate => candidate.path === arg) ?? found[0]
  if (!row) {
    console.error('not found')
    process.exit(1)
  }
  const start = contentBase + row.offset
  process.stdout.write(buf.subarray(start, start + row.size))
}
