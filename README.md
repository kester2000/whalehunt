# 鲸寻（whale-hunt）

> 一个住在 QQ 群里、以腾讯文档为共享白板、由一个快模型调度、遇到真要动脑时把题连同原图交给一个强推理子会话的 puzzlehunt 队友。

设计书见 [鲸寻-puzzlehunt助手-设计.md](鲸寻-puzzlehunt助手-设计.md)（v1.3.2）。**本仓库是那份设计的实现**，一切能力都是 DeepSeek Harness 插件，没有自己的 main loop、没有自己的 UI。

## 当前状态

| 层 | 状态 |
|---|---|
| 领域核心（契约/规范化/台账/筛选/状态机） | ✅ 已实现，`node --test` 全绿 |
| Host 状态层 + 编排（绑定/待审/去重/预算/审批双写） | ✅ 已实现并装进 profile |
| 白板（本地文件 / 腾讯文档 / 腾讯在线表格 三个后端） | ✅ 同一套契约测试；当前用 **在线表格**：一个页签一道题、**页签直接用题名**（老 `#键` 页签读到即迁名）；顶部只留题名/链接/状态，**题面一行一段（A 列 1..10）**，**题面图紧跟在题面后面**（`whalehunt_board_images`，一行一张，人打开表就能看），工作区排在下面 |
| agent 面工具（19 个） | ✅ 已注册进 `鲸寻` preset（`whalehunt_board_images` 与 `whalehunt_attach_image` 是最晚加的两个，旧会话快照里仍是 14 个） |
| 鲸寻 preset（人格 + 工具面 + fs/bash/subagent/web） | ✅ 已激活 |
| 浏览器取题（CDP 直连已登录的 Chromium） | ✅ 已实测：Edge 158 全链路（probe/open/read/click/screenshot）。**默认端点不通就自己拉起本地 Edge**（专用 profile，登录一次就记住）；手工控制仍用 `node scripts/edge-cdp.mjs`；**不用装 Chrome**（U2） |
| 语料层 | 🟡 契约与注册表就绪，0 个库（U7 未解） |
| QQ 通道 | 🟡 网关客户端/协议/节流器已实现并有测试（无凭据可跑状态机）；真群已验证入站/回执（§5.17） |
| QQ 主循环 | ✅ `create()` + `resolveAgent()` 建/续会话，**挂进 Workspace 后本地 GUI 侧栏可见**（§5.21，待重启后实测） |
| QQ 指令层（§4.5，D27–D31） | ✅ `/配置` `/状态` `/待审` `/新题` `/推理` `/帮助` `/过` `/驳回`；一个群 = 一个独立项目（`groups/<群id指纹>/`），没配表格只说这两句 |
| 推理子会话（本机：`openai-codex` / `gpt-6.2-astra`） | ✅ 路由与多模态已注册（订阅 OAuth）；2026-12-02 01:1x 系统自检：文本 / 原图 / 派单闭环全通，上游高峰约一半请求 5xx、重试即过（[status §5.26](docs/status.md)）；GLM 自定义 provider 在本机 DSH 构建注册不出来，见 [docs/models.md](docs/models.md) 顶部更正 |
| 子会话可选模型（授权表） | ✅ profile 覆盖为 `gpt-6.2-astra` / `deepseek-flash` / `deepseek-v4-pro`，只对重启后新建的会话生效 |
| 自检行（doctor） | ✅ 每次启动把已注册路由/凭据写成 `~/.dsh/whalehunt/doctor.json`（只在启动时写，别手删） |
| 腾讯文档后端 | ✅ **已接通**（U1）：官方连接器要 DSH 0.2.3 的 OAuth，本机 0.2.2 装不了；改由 `scripts/tencent-oauth.mjs` 一次性授权 + `src/board/tencent-docs.js` 直连托管 MCP |

进度、偏差与待办写在 [docs/status.md](docs/status.md)；设计书章节到代码的映射在 [docs/code-map.md](docs/code-map.md)。

