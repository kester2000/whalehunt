# 换一台机器部署鲸寻

> 目标：在一台全新机器上，从 `git clone` 走到「群里能收到消息、能派单、能回填」。
> 每一步都有**验收命令**，别凭感觉判断"应该好了"。

## 0. 先决条件

| 项 | 要求 | 验收 |
|---|---|---|
| Node | ≥ 22（要 zstd 解压与 `node:test`） | `node -v` |
| DSH | 已安装并能启动一次（会生成 profile） | 打开 GUI 看到会话界面 |
| Git | 带凭据（HTTPS + Credential Manager 即可） | `git ls-remote <repo>` |
| 网络 | 能访问智谱 `open.bigmodel.cn` | 跑一次 `node scripts/p0/run.mjs` 看路由项 |

## 1. 克隆并装好钩子

```bash
git clone <repo> && cd whalehunt
git config core.hooksPath .githooks      # 保密闸门，必须做
node --test                              # 全绿再往下（当前 95 项）
```

## 2. 装进 DSH（bundle）

用 DSH 的 plugin_manager 执行 `install_bundle`，target 指向本仓库目录。
装完 profile 的 `package.json` 里会出现：

```json
"dependencies": { "@whalehunt/whalehunt": "link:D:/code/whalehunt" }
```

> **路径因机器而异**：`link:` 后面的绝对路径要指向你这台机器的克隆位置。
> 装完**必须完整退出 DSH 再启动**（见第 5 步的"重启不等于重启"）。

验收：重启后新开会话，选「鲸寻」preset，工具面应有 **19 个** `whalehunt_*` 工具。

## 3. 合并 profile 补丁

把 [`deploy/profile.patch.example.yml`](../deploy/profile.patch.example.yml) 里的五段合并进
`%USERPROFILE%\.dsh\profiles\<profile>\cordis.patch.yml`（**合并条目，不是整文件替换**）：

1. `llm-pi-ai` 的 provider —— **只能用内置 provider**（自定义 id 没有适配器）；手写模型必须带 `contextWindow`；
2. `agent-default-model` —— 主循环用的快模型；
3. `whalehunt-host` —— 派单路由必须指向 1 里**真的注册成功**且 `input` 含 `image` 的模型；
4. `subagent-model-selection-settings` —— 选择器里别留选不中的死项；
5. `permission` —— 本机开发用 `danger-full-access`，真比赛建议回 `workspace-write` + `ask`。

## 4. 凭据

API key 型 provider 把 key 写进 `%USERPROFILE%\.dsh\.credentials.yaml` 的 `refs`：

```yaml
refs:
  ZAI_CODING_CN_API_KEY: <你的 key>
```

订阅型 provider（`openai-codex`）不用 env key：在 DSH 的 Settings → Models 里登录一次，
凭据落在 `records["llm-pi-ai/openai-codex"]`。

> 这个文件**永远不进 git**（`.gitignore` + pre-commit 钩子 + CI 都在拦）。

验收：`node scripts/p0/run.mjs` 里「推理子会话路由」应当是 ✅，且 `doctor.json` 里
`routes["glm/glm-5.4"].ok = true`。

## 5. 重启（这一步最容易假成功）

**完整退出** DSH（不是关窗口），确认进程没了，再启动。然后：

```bash
git config core.hooksPath .githooks
node scripts/doctor-env.mjs        # 环境自检，阻塞项要全绿
node scripts/p0/run.mjs            # 期望：4 通过 / 2 阻塞 / 2 待验
```

> 判断"到底是不是新进程"：`Get-NetTCPConnection -LocalPort <GUI端口>` 看持有者 PID 的启动时间。
> 旧进程占着端口时，新实例会自己退出，你的"重启"其实是空操作。

## 6. 可选：QQ 通道

1. 在机器人后台拿 `appId` / `appSecret`，并打开「接收所有消息」；
2. 填进 `cordis.patch.yml` 的 `whalehunt-qq.config`；
3. 先验凭据：`$env:QQ_APP_ID=...; $env:QQ_APP_SECRET=...; node scripts/p0/qq-token.mjs`（只打印 token 位数）；
4. 凭据通过后再实现/启用 WebSocket 握手（当前是骨架，见 `src/qq/index.js`）。

## 7. 可选：浏览器取题（CDP）

