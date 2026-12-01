import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { TAB_NAME_MAX, tabTitleOf } from '../src/core/puzzle-key.js'
import { TencentSheetBoard } from '../src/board/tencent-sheet.js'

/**
 * 假的在线表格 MCP：页签 + 单元格网格，够白板用。
 * @param {{failRename?: boolean}} [options] 让rename失败，模拟没权限/接口变。
 * @returns {{sheets: Map<string, {name: string, cells: Map<number, Map<number, string>>}>, calls: Array<string>, callTool: Function}} 假客户端。
 */
function createFakeSheetMcp(options = {}) {
  /** @type {Map<string, {name: string, cells: Map<number, Map<number, string>>}>} */
  const sheets = new Map()
  const calls = []
  let seq = 0
  return {
    sheets,
    calls,
    async callTool(name, args = {}) {
      calls.push(name)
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
        case 'sheet.rename_sheet': {
          if (options.failRename === true) throw new Error('rename 没权限')
          const entry = [...sheets].find(([id]) => id === args.sheet_id)
          if (entry === undefined) return { error: `没有页签 ${args.sheet_id}` }
          entry[1].name = String(args.name)
          return { error: '' }
        }
        case 'sheet.set_range_value': {
          const sheet = sheets.get(args.sheet_id)
          if (sheet === undefined) return { error: `没有页签 ${args.sheet_id}` }
          for (const value of args.values ?? []) {
            if (!sheet.cells.has(value.row)) sheet.cells.set(value.row, new Map())
            sheet.cells.get(value.row).set(value.col, value.string_value ?? '')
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
        case 'sheet.insert_dimension': {
          const sheet = sheets.get(args.sheet_id)
          if (sheet === undefined) return { error: `没有页签 ${args.sheet_id}` }
          const at = Number(args.index ?? 0)
          const count = Number(args.count ?? 1)
          const next = new Map()
          for (const [row, cols] of sheet.cells) next.set(row >= at ? row + count : row, cols)
          sheet.cells = next
          return { error: '' }
        }
        case 'sheet.delete_dimension': {
          const sheet = sheets.get(args.sheet_id)
          if (sheet === undefined) return { error: `没有页签 ${args.sheet_id}` }
          const at = Number(args.index ?? 0)
          const count = Number(args.count ?? 1)
          const next = new Map()
          for (const [row, cols] of sheet.cells) {
            if (row >= at && row < at + count) continue
            next.set(row >= at + count ? row - count : row, cols)
          }
          sheet.cells = next
          return { error: '' }
        }
        default:
          throw new Error(`假表格 MCP 没有实现工具 ${name}`)
      }
    },
  }
}

/**
 * 造一个"已经按老规则（#键）建好"的题页页签。
 * @param {ReturnType<typeof createFakeSheetMcp>} mcp 假客户端。
 * @param {string} sheetId 页签 id。
 * @param {string} name 页签名。
 * @param {{puzzleId: string, title: string, body: string}} content 页内容。
 * @returns {void}
 */
function seedLegacyTab(mcp, sheetId, name, content) {
  const cells = new Map([
    [0, new Map([[0, '节'], [1, '内容']])],
    [1, new Map([[0, '题号'], [1, content.puzzleId]])],
    [2, new Map([[0, '题名'], [1, content.title]])],
    [3, new Map([[0, '题面'], [1, content.body]])],
  ])
  mcp.sheets.set(sheetId, { name, cells })
}

test('tabTitleOf：题名原样用（不带 #），未命名退回主键，长名截到 31 字且稳定', () => {
  assert.equal(tabTitleOf('欢迎来到互联网', '#1'), '欢迎来到互联网')
  assert.equal(tabTitleOf('未命名', '#1'), '#1')
  assert.equal(tabTitleOf('', '#1'), '#1')
  const long = '很长很长的题目名字'.repeat(6)
  const label = tabTitleOf(long, '#长题')
  assert.equal([...label].length <= TAB_NAME_MAX, true)
  assert.match(label, /~[0-9a-f]{4}$/)
  assert.equal(tabTitleOf(long, '#长题'), label, '同题多次算出的名字必须一样')
  assert.equal(tabTitleOf('倒影', '#3', { taken: ['倒影'] }), '倒影-2', '同名不同题要错开')
  assert.equal(tabTitleOf('a/b:c', '#2'), 'a_b_c', '表格页签不允许的字符要换掉')
})

test('新建题页：页签用题名，注册表记住 主键 → 页签名', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'whalehunt-tab-'))
  try {
    const mcp = createFakeSheetMcp()
    const board = new TencentSheetBoard({ mcp, registryPath: join(dir, 'tencent-sheet.json') })
    const page = await board.ensurePuzzlePage({ puzzleId: '#3', title: '倒影' })
    assert.equal(page.ref, '文档:#3', 'ref 仍钉在主键上，改名不该弄断绑定/派单材料')
    const names = [...mcp.sheets.values()].map(sheet => sheet.name)
    assert.ok(names.includes('倒影'), `页签应该叫「倒影」，实际：${names.join('、')}`)
    assert.equal(names.includes('#3'), false, '不该再建一个 #3 的页签')
    await board.writePuzzleSection({ puzzleId: '#3', section: '题面', content: '七级台阶' })
    const read = await board.readPuzzleSection({ puzzleId: '#3', section: '题面' })
    assert.match(read.content, /七级台阶/)
    const registry = JSON.parse(await readFile(join(dir, 'tencent-sheet.json'), 'utf8'))
    assert.equal(registry.pages['#3'], '倒影')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('两道题同名：第二个页签叫「倒影-2」，互不影响', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'whalehunt-tab-'))
  try {
    const mcp = createFakeSheetMcp()
    const board = new TencentSheetBoard({ mcp, registryPath: join(dir, 'tencent-sheet.json') })
    await board.ensurePuzzlePage({ puzzleId: '#3', title: '倒影' })
    await board.ensurePuzzlePage({ puzzleId: '#8', title: '倒影' })
    const names = [...mcp.sheets.values()].map(sheet => sheet.name)
    assert.ok(names.includes('倒影'))
    assert.ok(names.includes('倒影-2'), `同名题要错开，实际：${names.join('、')}`)
    await board.writePuzzleSection({ puzzleId: '#8', section: '题面', content: '第二道' })
    const read = await board.readPuzzleSection({ puzzleId: '#8', section: '题面' })
    assert.match(read.content, /第二道/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('老页签（#键）第一次被读到就迁成题名，内容不丢', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'whalehunt-tab-'))
  try {
    const mcp = createFakeSheetMcp()
    seedLegacyTab(mcp, 'tab-legacy', '#3', { puzzleId: '#3', title: '倒影', body: '老页里的题面' })
    const board = new TencentSheetBoard({ mcp, registryPath: join(dir, 'tencent-sheet.json') })
    board.tabs.set('#3', 'tab-legacy')
    const read = await board.readPuzzleSection({ puzzleId: '#3', section: '题面' })
    assert.match(read.content, /老页里的题面/)
    assert.equal(mcp.sheets.get('tab-legacy').name, '倒影', '老页签要改叫题名')
    assert.ok(mcp.calls.includes('sheet.rename_sheet'))
    const registry = JSON.parse(await readFile(join(dir, 'tencent-sheet.json'), 'utf8'))
    assert.equal(registry.pages['#3'], '倒影')
    assert.equal(registry.tabs['倒影'], 'tab-legacy', '改名后页签名要跟着换，sheetId 不变')
    assert.equal(registry.tabs['#3'], undefined)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('改名失败不挡读：留在老名字上，读到的内容照旧', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'whalehunt-tab-'))
  try {
    const mcp = createFakeSheetMcp({ failRename: true })
    seedLegacyTab(mcp, 'tab-legacy', '#3', { puzzleId: '#3', title: '倒影', body: '老页里的题面' })
    const board = new TencentSheetBoard({ mcp, registryPath: join(dir, 'tencent-sheet.json') })
    board.tabs.set('#3', 'tab-legacy')
    const read = await board.readPuzzleSection({ puzzleId: '#3', section: '题面' })
    assert.match(read.content, /老页里的题面/)
    assert.equal(mcp.sheets.get('tab-legacy').name, '#3', '改不动就保持原名')
    const registry = JSON.parse(await readFile(join(dir, 'tencent-sheet.json'), 'utf8'))
    assert.equal(registry.pages['#3'], '#3', '别每次访问都重试改名')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('没题名（未命名）时不硬取题名：页签仍叫 #键', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'whalehunt-tab-'))
  try {
    const mcp = createFakeSheetMcp()
    const board = new TencentSheetBoard({ mcp, registryPath: join(dir, 'tencent-sheet.json') })
    await board.ensurePuzzlePage({ puzzleId: '#7', title: '未命名' })
    const names = [...mcp.sheets.values()].map(sheet => sheet.name)
    assert.ok(names.includes('#7'), `没有题名时退回主键，实际：${names.join('、')}`)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('先按「未命名」建页、后来有了题名：页签升级成题名，ref 不变', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'whalehunt-tab-'))
  try {
    const mcp = createFakeSheetMcp()
    const board = new TencentSheetBoard({ mcp, registryPath: join(dir, 'tencent-sheet.json') })
    await board.ensurePuzzlePage({ puzzleId: '#9', title: '未命名' })
    assert.ok([...mcp.sheets.values()].some(sheet => sheet.name === '#9'))
    const page = await board.ensurePuzzlePage({ puzzleId: '#9', title: '真正的题名' })
    const names = [...mcp.sheets.values()].map(sheet => sheet.name)
    assert.ok(names.includes('真正的题名'), `页签要升级成题名，实际：${names.join('、')}`)
    assert.equal(names.includes('#9'), false)
    assert.equal(page.ref, '文档:#9')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('老页缺「风味文本」节：只补缺的行，不清空已有内容', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'whalehunt-tab-'))
  try {
    const mcp = createFakeSheetMcp()
    const cells = new Map([
      [0, new Map([[0, '节'], [1, '内容']])],
      [1, new Map([[0, '题号'], [1, '#3']])],
      [2, new Map([[0, '题名'], [1, '倒影']])],
      [3, new Map([[0, '题面'], [1, '老题面内容']])],
      [4, new Map([[0, '人的思路'], [1, '人写的思路']])],
    ])
    mcp.sheets.set('tab-old', { name: '倒影', cells })
    const board = new TencentSheetBoard({ mcp, registryPath: join(dir, 'tencent-sheet.json') })
    board.tabs.set('倒影', 'tab-old')
    board.pages.set('#3', '倒影')
    const page = await board.ensurePuzzlePage({ puzzleId: '#3', title: '倒影' })
    assert.equal(page.created, false)
    const fields = new Map([...mcp.sheets.get('tab-old').cells].map(([, cols]) => [cols.get(0), cols.get(1)]))
    assert.equal(fields.get('题面'), '老题面内容', '已有内容不能被骨架升级抹掉')
    assert.equal(fields.get('人的思路'), '人写的思路')
    assert.ok(fields.has('风味文本'), '缺的节要补上')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('人手工删掉的页签：注册表里的死 id 被清掉，不再撞「没有页签」', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'whalehunt-tab-'))
  try {
    const mcp = createFakeSheetMcp()
    // 线上已经没这个页签了，注册表里还留着死 id（人手工删页签的现场）。
    const board = new TencentSheetBoard({ mcp, registryPath: join(dir, 'tencent-sheet.json') })
    board.tabs.set('#1', 'dead-sheet-id')
    const read = await board.readPuzzleSection({ puzzleId: '#1', section: '题面' })
    assert.equal(read.content, null, '页签没了就是没有内容，不该抛「没有页签」')
    const registry = JSON.parse(await readFile(join(dir, 'tencent-sheet.json'), 'utf8'))
    assert.equal(registry.tabs['#1'], undefined)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
