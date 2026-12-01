import assert from 'node:assert/strict'
import { mkdtemp, rm, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { LocalBoard } from '../src/board/local.js'
import { WhalehuntService } from '../src/host/service.js'
import { StateStore } from '../src/host/state.js'
import { WhaleError } from '../src/core/errors.js'

/** 造一个用临时目录的服务实例。 */
async function makeService() {
  const dir = await mkdtemp(join(tmpdir(), 'whalehunt-'))
  const store = await StateStore.open({ dir })
  const reasoner = {
    calls: [],
    async dispatch({ brief }) {
      this.calls.push(brief)
      return {
        sourceId: 'sa-1',
        text: '假设：符号是麻将花色映射。依据：图 img3 第 3 行第 2 格。',
        structured: { answerCandidate: { answer: 'NO TIME', confidence: 0.82 } },
        produced: 'answer_candidate',
        tokens: 1200,
      }
    },
  }
  const service = new WhalehuntService({ store, board: new LocalBoard({ dir }), reasoner })
  return { service, dir, reasoner, store }
}

test('白板写入分级：免审节能写，只读与必审节拒绝', async () => {
  const { service, dir } = await makeService()
  try {
    await service.registerPuzzle({ puzzleId: '#3', title: '找不同', round: '第2区', expected: ['#2-1', '#2-2'] })
    await service.writeSection({ puzzleId: '#3', section: '题面', content: '图上写了 NO TIME' })
    await assert.rejects(
      () => service.writeSection({ puzzleId: '#3', section: '人的思路', content: '我是这么想的' }),
      (error) => error instanceof WhaleError && error.code === 'INVALID_DRAFT',
    )
    await assert.rejects(
      () => service.writeSection({ puzzleId: '#3', section: '结论候选', content: '| NO TIME |' }),
      (error) => error instanceof WhaleError && error.code === 'INVALID_APPROVAL',
    )
    const page = await readFile(join(dir, 'board', 'p3.md'), 'utf8')
    assert.match(page, /图上写了 NO TIME/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('结论必须有推理来源：自产结论写不进去', async () => {
  const { service, dir } = await makeService()
  try {
    await service.registerPuzzle({ puzzleId: '#3', title: '找不同' })
    await assert.rejects(
      () => service.submitConclusion({ puzzleId: '#3', answer: 'NO TIME', confidence: 0.9, subagentId: '' }),
      (error) => error instanceof WhaleError && error.code === 'NO_CONCLUSION_SOURCE',
    )
    await assert.rejects(
      () => service.submitConclusion({ puzzleId: '#3', answer: 'NO TIME', confidence: 0.9, subagentId: 'sa-404' }),
      (error) => error instanceof WhaleError && error.code === 'UNKNOWN_CONCLUSION_SOURCE',
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('完整闭环：派单 → 结论 → 群审 → 主区与答案册同时落笔', async () => {
  const { service, dir, reasoner } = await makeService()
  try {
    await service.registerPuzzle({ puzzleId: '#2-1', title: '找不同', round: '第2区', expected: ['#2-1', '#2-2'] })
    const dispatched = await service.dispatch({
      puzzleId: '#2-1',
      question: '这些符号是不是麻将花色？',
      expect: 'answer_candidate',
      materials: [{ kind: 'text', ref: '文档:#2-1/题面' }, { kind: 'image', ref: '附件:img3' }],
      priorAttempts: [],
      trigger: 'new_puzzle',
    })
    assert.equal(dispatched.dispatched, true)
    assert.equal(reasoner.calls.length, 1)

    const conclusion = await service.submitConclusion({
      puzzleId: '#2-1',
      answer: 'no time',
      confidence: 0.82,
      basis: '麻将花色映射',
      evidence: ['图 img3 第 3 行第 2 格'],
      subagentId: dispatched.sourceId,
    })
    assert.equal(conclusion.normalized, 'NOTIME')

    const approval = await service.proposeConclusion({ puzzleId: '#2-1', summary: '回填结论候选与依据', answer: 'NO TIME' })
    assert.equal(service.status().pendingApprovals.length, 1)

    const result = await service.answerApproval({ approvalId: approval.approvalId, text: '过', decidedBy: 'openid-zhang' })
    assert.equal(result.decision, 'approve')
    assert.match(result.ledgerNote, /答案册新增 NOTIME/)

    const page = await readFile(join(dir, 'board', 'p2-1.md'), 'utf8')
    assert.match(page, /NO TIME/)
    assert.match(page, /审批：openid-zhang/)
    // 回填只往「结论候选」表里加一行，不该留下两张表（第一张还是空表头）
    assert.equal((page.match(/\|\s*答案\s*\|/g) ?? []).length, 1, '结论候选只能有一张表头')
    // 页版本要跟着回填更新，否则「主区版本」这个戳是假的
    assert.equal(service.state.bindings['#2-1'].pageVersion, result.appliedVersion)
    // 账本只在 state 里，白板页必须重建出来（D24 的页面侧）
    const ledgerPage = await readFile(join(dir, 'board', 'ledger.md'), 'utf8')
    assert.match(ledgerPage, /# 答案册/)
    assert.match(ledgerPage, /NOTIME/)
    assert.match(ledgerPage, /#2-2/, '应到未到的题要在答案册里显式留行')
    assert.equal(result.ledgerPage.ok, true)

    const round = await service.answersForRound({ round: '第2区' })
    assert.equal(round.confirmed, 1)
    assert.equal(round.missingCount, 1)
    assert.equal(round.answers[0].normalized, 'NOTIME')

    const again = await service.answerApproval({ approvalId: approval.approvalId, text: '过', decidedBy: 'openid-li' })
    assert.equal(again.changed, false)
    assert.equal((await service.answersForRound({ round: '第2区' })).confirmed, 1)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('驳回：理由写进草稿区，题退回起草，草稿转 rejected', async () => {
  const { service, dir } = await makeService()
  try {
    await service.registerPuzzle({ puzzleId: '#3', title: '倒影' })
    await service.writeDraft({ puzzleId: '#3', content: '我猜是 RED' })
    const approval = await service.proposeConclusion({ puzzleId: '#3', summary: '回填结论', answer: 'RED' })
    await assert.rejects(
      () => service.answerApproval({ approvalId: approval.approvalId, text: '驳回', decidedBy: 'openid-li' }),
      (error) => error instanceof WhaleError && error.code === 'INVALID_APPROVAL',
    )
    const rejected = await service.answerApproval({ approvalId: approval.approvalId, text: '驳回，第三个格子看错了', decidedBy: 'openid-li' })
    assert.equal(rejected.decision, 'reject')
    assert.equal(service.status().puzzles[0].status, '起草')
    const page = await readFile(join(dir, 'board', 'p3.md'), 'utf8')
    assert.match(page, /驳回（openid-li/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('群消息入口：路由、去重与审批应答', async () => {
  const { service, dir } = await makeService()
  try {
    await service.registerPuzzle({ puzzleId: '#3', title: '倒影' })
    await service.writeDraft({ puzzleId: '#3', content: '草稿' })
    const event = {
      eventId: 'e-1',
      msgId: 'm-1',
      groupOpenid: 'g-1',
      senderOpenid: 'openid-zhang',
      text: '#3 我猜是 RED',
      attachments: [],
      quotedMsgId: null,
      guess: { puzzleId: null, confidence: 0, basis: 'none', basisText: '' },
      receivedAt: new Date().toISOString(),
    }
    const first = await service.handleInbound(event)
    assert.equal(first.ignored, false)
    assert.equal(first.guess.puzzleId, '#3')
    assert.match(first.declaration, /我按 #3 处理/)
    const second = await service.handleInbound(event)
    assert.equal(second.ignored, true)

    await service.proposeConclusion({ puzzleId: '#3', summary: '回填结论', answer: 'RED' })
    const reply = await service.handleInbound({ ...event, eventId: 'e-2', msgId: 'm-2', text: '过' })
    assert.equal(reply.approval.decision, 'approve')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('收尾：过程轨进「收尾」节，技巧进草稿区，状态转已解', async () => {
  const { service, dir } = await makeService()
  try {
    await service.registerPuzzle({ puzzleId: '#3', title: '倒影' })
    await service.writeDraft({ puzzleId: '#3', content: '我猜是 RED' })
    const result = await service.closePuzzle({
      puzzleId: '#3',
      summary: '先看倒影再看字形',
      path: ['写出倒影', '按笔画排序'],
      deadEnds: ['直接读字面'],
      skills: [{
        name: 'Mirror First',
        description: '倒影题先镜像再看',
        when: '题面出现左右对称的残字',
        steps: ['镜像整页', '按笔画找字'],
        samples: ['#3：镜像后得到 RED'],
        boundaries: ['本身对称的字不适用'],
      }],
      toolProposal: '建议做成「镜像比对」小工具',
    })
    assert.equal(result.status, '已解')
    assert.equal(result.skillDrafts.length, 1)
    assert.equal(result.skillDrafts[0].name, 'mirror-first')

    const page = await readFile(join(dir, 'board', 'p3.md'), 'utf8')
    assert.match(page, /收尾复盘/)
    assert.match(page, /镜像后得到 RED/)
    assert.match(page, /建议做成「镜像比对」小工具/)

    const state = service.state
    assert.equal(state.bindings['#3'].status, '已解')
    // 技巧必须在草稿区（等人审），而不是直接进 skills/
    assert.ok(state.drafts.blocks.some(block => block.content.includes('技巧草稿')))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('技巧审：批准才落盘成 skills/<name>.md，驳回必须带理由，重复判为幂等', async () => {
  const { service, dir } = await makeService()
  try {
    await service.registerPuzzle({ puzzleId: '#4', title: '镜像' })
    const skill = {
      name: 'Mirror First',
      description: '倒影题先镜像再看',
      when: '题面出现左右对称的残字',
      steps: ['镜像整页', '按笔画找字'],
      samples: ['#4：镜像后得到 RED'],
      boundaries: ['本身对称的字不适用'],
    }
    const closed = await service.closePuzzle({ puzzleId: '#4', summary: '先镜像', skills: [skill] })
    const skillId = closed.skillDrafts[0].id

    // 驳回没理由 → 直接拒
    await assert.rejects(
      () => service.reviewSkill({ skillId, decision: 'reject', decidedBy: 'human-1' }),
      (error) => error instanceof WhaleError && error.code === 'INVALID_SKILL',
    )

    const approved = await service.reviewSkill({ skillId, decision: 'approve', decidedBy: 'human-1' })
    assert.equal(approved.decision, 'approve')
    const file = await readFile(join(dir, 'skills', 'mirror-first.md'), 'utf8')
    assert.match(file, /^---\nname: mirror-first\n/)
    assert.match(file, /## 已验证的样例/)

    const again = await service.reviewSkill({ skillId, decision: 'reject', decidedBy: 'human-2', reason: '改主意了' })
    assert.equal(again.changed, false, '判过的不能再改判（幂等）')
    assert.equal(service.state.skills[skillId].status, '已批准')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('技巧审走审批队列：收尾生成待审，回「过」才落盘', async () => {
  const { service, dir } = await makeService()
  try {
    await service.registerPuzzle({ puzzleId: '#5', title: '钟表' })
    const closed = await service.closePuzzle({
      puzzleId: '#5',
      summary: '看指针',
      skills: [{
        name: 'Clock Hands',
        description: '指针题先读角度',
        when: '图里只有表盘和指针',
        steps: ['量角度', '换成数字'],
        samples: ['#5：120° → 4'],
        boundaries: ['数字时代表盘不适用'],
      }],
    })
    const approvalId = closed.skillDrafts[0].approvalId
    assert.ok(approvalId, '收尾应当为技巧草稿提一条审批')

    const pending = service.pendingApprovals()
    assert.equal(pending.length, 1)
    assert.equal(pending[0].kind, 'skill')

    // 群消息入口也要能把「过」路由到技巧审批上（和结论回填共用一套词表）
    const decided = await service.handleInbound({
      eventId: 'e-9',
      msgId: 'm-9',
      groupOpenid: 'g-1',
      senderOpenid: 'openid-zhang',
      text: '过',
      attachments: [],
      quotedMsgId: null,
      guess: { puzzleId: null, confidence: 0, basis: 'none', basisText: '' },
      receivedAt: new Date().toISOString(),
    })
    assert.equal(decided.approval.decision, 'approve')
    const file = await readFile(join(dir, 'skills', 'clock-hands.md'), 'utf8')
    assert.match(file, /name: clock-hands/)
    assert.equal(service.state.skills[closed.skillDrafts[0].id].status, '已批准')
    assert.equal(service.pendingApprovals().length, 0)

    // 幂等：同一审批再判一次不动
    const again = await service.answerApproval({ approvalId, text: '过', decidedBy: 'openid-li' })
    assert.equal(again.changed, false)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('派单会把 文档:/草稿: 引用解析成正文交给子会话', async () => {
  const { service, dir, reasoner } = await makeService()
  try {
    await service.registerPuzzle({ puzzleId: '#3', title: '倒影' })
    await service.writeSection({ puzzleId: '#3', section: '题面', content: '图上写着 NO TIME，三个字' })
    await service.writeDraft({ puzzleId: '#3', content: '我先看倒影' })
    await service.dispatch({
      puzzleId: '#3',
      question: '像什么题型？',
      expect: 'hypothesis',
      materials: [
        { kind: 'text', ref: '文档:p3/题面' },
        { kind: 'draft', ref: '草稿:v1' },
        { kind: 'text', ref: '文档:p3/死路' },
      ],
      priorAttempts: [],
      trigger: 'new_puzzle',
    })
    const sent = reasoner.calls[0]
    const resolved = sent.resolvedMaterials
    assert.equal(resolved.length, 3)
    assert.equal(resolved[0].ok, true)
    assert.match(resolved[0].text, /NO TIME/)
    assert.equal(resolved[1].ok, true)
    assert.match(resolved[1].text, /先看倒影/)
    assert.equal(resolved[2].ok, false, '空的节要明确报没解析到')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('看板把卡壳与预算超限说出来', async () => {
  const { service, dir } = await makeService()
  try {
    await service.registerPuzzle({ puzzleId: '#3', title: '倒影' })
    await service.store.transaction(draft => {
      draft.budgets['#3'].roundsWithoutNewHypothesis = 9
    })
    const status = service.status()
    assert.equal(status.puzzles[0].stuck, true)
    assert.match(status.puzzles[0].hint, /先汇报现状/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
