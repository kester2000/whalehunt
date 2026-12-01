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

## 19. 主循环"起来了"但本地 GUI 里看不到 QQ 会话

**现象**：群里 @ 鲸寻，机器人回「主循环没起来（qq-runtime.json 里有 agentError）」；
`%USERPROFILE%\.dsh\whalehunt\qq-runtime.json` 里 `agentReady: false`，
`agentError: "没有 sessionController 服务：QQ 只做通道，不唤醒主循环"`；
本地 GUI 侧栏里也从来不会出现"QQ 唤起的会话"。

**根因（三处，2026-12-02 实测）**：

1. **方法名不对**：`ctx.sessionController` 的公开接口是 `create(request)` + `resolveAgent(sessionId)`，
   没有 `createSession()`（那是内部 `ApiSessionAgentController` 的方法）。
   `typeof controller.createSession !== 'function'` 会让桥每次都在第一句就返回，消息只回一声「主循环没起来」。
2. **会话不属于任何 Workspace**：DSH 侧栏按 Workspace 列会话。`create()` 只建会话，
   DSH 自己的定时任务/聊天导入都会再调 `workspaceRegistry.resolveByPath(cwd)?.attachSession(sessionId)`
   把它挂进侧栏。少了这一步，**主循环跑得再好，本地也看不到这条会话**。
3. **followup 收的不是 `{content, source}`**：`Agent.followup(message)` 要完整 `UserMessage`
   （`id` / `role` / `content` / `source`）。缺 `id` 时收件箱去重会撞在同一个 `undefined` 上。

**处理**：`src/qq/index.js` 的 `setupAgentBridge` 改成
`create() → resolveAgent() → attachSessionToWorkspace() → nameSession('QQ · <群指纹>')`；
`wakeAgent` 用 `buildUserMessage()` 造完整消息。细节见 `docs/status.md` §5.21。

**确认（重启后）**：

1. 群里 @ 一次，`qq-runtime.json` 出现 `agentReady: true`、`agentVisibleInGui: true`、
   `agentSessionId`、`lastWakeAt / lastAgentTurnAt`；
2. 桌面 GUI 的 **whalehunt 工作区**侧栏出现 `QQ · <群指纹8位>` 会话，点进去能实时看到工具调用
   （`follow` + live，不是回放）；`~/.dsh/storages/workspace.json` 里该会话 id 出现在
   `D:\code\whalehunt` 工作区的 `sessionIds` 里；
3. 回合结束群里收到最终文本；若 `agentVisibilityError` 非空，照它说的补 Workspace。

## 20. `whalehunt_browse` 说「连不上 9222」，但本机明明装着 Edge

**现象**：`probe` / `open` 回 `连不上 http://127.0.0.1:9222：fetch failed`（新版还可能带一句
`自动拉起失败：…`）。

**根因**：9222 只有浏览器**带 `--remote-debugging-port`、用专用 profile** 启动时才开；你平时双击打开的
Edge 不是调试实例。旧版插件只接管、不代起，DSH 或机器一重启，端口就没人听了。

**处理**：默认配置已经会自己拉起（仓库 `cordis.patch.yml` 的 `whalehunt-browser.launch`）：

- 看到「已自动拉起本地浏览器」＝ 插件起了 Edge，登录态在 `%LOCALAPPDATA%\whalehunt\edge-profile`；
- 「自动拉起失败：找不到本地浏览器」＝ 装 Edge/Chrome，或在 `launch.executable` 写绝对路径；
- 「在 15000ms 内没通」＝ 端口被占，或同一个 profile 已经有一个窗口开着（专用 profile 只能一个进程）。

**手工兜底**：`node scripts/edge-cdp.mjs`（`--clone` 搬登录态、`--stop` 只关调试实例）。

**确认**：`whalehunt_browse` 的 `probe` 能列出页面；`node scripts/doctor-env.mjs` 的「浏览器调试端口 9222」转绿。

**注意**：拉起是插件代码，**改完要重启 DSH** 才生效；重启前还是只能手工起。

## 21. `open` 成功，但正文是「正在加载题目详情…」

**现象**：`whalehunt_browse action=open` 不报错，返回的 `text` 只有百来字，正文是「正在加载题目详情…」
「题目内容待更新」这类占位；等一会儿再 `read` 同一页，正文变成几百上千字的真题面。

**根因**：题面站是 SPA，`document.readyState === 'complete'` 只说明壳子好了，题目是之后用 XHR 填的。
（实测 heptadec：complete 时 99 字，几百毫秒后 929 字。）

**处理**：`open` 现在等完 `load` 再等"正文长度连续两次采样不变"（默认 400ms × 2，上限 4s；超时照读不报错）。
`src/browser/cdp.js: waitForTextStable`，`test/browser.test.js` 钉住"先占位后真题面"与"一直变也不无限等"。

**确认**：对同一页 `open`，`text` 里不再出现「正在加载」；耗时约 1s（比原来多 0.4~0.8s）。

**注意**：这是启发式。正文里有秒级跳动的计数器时可能等到 4s 上限才返回——只是慢，不会错。

## 22. 人手工删/改了表格页签，机器人报「没有页签 xxx」

**现象**：在腾讯表格里把某个题页签删掉或改名后，读它报
`MCP sheet.get_cell_data 业务错误：没有页签 H7PeFp`；或者明明删了页签，建档时又冒出一个同名的。

**根因**：`tencent-sheet.json` 里缓存了「页签名 → sheetId」。人手工动了页签后缓存过期，
拿死 id 去读就会撞「没有页签」。

