import assert from 'node:assert/strict'
import test from 'node:test'

import { renderStructuredReply } from '../src/core/brief.js'

test('结构化产出：渲染成可读 Markdown，而不是留一句占位', () => {
  const text = renderStructuredReply({
    expect: 'hypothesis',
    sawWhat: ['派单里只有文字材料，没有原图'],
    hypotheses: [
      { claim: '画谜 / rebus', basis: 'NO TIME 的排版本身即谜面', howToVerify: '看原图字距', confidence: 0.35 },
      { claim: '字谜 / 字母重排', confidence: 0.1 },
    ],
    answerCandidate: null,
    anomalies: ['没有原图，排布与字体一概看不到'],
  })
  assert.match(text, /\*\*假设\*\*/)
  assert.match(text, /1\. 画谜 \/ rebus（0\.35）/)
  assert.match(text, /- 依据：NO TIME 的排版本身即谜面/)
  assert.match(text, /- 怎么验：看原图字距/)
  assert.match(text, /它说它看到了什么/)
  assert.match(text, /它自己报的缺口/)
  assert.doesNotMatch(text, /结论候选/)
})

test('结构化产出：有答案候选时把它写在最前面', () => {
  const text = renderStructuredReply({
    answerCandidate: { answer: 'NO TIME', confidence: 0.82, basis: '麻将花色映射' },
    usedAnswers: ['#2-1', '#2-2'],
    anomalies: [],
  })
  assert.match(text, /^\*\*结论候选\*\*：NO TIME（置信度 0\.82）/)
  assert.match(text, /- 依据：麻将花色映射/)
  assert.match(text, /用到的答案\*\*：\#2-1、\#2-2/)
})

test('结构化产出：空值与非对象返回空串（不编内容）', () => {
  assert.equal(renderStructuredReply(null), '')
  assert.equal(renderStructuredReply(undefined), '')
  assert.equal(renderStructuredReply('一段文本'), '')
  assert.equal(renderStructuredReply({ anomalies: [] }), '')
})

test('结构化产出：缺字段时不崩，死路判断也能渲染', () => {
  const text = renderStructuredReply({
    priorAttemptsStatus: [{ attempt: '凯撒移 3 位', status: '已排除', why: '解不出可读文本' }],
    hypotheses: [{ claim: '没有置信度的假设' }],
  })
  assert.match(text, /凯撒移 3 位：已排除——解不出可读文本/)
  assert.match(text, /1\. 没有置信度的假设/)
})
