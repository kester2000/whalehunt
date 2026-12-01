import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { TencentDocsBoard } from '../src/board/tencent-docs.js'
import { TencentSheetBoard } from '../src/board/tencent-sheet.js'

const sample = await readFile(join(import.meta.dirname, '..', 'sample', 'no-time.png'))

/**
 * 假的在线表格 MCP：只实现插题图用到的工具。
 * @returns {Record<string, any>} 假客户端与调用记录。
 */
function createFakeSheetMcp() {
  /** @type {Map<string, {name: string, cells: Map<number, Map<number, string>>}>} */
  const sheets = new Map()
  /** @type {Array<Record<string, any>>} */
  const inserted = []
  /** @type {Array<Record<string, any>>} */
  const dimensions = []
  let tabSeq = 0
  let uploadSeq = 0
  return {
    sheets,
    inserted,
    dimensions,
    async callTool(name, args = {}) {
      switch (name) {
        case 'manage.create_file':
          return { error: '', file_id: 'sheet-1', url: 'https://docs.qq.com/sheet/TEST' }
        case 'sheet.get_sheet_info':
          return { error: '', sheets: [...sheets].map(([id, sheet]) => ({ sheet_id: id, sheet_name: sheet.name })) }
        case 'sheet.add_sheet': {
          const id = `tab-${++tabSeq}`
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
        case 'sheet.set_dimension_size':
          dimensions.push(...(args.dimensions ?? []))
          return { error: '' }
        case 'upload_image':
          return { error: '', image_id: `image-${++uploadSeq}` }
        case 'sheet.insert_image':
          inserted.push({ ...args })
          return { error: '' }
        default:
          throw new Error(`假表格 MCP 没有实现工具 ${name}`)
      }
    },
  }
}

/**
 * 建一个已建好题页的表格白板。
 * @returns {Promise<{board: TencentSheetBoard, mcp: Record<string, any>, dir: string}>} 三者。
 */
async function setup() {
  const dir = await mkdtemp(join(tmpdir(), 'whalehunt-images-'))
  const mcp = createFakeSheetMcp()
  const board = new TencentSheetBoard({ mcp, registryPath: join(dir, 'tencent-sheet.json') })
  await board.ensurePuzzlePage({ puzzleId: '#3', title: '倒影' })
  return { board, mcp, dir }
}

test('表格题图：一行一张、按图算行高，内容列撑到 1000px', async t => {
  const { board, mcp, dir } = await setup()
  try {
    const result = await board.insertPuzzleImages({
      puzzleId: '#3',
      images: [
        { name: 'shot-01', data: sample, mediaType: 'image/png', width: 640, height: 360 },
        { name: 'shot-02', data: sample, mediaType: 'image/png', width: 2000, height: 1500 },
      ],
    })
    assert.equal(result.inserted, 2)
    assert.deepEqual(result.failed, [])
    assert.equal(result.names.length, 2)
    // 新骨架：题名/链接/状态 3 行 + 风味文本 + 题面 + 题面图（在第 6 行，0-based 5）。
    assert.equal(result.headingRow, 5)
    const first = result.headingRow + 1
    assert.deepEqual(result.rows, [first, first + 2], '每张图一行，中间留一条空行')

    // 列宽：1000px；行高按显示高度：640×360 原样，2000×1500 缩到 1000×750。
    const col = mcp.dimensions.find(item => item.dimension_type === 'col')
    assert.equal(col.index, 1)
    assert.equal(col.size, 1000)
    const rowHeights = new Map(mcp.dimensions.filter(item => item.dimension_type === 'row').map(item => [item.index, item.size]))
    assert.equal(rowHeights.get(first), 360)
    assert.equal(rowHeights.get(first + 1), 8, '图之间要有空行')
    assert.equal(rowHeights.get(first + 2), 750)

    // 图片本身：插在 B 列（A 列留给「图 N」编号），image_id 由 upload_image 给。
    assert.deepEqual(mcp.inserted.map(item => ({ row: item.row_index, col: item.col_index, imageId: item.image_id })), [
      { row: first, col: 1, imageId: 'image-1' },
      { row: first + 2, col: 1, imageId: 'image-2' },
    ])
    const markdown = await board.read('p3')
    assert.match(markdown, /题面图/)
    assert.match(markdown, /附件:shot-01/)
    assert.match(markdown, /附件:shot-02/)
    assert.doesNotMatch(markdown, /图 1：/, '图注行不是节，不该在给模型读的 Markdown 里变成噪声')
    const grid = await board.readGrid('tab-1')
    assert.equal(grid.get(first)?.get(0), '图 1')
    assert.equal(grid.get(first + 2)?.get(0), '图 2')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('表格题图：同名图只放一次，补图接在后面', async t => {
  const { board, mcp, dir } = await setup()
  try {
    const first = await board.insertPuzzleImages({
      puzzleId: '#3',
      images: [{ name: 'shot-01', data: sample, mediaType: 'image/png', width: 640, height: 360 }],
    })
    assert.equal(first.inserted, 1)
    const again = await board.insertPuzzleImages({
      puzzleId: '#3',
      images: [
        { name: 'shot-01', data: sample, mediaType: 'image/png', width: 640, height: 360 },
        { name: 'shot-02', data: sample, mediaType: 'image/png', width: 640, height: 360 },
      ],
    })
    assert.equal(again.inserted, 1)
    assert.equal(again.skipped, 1)
    assert.equal(mcp.inserted.length, 2, '重复那张不能再插一次')
    assert.deepEqual(again.rows, [first.rows[0] + 2])
    assert.deepEqual(again.names, ['shot-01', 'shot-02'])
    const markdown = await board.read('p3')
    assert.match(markdown, /共 2 张/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('表格题图：读不出尺寸的图在动白板之前就拒绝', async t => {
  const { board, mcp, dir } = await setup()
  try {
    await assert.rejects(
      () => board.insertPuzzleImages({
        puzzleId: '#3',
        images: [{ name: 'not-an-image', data: Buffer.from('this is not an image') }],
      }),
      /读不出图片尺寸/,
    )
    assert.equal(mcp.inserted.length, 0)
    assert.equal(mcp.dimensions.length, 0)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('表格题图：连续编号的附件名压成短写法，标题不写成名字墙', async t => {
  const { board, dir } = await setup()
  try {
    await board.insertPuzzleImages({
      puzzleId: '#3',
      images: ['01', '02', '03'].map(suffix => ({
        name: `shot-${suffix}`,
        data: sample,
        mediaType: 'image/png',
        width: 640,
        height: 360,
      })),
    })
    const markdown = await board.read('p3')
    assert.match(markdown, /共 3 张/)
    assert.match(markdown, /附件:shot-01 … 03/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('表格题图：图片登记单独落盘，主注册表被老进程重写也不丢', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'whalehunt-images-'))
  try {
    const mcp = createFakeSheetMcp()
    const registryPath = join(dir, 'tencent-sheet.json')
    const board = new TencentSheetBoard({ mcp, registryPath })
    await board.ensurePuzzlePage({ puzzleId: '#3', title: '倒影' })
    await board.insertPuzzleImages({
      puzzleId: '#3',
      images: [{ name: 'shot-01', data: sample, mediaType: 'image/png', width: 640, height: 360 }],
    })
    const imagesPath = join(dir, 'tencent-sheet-images.json')
    const saved = JSON.parse(await readFile(imagesPath, 'utf8'))
    assert.deepEqual(saved.images['#3'].names, ['shot-01'])

    // 模拟还没重启的老进程：整份重写主注册表，不认 images 字段。
    const main = JSON.parse(await readFile(registryPath, 'utf8'))
    delete main.images
    await writeFile(registryPath, `${JSON.stringify(main, null, 2)}\n`, 'utf8')

    const restarted = new TencentSheetBoard({ mcp, registryPath })
    const result = await restarted.insertPuzzleImages({
      puzzleId: '#3',
      images: [{ name: 'shot-01', data: sample, mediaType: 'image/png', width: 640, height: 360 }],
    })
    assert.equal(result.skipped, 1)
    assert.equal(result.inserted, 0)
    assert.equal(mcp.inserted.length, 1, '重启后也不该把同一张图再插一遍')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('题面按段落分行：一段一行，A 列是行号，题面图排在题面后面', async t => {
  const { board, dir } = await setup()
  try {
    await board.writePuzzleSection({
      puzzleId: '#3',
      section: '题面',
      content: '- 第一段线索\n- 第二段线索\n- 第三段线索',
      mode: 'replace',
    })
    const grid = await board.readGrid('tab-1')
    assert.equal(grid.get(4)?.get(0), '题面')
    assert.equal(grid.get(5)?.get(0), '1')
    assert.equal(grid.get(5)?.get(1), '第一段线索')
    assert.equal(grid.get(6)?.get(0), '2')
    assert.equal(grid.get(7)?.get(0), '3')
    assert.equal(grid.get(8)?.get(0), '题面图', '题面图紧跟在题面后面')
    const read = await board.readPuzzleSection({ puzzleId: '#3', section: '题面' })
    assert.equal(read.content, '第一段线索\n第二段线索\n第三段线索')
    const markdown = await board.read('p3')
    assert.match(markdown, /## 题面\n\n第一段线索\n第二段线索\n第三段线索/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('题面行数变化时，图片块和登记一起平移', async t => {
  const { board, mcp, dir } = await setup()
  try {
    await board.insertPuzzleImages({
      puzzleId: '#3',
      images: [{ name: 'shot-01', data: sample, mediaType: 'image/png', width: 640, height: 360 }],
    })
    assert.equal(mcp.inserted.length, 1)
    assert.equal(mcp.inserted[0].row_index, 6)

    // 题面从 0 段变 3 段：在题面标签下面插 3 行，图片块整体下移。
    await board.writePuzzleSection({ puzzleId: '#3', section: '题面', content: '一\n二\n三', mode: 'replace' })
    let block = board.imageBlocks.get('#3')
    assert.equal(block.headingRow, 8)
    assert.deepEqual(block.rows, [9])
    assert.equal((await board.readGrid('tab-1')).get(9)?.get(0), '图 1')

    // 再缩成 1 段：删掉两行，图片块整体上移，登记同步。
    await board.writePuzzleSection({ puzzleId: '#3', section: '题面', content: '只剩一段', mode: 'replace' })
    block = board.imageBlocks.get('#3')
    assert.equal(block.headingRow, 6)
    assert.deepEqual(block.rows, [7])
    const grid = await board.readGrid('tab-1')
    assert.equal(grid.get(5)?.get(1), '只剩一段')
    assert.equal(grid.get(6)?.get(0), '题面图')
    assert.equal(grid.get(7)?.get(0), '图 1')

    // 同名图仍然只放一次（图块位置变了，注册表也跟着变了）。
    const again = await board.insertPuzzleImages({
      puzzleId: '#3',
      images: [{ name: 'shot-01', data: sample, mediaType: 'image/png', width: 640, height: 360 }],
    })
    assert.equal(again.inserted, 0)
    assert.equal(again.skipped, 1)
    assert.equal(mcp.inserted.length, 1)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('题页格式定稿：题目内容为主体（顶部三行、题面一行一段、题面图紧跟）', async t => {
  const { board, dir } = await setup()
  try {
    const grid = await board.readGrid('tab-1')
    // 顶部只留三行：题名 / 链接 / 状态；没有表头，也没有题号/类型/来源/难度。
    assert.deepEqual([0, 1, 2].map(row => [grid.get(row)?.get(0), grid.get(row)?.get(1)]), [
      ['题名', '倒影'],
      ['链接', '—'],
      ['状态', '起草'],
    ])
    const labels = [...grid.values()].map(cols => cols.get(0))
    for (const removed of ['节', '内容', '最后写入', '题号', '类型', '来源', '难度']) {
      assert.equal(labels.includes(removed), false, `不该再有「${removed}」这一行/列`)
    }
    assert.deepEqual(labels, ['题名', '链接', '状态', '风味文本', '题面', '题面图', '人的思路', '鲸寻的理解', '假设与验证', '草稿区', '结论候选', '死路', '收尾'])

    const paragraphs = Array.from({ length: 10 }, (_, index) => `第${index + 1}段线索`)
    await board.writePuzzleSection({ puzzleId: '#3', section: '题面', content: paragraphs.join('\n'), mode: 'replace' })
    const after = await board.readGrid('tab-1')
    for (const [index, paragraph] of paragraphs.entries()) {
      assert.equal(after.get(5 + index)?.get(0), String(index + 1), '题面行号在 A 列')
      assert.equal(after.get(5 + index)?.get(1), paragraph, '一段一行')
    }
    assert.equal(after.get(15)?.get(0), '题面图', '题面图紧跟在最后一段后面')
    assert.equal(after.get(16)?.get(0), '人的思路', '工作区在题目内容后面')

    const markdown = await board.read('p3')
    assert.match(
      markdown,
      /## 风味文本[\s\S]*## 题面[\s\S]*## 题面图[\s\S]*## 人的思路/,
      '给模型读的 Markdown 也要保持「题目内容在前、工作区在后」的顺序',
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('腾讯文档（智能文档）后端：题图能力没接就明确拒绝，不假装写成功', async () => {
  const board = new TencentDocsBoard({})
  await assert.rejects(
    () => board.insertPuzzleImages({ puzzleId: '#3', images: [] }),
    /还没接/,
  )
})