任何 Chromium 都行（**Edge 已实测**，不用装 Chrome）。**默认不用手工起**：仓库 `cordis.patch.yml` 里
`whalehunt-browser.launch.enabled: true`，`whalehunt_browse` 发现 9222 不通会自己拉起本地 Edge
（找不到 Edge 再找 Chrome），用的是与脚本共用的专用 profile，登录态不用重做。手工控制仍用脚本：

```powershell
node scripts/edge-cdp.mjs                       # 先起调试实例（想先登录、或自动拉起失败时用）
node scripts/edge-cdp.mjs --url <题目地址>       # 顺手打开题目
node scripts/edge-cdp.mjs --clone               # 首次创建 profile 时搬主 Edge 的登录态
node scripts/edge-cdp.mjs --stop                # 关掉这个调试实例（不碰你自己开的 Edge）
```

为什么是专用 profile：Edge/Chrome 从 136 起对**默认 profile** 一律忽略 `--remote-debugging-port`，
而已经开着的浏览器会把新命令并给旧进程。所以固定用 `%LOCALAPPDATA%\whalehunt\edge-profile`，
第一次进去登录一次题目站，之后一直记得。要换浏览器或换目录，改 `whalehunt-browser.launch` 的
`executable` / `profileDir`（留空是自动探测与默认目录）。

验收：直接调一次 `whalehunt_browse`（`probe`）——应该自己把 Edge 拉起来，并回「已自动拉起本地浏览器」；
之后 `node scripts/doctor-env.mjs` 里「浏览器调试端口 9222」转绿。

## 8. 可选：腾讯文档白板

官方连接器（`@deepseek-ai/dsh-tencent-docs`）要 DSH **0.2.3** 的 `mcpManager` OAuth；0.2.2 的
管理器没有 OAuth 流程，装了也授权不了。所以走自建链路：

1. `node scripts/tencent-oauth.mjs` —— 脚本会打印一个授权 URL，在**本机浏览器**打开并点「授权」；
   token 落到 `%USERPROFILE%\.dsh\whalehunt\tencent-oauth.json`（一年有效，别提交）；
2. 建一份文件并把它 `fileId` 填进 profile（**两种格式二选一**）：
   - `board: tencent-sheet`（**推荐，在线表格**）：一个页签一道题，A=节、B=内容、C=最后写入；
     另有 `题目总表` / `答案册` / `随笔` 三个页签；
   - `board: tencent-docs`（智能文档）：一题一页，页内按节分块；
3. **完整重启 DSH**（`board` 在 Host 启动时读取）。

验收：新建一道题 → 表格里出现 `#T1` 页签（或文档里出现 `#T1` 页）→ 写一节 → 内容出现在对应行；
`node --test` 里白板契约（三个后端）全过。

> 表格格式的坑：`sheet.delete_sheet` 不允许删最后一个页签（错误 12009）；页签在但骨架缺时，
> `ensurePuzzlePage` 会重建骨架，不会把坏页当真。

当前默认仍是本地文件后端 `%USERPROFILE%\.dsh\whalehunt\board\`（离线调试用）。

## 9. 数据目录

```
%USERPROFILE%\.dsh\whalehunt\
  state.json      绑定/待审/去重/预算/答案册/随笔/草稿（单文档 + 原子替换）
  board/pT1.md    每题一页
  board/ledger.md 答案册整页
  board/ideas.md  随笔页
  channel.log     没有 QQ 通道时的出站记录（能看到它本来想发什么）
  doctor.json     启动自检（路由、凭据、preset）
```

## 10. 验收清单（部署完成）

- [ ] `node --test` 全绿
- [ ] `node scripts/p0/run.mjs` 0 失败
- [ ] `node scripts/doctor-env.mjs` 阻塞项全绿
- [ ] 新会话工具面 19 个 `whalehunt_*`
- [ ] `whalehunt_status` 能读出数据目录
- [ ] 派一单 → 草稿区出现 `#N#v1` → 子会话日志有 `request/header`（`node scripts/inspect-session.mjs <id>`）
- [ ] 有图时：`whalehunt_attach_image` → 派单 → 日志里 `图像块 ≥ 1`
- [ ] 有图时：`whalehunt_board_images` → 打开题页，题面后面「题面图」块里是**真图**（不是只有 `附件:名` / URL）
- [ ] 题面是**一行一段**（A 列 1..10），不是十段挤在一个单元格里
- [ ] 大图没有被压成缩略图：题页里 900+px 的题图显示宽度应在 ~945px（不是 61px）

踩过的坑都在 [troubleshooting.md](troubleshooting.md)，部署前先扫一眼能省两小时。
