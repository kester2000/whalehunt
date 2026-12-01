import assert from 'node:assert/strict'
import test from 'node:test'

import { createApproval } from '../src/core/approval.js'
import {
  DEFAULT_POLICY, createBudgetState, recordDispatch, recordRound, shouldDispatch, stuckness, subagentContextPressure, tokenGuard,
} from '../src/core/budget.js'
import { describeCatalog, emptyNote, shapeResult, validateQuery } from '../src/core/corpus.js'
import { WhaleError } from '../src/core/errors.js'
import { addIdea, createIdeaBook } from '../src/core/ideas.js'
import { appendAnswer, createLedger } from '../src/core/ledger.js'
import {
  CONCLUSION_TABLE_HEADER, appendConclusionRow, assertSkeleton, parseConclusionRows, renderIdeaPage, renderLedgerPage,
  renderProposal, renderPuzzlePage, sectionPolicy, validateSkeleton,
} from '../src/core/template.js'

const AT = '2026-12-01T13:10:00+08:00'

test('结论候选表：追加一行，不追加整张表（表头只有一份）', () => {
  const placeholder = CONCLUSION_TABLE_HEADER.join('\n')
  const once = appendConclusionRow(placeholder, '| 没时间 | 见草稿 v3 | 审批 ap-1 | 已确认（人） |')
  assert.equal((once.match(/\|\s*答案\s*\|/g) ?? []).length, 1)
  assert.match(once, /没时间/)

  const twice = appendConclusionRow(once, '| 第二次 | 见草稿 v4 | 审批 ap-2 | 已确认（人） |')
  assert.equal((twice.match(/\|\s*答案\s*\|/g) ?? []).length, 1, '第二次回填不该再贴一份表头')
  assert.match(twice, /没时间/)
  assert.match(twice, /第二次/)

  // 表外的审批戳要保住
  const withStamp = appendConclusionRow(`${twice}\n\n> 审批：人 / 时间`, '| 第三次 | 见草稿 v5 | 审批 ap-3 | 已确认（人） |')
  assert.match(withStamp, /> 审批：人 \/ 时间/)
  assert.equal((withStamp.match(/\|\s*答案\s*\|/g) ?? []).length, 1)

  // R18 的输入侧：追加进去的行要能被原样解析回来
  const rows = parseConclusionRows(withStamp)
  assert.deepEqual(rows.map(row => row.raw), ['没时间', '第二次', '第三次'])
})

