# 鲸寻（whale-hunt）

> 一个住在 QQ 群里、以腾讯文档为共享白板、由一个快模型调度、遇到真要动脑时把题连同原图交给一个强推理子会话的 puzzlehunt 队友。

设计书见 [鲸寻-puzzlehunt助手-设计.md](鲸寻-puzzlehunt助手-设计.md)（v1.3）。**本仓库是那份设计的实现**，一切能力都是 DeepSeek Harness 插件，没有自己的 main loop、没有自己的 UI。

## 当前状态

| 层 | 状态 |
|---|---|
| 领域核心（契约/规范化/台账/筛选/状态机） | ✅ 已实现，120 项 `node --test` 全绿 |
| Host 状态层 + 编排（绑定/待审/去重/预算/审批双写） | ✅ 已实现并装进 profile |
| 白板（本地文件 / 腾讯文档 / 腾讯在线表格 三个后端） | ✅ 同一套契约测试；当前用 **在线表格**：一个页签一道题，A=节、B=内容、C=最后写入 |
| agent 面工具（18 个） | ✅ 已注册进 `鲸寻` preset（`whalehunt_attach_image` 是最晚加的，旧会话快照里仍是 14 个） |
| 鲸寻 preset（人格 + 工具面 + fs/bash/subagent/web） | ✅ 已激活 |
| 浏览器取题（CDP 直连已登录 Chrome） | ✅ 适配层已实现（协议层有测试）；接管需要你带调试端口重启 Chrome（U2） |
| 语料层 | 🟡 契约与注册表就绪，0 个库（U7 未解） |
| QQ 通道 | 🟡 网关客户端/协议/节流器已实现并有测试（无凭据可跑状态机）；缺 appId/appSecret 实测 |
| 推理子会话（本机：`openai-codex` / `gpt-6.2-astra`） | ✅ 路由与多模态已注册（订阅 OAuth）；GLM 自定义 provider 在本机 DSH 构建注册不出来，见 [docs/models.md](docs/models.md) 顶部更正 |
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
src/browser/   浏览器取题（CDP 协议层 + 端口）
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
node --test          # 117 项领域 + 编排 + 白板契约 + CDP 协议测试（Node 24 下别写成 node --test test/）
node scripts/p0/run.mjs   # P0 探针，打印当前能验到哪一步
node scripts/tencent-oauth.mjs   # 腾讯文档白板的一次性 OAuth 授权（token 落在 ~/.dsh/whalehunt/）
```

装进 DSH（已经装过）。**改代码后必须重启 DSH**：本包是 link 安装，但插件在进程启动时加载，
`inject` 这类模块级声明改完不会热生效（2026-12-01 实测：改完文件后旧进程里仍是旧工具面）。
只是改数据目录里的文件（state / board）才不需要重启。

```bash
# 由 DSH 的 plugin_manager 执行 install_bundle，target 指向本目录
```

数据落盘在 `$DSH_HOME/whalehunt/`：

```
state.json       绑定 / 待审 / 去重 / 预算 / 答案册 / 随笔 / 草稿（单文档 + 原子替换）
board/p3.md      每道题的题页（主区骨架 + 草稿区）
board/ledger.md  答案册整页
board/ideas.md   随笔页
channel.log      没有 QQ 通道时的出站消息记录（能看到它本来想说什么）
```

## 保密：密钥不进库

规则写在 [docs/secrets.md](docs/secrets.md)。仓库里只出现「钥匙的名字」（`credentialRef: GLM_API_KEY`），
真凭据在 `$DSH_HOME/.credentials.yaml` 或环境变量里。五道闸门：`.gitignore` 文件名黑名单、
`pre-commit` 扫暂存区、`pre-push` 再扫、GitHub Actions 在服务端扫、`check-key-leak.mjs` 把真实 key 读进内存精确比对。

新克隆要先让 git 认这个钩子目录：

```bash
git config core.hooksPath .githooks
```

## 三条铁律（写进代码，不是写进提示词）
1. **没有推理来源，结论写不进去**（D23）：`whalehunt_submit_conclusion` 的 `subagentId` 必须指向一个真的产出过 `answer_candidate` 的子会话，否则工具直接拒绝。
2. **图片只认原图**（D11）：`Brief.materials` 里的 image 必须写 `附件:名称`，写成文档引用会被拒绝——转述失真不会被任何人发现，所以只能从入口卡住。
3. **回填与落账一次事务**（D24）：审批通过时主区与答案册在同一次 `transaction` 里落笔，状态写失败会把主区回滚。

## 未接上的部分

三件事都要外部条件，代码里已经留好接缝（`NO_REASONER` / `unavailable` / `待命`），**不会假装成功**：

- **推理模型**（U11）：本机路由是 **`openai-codex` / `gpt-6.2-astra`**（ChatGPT 订阅 OAuth，text+image，contextWindow 272000），配在 profile 的 `llm-pi-ai` 与 `~/.dsh/.credentials.yaml` 的 OAuth 记录里。仓库默认写的 `glm/glm-5.4` 在本机 DSH 构建注册不出来（自定义 provider 无适配器），原因见 [docs/models.md](docs/models.md) 顶部更正。**改代码/改 profile 后都要完整重启 DSH**。订阅后端高峰会返 `PI_AI_ERROR: servers overloaded`，那是上游容量，不是配置。
- **QQ 通道**（§4.1）：把 appId/appSecret 填进 `whalehunt-qq.config`，再跑 `node scripts/p0/qq-token.mjs` 确认凭据能用；网关客户端已实现（`src/qq/client.js`），缺真凭据实测。
- **浏览器接管**（U2）：Chrome 要以 `--remote-debugging-port=9222` 启动一次（会重开窗口，登录态还在）。接上后 `whalehunt_browse` 就能 open/read/click/screenshot；截图会尽量登记成 `附件:` 原图。

> 腾讯文档（U1）已接通，且按使用者要求改成**在线表格**：官方连接器依赖 DSH 0.2.3 的 `mcpManager` OAuth，本机 0.2.2 装不了；白板后端直接走腾讯文档托管 MCP（`scripts/tencent-oauth.mjs` 一次性授权 → `src/board/tencent-sheet.js`）。一个页签一道题，另有「题目总表 / 答案册 / 随笔」。详见 [docs/status.md](docs/status.md) §5.15。
