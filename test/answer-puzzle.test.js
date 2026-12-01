import assert from 'node:assert/strict'
import test from 'node:test'

import { letterAt, normalizeAnswer, normalizeAnswerSafe } from '../src/core/answer.js'
import { comparePuzzleId, normalizePuzzleId, normalizeRound, parsePuzzleId, roundOf } from '../src/core/puzzle-id.js'
import { WhaleError } from '../src/core/errors.js'

test('答案规范化：去前缀、转大写、去标点', () => {
  assert.deepEqual(normalizeAnswer('THE ANSWER IS: No Time'), { raw: 'THE ANSWER IS: No Time', normalized: 'NOTIME', len: 6 })
  assert.equal(normalizeAnswer('“Red-Herring”').normalized, 'REDHERRING')
  assert.equal(normalizeAnswer('  答案：鲸  ').normalized, '鲸')
  assert.equal(normalizeAnswer('6').len, 1)
  assert.equal(normalizeAnswer('C#').normalized, 'C')
})

test('答案规范化：全角折半角、长度按码点算', () => {
  assert.equal(normalizeAnswer('ＮＯ　ＴＩＭＥ').normalized, 'NOTIME')
  assert.equal(normalizeAnswer('鲸 寻').len, 2)
})

test('答案规范化：空答案与非字符串被拒绝', () => {
  assert.throws(() => normalizeAnswer('   '), WhaleError)
  assert.throws(() => normalizeAnswer('，。！'), WhaleError)
  assert.throws(() => normalizeAnswer(42), WhaleError)
  assert.equal(normalizeAnswerSafe('，。'), null)
})

test('取字母用规范化答案，位序从 1 开始', () => {
  assert.equal(letterAt('NO TIME', 3), 'T')
  assert.equal(letterAt('NO TIME', 99), '')
})

test('题号只有一种写法落库', () => {
  assert.equal(normalizePuzzleId('3'), '#3')
  assert.equal(normalizePuzzleId('#03'), '#3')
  assert.equal(normalizePuzzleId('＃2－3'), '#2-3')
  assert.equal(normalizePuzzleId('# 2 - 3'), '#2-3')
  assert.equal(normalizePuzzleId('#m1'), '#M1')
  assert.throws(() => normalizePuzzleId('#1234'), WhaleError)
  assert.throws(() => normalizePuzzleId(''), WhaleError)
})

test('分区由题号约定推出，未分区的题不硬猜', () => {
  assert.equal(roundOf('#2-3'), '第2区')
  assert.equal(roundOf('#3'), null)
  assert.equal(roundOf('#M1'), null)
  assert.equal(parsePuzzleId('#2-3').block, 2)
  assert.equal(normalizeRound('二区'), '第2区')
  assert.equal(normalizeRound('第 12 区'), '第12区')
  assert.equal(normalizeRound('round 3'), '第3区')
  assert.equal(normalizeRound('随便'), null)
})

test('题号排序：未分区在前，再按序号', () => {
  const ids = ['#2-3', '#3', '#2-1', '#1-2']
  assert.deepEqual([...ids].sort(comparePuzzleId), ['#3', '#1-2', '#2-1', '#2-3'])
})
