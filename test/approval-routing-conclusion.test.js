import assert from 'node:assert/strict'
import test from 'node:test'

import { approvalExpiry, approvalMessage, createApproval, decideApproval, markApplied, parseDecision } from '../src/core/approval.js'
import { assertConclusionSource, needsStrongerReview, registerSource } from '../src/core/conclusion.js'
import { WhaleError } from '../src/core/errors.js'
import { describeGuess, extractPuzzleTags, guessPuzzle, parseCorrection } from '../src/core/routing.js'

test('审批词表：整条消息才算数，闲聊里的「可以」不算', () => {
  assert.equal(parseDecision('过').decision, 'approve')
  assert.equal(parseDecision('过了！').decision, 'approve')
  assert.equal(parseDecision('@鲸寻 ok').decision, 'approve')
  assert.equal(parseDecision('我觉得可以').decision, null)
  assert.equal(parseDecision('这题有点意思').decision, null)
})

test('驳回必须带理由', () => {
  const parsed = parseDecision('驳回，第三个格子看错了')
  assert.equal(parsed.decision, 'reject')
  assert.equal(parsed.reason, '第三个格子看错了')
  assert.equal(parseDecision('').decision, null)
})

test('审批幂等：同一条审批第二次解析不改动', () => {
  const record = createApproval({ approvalId: 'ap-1', puzzleId: '#3', draftVersion: 4, summary: '回填主区结论', answer: 'NO TIME' })
  const first = decideApproval(record, { decidedBy: 'openid-zhang', text: '过', at: '2026-12-01T13:10:00+08:00' })
  assert.equal(first.changed, true)
  const second = decideApproval(first.record, { decidedBy: 'openid-li', text: '过' })
  assert.equal(second.changed, false)
  assert.equal(second.alreadyDecided, true)
  assert.equal(second.record.decidedBy, 'openid-zhang')
})

test('驳回没带理由时拒绝落账', () => {
  const record = createApproval({ approvalId: 'ap-1', puzzleId: '#3', draftVersion: 1, summary: 'x' })
  assert.throws(() => decideApproval(record, { decidedBy: 'a', text: '驳回' }), WhaleError)
  assert.throws(() => decideApproval(record, { decidedBy: 'a', text: '随便聊聊' }), WhaleError)
})

test('群里默认不贴答案全文', () => {
  const record = createApproval({ approvalId: 'ap-1', puzzleId: '#3', draftVersion: 4, summary: '回填结论', answer: 'NO TIME', ledgerEntry: true })
  const message = approvalMessage(record)
  assert.match(message, /N…（7 字）/)
  assert.match(message, /写入答案册/)
  assert.match(approvalMessage(record, { revealAnswer: true }), /答案：NO TIME/)
})

test('只有通过的审批才能记回填版本；超时判定', () => {
  const record = createApproval({ approvalId: 'ap-1', puzzleId: '#3', draftVersion: 1, summary: 'x', requestedAt: '2026-12-01T12:00:00+08:00' })
  assert.throws(() => markApplied(record, 'v2'), WhaleError)
  const decided = decideApproval(record, { decidedBy: 'a', text: '过' }).record
  assert.equal(markApplied(decided, 'v2').appliedVersion, 'v2')
  const expiry = approvalExpiry(record, { now: Date.parse('2026-12-01T12:45:00+08:00'), timeoutMs: 30 * 60 * 1000 })
  assert.equal(expiry.expired, true)
})

test('路由：标签 > 引用 > 模型猜，都没有就交回 null', () => {
  assert.deepEqual(extractPuzzleTags('看 #3 和 #2-3，还有第5题'), ['#3', '#2-3', '#5'])
  assert.equal(guessPuzzle({ text: '#3 这题' }).basis, 'text_tag')
  assert.equal(guessPuzzle({ text: '#3 这题' }).confidence, 1)
  assert.equal(guessPuzzle({ text: '随便', quotedPuzzleId: '3' }).basis, 'quote')
  assert.equal(guessPuzzle({ text: '随便', llmGuess: '5' }).basis, 'llm_guess')
  const none = guessPuzzle({ text: '今天天气不错' })
  assert.equal(none.puzzleId, null)
  assert.equal(none.basis, 'none')
})

test('路由：一句话纠正改绑', () => {
  assert.deepEqual(parseCorrection('不是，是 #5'), { puzzleId: '#5', basis: 'correction' })
  assert.equal(guessPuzzle({ text: '不是，是 #5' }).basis, 'correction')
  assert.equal(parseCorrection('这题真难'), null)
})

test('路由声明要能被群里看懂', () => {
  assert.match(describeGuess(guessPuzzle({ text: '#3' })), /我按 #3 处理/)
  assert.match(describeGuess(guessPuzzle({ text: '随便' }), { provisionalId: '#9' }), /#9 未命名/)
})

test('结论来源：人给的用 human:<openid>', () => {
  const source = assertConclusionSource({ subagentId: 'human:openid-zhang' })
  assert.equal(source.kind, 'human')
  assert.throws(() => assertConclusionSource({ subagentId: 'human:' }), WhaleError)
})

test('结论来源：没有 id 或 id 不存在就拒绝写入', () => {
  assert.throws(
    () => assertConclusionSource({ subagentId: '' }),
    (error) => error instanceof WhaleError && /没有推理来源/.test(error.message),
  )
  assert.throws(() => assertConclusionSource({ subagentId: 'sa-404', sources: [] }), WhaleError)
})

test('结论来源：子会话必须产出过 answer_candidate，且不能跨题复用', () => {
  const source = registerSource({ id: 'sa-1', puzzleId: '#3' })
  assert.throws(() => assertConclusionSource({ subagentId: 'sa-1', sources: [source], puzzleId: '#3' }), WhaleError)
  const ready = { ...source, produced: ['answer_candidate'] }
  assert.equal(assertConclusionSource({ subagentId: 'sa-1', sources: [ready], puzzleId: '#3' }).kind, 'subagent')
  assert.throws(() => assertConclusionSource({ subagentId: 'sa-1', sources: [ready], puzzleId: '#4' }), WhaleError)
})

test('置信度阈值：低于 0.7 要复核', () => {
  assert.equal(needsStrongerReview(0.69), true)
  assert.equal(needsStrongerReview(0.7), false)
  assert.equal(needsStrongerReview(undefined), true)
})
