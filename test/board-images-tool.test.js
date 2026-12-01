import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { LocalBoard } from '../src/board/local.js'
import { WhalehuntService } from '../src/host/service.js'
import { rememberImagePath } from '../src/host/reasoner.js'
import { setSingleton } from '../src/shared/registry.js'
import { TOOLS } from '../src/tools/index.js'

const samplePath = join(import.meta.dirname, '..', 'sample', 'no-time.png')

/**
 * 建一个带本地白板的 Host 服务，并挂进工具层读的进程单例。
 * @returns {Promise<{svc: WhalehuntService, board: LocalBoard, dir: string}>} 服务与目录。
 */
async function setup() {
  const dir = await mkdtemp(join(tmpdir(), 'whalehunt-board-tool-'))
  const board = new LocalBoard({ dir })
  const svc = await WhalehuntService.create({ dir, board })
  setSingleton('whalehunt', svc)
  await svc.registerPuzzle({ puzzleId: '#T1', title: '工具测试' })
  return { svc, board, dir }
}

/** 取工具。 */
function tool(name) {
  const found = TOOLS.find(item => item.name === name)
  assert.ok(found, `缺工具 ${name}`)
  return found
}

test('whalehunt_board_images：附件名解析成本地文件，图真进了题页', async t => {
  const { board, dir } = await setup()
  try {
    rememberImagePath('tool-shot-01', samplePath)
    const output = await tool('whalehunt_board_images').execute({
      puzzleId: '#T1',
      images: ['附件:tool-shot-01'],
      note: '测试用图',
    })
    assert.match(output, /已放上白板：1 张/)
    const page = await board.read('pT1')
    assert.match(page, /## 题面图/)
    assert.match(page, /附件:tool-shot-01/)
    assert.match(page, /!\[图 1\]/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('whalehunt_board_images：没登记过的附件名一次说清，不写半张图', async t => {
  const { board, dir } = await setup()
  try {
    await assert.rejects(
      () => tool('whalehunt_board_images').execute({ puzzleId: '#T1', images: ['附件:从没登记过'] }),
      /没有登记本地文件/,
    )
    const page = await board.read('pT1')
    assert.doesNotMatch(page, /## 题面图/, '校验失败时不该动白板')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('whalehunt_board_images：直接给本地绝对路径也能放', async t => {
  const { board, dir } = await setup()
  try {
    const output = await tool('whalehunt_board_images').execute({ puzzleId: '#T1', images: [samplePath] })
    assert.match(output, /已放上白板：1 张/)
    const page = await board.read('pT1')
    assert.match(page, /## 题面图/)
    assert.match(page, /no-time/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
