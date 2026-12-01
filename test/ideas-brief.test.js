import assert from 'node:assert/strict'
import test from 'node:test'

import { addIdea, createIdeaBook, filterIdeasForBrief, ideaPressure, setIdeaStatus } from '../src/core/ideas.js'
import { buildBrief, parseReply, renderBrief } from '../src/core/brief.js'
import { WhaleError } from '../src/core/errors.js'

const AT = '2026-12-01T13:04:00+08:00'

/** 造一个含各种范围/状态/作者的随笔本。 */
function sampleBook() {
  let book = createIdeaBook()
  book = addIdea(book, { author: 'human', scope: '#3', body: '那个符号可能和麻将有关', status: '生', at: AT }).book
  book = addIdea(book, { author: 'human', scope: '#3', body: '试过凯撒移 3 位，解不出可读文本', status: '废', at: AT }).book
  book = addIdea(book, { author: 'human', scope: '通用', body: '这类题先看答案长度', status: '验', at: AT }).book
  book = addIdea(book, { author: '鲸寻', scope: '#3', body: '字母数像在暗示 5×5', status: '生', at: AT }).book
  book = addIdea(book, { author: 'human', scope: '#5', body: '另一题的线索', status: '生', at: AT }).book
  book = addIdea(book, { author: 'human', scope: '第2区', body: '本区都带图', status: '验', at: AT }).book
  book = addIdea(book, { author: 'human', scope: '#3', body: '已升格的旧想法', status: '已升skill', at: AT }).book
  return book
}

test('随笔必须有范围与状态', () => {
  assert.throws(() => addIdea(createIdeaBook(), { scope: '', body: 'x' }), WhaleError)
  assert.throws(() => addIdea(createIdeaBook(), { scope: '#3', body: '' }), WhaleError)
  assert.throws(() => addIdea(createIdeaBook(), { scope: '#3', body: 'x', status: '乱写' }), WhaleError)
  // 题名做主键之后，"看不懂"这种非数字范围也是合法题名；纯数字但超范围的仍按题号拒绝。
  assert.equal(addIdea(createIdeaBook(), { scope: '看不懂', body: 'x' }).idea.scope, '#看不懂')
  assert.throws(() => addIdea(createIdeaBook(), { scope: '#1234', body: 'x' }), WhaleError)
})

test('派单筛选：本题+本区、生+验，死路另带；通用与自产默认不带', () => {
  const result = filterIdeasForBrief(sampleBook(), { puzzleId: '#3', round: '第2区' })
  assert.deepEqual(result.active.map(item => item.body), ['那个符号可能和麻将有关', '本区都带图'])
  assert.deepEqual(result.discarded.map(item => item.body), ['试过凯撒移 3 位，解不出可读文本'])
  assert.equal(result.discarded[0].excluded, true)
  assert.ok(result.notes.some(note => note.includes('通用')))
  assert.ok(result.notes.some(note => note.includes('自产')))
})

test('派单筛选：includeGlobal 才带上通用范围与自产 idea', () => {
  const result = filterIdeasForBrief(sampleBook(), { puzzleId: '#3', includeGlobal: true })
  const bodies = result.active.map(item => item.body)
  assert.ok(bodies.includes('这类题先看答案长度'))
  assert.ok(bodies.includes('字母数像在暗示 5×5'))
  assert.ok(!bodies.includes('已升格的旧想法'))
})

test('单题随笔过多会提示归档', () => {
  let book = createIdeaBook()
  for (let index = 0; index < 21; index += 1) {
    book = addIdea(book, { scope: '#3', body: `想法 ${index}`, at: AT }).book
  }
  assert.equal(ideaPressure(book, { puzzleId: '#3' }).overCap, true)
})

test('随笔状态可改，升格后不进 Brief', () => {
  const book = sampleBook()
  const changed = setIdeaStatus(book, { id: 'i-1', status: '验' })
  assert.equal(changed.idea.status, '验')
  assert.throws(() => setIdeaStatus(book, { id: 'i-99', status: '验' }), WhaleError)
})

