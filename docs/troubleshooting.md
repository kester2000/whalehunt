# 踩坑与排查

> 只记**真踩过**的坑。每条写清：现象 → 根因 → 处理 → 怎么确认已经好。
> 新坑先进这里，再考虑要不要写成脚本或测试。

## 1. 工具装了却调不动：`cannot get property "xxx" without inject`

**现象**：`whalehunt_attach_image` 出现在工具面里，一调就报 `cannot get property "attachments" without inject`。

**根因**：Cordis 里读未声明 `inject` 的服务会**抛错**（不是返回 undefined）。`ensure import` 写对了不代表能取到服务。

**处理**：在插件入口加 `export const inject = [... , 'attachments']`。

**确认**：重启后调一次登记图片，能返回 `附件:名称` 就对了。已用 `test/tools-surface.test.js` 钉住。

## 2. 「重启了但代码没生效」

**现象**：改了 `inject` / 插件入口，重启后行为没变。

**根因**：两个坑叠在一起——① 插件在进程启动时加载，模块级声明不会热更新；② DSH 是单实例，
旧进程没退干净时新实例抢不到锁会**自己退出**，你以为重启了，其实还在旧进程上。

**处理**：完整退出所有 `DeepSeek Harness` 进程再启动。

**确认**：`Get-NetTCPConnection -LocalPort <GUI端口>` 看持有者 PID 的启动时间是不是刚才。

## 3. `contextWindow` 默认是 1,000,000

**现象**：长材料派单被服务端硬拒。

**根因**：`llm-pi-ai` 不写 `contextWindow` 时用默认值，GLM-5.4 的真实上限远小于它。

**处理**：profile 的 `llm-pi-ai.models[glm-5.4]` 下加 `contextWindow: 131072`。

**确认**：`node scripts/inspect-session.mjs <子会话id>` 输出 `上下文窗 131072`。

## 4. 会话日志只解出 1 个事件

**现象**：94KB 的 `session.v4.jsonl.zstd` 解出来只有一个 session 头。

**根因**：日志是**多帧 zstd**（每次追加一帧），`zstdDecompressSync` 只解第一帧。

**处理**：按帧魔数切分后逐帧解 —— 已实现进 `scripts/inspect-session.mjs`。

## 5. 空节看起来"有内容"

**现象**：解析材料时，从没人填写过的节也被当成有正文。

**根因**：建页面时写了占位提示（`（解题路径复盘…）`），它不是内容但也不是空。

**处理**：`emptySectionHint()` 导出来做判断；`setSection` 追加时若该节只有占位提示，直接替换掉。

## 6. 手工改 `state.json` 不生效 / 丢更新

**现象**：外部脚本写了 `state.json`，运行中的鲸寻看不到；更早还出现过「题页有 v2、状态里没有」。

**根因**：状态在内存里，事务直接用内存副本覆盖磁盘。

**处理**：`StateStore.transaction` 开头比对磁盘指纹，变了就先重新载入再读—改—写。

**注意**：`snapshot()`（看板、`whalehunt_status`）仍然只看内存，**外部写入要等下一次事务才可见**。

## 7. Windows 沙箱授权失败：`grantWrite(...) failed`

**现象**：`pwsh` 一执行就报 `windows-acl workspace grant failed: Win32Error 5`。

**根因**：工作目录缺少 `WRITE_OWNER`/`WRITE_DAC`，DSH 无法为它建立写授权。

**处理**：用 `diagnose-windows-sandbox-acl` 技能的一键脚本修（会备份并打印回滚命令）；
或者把会话切成「完全权限」临时继续。

**确认**：修完 `writeOwner` 应为 true，再跑一次原本失败的命令。

## 8. 执行策略禁止运行脚本

**现象**：`& 'xxx.ps1'` 报「因为在此系统上禁止运行脚本」。

**处理**：`powershell.exe -ExecutionPolicy Bypass -File '<脚本>' ...`（不是 `pwsh`，这台机器上是 Windows PowerShell 5.1）。

## 9. 写文件偶发 `ReplaceFileW EIO (Win32 1175)`

**现象**：编辑器/工具原子替换写文件失败。

**根因**：杀毒或索引服务短暂占用目标文件。

**处理**：原样重试一次基本就过；连续失败再换写入方式（先写临时文件再 rename）。

## 10. 审批"发不出去"

**现象**：以为审批发群里了，群里没动静。

**根因**：QQ 通道没凭据时 `channel.send` 只写 `channel.log`，不会连 QQ。

