/**
 * 指令解析层的测试（§4.5）。
 *
 * 这一层是纯函数，所以测试只喂字符串：群里怎么写、它就怎么解析，
 * 不碰 QQ、不碰白板、不碰模型。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  ambiguousTargetHint,
  commandById,
  findApprovalId,
  gateHint,
  helpText,
  parseCommand,
  resolveTarget,
  unknownCommandHint,
} from '../src/core/command.js'
import {
  PUZZLE_KEY_MAX,
  TAB_NAME_MAX,
  fileSafeKey,
  isNumericKey,
  keyTitle,
  normalizePuzzleKey,
  tabLabelOf,
  uniquePuzzleKey,
} from '../src/core/puzzle-key.js'
import { parseSheetLink, renderConfigReceipt, renderConfigView } from '../src/core/tenant-config.js'

test('parseCommand：斜杠 + 中文动词，全角斜杠也收', () => {
  assert.deepEqual(parseCommand('/状态'), { id: 'status', name: '状态', argText: '', raw: '/状态' })
  assert.equal(parseCommand('／配置 https://docs.qq.com/sheet/ABC').id, 'config')
  assert.equal(parseCommand('/配置 https://docs.qq.com/sheet/ABC').argText, 'https://docs.qq.com/sheet/ABC')
  assert.equal(parseCommand('/推理 #彩色楼梯 重点看第三行').argText, '#彩色楼梯 重点看第三行')
})

test('parseCommand：不是以斜杠开头就不是指令', () => {
  assert.equal(parseCommand('状态'), null)
  assert.equal(parseCommand('这个 /配置 有问题'), null)
  assert.equal(parseCommand(''), null)
  assert.equal(parseCommand(null), null)
})

test('parseCommand：不认识的指令要能报出名字', () => {
  assert.deepEqual(parseCommand('/改名 #A #B'), { id: 'unknown', name: '改名', argText: '#A #B', raw: '/改名 #A #B' })
  assert.equal(parseCommand('/').id, 'unknown')
  assert.match(unknownCommandHint('改名'), /不认识的指令/)
})

test('commandById：id 与中文名都能查', () => {
  assert.equal(commandById('config').name, '配置')
  assert.equal(commandById('推理').id, 'reason')
  assert.equal(commandById('不存在'), null)
})

test('resolveTarget：最长匹配已知题名，# 可省', () => {
  const keys = ['#彩色楼梯', '#彩', '#3']
  assert.deepEqual(resolveTarget('#彩色楼梯 重点看第三行', keys), {
    target: '#彩色楼梯',
    rest: '重点看第三行',
    matched: '#彩色楼梯',
  })
  assert.equal(resolveTarget('彩色楼梯', keys).target, '#彩色楼梯')
  assert.equal(resolveTarget('#3', keys).target, '#3')
  assert.equal(resolveTarget('彩', keys).target, '#彩')
})

test('resolveTarget：带空格的题名整段吃掉，剩余文字当补充说明', () => {
  const keys = ['#The 7th Guest']
  const parsed = resolveTarget('#The 7th Guest 先看门', keys)
  assert.equal(parsed.target, '#The 7th Guest')
  assert.equal(parsed.rest, '先看门')
})

test('resolveTarget：没有命中就交回原文，不猜', () => {
  const parsed = resolveTarget('#不存在的题', ['#彩色楼梯'])
  assert.equal(parsed.target, null)
  assert.equal(parsed.rest, '#不存在的题')
})

test('resolveTarget：空参数不报错', () => {
  assert.deepEqual(resolveTarget('', ['#A']), { target: null, rest: '', matched: '' })
})

test('findApprovalId：只有独立的 ap-N 才算', () => {
  assert.equal(findApprovalId('ap-12'), 'ap-12')
  assert.equal(findApprovalId('#彩色楼梯 ap-3'), 'ap-3')
  assert.equal(findApprovalId('ap-12 的答案'), 'ap-12')
  assert.equal(findApprovalId('不是 ap- 的'), null)
})

test('normalizePuzzleKey：题名当主键，只做最小归一', () => {
  assert.equal(normalizePuzzleKey('彩色楼梯'), '#彩色楼梯')
  assert.equal(normalizePuzzleKey('＃彩色楼梯'), '#彩色楼梯')
  assert.equal(normalizePuzzleKey('  #彩色   楼梯  '), '#彩色 楼梯')
  assert.equal(normalizePuzzleKey('#3'), '#3')
  assert.equal(normalizePuzzleKey('#03'), '#03', '题名是字符串，不做数值归一')
  assert.throws(() => normalizePuzzleKey('   '), /不能为空/)
  assert.throws(() => normalizePuzzleKey(`#${'长'.repeat(PUZZLE_KEY_MAX + 1)}`), /太长/)
})

test('数字题号只用于判断"有没有题号"，不再推导分区', () => {
  assert.equal(isNumericKey('#3'), true)
  assert.equal(isNumericKey('#2-3'), true)
  assert.equal(isNumericKey('#M1'), true)
  assert.equal(isNumericKey('#彩色楼梯'), false)
  assert.equal(keyTitle('#彩色楼梯'), '彩色楼梯')
})

test('tabLabelOf：短名原样，长名截断且不撞', () => {
  assert.equal(tabLabelOf('#彩色楼梯'), '#彩色楼梯')
  const long = `#${'很长很长的题目名字'.repeat(6)}`
  const label = tabLabelOf(long)
  assert.ok([...label].length <= TAB_NAME_MAX, `页签名超长：${label}`)
  assert.match(label, /~[0-9a-f]{4}$/)
  const other = tabLabelOf(`#${'很长很长的题目名字'.repeat(6)}二`)
  assert.notEqual(label, other, '两道超长题不能撞成同一张页签')
  assert.equal(tabLabelOf(long), label, '同一个主键的页签名必须稳定')
})

test('uniquePuzzleKey：重名依次加 -2 / -3', () => {
  assert.equal(uniquePuzzleKey('#同名', []), '#同名')
  assert.equal(uniquePuzzleKey('#同名', ['#同名']), '#同名-2')
  assert.equal(uniquePuzzleKey('#同名', ['#同名', '#同名-2']), '#同名-3')
})

test('fileSafeKey：本地文件名不吃路径分隔符', () => {
  assert.equal(fileSafeKey('#a/b\\c'), 'a_b_c')
})

test('parseSheetLink：只认腾讯在线表格', () => {
  assert.deepEqual(parseSheetLink('https://docs.qq.com/sheet/DQabc123?tab=BB08J2'), {
    fileId: 'DQabc123',
    url: 'https://docs.qq.com/sheet/DQabc123',
  })
  assert.equal(parseSheetLink('  https://docs.qq.com/sheet/DQabc123  ').fileId, 'DQabc123')
  assert.equal(parseSheetLink('EgaTxGAoQWWQ').fileId, 'EgaTxGAoQWWQ')
  assert.throws(() => parseSheetLink('https://docs.qq.com/doc/DQabc123'), /不是在线表格/)
  assert.throws(() => parseSheetLink('https://example.com/sheet/DQabc123'), /只支持腾讯文档/)
  assert.throws(() => parseSheetLink('瞎写的'), /看不懂/)
  assert.throws(() => parseSheetLink(''), /要给出/)
})

test('配置回执：换表必须回显旧→新并留痕', () => {
  const changed = renderConfigReceipt({
    before: { url: 'https://docs.qq.com/sheet/OLD', fileId: 'OLD' },
    after: { url: 'https://docs.qq.com/sheet/NEW', fileId: 'NEW' },
    configuredBy: '张三',
    at: '2026-12-01T23:00:00.000Z',
  })
  assert.match(changed, /OLD → https:\/\/docs\.qq\.com\/sheet\/NEW/)
  assert.match(changed, /改的人：张三/)
  const first = renderConfigReceipt({ before: null, after: { url: 'https://docs.qq.com/sheet/X', fileId: 'X' } })
  assert.match(first, /已配置/)
})

test('配置查看：没配与已配两种语气', () => {
  assert.match(renderConfigView({}), /还没配置/)
  const view = renderConfigView({
    sheetUrl: 'https://docs.qq.com/sheet/X',
    configuredBy: '张三',
    configuredAt: '2026-12-01T23:00:00.000Z',
    history: [{ at: '2026-12-01T23:00:00.000Z', by: '张三', fromUrl: 'A', toUrl: 'B' }],
  })
  assert.match(view, /本群表格/)
  assert.match(view, /最近改动/)
})

test('帮助文本：列全指令并区分配没配', () => {
  const unconfigured = helpText({ configured: false })
  for (const usage of ['/配置', '/状态', '/待审', '/新题', '/推理', '/帮助', '/过', '/驳回']) {
    assert.ok(unconfigured.includes(usage), `帮助里缺 ${usage}`)
  }
  assert.match(unconfigured, /还没配置表格/)
  assert.match(helpText({ configured: true, sheetUrl: 'X', puzzleCount: 2 }), /已建题 2 道/)
  assert.match(gateHint(), /\/配置/)
  assert.match(ambiguousTargetHint(['#A', '#B']), /#A、#B/)
})
