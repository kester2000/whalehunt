import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { buildBrief } from '../src/core/brief.js'
import { buildPromptContent, createDshReasoner, guessMediaType, saveLocalImage, toDispatchReply } from '../src/host/reasoner.js'

test('派单正文：解析到正文的材料要附在后面，解析失败的写进 anomalies', async () => {
  const brief = buildBrief({
    puzzleId: '#3',
    question: '这题像什么题型？',
    materials: [
      { kind: 'text', ref: '文档:p3/题面' },
      { kind: 'text', ref: '文档:p3/死路' },
    ],
    priorAttempts: [],
    expect: 'hypothesis',
  })
  const { content, anomalies } = await buildPromptContent({
    ...brief,
    resolvedMaterials: [
      { ref: '文档:p3/题面', kind: 'text', ok: true, text: '图上写着 NO TIME' },
      { ref: '文档:p3/死路', kind: 'text', ok: false, note: '还是空的' },
    ],
  })
  const joined = content.map(block => block.text ?? '').join('\n')
  assert.match(joined, /【材料 文档:p3\/题面】/)
  assert.match(joined, /图上写着 NO TIME/)
  assert.match(joined, /正文已附在下文/, 'Brief 的材料清单要标出正文在哪')
  assert.equal(anomalies.length, 1)
  assert.match(anomalies[0], /没解析到正文/)
})

test('子会话只交结构化结论、不产文本时，回复要自己渲染出来', () => {
  const reply = toDispatchReply(
    { childId: '26459749-0000-0000-0000-000000000000' },
    {
      output: [],
      structured: {
        expect: 'hypothesis',
        sawWhat: ['只有文字材料，没有原图'],
        hypotheses: [{ claim: '画谜', basis: 'NO TIME 的排版', howToVerify: '看原图字距', confidence: 0.35 }],
        answerCandidate: null,
        anomalies: ['没有原图'],
      },
    },
  )
  assert.match(reply.text, /\*\*假设\*\*/)
  assert.match(reply.text, /画谜/)
  assert.match(reply.text, /没有原图/)
  assert.doesNotMatch(reply.text, /没有返回文本/)
  assert.equal(reply.sourceId, '26459749-0000-0000-0000-000000000000')
  assert.equal(reply.produced, 'hypothesis')
  assert.deepEqual(reply.anomalies, ['没有原图'])
})

test('子会话有文字回复时优先用原文，不被结构化摘要顶掉', () => {
  const reply = toDispatchReply(
    { name: 'qT1' },
    { output: [{ type: 'text', text: '我认为是画谜，理由是三行排布。' }], structured: { hypotheses: [{ claim: '别的假设' }] } },
  )
  assert.equal(reply.text, '我认为是画谜，理由是三行排布。')
  assert.equal(reply.sourceId, 'qT1')
})

test('既没有文字也没有结构化结果时，明确说这一单白跑了', () => {
  const reply = toDispatchReply({ childId: 'x' }, { output: [], structured: null })
  assert.match(reply.text, /白跑/)
  assert.equal(reply.newHypothesis, false)
})

test('有答案候选时标记成 answer_candidate（结论来源校验要用它）', () => {
  const reply = toDispatchReply({ childId: 'x' }, {
    output: [],
    structured: { answerCandidate: { answer: 'NO TIME', confidence: 0.8 }, hypotheses: [] },
  })
  assert.equal(reply.produced, 'answer_candidate')
  assert.equal(reply.newHypothesis, true)
  assert.match(reply.text, /NO TIME/)
})

test('派单同时给两种 startActivation 形状：spec.request.*（0.2.1）与 spec.*（0.2.2）', async () => {
  const brief = buildBrief({
    puzzleId: '#T1',
    question: '这题像什么题型？',
    expect: 'hypothesis',
    materials: [{ kind: 'text', ref: '文档:#T1/题面' }],
    priorAttempts: [],
  })
  /** @type {any} */
  let captured = null
  const subagents = {
    async startActivation(spec) {
      captured = spec
      return { childId: 'sa-1', result: Promise.resolve({ output: [], structured: { anomalies: [] } }) }
    },
  }
  const port = createDshReasoner({}, {
    reasonerProvider: 'openai-codex',
    reasonerModel: 'gpt-6.2-astra',
    reasonerEffort: 'max',
  })
  await port.dispatch({ brief, agent: { id: 'lead' }, ctx: { subagents } })
  assert.equal(captured.provider, 'spawn')
  assert.equal(captured.delivery, 'parent')
  assert.match(captured.label, /#T1/, 'label 是子会话在树里显示的名字')
  // 0.2.1 的形状：request 包装。
  assert.equal(captured.request.parent.id, 'lead')
  assert.equal(captured.request.agentOptions.provider, 'openai-codex')
  assert.equal(captured.request.outputSchema.type, 'object')
  assert.equal(captured.request.prompt[0].type, 'text')
  // 0.2.2 的形状：同一份内容平铺在顶层（服务读 spec.parent.id）。
  assert.equal(captured.parent.id, 'lead')
  assert.equal(captured.prompt[0].type, 'text')
  assert.equal(captured.agentOptions.model, 'gpt-6.2-astra')
  assert.equal(captured.outputSchema.type, 'object')
  assert.equal(captured.name, undefined, '新版没有 name 字段，子会话名看 label')
})

test('图片登记：按扩展名猜媒体类型，非图片被拒', async () => {
  assert.equal(guessMediaType('a.PNG'), 'image/png')
  assert.equal(guessMediaType('b.jpeg'), 'image/jpeg')
  assert.equal(guessMediaType('c.webp'), 'image/webp')
  assert.equal(guessMediaType('d.txt'), 'application/octet-stream')

  const dir = await mkdtemp(join(tmpdir(), 'whalehunt-attach-'))
  try {
    const png = join(dir, 'q1.png')
    await writeFile(png, Buffer.from('89504e470d0a1a0a', 'hex'))
    const saved = []
    const ctx = {
      attachments: {
        async saveImage(input) {
          saved.push(input)
          return { attachmentId: 'sha-' + input.name, mediaType: input.mediaType, bytes: input.data.length }
        },
      },
    }
    const result = await saveLocalImage(ctx, { path: png, name: 'img3' })
    assert.equal(result.ref, '附件:img3')
    assert.equal(result.mediaType, 'image/png')
    assert.equal(saved.length, 1)
    assert.equal(saved[0].name, 'img3')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('图片登记：没有 attachments 服务时明确报错，不假装成功', async () => {
  await assert.rejects(() => saveLocalImage({}, { path: 'x.png' }), (error) => /attachments/.test(error.message))
})
