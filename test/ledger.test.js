import assert from 'node:assert/strict'
import test from 'node:test'

import {
  answersForRound,
  appendAnswer,
  checkConsistency,
  confirmAnswer,
  createLedger,
  currentAnswer,
  summarizeRound,
  supersedeAnswer,
} from '../src/core/ledger.js'
import { WhaleError } from '../src/core/errors.js'

const AT = '2026-12-01T12:31:00+08:00'

test('新增答案：自动规范化并算长度', () => {
  const { ledger, entry } = appendAnswer(createLedger(), {
    puzzleId: '#1-1', round: '第1区', title: '开门', raw: 'NO TIME', status: '候选', at: AT,
  })
  assert.equal(entry.puzzleId, '#1-1')
  assert.equal(entry.normalized, 'NOTIME')
  assert.equal(entry.len, 6)
  assert.equal(entry.round, '第1区')
  assert.equal(currentAnswer(ledger, '#1-1')?.raw, 'NO TIME')
})

test('「已确认」必须带审批凭据，否则只能是候选', () => {
  assert.throws(
    () => appendAnswer(createLedger(), { puzzleId: '#1-1', raw: 'NO TIME', status: '已确认', at: AT }),
    (error) => error instanceof WhaleError && /审批记录/.test(error.message),
  )
  const { entry } = appendAnswer(createLedger(), {
    puzzleId: '#1-1', raw: 'NO TIME', status: '已确认', at: AT,
    provenance: { subagentId: 'sa-1', approvalId: 'ap-1', decidedBy: 'openid-zhang' },
  })
  assert.equal(entry.status, '已确认')
})

test('同一道题不许出现两条现役答案', () => {
  const first = appendAnswer(createLedger(), { puzzleId: '#1-1', raw: 'NO TIME', at: AT })
  assert.throws(
    () => appendAnswer(first.ledger, { puzzleId: '#1-1', raw: 'RED HERRING', at: AT }),
    (error) => /更正/.test(error.message),
  )
})

test('更正：旧条目转已推翻，新条目生效，历史都留着', () => {
  const first = appendAnswer(createLedger(), { puzzleId: '#1-1', raw: 'NO TIME', at: AT })
  const second = supersedeAnswer(first.ledger, { puzzleId: '#1-1', raw: 'NO TIMES', at: '2026-12-01T13:00:00+08:00', provenance: { decidedBy: 'openid-li' } })
  assert.equal(second.ledger.entries.length, 2)
  assert.equal(second.previous.status, '已推翻')
  assert.equal(second.previous.supersededBy, second.entry.entryId)
  assert.equal(currentAnswer(second.ledger, '#1-1')?.raw, 'NO TIMES')
})

test('候选 → 已确认 是唯一的前进方式', () => {
  const added = appendAnswer(createLedger(), { puzzleId: '#1-1', raw: 'NO TIME', status: '候选', at: AT })
  const confirmed = confirmAnswer(added.ledger, { puzzleId: '#1-1', approvalId: 'ap-9', decidedBy: 'openid-zhang', at: AT })
  assert.equal(confirmed.entry.status, '已确认')
  assert.equal(confirmed.entry.provenance.approvalId, 'ap-9')
  assert.throws(() => confirmAnswer(confirmed.ledger, { puzzleId: '#1-1', approvalId: 'ap-10', decidedBy: 'x' }), WhaleError)
  assert.throws(() => confirmAnswer(added.ledger, { puzzleId: '#1-1', decidedBy: 'x' }), WhaleError)
})

test('分区小结与 answers_for_round 的缺失题号', () => {
  let ledger = createLedger()
  ledger = appendAnswer(ledger, { puzzleId: '#2-1', raw: 'RED HERRING', status: '已确认', at: AT, provenance: { approvalId: 'ap-1', decidedBy: 'a' } }).ledger
  ledger = appendAnswer(ledger, { puzzleId: '#2-2', raw: 'BLUE', status: '候选', at: AT }).ledger
  const expected = ['#2-1', '#2-2', '#2-3', '#2-4']
  const summary = summarizeRound(ledger, { round: '第2区', expected })
  assert.deepEqual(summary, {
    round: '第2区', expected: 4, confirmed: 1, candidate: 1, missing: 2, missingPuzzles: ['#2-3', '#2-4'],
  })
  const round = answersForRound(ledger, { round: '第2区', expected, generatedAt: AT })
  assert.equal(round.kind, 'answers_for_round')
  assert.equal(round.missingCount, 2)
  assert.deepEqual(round.missing.map(item => item.puzzleId), ['#2-3', '#2-4'])
  assert.deepEqual(round.answers.map(item => item.status), ['已确认', '候选'])
  assert.match(round.summary, /应有 4 \/ 已确认 1 \/ 候选 1 \/ 空缺 2/)
})

test('一致性校验能揪出主区与答案册的漂移', () => {
  let ledger = createLedger()
  ledger = appendAnswer(ledger, { puzzleId: '#1-1', raw: 'NO TIME', at: AT }).ledger
  const diffs = checkConsistency(ledger, [
    { puzzleId: '#1-1', raw: 'NO TIMES' },
    { puzzleId: '#1-2', raw: 'ABANDON' },
  ])
  assert.deepEqual(diffs.map(item => item.kind), ['mismatch', 'missing-in-ledger'])
})
