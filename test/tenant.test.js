/**
 * 每群租户 + 指令执行器的测试（§4.5）。
 *
 * 用本地文档后端跑，不碰腾讯文档、不碰 QQ：
 * 这一层要证明的是"群之间互不污染"和"指令真的做它说的事"。
 */
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { parseCommand } from '../src/core/command.js'
import {
  buildNewPuzzleTask,
  buildReasonCommand,
  describeApprovalResult,
  executeCommand,
  gateFor,
  pendingText,
  pickApproval,
  statusText,
} from '../src/host/commands.js'
import { createServiceProxy, slugOf, TenantRegistry } from '../src/host/tenants.js'

/** 造一个用临时目录的租户登记表（本地白板）。 */
async function makeRegistry() {
  const root = await mkdtemp(join(tmpdir(), 'whalehunt-tenant-'))
  const registry = new TenantRegistry({ root, backend: 'local' })
  return { root, registry }
}

/** 建一个已配置的群。 */
async function configuredTenant(registry, groupId = 'group-a', url = 'https://docs.qq.com/sheet/DQaaaa1111') {
  await registry.ensure(groupId)
  await registry.configure(groupId, { url, by: '张三' })
  return registry.get(groupId)
}

/** 直接塞一条待审（绕过完整审批流，只测指令层）。 */
async function seedApproval(tenant, record) {
  await tenant.service.store.transaction(draft => {
    draft.approvals[record.approvalId] = {
      kind: 'answer',
      skillId: null,
      answer: 'NO TIME',
      ledgerEntry: true,
      requestedAt: new Date().toISOString(),
      requestedBy: 'executor',
      decidedAt: null,
      decidedBy: null,
      decision: null,
      reason: '',
      appliedVersion: null,
      ...record,
    }
  })
}

