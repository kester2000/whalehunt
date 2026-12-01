import assert from 'node:assert/strict'
import test from 'node:test'

import { mdxToMarkdown, pageNameOf, TencentDocsBoard, titleOf } from '../src/board/tencent-docs.js'

/** 实测样本：腾讯文档 `smartcanvas.read` 返回的 MDX（2026-12-01 真实调用）。 */
const SAMPLE = String.raw`---
title: 鲸寻测试页
---

<Heading level="1" id="nWdEXBwr0QIdOULFOgnCfh">
  表格测试
</Heading>

<BlockQuote id="sP7MLFwFLu6cqH8vJlmM2e">
  这是一段引用。
</BlockQuote>

<Table readonly id="vcCV6fBS8EuSByKpSVlatO">
  <TableRow id="diZw7jyPNGxWf4VWpijpbm">
    <TableCell id="PirJeKVzxrpnkXtvSJ5Zq2">
      <Paragraph id="brThAs2Me0lxCtJ4BKD25Z">
        题号
      </Paragraph>
    </TableCell>

    <TableCell id="en3d8lB6PoFvzM030oOHw4">
      <Paragraph id="IllgXQ6DKvXZdy56PZw9Io">
        答案
      </Paragraph>
    </TableCell>
  </TableRow>

  <TableRow id="t2tas2ji6903ceLZpq2Eip">
    <TableCell id="W4ryzkVRmptsqlno71ts5n">
      <Paragraph id="2HBnW4QkBUAJknabPyNnhB">
        \#T0
      </Paragraph>
    </TableCell>

    <TableCell id="qpUpBkyADl2ZZZSfv7UUZb">
      <Paragraph id="U2mXwYtr5ijuQvsQQEi8if">
        no time
      </Paragraph>
    </TableCell>
  </TableRow>
</Table>

<Divider id="pPat6BR0Y7ouWl4ncVaX68" />

<Paragraph id="KQrLAe0DGZbqNzZDrJTPQp">
  普通段落，带 **加粗** 与 \`代码\`。
</Paragraph>

<BulletedList id="list1">
  v1：测试写入
  v2：第二行
</BulletedList>
`

test('MDX → Markdown：标题、引用、表格、分隔线、段落、列表都折回模板子集', () => {
  const markdown = mdxToMarkdown(SAMPLE)
  assert.match(markdown, /^# 表格测试$/m, 'Heading level=1 要变成 #')
  assert.match(markdown, /^> 这是一段引用。$/m)
  assert.match(markdown, /^\| 题号 \| 答案 \|$/m)
  assert.match(markdown, /^\|---\|---\|$/m, '表格要补分隔行')
  assert.match(markdown, /^\| #T0 \| no time \|$/m, 'JSX 转义的 # 要还原')
  assert.match(markdown, /^---$/m, 'Divider 要变分隔线')
  assert.match(markdown, /\*\*加粗\*\*/)
  assert.match(markdown, /`代码`/)
  assert.match(markdown, /^- v1：测试写入$/m)
  assert.match(markdown, /^- v2：第二行$/m)
  assert.doesNotMatch(markdown, /^---\ntitle:/m, 'frontmatter 要去掉')
})

test('列表与裸文本里的 JSX 转义也要还原（否则写回再读会攒反斜杠）', () => {
  const markdown = mdxToMarkdown([
    '<BulletedList id="l">',
    '  \\[通用]\\[鲸寻] 想法',
    '</BulletedList>',
    '\\[散落] 的文本',
  ].join('\n'))
  assert.match(markdown, /^- \[通用\]\[鲸寻\] 想法$/m)
  assert.match(markdown, /\[散落\] 的文本/)
  assert.doesNotMatch(markdown, /\\\[/)
})

test('分页读取：每一块重复的 frontmatter 都要剥掉，不能变成正文', async () => {
  const chunk1 = '---\ntitle: \'#T0\'\n---\n\n<Heading level="2" id="h1">题面</Heading>\n\n<Paragraph id="p1">第一块</Paragraph>'
  const chunk2 = '---\ntitle: \'#T0\'\n---\n\n<Heading level="2" id="h2">死路</Heading>\n\n<Paragraph id="p2">第二块</Paragraph>'
  let calls = 0
  const board = new TencentDocsBoard({
    fileId: 'file-1',
    mcp: {
      async callTool(name) {
        if (name !== 'smartcanvas.read') throw new Error(`unexpected ${name}`)
        calls += 1
        return calls === 1
          ? { error: '', content: chunk1, next_token: 'cursor-2' }
          : { error: '', content: chunk2, next_token: '' }
      },
    },
  })
  board.pages.set('pT0', 'page-1')
  const page = await board.read('pT0')
  assert.equal(calls, 2, '必须跟着 next_token 读完')
  assert.match(page, /第一块/)
  assert.match(page, /第二块/)
  assert.doesNotMatch(page, /title:/, '分页重复的 frontmatter 不能变成正文')
  assert.match(page, /^## 题面$/m)
  assert.match(page, /^## 死路$/m)
})

test('表格：多个表格、单元格里的竖线都能往返', () => {
  const markdown = mdxToMarkdown([
    '<Table id="t1">',
    '  <TableRow id="r1">',
    '    <TableCell id="c1"><Paragraph id="p1">假设</Paragraph></TableCell>',
    '    <TableCell id="c2"><Paragraph id="p2">a \\| b</Paragraph></TableCell>',
    '  </TableRow>',
    '</Table>',
    '',
    '<Table id="t2">',
    '  <TableRow id="r2">',
    '    <TableCell id="c3"><Paragraph id="p3">答案</Paragraph></TableCell>',
    '  </TableRow>',
    '</Table>',
  ].join('\n'))
  assert.match(markdown, /^\| 假设 \| a \\\| b \|$/m, '单元格里的竖线要转义')
  assert.equal(markdown.match(/^\| 答案 \|$/m) !== null, true, '第二个表格要独立成表')
})

test('MDX → Markdown：不认识的块退化成文本，不整页报错', () => {  const markdown = mdxToMarkdown([
    '<Heading level="2" id="h">假设与验证</Heading>',
    '<MindMap id="m">中心主题</MindMap>',
    '<Paragraph id="p">  尾巴 </Paragraph>',
  ].join('\n'))
  assert.match(markdown, /^## 假设与验证$/m)
  assert.match(markdown, /中心主题/, '未知块的内容不能丢')
  assert.match(markdown, /尾巴/)
})

test('页名与页面标题的映射固定，人改标题不该影响主键', () => {
  assert.equal(pageNameOf('#T0'), 'pT0')
  assert.equal(pageNameOf('#2-3'), 'p2-3')
  assert.equal(titleOf('pT0'), '#T0')
  assert.equal(titleOf('ledger'), '答案册')
  assert.equal(titleOf('ideas'), '随笔')
})