**换机器部署**看 [docs/deploy.md](docs/deploy.md)（含验收清单），踩过的坑在 [docs/troubleshooting.md](docs/troubleshooting.md)。
部署前先跑 `node scripts/doctor-env.mjs` 做环境自检。

## 目录

```
src/core/      纯领域逻辑，零 DSH 依赖，可单独测
src/host/      Host 插件：状态层、编排服务、推理端口
src/browser/   浏览器取题（CDP 协议层 + 端口 + 本地 Edge 拉起）
src/board/     白板适配（local 已实现，腾讯文档同接口）
src/tools/     agent 面工具 + 工具 DSL
src/preset/    鲸寻人格（系统提示词段落）
src/corpus/    语料注册表
src/qq/        QQ 通道（骨架）
test/          node:test
scripts/p0/    P0 可行性探针
docs/          状态看板与代码映射
```

## 跑起来

```bash
node --test          # 227 项领域 + 编排 + 白板契约 + 图片尺寸/插图/题面分行 + CDP 协议 + 浏览器拉起 + 表格页签命名 + QQ 主循环桥测试（Node 24 下别写成 node --test test/）
node scripts/p0/run.mjs   # P0 探针，打印当前能验到哪一步
node scripts/tencent-oauth.mjs   # 腾讯文档白板的一次性 OAuth 授权（token 落在 ~/.dsh/whalehunt/）
```

装进 DSH（已经装过）。**改代码后必须重启 DSH**：本包是 link 安装，但插件在进程启动时加载，
`inject` 这类模块级声明改完不会热生效（2026-12-01 实测：改完文件后旧进程里仍是旧工具面）。
只是改数据目录里的文件（state / board）才不需要重启。

```bash
# 由 DSH 的 plugin_manager 执行 install_bundle，target 指向本目录
```

数据落盘在 `$DSH_HOME/whalehunt/`，**一个群一个目录**（§4.5：一个群 = 一个独立项目）：

```
groups/<群id指纹>/config.json          本群的表格链接、谁配的、改过几次（换表要回显旧→新）
groups/<群id指纹>/state.json           绑定 / 待审 / 去重 / 预算 / 答案册 / 随笔 / 草稿（单文档 + 原子替换）
groups/<群id指纹>/qq-session.json      本群的主循环会话 id（重启后续接）
groups/<群id指纹>/tencent-sheet.json   表格注册表（fileId + 页签映射；换表时清掉重建）
groups/<群id指纹>/board/*.md           本地白板后端时才用（题页 / 答案册 / 随笔 / index.json）
qq-runtime.json                        通道诊断：连没连上、每个群会话起没起来、**本地 GUI 里看不看得见**（agentVisibleInGui）、最近一次事件
channel.log                            没有 QQ 通道时的出站消息记录（能看到它本来想说什么）
```

> **怎么本地看 QQ 会话**：群里 @ 一次之后，桌面 GUI 的 **whalehunt 工作区**侧栏会多一条
> `QQ · <群指纹8位>` 的会话——点进去就能实时看到工具调用和中间输出（`follow+live`，不是事后回放）。
> 会话由 DSH 的 `sessionController.create()` 建、用 `workspace.attachSession()` 挂进工作区；
> 挂没挂上写在 `qq-runtime.json.agentVisibleInGui / agentVisibilityError` 里（§5.21）。
> 只能看：在 GUI 里对这条会话直接发言时，工具面靠"当前租户"解析落表。只有一个已配置的群时它
> 会退到那一个（能用）；有多个群时它会拒绝而不是猜（避免把 A 群的数据写进 B 群的表）。

指令（群内 @ 它）：`/配置 <腾讯文档表格链接>`（必须先配，否则只认 /配置 与 /帮助）、`/状态`、`/待审`、
`/新题 <链接> [题名]`、`/推理 [题名] [补充]`、`/帮助`；审批可回「过」或 `/过`、`/驳回 <理由>`。

## 保密：密钥不进库