test('题页模板：渲染出的骨架自校验通过', () => {
  const page = renderPuzzlePage({ puzzleId: '#3', title: '找不同', link: 'https://example.com', status: '起草' })
  assert.equal(validateSkeleton(page).ok, true)
  assert.match(page, /## 结论候选/)
  assert.match(page, /## 风味文本/, '题页要有 FT 的位置（风味文本）')
  assert.match(page, /类型：puzzle/)
})

test('题页模板：手改坏骨架后拒绝写入', () => {
  const broken = '# #3 找不同\n\n## 题面\n\n文字\n'
  const result = validateSkeleton(broken)
  assert.equal(result.ok, false)
  assert.ok(result.missing.includes('结论候选'))
  assert.throws(() => assertSkeleton(broken), (error) => error instanceof WhaleError && /缺少这些节/.test(error.message))
})

test('写入分级：人的思路只读，结论候选必审', () => {
  assert.deepEqual(sectionPolicy('结论候选'), { allowed: true, needsApproval: true, readonly: false })
  assert.deepEqual(sectionPolicy('人的思路'), { allowed: false, needsApproval: false, readonly: true })
  assert.deepEqual(sectionPolicy('草稿区'), { allowed: true, needsApproval: false, readonly: false })
  assert.deepEqual(sectionPolicy('风味文本'), { allowed: true, needsApproval: false, readonly: false }, 'FT 是抄来的原文，免审')
  assert.throws(() => sectionPolicy('不存在的节'), WhaleError)
})

test('答案册整页：空缺显式留行，历史单列', () => {
  let ledger = createLedger()
  ledger = appendAnswer(ledger, { puzzleId: '#1-1', round: '第1区', title: '开门', raw: 'NO TIME', status: '已确认', at: AT, provenance: { approvalId: 'ap-1', decidedBy: '张三' } }).ledger
  const page = renderLedgerPage({
    ledger,
    expected: [
      { puzzleId: '#1-1', title: '开门', round: '第1区' },
      { puzzleId: '#1-2', title: '倒影', round: '第1区' },
    ],
    rounds: [{ round: '第1区', expected: ['#1-1', '#1-2'] }],
  })
  assert.match(page, /未解/)
  assert.match(page, /NOTIME/)
  assert.match(page, /第1区：应有 2 \/ 已确认 1 \/ 候选 0 \/ 空缺 1/)
  assert.match(page, /## 历史/)
})

test('随笔页按状态分组渲染', () => {
  let book = createIdeaBook()
  book = addIdea(book, { scope: '#3', body: '和麻将有关', status: '生', at: AT }).book
  book = addIdea(book, { scope: '#3', body: '试过凯撒', status: '废', at: AT }).book
  const page = renderIdeaPage(book)
  assert.match(page, /## 待验证（生）/)
  assert.match(page, /## 已排除（废）/)
  assert.match(page, /\[#3\]\[human\]/)
})

test('回填提案摘要含节、答案册计划与草稿链接', () => {
  const approval = createApproval({ approvalId: 'ap-1', puzzleId: '#3', draftVersion: 4, summary: '回填结论与依据', answer: 'NO TIME' })
  const text = renderProposal({
    approval,
    sections: ['结论候选'],
    ledgerPlan: { answer: 'NO TIME', normalized: 'NOTIME', len: 6 },
    draftRef: '草稿:#3',
  })
  assert.match(text, /改哪几节：结论候选/)
  assert.match(text, /答答案册|答案册：新增一条/)
  assert.match(text, /草稿链接/)
})

test('预算：命中规则才派单，执行类活永不派单', () => {
  const state = createBudgetState('#3')
  assert.equal(shouldDispatch(state, { trigger: 'new_puzzle' }).rule, 'new_puzzle')
  assert.equal(shouldDispatch(state, { trigger: 'new_clue' }).dispatch, true)
  assert.equal(shouldDispatch(state, { trigger: 'human_idea' }).dispatch, true)
  assert.equal(shouldDispatch(state, { trigger: 'human_forced' }).dispatch, true)
  assert.equal(shouldDispatch(state, { trigger: 'new_puzzle', task: 'transcribe' }).dispatch, false)
  assert.equal(shouldDispatch(state, {}).dispatch, false)
})

test('预算：置信度低于阈值时派单，卡壳时派单并要求汇报', () => {
  const state = createBudgetState('#3')
  assert.equal(shouldDispatch(state, { confidence: 0.5 }).rule, 'low_confidence')
  assert.equal(shouldDispatch(state, { confidence: 0.9 }).dispatch, false)
  const stuck = { ...state, roundsWithoutNewHypothesis: 8 }
  const decision = shouldDispatch(stuck, {})
  assert.equal(decision.rule, 'stuck')
  assert.equal(decision.mustReport, true)
})

test('预算：派单次数到上限后不派单但必须汇报', () => {
  let state = createBudgetState('#3')
  for (let index = 0; index < DEFAULT_POLICY.maxDispatchesPerPuzzle; index += 1) {
    state = recordDispatch(state, { tokens: 1000 })
  }
  const decision = shouldDispatch(state, { trigger: 'new_puzzle' })
  assert.equal(decision.dispatch, false)
  assert.equal(decision.mustReport, true)
  assert.equal(tokenGuard(state).exceeded, false)
})

test('预算：轮次与卡壳计数、降级建议、上下文硬线', () => {
  let state = createBudgetState('#3')
  state = recordRound(state, { newHypothesis: true })
  state = recordRound(state, { newHypothesis: false })
  state = recordRound(state, { newHypothesis: false })
  assert.equal(state.rounds, 3)
  assert.equal(state.roundsWithoutNewHypothesis, 2)
  assert.equal(stuckness(state).stuck, false)
  assert.equal(stuckness({ ...state, roundsWithoutNewHypothesis: 9 }).stuck, true)
  assert.equal(subagentContextPressure({ usedRatio: 0.7 }).mustRestart, true)
  assert.equal(subagentContextPressure({ usedRatio: 0.3 }).mustRestart, false)
})

test('语料：kind 不在注册表里就拒绝，且提示现有库', () => {
  assert.throws(
    () => validateQuery({ kind: 'rime', query: '东' }, { kinds: ['poem', 'idiom'] }),
    (error) => error instanceof WhaleError && /没有 rime 这个库/.test(error.message),
  )
  assert.deepEqual(validateQuery({ kind: 'poem', query: '床前明月光' }, { kinds: ['poem'] }), {
    kind: 'poem', query: '床前明月光', mode: 'exact', limit: 20,
  })
  assert.throws(() => validateQuery({ kind: 'poem', query: 'x', mode: 'regex' }, { kinds: ['poem'] }), WhaleError)
})

test('语料：每条命中必须带 source，空结果必须解释', () => {
  const result = shapeResult({
    kind: 'poem', query: '床前明月光', source: 'chinese-poetry@2024-06',
    hits: [{ key: '静夜思', value: '床前明月光，疑是地上霜。' }],
  })
  assert.equal(result.hits[0].source, 'chinese-poetry@2024-06')
  assert.throws(() => shapeResult({ kind: 'poem', query: 'x', source: 'chinese-poetry@2024-06', hits: [] }), WhaleError)
  const empty = shapeResult({ kind: 'poem', query: 'x', source: 'chinese-poetry@2024-06', hits: [], notes: emptyNote({ kind: 'poem', query: 'x' }) })
  assert.match(empty.notes, /库里没有/)
})

test('语料目录查询告诉模型有哪些库', () => {
  assert.match(describeCatalog([]), /还没有可用的语料库/)
  const catalog = describeCatalog([{ kind: 'poem', source: 'chinese-poetry@2024-06', modes: ['exact', 'fuzzy'], count: 300000 }])
  assert.match(catalog, /poem（chinese-poetry@2024-06，300000 条）/)
  assert.match(catalog, /exact\/fuzzy/)
})
