import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { StateStore } from '../src/host/state.js'

test('状态层：同一目录两个实例时，后写的一方不会盖掉前一方已落盘的数据', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'whalehunt-state-'))
  try {
    const first = await StateStore.open({ dir })
    const second = await StateStore.open({ dir })

    await first.transaction(draft => { draft.seq = 1 })

    // second 的内存里仍是 seq=0。没有"写前比对磁盘"时，这一步会把 first 的 1 盖回 0——
    // #T1#v2 的派单记录当初就是这么没的。
    const seenBefore = await second.transaction(draft => {
      const before = draft.seq
      draft.seq = before + 10
      return before
    })

    assert.equal(seenBefore, 1, '事务开始前应重新载入，看到对方写的 seq=1')
    assert.equal(second.reloads, 1)
    assert.equal((await StateStore.open({ dir })).snapshot().seq, 11)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('状态层：没人动盘时不会误判为"别人写过"', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'whalehunt-state-'))
  try {
    const store = await StateStore.open({ dir })
    const baseline = store.writes
    await store.transaction(draft => { draft.seq = 1 })
    await store.transaction(draft => { draft.seq = 2 })
    assert.equal(store.reloads, 0)
    assert.equal(store.writes, baseline + 2)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