规则写在 [docs/secrets.md](docs/secrets.md)。仓库里只出现「钥匙的名字」（`credentialRef: GLM_API_KEY`），
真凭据在 `$DSH_HOME/.credentials.yaml` 或环境变量里。五道闸门：`.gitignore` 文件名黑名单、
`pre-commit` 扫暂存区、`pre-push` 再扫、GitHub Actions 在服务端扫、`check-key-leak.mjs` 把真实 key 读进内存精确比对。

新克隆要先让 git 认这个钩子目录：

```bash
git config core.hooksPath .githooks
```

## 四条铁律（写进代码，不是写进提示词）
1. **没有推理来源，结论写不进去**（D23）：`whalehunt_submit_conclusion` 的 `subagentId` 必须指向一个真的产出过 `answer_candidate` 的子会话，否则工具直接拒绝。
2. **图片只认原图**（D11）：`Brief.materials` 里的 image 必须写 `附件:名称`，写成文档引用会被拒绝——转述失真不会被任何人发现，所以只能从入口卡住。
3. **图要放进白板才算记录**（D12）：`附件:名` 与 URL 对人不是图；用 `whalehunt_board_images` 把原图插进题页「题面图」块（一行一张、按像素定行高），派单仍用附件原名。题面里出现附件名/URL 时写入工具会当面警告。
4. **回填与落账一次事务**（D24）：审批通过时主区与答案册在同一次 `transaction` 里落笔，状态写失败会把主区回滚。

## 未接上的部分

三件事都要外部条件，代码里已经留好接缝（`NO_REASONER` / `unavailable` / `待命`），**不会假装成功**：

- **推理模型**（U11）：本机路由是 **`openai-codex` / `gpt-6.2-astra`**（ChatGPT 订阅 OAuth，text+image，contextWindow 272000），配在 profile 的 `llm-pi-ai` 与 `~/.dsh/.credentials.yaml` 的 OAuth 记录里。仓库默认写的 `glm/glm-5.4` 在本机 DSH 构建注册不出来（自定义 provider 无适配器），原因见 [docs/models.md](docs/models.md) 顶部更正。**改代码/改 profile 后都要完整重启 DSH**。订阅后端高峰会返 `PI_AI_ERROR: servers overloaded`，那是上游容量，不是配置。
- **QQ 通道**（§4.1）：把 appId/appSecret 填进 `whalehunt-qq.config`，再跑 `node scripts/p0/qq-token.mjs` 确认凭据能用；网关客户端已实现（`src/qq/client.js`），缺真凭据实测。
- **浏览器接管**（U2）：默认配置（仓库 `cordis.patch.yml` 的 `whalehunt-browser.launch`）会在 9222 不通时**自己拉起本地 Edge**——DSH 重启、机器重启后第一次取题不用再手工准备；端点已经通（你手动起的 Chrome/Edge 或脚本起的实例）就不起，照旧接管。手工控制仍用 `node scripts/edge-cdp.mjs`（`--url` 顺手开页、`--clone` 搬登录态、`--stop` 只关调试实例）。**必须用专用 profile**：Edge/Chrome 从 136 起对默认 profile 一律忽略调试端口（所以"带端口重启、登录态还在"这条路已经不通），默认落在 `%LOCALAPPDATA%\whalehunt\edge-profile`，脚本与插件共用，第一次进去登录一次；想省掉重新登录加 `--clone`，把主 Edge 的 Cookie/Local Storage 搬过来。截图会尽量登记成 `附件:` 原图。

> 腾讯文档（U1）已接通，且按使用者要求改成**在线表格**：官方连接器依赖 DSH 0.2.3 的 `mcpManager` OAuth，本机 0.2.2 装不了；白板后端直接走腾讯文档托管 MCP（`scripts/tencent-oauth.mjs` 一次性授权 → `src/board/tencent-sheet.js`）。一个页签一道题，另有「题目总表 / 答案册 / 随笔」。详见 [docs/status.md](docs/status.md) §5.15。
