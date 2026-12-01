import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { createBoard } from '../src/board/index.js'
import { LocalBoard } from '../src/board/local.js'

test('后端选择：默认 local，未实现的后端要启动即报错而不是悄悄回退', () => {
  const dir = 'C:/tmp/x'
  const { board, backend } = createBoard({ dir })
  assert.equal(backend, 'local')
  assert.ok(board instanceof LocalBoard)
  assert.throws(
    () => createBoard({ backend: 'tencent-docs', dir }),
    (error) => error.code === 'BOARD_UNAVAILABLE' && /U1/.test(error.message),
  )
  assert.throws(() => createBoard({ backend: 'nope', dir }), (error) => /可选/.test(error.message))
})

/**
 * 白板后端契约（§8.3）。
 *
 * 换后端（腾讯文档）时，这个文件一行不改、实现换一个对象就要能全过——
 * 否则编排层的读写语义就会在两个后端之间悄悄分叉。
 */

/**
 * 每个后端的工厂：给一个空目录，返回符合契约的 board。
 * @type {Array<{name: string, make: (dir: string) => Promise<Record<string, any>>}>}
 */
const BACKENDS = [
  { name: 'LocalBoard', make: async dir => new LocalBoard({ dir }) },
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