const GOOD_BRIEF = {
  puzzleId: '#3',
  question: '这张图里的符号是不是麻将牌的花色映射？',
  materials: [
    { kind: 'text', ref: '文档:#3/题面' },
    { kind: 'image', ref: '附件:img3', note: '原图直发，不做文字转述' },
  ],
  priorAttempts: ['试过凯撒移 3 位，解不出可读文本'],
  expect: 'hypothesis',
  ideas: [{ id: 'i-1', scope: '#3', status: '生', author: 'human', body: '和麻将有关', excluded: false }],
}

test('Brief：正常派单通过并渲染出材料清单', () => {
  const brief = buildBrief(GOOD_BRIEF)
  assert.equal(brief.kind, 'puzzle')
  assert.equal(brief.budget.maxTokens, 20000)
  const text = renderBrief(brief)
  assert.match(text, /附件:img3/)
  assert.match(text, /已经试过、但无效的方向/)
})

test('Brief：用文字描述代替原图会被拒绝', () => {
  assert.throws(
    () => buildBrief({ ...GOOD_BRIEF, materials: [{ kind: 'image', ref: '文档:#3/图注' }] }),
    (error) => error instanceof WhaleError && /原图/.test(error.message),
  )
})

test('Brief：priorAttempts 与 expect 必填', () => {
  assert.throws(() => buildBrief({ ...GOOD_BRIEF, priorAttempts: undefined }), WhaleError)
  assert.throws(() => buildBrief({ ...GOOD_BRIEF, expect: '随便' }), WhaleError)
})

test('Brief：有效随笔超过 8 条被拒', () => {
  const ideas = Array.from({ length: 9 }, (_, index) => ({ id: `i-${index}`, scope: '#3', status: '生', body: `想法 ${index}`, excluded: false }))
  assert.throws(() => buildBrief({ ...GOOD_BRIEF, ideas }), WhaleError)
})

test('Brief：「废」的随笔必须标 excluded', () => {
  assert.throws(
    () => buildBrief({ ...GOOD_BRIEF, ideas: [{ id: 'i-1', scope: '#3', status: '废', body: '试过不行', excluded: false }] }),
    WhaleError,
  )
})

test('Brief：meta 题必须带 answers_for_round 原样返回', () => {
  const roundAnswers = {
    kind: 'answers_for_round', round: '第2区', expected: 4, confirmed: 1, candidate: 1, missingCount: 2,
    missing: [{ puzzleId: '#2-3', title: '' }],
    answers: [{ puzzleId: '#2-1', title: '找不同', raw: 'RED HERRING', normalized: 'REDHERRING', len: 10, status: '候选' }],
    summary: '第2区：应有 4 / 已确认 1 / 候选 1 / 空缺 2',
  }
  const brief = buildBrief({ ...GOOD_BRIEF, puzzleId: '#M1', materials: [{ kind: 'text', ref: '文档:#M1/答案集' }], roundAnswers })
  assert.equal(brief.kind, 'meta')
  const text = renderBrief(brief)
  assert.match(text, /候选，可能是错的/)
  assert.match(text, /还缺 2 题/)
})

test('Brief：非 meta 题带答案集被拒；meta 题缺答案集也被拒', () => {
  const roundAnswers = { kind: 'answers_for_round', round: '第2区', answers: [], missingCount: 0 }
  assert.throws(() => buildBrief({ ...GOOD_BRIEF, kind: 'puzzle', roundAnswers }), WhaleError)
  assert.throws(() => buildBrief({ ...GOOD_BRIEF, kind: 'meta' }), WhaleError)
})

test('parseReply 能从代码块里取出 JSON', () => {
  const reply = '我的判断如下：\n```json\n{"expect":"hypothesis","anomalies":[],"hypotheses":[]}\n```'
  assert.equal(parseReply(reply).expect, 'hypothesis')
  assert.throws(() => parseReply('没有 JSON'), WhaleError)
})