**确认**：看 `%USERPROFILE%\.dsh\whalehunt\channel.log` 最后几行——有内容说明"它想发"，但没人收到。

## 11. 技巧审匹配不到

**现象**：群里回「过」，技巧草稿没落盘。

**根因**：收尾时只发了句「等审」，没建 `ApprovalRecord`，群里那句话没有可匹配的目标。

**处理**：已改成收尾即生成 `ap-N`（`kind: 'skill'`）并进统一审批队列；多条待审时会要求带题号重发。

## 12. QQ 被动回复有硬上限

60 分钟内最多 5 条被动回复，超出只能转主动消息（群内 20 qpm）。
节流器在 `src/qq/index.js`，改平台口径时先看那组常量。

## 13. 派单报 `Cannot read properties of undefined (reading 'maxDepth')`

**现象**：`whalehunt_dispatch` 一调就失败，错误只有一句 `Cannot read properties of undefined (reading 'maxDepth')`，看不出是哪个参数。

**根因**：DSH 0.2.1-rc.3（`@deepseek-ai/dsh-subagent@0.2.1-rc.3`）把 `subagents.startActivation(spec)` 的规格改了：

```js
// 旧：prompt / parent / agentOptions / outputSchema / name 平铺在 spec 上
// 新：全部收进 spec.request，服务第一句读的是 spec.request.maxDepth
startActivation({ provider, label, request: { prompt, parent, agentOptions, outputSchema, maxDepth? }, signal, delivery })
```

旧写法下 `spec.request` 是 undefined，于是报在 `maxDepth` 上——错误信息完全不提 `request`。

**处理**：`src/host/reasoner.js` 改成 request 包装，`test/reasoner.test.js` 钉住「顶层不许再有 prompt/parent/name」。同时删掉 `childName()`/撞名重试：新规格没有 `name`，子会话在树里显示的是 `label`。

**⚠️ 0.2.2-rc.5 又改回去了**（2026-12-01 实测）：升级到 0.2.2 后，同一个派单报
`Cannot read properties of undefined (reading 'id')`——因为新实现读 `spec.parent.id`（平铺在顶层），
只给 `request` 包装时 `spec.parent` 是 undefined。**两个小版本各要一种形状**，所以现在
`startActivation` 同时收到两份：顶层 `parent/prompt/agentOptions/outputSchema` + `request: {同}`。
多给的字段两边都会忽略；`test/reasoner.test.js` 同时钉两种形状。

**确认**：重启后派一单，`node scripts/inspect-session.mjs <子会话id>` 能看到 `request/header` 的 provider/model。

## 14. 删了 `doctor.json` 会让自检红一片

**现象**：`node scripts/doctor-env.mjs` 报「派单路由已注册 ❌ 还没有 doctor.json」，连带「模型在目录里」「收图」两行一起红。

**根因**：这份报告只在 **DSH 启动时**由 `whalehunt-doctor` 行写一次（先落盘再探测）。跑一个和主进程共用数据目录的验证进程、或在启动后删掉它，自检就读不到证据。

**处理**：别手工删；下次完整启动会自动重写。临时判断路由是否活着，看真实派单的子会话日志（`node scripts/inspect-session.mjs`）比看报告更硬。

**确认**：重启后 `%USERPROFILE%\.dsh\whalehunt\doctor.json` 存在，`at` 是本次启动时间。

## 15. 腾讯文档连接器装不上 / 授权不了

**现象**：插件页没有腾讯文档，或装了却一直连不上；`p0` 报「连接器没装」。

**根因（2026-12-01 实测）**：官方连接器 `@deepseek-ai/dsh-tencent-docs` 依赖 DSH 的 `mcpManager` OAuth 能力。

- npm 上只有 `0.2.3-alpha.x`，peer 要 `cordis ~4.1`（alpha.3 要 `~4.2`）；
- DSH 0.2.2 有 `mcp-manager` 但**没有 OAuth 流程**（官方文档里列为延期工作）；
- 桌面更新源最高只到 0.2.2-rc.5，没有 0.2.3 桌面构建。

**处理**：不用连接器，走自建 MCP 客户端：

1. `node scripts/tencent-oauth.mjs` —— 动态注册 + PKCE 授权，浏览器点一次「授权」，token 落到 `%USERPROFILE%\.dsh\whalehunt\tencent-oauth.json`；
2. profile 里 `whalehunt-host.config` 配 `board: tencent-docs` + `boardOptions.fileId`；
3. 白板每页对应智能文档的一个页面（`#T1` / `答案册` / `随笔`）。

