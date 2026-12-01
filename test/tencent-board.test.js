import assert from 'node:assert/strict'
import test from 'node:test'

import { mdxToMarkdown, pageNameOf, titleOf } from '../src/board/tencent-docs.js'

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

test('MDX → Markdown：不认识的块退化成文本，不整页报错', () => {
  const markdown = mdxToMarkdown([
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
