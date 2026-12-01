/**
 * 验收夹具：给 #2-1 塞一条**标记清楚**的已确认答案，让 meta 场景变成「缺 2 题」。
 *
 * 用领域函数 appendAnswer 写入（不是手改 JSON），并保留 provenance 说明这是夹具。
 */
import { join } from 'node:path'
import { homedir } from 'node:os'

import { appendAnswer } from '../src/core/ledger.js'
import { StateStore } from '../src/host/state.js'

const dir = process.argv[2] ?? join(homedir(), '.dsh', 'whalehunt')
const store = await StateStore.open({ dir })

const result = await store.transaction(draft => {
  const added = appendAnswer(draft.ledger, {
    puzzleId: '#2-1',
    round: '第2区',
    title: '验收用（非真答案）',
    raw: 'SEED',
    status: '已确认',
    at: new Date().toISOString(),
    provenance: { subagentId: null, approvalId: 'seed-for-meta-verify', decidedBy: 'seed-fixture' },
  })
  draft.ledger = added.ledger
  return added.entry
})

console.log(`已写入夹具答案：${result.puzzleId} → ${result.normalized}（${result.len}），status=${result.status}`)