test('租户目录按群隔离，配置落在自己的 config.json', async () => {
  const { root, registry } = await makeRegistry()
  try {
    const a = await configuredTenant(registry, 'group-a', 'https://docs.qq.com/sheet/DQaaaa1111')
    const b = await configuredTenant(registry, 'group-b', 'https://docs.qq.com/sheet/DQbbbb2222')
    assert.notEqual(a.dir, b.dir)
    assert.equal(a.slug, slugOf('group-a'))
    assert.equal(a.config.sheet.fileId, 'DQaaaa1111')
    assert.equal(b.config.sheet.fileId, 'DQbbbb2222')
    const saved = JSON.parse(await readFile(a.configPath, 'utf8'))
    assert.equal(saved.sheet.url, 'https://docs.qq.com/sheet/DQaaaa1111')
    assert.equal(saved.configuredBy, '张三')
    assert.equal(registry.isConfigured('group-a'), true)
    assert.deepEqual((await registry.load()).sort(), ['group-a', 'group-b'], 'load() 从盘上恢复已有的群')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('未配置的群：闸门只放行 /配置 与 /帮助', async () => {
  const { root, registry } = await makeRegistry()
  try {
    const tenant = await registry.ensure('group-c')
    assert.equal(registry.isConfigured('group-c'), false)
    for (const text of ['/状态', '/待审', '/新题 https://x', '/推理 #A', '/过', '/驳回 理由']) {
      const command = parseCommand(text)
      assert.equal(gateFor(command, false).allowed, false, `${text} 不该放行`)
    }
    assert.equal(gateFor(parseCommand('/配置 https://docs.qq.com/sheet/DQx'), false).allowed, true)
    assert.equal(gateFor(parseCommand('/帮助'), false).allowed, true)
    // 未配置也要能执行 /帮助 与 /配置（配置是唯一出口）。
    const help = await executeCommand({ registry, tenant: null, command: parseCommand('/帮助') })
    assert.match(help.reply, /还没配置表格/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('/配置：首次配置与换表都回显，换表留痕', async () => {
  const { root, registry } = await makeRegistry()
  try {
    const tenant = await registry.ensure('group-a')
    const first = await executeCommand({
      registry,
      tenant,
      command: parseCommand('/配置 https://docs.qq.com/sheet/DQold11111'),
      event: { senderName: '张三' },
    })
    assert.match(first.reply, /已配置：https:\/\/docs\.qq\.com\/sheet\/DQold11111/)
    assert.match(first.reply, /改的人：张三/)

    const stored = await executeCommand({ registry, tenant, command: parseCommand('/配置') })
    assert.match(stored.reply, /本群表格：https:\/\/docs\.qq\.com\/sheet\/DQold11111/)

    const changed = await executeCommand({
      registry,
      tenant,
      command: parseCommand('/配置 https://docs.qq.com/sheet/DQnew22222'),
      event: { senderName: '李四' },
    })
    assert.match(changed.reply, /DQold11111 → https:\/\/docs\.qq\.com\/sheet\/DQnew22222/)
    const saved = JSON.parse(await readFile(tenant.configPath, 'utf8'))
    assert.equal(saved.history.length, 2, '首次配置 + 换表各留一条')
    assert.equal(saved.history.at(-1).by, '李四')
    assert.equal(saved.sheet.fileId, 'DQnew22222')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('/配置 收到不是表格的链接时要拒绝，并且不改旧配置', async () => {
  const { root, registry } = await makeRegistry()
  try {
    const tenant = await configuredTenant(registry)
    await assert.rejects(
      () => executeCommand({ registry, tenant, command: parseCommand('/配置 https://docs.qq.com/doc/DQdoc1111') }),
      /不是在线表格/,
    )
    assert.equal(tenant.config.sheet.fileId, 'DQaaaa1111', '拒绝之后旧配置必须原样')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('题名做主键：本地白板能用中文题名建档并读回', async () => {
  const { root, registry } = await makeRegistry()
  try {
    const tenant = await configuredTenant(registry)
    const result = await tenant.service.registerPuzzle({ puzzleId: '彩色楼梯', title: '彩色楼梯', link: 'https://example.com/round/2/' })
    assert.equal(result.puzzleId, '#彩色楼梯')
    assert.equal(result.round, '第2区', '链接里有 round 证据就自动分区')
    await tenant.service.writeSection({ puzzleId: '#彩色楼梯', section: '题面', content: '图上有七级台阶' })
    const read = await tenant.board.readPuzzleSection({ puzzleId: '#彩色楼梯', section: '题面' })
    assert.match(read.content, /七级台阶/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('/状态 与 /待审：说清当前题、预算与待审', async () => {
  const { root, registry } = await makeRegistry()
  try {
    const tenant = await configuredTenant(registry)
    await tenant.service.registerPuzzle({ puzzleId: '#彩色楼梯', title: '彩色楼梯' })
    await seedApproval(tenant, { approvalId: 'ap-1', puzzleId: '#彩色楼梯', draftVersion: 2, summary: '回填结论' })
    const status = statusText(tenant)
    assert.match(status, /#彩色楼梯/)
    assert.match(status, /待审：1 条/)
    const pending = pendingText(tenant)
    assert.match(pending, /ap-1/)
    assert.match(pending, /回「过」/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('/过 与 /驳回：目标唯一时不必带题名，驳回必须带理由', async () => {
  const { root, registry } = await makeRegistry()
  try {
    const tenant = await configuredTenant(registry)
    await tenant.service.registerPuzzle({ puzzleId: '#彩色楼梯', title: '彩色楼梯' })
    await seedApproval(tenant, { approvalId: 'ap-1', puzzleId: '#彩色楼梯', draftVersion: 1, summary: '回填结论' })

    const noReason = await executeCommand({
      registry,
      tenant,
      command: parseCommand('/驳回'),
      event: { senderName: '张三' },
    })
    assert.match(noReason.reply, /驳回必须带理由/)

    const rejected = await executeCommand({
      registry,
      tenant,
      command: parseCommand('/驳回 答案是错的'),
      event: { senderName: '张三' },
    })
    assert.match(rejected.reply, /已驳回：答案是错的/)
    assert.equal(tenant.service.state.approvals['ap-1'].decision, 'reject')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('pickApproval：审批号优先，多条待审时指明题名，不猜', () => {
  const rows = [
    { approvalId: 'ap-1', puzzleId: '#A', requestedAt: '2026-12-01T00:00:00Z', draftVersion: 1, summary: 'x' },
    { approvalId: 'ap-2', puzzleId: '#B', requestedAt: '2026-12-01T00:01:00Z', draftVersion: 1, summary: 'y' },
  ]
  assert.equal(pickApproval(rows, 'ap-2').record.approvalId, 'ap-2')
  assert.equal(pickApproval(rows, '#B').record.approvalId, 'ap-2')
  assert.equal(pickApproval(rows, '').record, null)
  assert.deepEqual(pickApproval(rows, '').ambiguous.sort(), ['#A', '#B'])
  assert.match(ambiguousHintOf(pickApproval(rows, '')), /#A、#B/)
})

/** 从 pickApproval 的结果取歧义提示（测试内部用）。 */
function ambiguousHintOf(picked) {
  return `可以动：${picked.ambiguous.join('、')}`
}

test('describeApprovalResult：幂等与两种结论有各自的话', () => {
  assert.match(describeApprovalResult({ changed: false, note: '判过了' }, { puzzleId: '#A' }), /没改动：判过了/)
  assert.match(describeApprovalResult({ changed: true, decision: 'reject', reason: '不行' }, { puzzleId: '#A' }), /已驳回：不行/)
  assert.match(
    describeApprovalResult({ changed: true, decision: 'approve', ledgerNote: '答案册新增 NO TIME' }, { puzzleId: '#A' }),
    /已通过，答案册新增 NO TIME/,
  )
})

test('/新题：只建档不派单；抓不到题名的流程写死', () => {
  const task = buildNewPuzzleTask('https://example.com/p/1')
  assert.match(task, /链接：https:\/\/example\.com\/p\/1/)
  assert.match(task, /从页面标题抓/)
  assert.match(task, /不要自己起名/)
  assert.match(task, /这一步只建档，不要派单/)
  const withTitle = buildNewPuzzleTask('https://example.com/p/1 彩色楼梯')
  assert.match(withTitle, /题名：用这个——彩色楼梯/)
  assert.match(buildNewPuzzleTask(''), /【指令失败】/)
})

test('/推理：唯一在推的题可缺省，多道要列候选，写错的题名要说不存在', async () => {
  const { root, registry } = await makeRegistry()
  try {
    const tenant = await configuredTenant(registry)
    assert.match((await executeCommand({ registry, tenant, command: parseCommand('/推理') })).reply, /还没有任何题/)

    await tenant.service.registerPuzzle({ puzzleId: '#A', title: 'A 题' })
    const single = buildReasonCommand(tenant, '')
    assert.equal(single.ack, '收到，开始跑一轮推理；派单可能要几分钟，完了叫你。')
    assert.match(single.task, /目标：#A/)
    assert.match(single.task, /已派 0 次（默认上限 12）/)

    await tenant.service.registerPuzzle({ puzzleId: '#B', title: 'B 题' })
    assert.match(buildReasonCommand(tenant, '').reply, /有好几道题可以动，说清是哪一道：#A、#B/)
    assert.match(buildReasonCommand(tenant, '#不存在的题').reply, /没有这道题/)
    const named = buildReasonCommand(tenant, '#B 重点看第二行')
    assert.match(named.task, /目标：#B/)
    assert.match(named.task, /补充说明：重点看第二行/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('分区由人在总表里填：syncRounds 把总表的分区写回绑定', async () => {
  const { root, registry } = await makeRegistry()
  try {
    const tenant = await configuredTenant(registry)
    await tenant.service.registerPuzzle({ puzzleId: '#无号题', title: '无号题' })
    assert.equal(tenant.service.state.bindings['#无号题'].round, '')
    // 人在总表里补了分区。
    await tenant.board.upsertIndexRow('#无号题', '无号题', '起草', '第3区')
    const command = parseCommand('/状态')
    await executeCommand({ registry, tenant, command })
    assert.equal(tenant.service.state.bindings['#无号题'].round, '第3区')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('服务代理：没有已配置的群时明确拒绝，不写坏任何人的表', async () => {
  const { root, registry } = await makeRegistry()
  try {
    await registry.ensure('group-x')
    const proxy = createServiceProxy(registry)
    assert.throws(() => proxy.status(), /还没有哪个群配置过表格/)
    assert.equal(await Promise.resolve(proxy), proxy, 'await 代理不能抛错（工具的 await pending）')
    await registry.configure('group-x', { url: 'https://docs.qq.com/sheet/DQonly1111' })
    assert.equal(typeof proxy.status, 'function')
    assert.match(proxy.status().dataDir, /groups/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('重启后 load() 能把盘上的群恢复出来（配置与状态都不丢）', async () => {
  const { root, registry } = await makeRegistry()
  try {
    const tenant = await configuredTenant(registry, 'group-r', 'https://docs.qq.com/sheet/DQrestart1')
    await tenant.service.registerPuzzle({ puzzleId: '#留下的题', title: '留下的题' })
    const fresh = new TenantRegistry({ root, backend: 'local' })
    const restored = await fresh.load()
    assert.deepEqual(restored, ['group-r'])
    const again = fresh.get('group-r')
    assert.equal(again.config.sheet.fileId, 'DQrestart1')
    assert.ok(again.service.state.bindings['#留下的题'])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
