import assert from 'node:assert/strict'
import test from 'node:test'

import { TOOLS, inject } from '../src/tools/index.js'

test('工具面：每个工具名唯一，且 19 个都在', () => {
  const names = TOOLS.map(tool => tool.name)
  assert.equal(new Set(names).size, names.length, '工具名不能重复')
  assert.equal(names.length, 19)
  for (const required of [
    'whalehunt_status',
    'whalehunt_new_puzzle',
    'whalehunt_read_board',
    'whalehunt_write_section',
    'whalehunt_write_draft',
    'whalehunt_dispatch',
    'whalehunt_submit_conclusion',
    'whalehunt_propose_conclusion',
    'whalehunt_answer_approval',
    'whalehunt_answers_for_round',
    'whalehunt_note_idea',
    'whalehunt_browse',
    'whalehunt_attach_image',
    'whalehunt_board_images',
    'whalehunt_check_consistency',
    'whalehunt_close_puzzle',
    'whalehunt_review_skill',
    'whalehunt_corpus_query',
    'whalehunt_corpus_catalog',
  ]) {
    assert.ok(names.includes(required), `缺工具 ${required}`)
  }
})

test('工具面：attachments 必须声明在 inject 里（D11 的入口）', () => {
  // 不声明时 Cordis 直接抛「cannot get property "attachments" without inject」，
  // 登记原图的工具装上了却用不了——第一次重启后就是这么失败的。
  assert.ok(inject.includes('attachments'), 'inject 缺 attachments')
  assert.ok(inject.includes('subagents'), '派单需要 subagents')
  assert.ok(inject.includes('tools'), '注册工具面需要 tools')
})
