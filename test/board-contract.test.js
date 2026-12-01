import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { createBoard } from '../src/board/index.js'
import { LocalBoard } from '../src/board/local.js'
import { TencentDocsBoard } from '../src/board/tencent-docs.js'
import { TencentSheetBoard } from '../src/board/tencent-sheet.js'

test('后端选择：默认 local；腾讯文档/腾讯表格可构造；不认识的后端要启动即报错', () => {
  const dir = 'C:/tmp/x'
  const { board, backend } = createBoard({ dir })
  assert.equal(backend, 'local')
  assert.ok(board instanceof LocalBoard)

  // 腾讯文档是懒连接：构造不碰网络，token 没配也不会把 Host 拖挂。
  const tencent = createBoard({ backend: 'tencent-docs', dir })
  assert.equal(tencent.backend, 'tencent-docs')
  assert.ok(tencent.board instanceof TencentDocsBoard)

  const sheet = createBoard({ backend: 'tencent-sheet', dir })
  assert.equal(sheet.backend, 'tencent-sheet')
  assert.ok(sheet.board instanceof TencentSheetBoard)

  assert.throws(() => createBoard({ backend: 'nope', dir }), (error) => /可选/.test(error.message))
})

/**
 * 假的 MCP：在内存里模拟腾讯文档智能文档的四个工具。
 *
 * 只模拟白板用到的那几个，且 `smartcanvas.read` 直接回写入的 Markdown
 * （构造时用恒等 decode）。MDX ↔ Markdown 的折算由 `tencent-board.test.js` 单独钉。
 * @returns {{pages: Map<string, {title: string, content: string}>, callTool: Function}} 假客户端。
 */
function createFakeMcp() {
  /** @type {Map<string, {title: string, content: string}>} */
  const pages = new Map()
  let seq = 0
  return {
    pages,
    async callTool(name, args = {}) {
      switch (name) {
        case 'manage.create_file':
          return { error: '', file_id: 'file-1', url: 'https://docs.qq.com/aio/TEST' }
        case 'smartcanvas.get_page_tree':
          return {
            error: '',
            pages: [...pages].map(([id, page]) => ({ id, title: page.title, parent_id: '', depth: 1, child_page_ids: [] })),
            truncated: false,
          }
        case 'smartcanvas.create_page': {
          const id = `page-${++seq}`
          pages.set(id, { title: String(args.title), content: '' })
          return { error: '', page_id: id }
        }
        case 'smartcanvas.overwrite_page': {
          const page = pages.get(args.page_id)
          if (page === undefined) return { error: `没有页面 ${args.page_id}` }
          page.content = String(args.content)
          return { error: '', inserted_block_ids: ['b1'] }
        }
        case 'smartcanvas.read': {
          const page = pages.get(args.page_id)
          return { error: '', content: page?.content ?? '', next_token: '' }
        }
        default:
          throw new Error(`假 MCP 没有实现工具 ${name}`)
      }
    },
  }
}

/**
 * 假的在线表格 MCP：一个文件、多个页签、单元格网格。
 * @returns {{sheets: Map<string, {name: string, cells: Map<number, Map<number, string>>}>, callTool: Function}} 假客户端。
 */
function createFakeSheetMcp() {
  /** @type {Map<string, {name: string, cells: Map<number, Map<number, string>>}>} */
  const sheets = new Map()
  let seq = 0
  return {
    sheets,
    async callTool(name, args = {}) {
      switch (name) {
        case 'manage.create_file':
          return { error: '', file_id: 'sheet-file-1', url: 'https://docs.qq.com/sheet/TEST' }
        case 'sheet.get_sheet_info':
          return { error: '', sheets: [...sheets].map(([id, sheet]) => ({ sheet_id: id, sheet_name: sheet.name })) }
        case 'sheet.add_sheet': {
          const id = `tab-${++seq}`
          sheets.set(id, { name: String(args.name), cells: new Map() })
          return { error: '' }
        }
        case 'sheet.set_range_value': {
          const sheet = sheets.get(args.sheet_id)
          if (sheet === undefined) return { error: `没有页签 ${args.sheet_id}` }
          for (const value of args.values ?? []) {
            if (!sheet.cells.has(value.row)) sheet.cells.set(value.row, new Map())
            const text = value.string_value ?? ''
            if (text === '') sheet.cells.get(value.row).delete(value.col)
            else sheet.cells.get(value.row).set(value.col, text)
          }
          return { error: '' }
        }
        case 'sheet.get_cell_data': {
          const sheet = sheets.get(args.sheet_id)
          if (sheet === undefined) return { error: `没有页签 ${args.sheet_id}` }
          const cells = []
          for (const [row, cols] of sheet.cells) {
            for (const [col, text] of cols) {
              cells.push({ row, col, string_value: text, value_type: 'STRING', number_value: 0, bool_value: false, formula: '', rich_string: [] })
            }
          }
          return { error: '', cells, csv_data: '' }
        }
        default:
          throw new Error(`假表格 MCP 没有实现工具 ${name}`)
      }
    },
  }
}

