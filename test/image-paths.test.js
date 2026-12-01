import assert from 'node:assert/strict'
import test from 'node:test'

import { imagePathRegistry, rememberImagePath, resolveImagePath } from '../src/host/reasoner.js'

test('附件名 → 本地路径：登记后可被「附件:名」与裸名解析', () => {
  rememberImagePath('unit-shot-01', 'C:/tmp/unit-shot-01.png')
  assert.equal(resolveImagePath('附件:unit-shot-01'), 'C:/tmp/unit-shot-01.png')
  assert.equal(resolveImagePath('unit-shot-01'), 'C:/tmp/unit-shot-01.png')
  assert.equal(resolveImagePath('附件:没有这张'), null)
  assert.equal(resolveImagePath(''), null)
})

test('附件名 → 本地路径：空名/空路径不登记', () => {
  rememberImagePath('', 'C:/tmp/a.png')
  rememberImagePath('unit-shot-02', '')
  assert.equal(imagePathRegistry().has(''), false)
  assert.equal(imagePathRegistry().has('unit-shot-02'), false)
})