**确认**：重启后再建档，腾讯文档「鲸寻白板」里出现 `#T1` 页；写一节后 `get_content`/页面里能看到原文。

**注意**：token 是本人账号的一年期授权，别提交、别外发；换账号重跑一次脚本即可（会复用已注册的 client）。

## 16. 腾讯文档分页读取会重复 frontmatter，写回去会多出 `## title: '#T1'`

**现象**：白板页面上莫名多出一个节 `## title: '#T0'`，位置在 `草稿区` 和 `结论候选` 之间；再写几次也不会消失。

**根因**：`smartcanvas.read` 是分页的（`size` 最多 20 个块），**每一块的开头都会重复一遍页面 frontmatter**：

```
--- 
title: '#T0'
---
```

原来只在整串开头剥一次 frontmatter，第二块的前缀就被当成正文。`title: '#T0'` 下一行又正好是 `---`，
Markdown 把它当 setext 标题，于是成了 `## title: '#T0'`，再经"读—改—写"固化成页面内容。

**处理**：`readPageMdx` 对**每一块**都调 `stripFrontmatter`；`mdxToMarkdown` 也走同一个函数。
`test/tencent-board.test.js` 用两段都带 frontmatter 的假数据钉住。

**确认**：页面 `## ` 标题数等于模板节数（puzzle 8 个、meta 8 个），且没有 `title:` 开头的节。

**修复已存在的脏页**：从本地 `board/pT0.md` 这类干净底稿重建，再用 `board.write` 覆写一次即可。

## 17. 子会话答对了，白板却记「白跑」——它把结论发去了 send_message

**现象**：`whalehunt_dispatch` 返回「已派单」，但草稿只有一句「子会话没有返回文本，也没有结构化结果」；
翻子会话日志，它其实答对了，还调了 `send_message` 把 JSON 发给父会话。

**根因**：父会话只读 `started.result.structured`（`structured_output` 工具的产出）。子会话继承了父 preset
（有 `send_message`、subagent 等工具）和「群聊队友」人格，于是选了"向父会话汇报"这个渠道。
`REPLY_CONTRACT` 原先只说"返回一个 JSON"，没说**从哪个渠道交**。

**处理**：

1. `src/core/brief.js` 的 `REPLY_CONTRACT` 增加硬要求：用 `structured_output` 提交，不许 `send_message`/普通文本，
   走其它渠道等于没提交。**改完要重启才生效**；
2. 运行期应急：在派单材料（如 `文档:题号/题面`）里把同一句要求写进去，下一单就能过；
3. 诊断：`node scripts/inspect-session.mjs <子会话id>` 看有没有 `tool/call structured_output`。

**确认**：草稿里能看到渲染后的「结论候选 / 它说它看到了什么 / 假设…」，而不是「白跑」占位。

## 18. 群里 @ 了机器人，它一声不吭——事件名是 GROUP_MESSAGE_CREATE

**现象**：网关 `READY`、凭据也换到了 token，但群里 @ 机器人后它不回；抓包能看到事件已经推到客户端了。

**根因**：机器人开了「接收所有消息」时，群消息走 **`GROUP_MESSAGE_CREATE`**，不是文档里写的
`GROUP_AT_MESSAGE_CREATE`。原解析器只认后者，事件被整条丢掉。

两种事件的差别：
- `GROUP_AT_MESSAGE_CREATE`：只推 @ 消息，正文已去掉 @ 前缀；
- `GROUP_MESSAGE_CREATE`：推**所有**群消息，`d.mentions[].is_you === true` 表示 @ 了机器人，
  正文还带 `<@openid>` 标记（实测 2026-12-01）。

**处理**：`src/qq/protocol.js` 两种都接；`GROUP_MESSAGE_CREATE` 只在 `is_you` 时处理（否则群里每句话都接话），
正文用 `stripMentions()` 去掉 `<@…>`。`test/qq.test.js` 钉住「@ 消息 → 解析」「非 @ 消息 → null」「@ 标记被剥掉」。

**确认**：重启后群里 @ 一次，机器人回一条；`scripts/p0/qq-token.mjs` 与 `qq-handshake.mjs` 仍应通过。

**调试手段**：起一个独立监听进程（`QQClient` + `onDispatch` 打日志），不依赖 DSH 重启就能确认事件到底有没有到。