/**
 * 白板后端契约（§8.3）。
 *
 * 换后端（腾讯文档 / 腾讯表格）时，这个文件一行不改、实现换一个对象就要能全过——
 * 否则编排层的读写语义就会在两个后端之间悄悄分叉。
 */

/**
 * 每个后端的工厂：给一个空目录，返回符合契约的 board。
 * @type {Array<{name: string, make: (dir: string) => Promise<Record<string, any>>}>}
 */
const BACKENDS = [
  { name: 'LocalBoard', make: async dir => new LocalBoard({ dir }) },
  {
    name: 'TencentDocsBoard',
    make: async dir => new TencentDocsBoard({
      mcp: createFakeMcp(),
      decode: text => text,
      registryPath: join(dir, 'tencent-board.json'),
    }),
  },
  {
    name: 'TencentSheetBoard',
    make: async dir => new TencentSheetBoard({
      mcp: createFakeSheetMcp(),
      registryPath: join(dir, 'tencent-sheet.json'),
    }),
  },
]

for (const backend of BACKENDS) {
  test(`${backend.name} 契约：建档幂等，骨架完整`, async t => {
    const dir = await mkdtemp(join(tmpdir(), 'whalehunt-board-'))
    try {
      const board = await backend.make(dir)
      const first = await board.ensurePuzzlePage({ puzzleId: '#3', title: '倒影' })
      assert.equal(first.created, true)
      const second = await board.ensurePuzzlePage({ puzzleId: '#3', title: '倒影' })
      assert.equal(second.created, false, '再次建档不应重建页面')
      assert.equal(second.version, first.version, '没改动时版本必须不变')
      const read = await board.readPuzzleSection({ puzzleId: '#3', section: '题面' })
      assert.match(read.content, /原文|附件引用/, '空页面应带占位提示')
      assert.equal(read.version.length > 0, true)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test(`${backend.name} 契约：append 追加、replace 覆盖、版本随之变化`, async t => {
    const dir = await mkdtemp(join(tmpdir(), 'whalehunt-board-'))
    try {
      const board = await backend.make(dir)
      await board.ensurePuzzlePage({ puzzleId: '#3', title: '倒影' })
      const v1 = await board.writePuzzleSection({ puzzleId: '#3', section: '题面', content: '第一段', mode: 'append' })
      const v2 = await board.writePuzzleSection({ puzzleId: '#3', section: '题面', content: '第二段', mode: 'append' })
      assert.notEqual(v2.version, v1.version, '写入后版本必须变')
      const appended = await board.readPuzzleSection({ puzzleId: '#3', section: '题面' })
      assert.match(appended.content, /第一段/)
      assert.match(appended.content, /第二段/)
      // 第一节真内容进来时，占位提示应当被替换掉，而不是叠在后面
      assert.doesNotMatch(appended.content, /原文、附件引用、图注区/)

      await board.writePuzzleSection({ puzzleId: '#3', section: '题面', content: '只剩这段', mode: 'replace' })
      const replaced = await board.readPuzzleSection({ puzzleId: '#3', section: '题面' })
      assert.equal(replaced.content.trim(), '只剩这段')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test(`${backend.name} 契约：不存在的页返回 null，不抛错`, async t => {
    const dir = await mkdtemp(join(tmpdir(), 'whalehunt-board-'))
    try {
      const board = await backend.make(dir)
      const read = await board.readPuzzleSection({ puzzleId: '#99', section: '题面' })
      assert.equal(read.content, null)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test(`${backend.name} 契约：答案册与随笔是整页渲染，可读回`, async t => {
    const dir = await mkdtemp(join(tmpdir(), 'whalehunt-board-'))
    try {
      const board = await backend.make(dir)
      const ledger = await board.renderLedger({ ledger: { version: 1, seq: 0, entries: [] }, expected: [], rounds: [] })
      assert.match(ledger.ref, /ledger/)
      const ledgerPage = await board.read('ledger')
      assert.match(ledgerPage, /# 答案册/)

      const ideas = await board.renderIdeas({ book: { version: 1, seq: 0, items: [] } })
      assert.match(ideas.ref, /ideas/)
      const ideaPage = await board.read('ideas')
      assert.match(ideaPage, /随笔/)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test(`${backend.name} 契约：写不存在的题页要报错，而不是凭空造页`, async t => {
    const dir = await mkdtemp(join(tmpdir(), 'whalehunt-board-'))
    try {
      const board = await backend.make(dir)
      await assert.rejects(
        () => board.writePuzzleSection({ puzzleId: '#404', section: '题面', content: 'x' }),
        /还不存在|not found/i,
      )
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
}
