import assert from 'node:assert/strict'
import test from 'node:test'

import { WhaleError } from '../src/core/errors.js'
import { createSkillDraft, renderCloseSection, renderSkillDraftBlock, renderSkillFile } from '../src/core/skill.js'

const SAMPLE = Object.freeze({
  name: 'Three Step Cipher!',
  description: '三段替换密码：每段换表不同但同源',
  when: '题面给三行等长字母、且每行频率分布相似',
  steps: ['按行切出三组', '分别做频率分析', '把三组结果对齐读'],
  samples: ['#2-1：三行同源替换，对齐后得 READ'],
  boundaries: ['表长不同的情形不适用'],
})

test('技巧草稿：名字规范成 kebab-case，三条门槛通过时成形', () => {
  const draft = createSkillDraft(SAMPLE)
  assert.equal(draft.name, 'three-step-cipher')
  assert.equal(draft.steps.length, 3)
  assert.equal(draft.samples.length, 1)
})

test('技巧草稿：缺样例或缺边界要拒绝（§10.2 门槛）', () => {
  for (const missing of ['samples', 'boundaries', 'steps', 'when', 'description']) {
    const input = { ...SAMPLE }
    delete input[missing]
    assert.throws(
      () => createSkillDraft(input),
      (error) => error instanceof WhaleError && error.code === 'INVALID_SKILL',
      `缺 ${missing} 应当被拒`,
    )
  }
})

test('技巧草稿：名字不可当文件名时拒绝', () => {
  assert.throws(() => createSkillDraft({ ...SAMPLE, name: '!!' }), (error) => error.code === 'INVALID_SKILL')
})

test('技巧文件：frontmatter + 三节，顺序固定', () => {
  const text = renderSkillFile(createSkillDraft(SAMPLE))
  assert.match(text, /^---\nname: three-step-cipher\n/)
  assert.match(text, /when: 题面给三行等长字母/)
  const order = ['## 做法', '## 已验证的样例', '## 反例与边界'].map(heading => text.indexOf(heading))
  assert.ok(order.every(index => index > 0), '三节都要在')
  assert.deepEqual(order, [...order].sort((a, b) => a - b), '三节顺序必须是 做法→样例→边界')
})

test('技巧草稿块：写明未审状态，并带来源题号', () => {
  const text = renderSkillDraftBlock(createSkillDraft(SAMPLE), { puzzleId: '#2-1' })
  assert.match(text, /状态：未审/)
  assert.match(text, /来源：#2-1/)
})

test('收尾节：路径有序号，死路与提案各成一块', () => {
  const text = renderCloseSection({
    summary: '先做频率分析再对齐',
    path: ['切行', '频率分析'],
    turningPoints: ['发现第二行是镜像'],
    deadEnds: ['按字母表顺序硬套'],
    toolProposal: '建议做成「三行对齐」工具：输入三行文本，输出对齐表',
  })
  assert.match(text, /1\. 切行/)
  assert.match(text, /2\. 频率分析/)
  assert.match(text, /\*\*关键转折\*\*/)
  assert.match(text, /\*\*死路\*\*/)
  assert.match(text, /\*\*建议做成工具\*\*/)
})