**处理**：`TencentSheetBoard.reconcileTabs()`——每个进程第一次动页签前，用
`sheet.get_sheet_info` 的线上列表校正缓存：删掉死条目、补上人手工加的页签、清掉失效的 `pages` 映射。
对账失败不挡读写（按缓存来）。

**确认**：删掉页签后再读，返回 `content: null`（"没这页"），不抛 MCP 错误；`tencent-sheet.json`
里死 id 消失。

**注意**：页签**改名**（人在表格里直接改）目前认不出来——注册表按名字找页。要改名就让机器人做
（老 `#键` 页签第一次被访问时会自动改成题名），或者改完把 `tencent-sheet.json` 里对应项删掉。

**页签被删掉重开（换 sheetId）**：运行中的进程启动时缓存了页签 id，`reconcileTabs` 每个进程只对一次账，
所以**重启 DSH 前会一直撞旧 id**（报「没有页签」）。重启即可；人打开表不受影响。

## 23. 调 `manage.delete_file` / `manage.move_file` 报 `insufficient_scope`

**现象**：MCP 回 `insufficient_scope: tool manage.delete_file requires scope docs:manage,
current authorization only grants [docs:read docs:write]`。

**根因**：`scripts/tencent-oauth.mjs` 申请的 SCOPE 是 `docs:read docs:write`（白板读写够用，故意没给管理权限）。

**处理**：删/移动文件在腾讯文档里手动做；确实要机器人代劳，就把 SCOPE 加上 `docs:manage` 重新授权
（权限变大，自己权衡）。

**注意**：验证时**别用"建个临时表格再删掉"的办法**——删不掉会留垃圾，只能人去回收站清。

## 24. 题页里的图"放了"但人看不见：只有 `附件:名` 和 URL

**现象**：题面抄完了，末尾写着 `附件:ccbc17-welcome-01 …` 和十条图片链接；人打开表格说
「根本无法读其中的图片」。

**根因**：两条叠在一起——
1. `附件:名` 是**派单用的内部引用**（DSH attachment），URL 只是字符串，两者都不会在表格里变成图。
2. 表格的插图接口默认按**单元格**等比缩放（contain）：实测 970×933 的题图落进默认单元格只有
   **61×37**。所以就算把图插进去，不设行高/列宽也等于没放。

**处理**：用 `whalehunt_board_images`（内部走 `TencentSheetBoard.insertPuzzleImages`）：
先把内容列 B 撑到 1000px，再按图片像素高度设行高（`set_dimension_size` 的行高单位是**像素**，
导出时按 0.75 折成 pt），然后一行一张 `sheet.insert_image`；A 列写「图 N」当编号，
同名图去重。列宽的有效像素会因字符折算略小于 1000（实测 ~945），宽图会被压 ~2–3%。

**确认**：`node scripts/...` 或直接读注册表 `tencent-sheet.json` 的 `images` 有名字与行号；
导出 xlsx 后 `xl/drawings/drawingN.xml` 的 `oneCellAnchor` 数量与图片数一致、`xdr:ext` 尺寸
不是 61×37；`xl/drawings/media/` 里有原始分辨率的图。

**注意**：`tencent-docs`（智能文档）后端还没接图片，会明确报错；现在用 `tencent-sheet`。
题图块默认紧跟题面；题面后来增删段落时，代码会用 `sheet.insert_dimension`/`delete_dimension`
搬行（实测图片锚点会跟着下移/上移），并同步 `tencent-sheet-images.json` 里的行号——不要手工改行号。

## 25. 子会话报 `PI_AI_ERROR`：「servers overloaded」还是本机问题？

**现象**：`whalehunt_dispatch` 回「已派单」，但草稿只有一句「（子会话没有返回文本，也没有结构化结果）」；
子会话日志里 `turn/end` 是：

```json
{"kind":"error","error":{"message":"Codex error: Our servers are currently overloaded. Please try again later.","code":"PI_AI_ERROR"}}
```

偶尔文案变成 `WebSocket error`（同一个 code）。

**根因**：`openai-codex` 的 ChatGPT 订阅后端的高峰容量/传输问题。实测 2026-12-02 01:06–01:12
同一窗口 7 次调用 4 成 3 败，失败都发生在**第一次请求**。区分办法：

| 看到什么 | 说明 |
|---|---|
| `PI_AI_ERROR` + overloaded / WebSocket error | 上游，重试即可 |
| `401` / 登录失效 | OAuth grant 过期或被踢，重新灌登录态 |
| `no adapter registered for provider` / 路由不存在 | profile 的 provider 配置问题，不是凭据 |
| `model_not_supported` | 模型名这个订阅用不了，换模型 |

**处理**：

1. **直接重派一单**（实测下一次就成功）。不要改 profile、不要重启、不要换模型。
2. 要确认不是本机坏了：用 `subagent` 工具显式指定 `provider=deepseek-account / model=deepseek-flash`
   跑同一条子会话路径，成功即说明派单机制正常。
3. 看凭据到期：`.credentials.yaml` 的 `records["llm-pi-ai/openai-codex"].payload.expires`（epoch ms）。

**确认**：`node scripts/inspect-session.mjs <子会话id>` 显示 `路由 openai-codex/gpt-6.2-astra`、
`上下文窗 272000`、`turn/end completed`、token 非 0。

**注意**：

- 失败不花 output token，但**占一次派单预算**，且草稿会留一条"白跑"占位；自动重试还没做（见 status §5.26）。
- 不要用「重装插件 / 重新 OAuth」来治 5xx——那会把一个等两分钟就能过去的问题变成一次停机。
