# 进度与偏差看板

> 改这里之前先问一句：这条改动会不会让设计书某一节变成谎言？会，就同步改设计书的 §15 变更记录。

## 1. 已完成（可验证）

| 设计书 | 实现 | 验证方式 |
|---|---|---|
| §6.1 归一化事件 | `src/core/events.js` | `test` |
| §6.2 派单 Brief（五条硬约束） | `src/core/brief.js` | `test/ideas-brief.test.js` |
| §6.3 Outcome（anomalies 必填） | `src/core/brief.js` `buildOutcome` | `test` |
| §6.4 草稿块与状态机 | `src/core/draft.js` | `test/service.test.js` |
| §6.5 审批记录与幂等 | `src/core/approval.js` | `test/approval-routing-conclusion.test.js` |
| §6.6 语料查询契约 | `src/core/corpus.js` | `test/template-corpus-budget.test.js` |
| §6.8 答案条目与规范化 | `src/core/answer.js` + `src/core/ledger.js` | `test` |
| §6.9 随笔条目 | `src/core/ideas.js` | `test/ideas-brief.test.js` |
| §7.3 派单规则与预算 | `src/core/budget.js` | `test` |
| §7.5 结论来源校验（D23） | `src/core/conclusion.js` + `whalehunt_submit_conclusion` | `test/service.test.js` |
| §8.1–8.6 白板结构与写入分级 | `src/core/template.js` + `src/board/local.js` | `test/service.test.js` |
| §4.2 Host 最小状态层 | `src/host/state.js` + `src/host/service.js` | `test/service.test.js` |
| §5.3 审批双写（D24） | `service.answerApproval` | `test/service.test.js`（含回滚路径） |
| §5.4 收尾沉淀 | 🟡 只有「收尾」节与随笔升格，skill 提案流程未做 | — |
| §4.3 agent 层 | `src/preset/` + `src/tools/` | profile 里 `preset-whalehunt` 行 active |
| §4.4 / D13 浏览器取题 | `src/browser/cdp.js` + `src/browser/index.js` + `whalehunt_browse` | `test/browser.test.js`（协议层用假传输，不需要 Chrome） |

## 2. 明确的偏差（不是遗漏，是有意的）

### D-1 状态层用单文档 JSON，而不是 DSH storage domain

- **设计说**：§4.2「放在 DSH 的本地存储域中，只用 KV」。
- **实际**：`$DSH_HOME/whalehunt/state.json` 一个文档 + 进程内串行队列 + 原子 `rename`。
- **原因**：D24 要求「主区与答案册同一次审批两处落笔」。`dsh-storage-domain` 只有**单表** `update` 的原子性，没有跨表事务；一个文档的 `rename` 一次带上全部变更，语义更强。另外 `defineDomain` 需要 zod schema，跨包解析没验证过，一失败整个插件就不加载。
- **代价**：整份状态在内存里；体量按「一场比赛」算没问题，跨比赛要多开目录。
- **何时回头**：如果状态超过几 MB，或需要多进程写入，改用 storageDomain 的 `per-record` 布局，接口保持不变（`StateStore` 是唯一改动点）。

### D-2 Host 服务用模块单例 + `ctx.provide`，不是 Cordis `Service`

- **原因**：Host 行与 preset 行在同一个包里，模块单例天然共享；`Service` 基类要 import `@deepseek-ai/cordis`，而 profile 里没有这个包，解析失败会让四个行一起挂。
- **代价**：不进 inspection 的强类型服务表（仍在尝试 `ctx.provide`）。
- **何时回头**：确认 `@deepseek-ai/cordis` 可从安装目录稳定解析之后。

### D-3 工具 schema 用自己的 40 行 DSL，不是官方 `defineTool`

- **原因**：同 D-2 的解析风险。`register()` 只要求 `parameters` 是合法的原始 JSON Schema，编译结果一致。
- **代价**：没有官方的参数预校验（每个工具在自己的 `execute` 里抛中文原因，反而更利于模型纠正）；没有 `presentationMeta`。

### D-4 派单每次新建子会话，暂不续接

- **设计说**：§7.3「每题一个、续接、不重建」。
- **实际**：v0 每次派单 `startActivation` 一个新子会话，Brief 里带齐 priorAttempts 与答案集。
- **原因**：续接要用 `ctx.subagents.sendMessage(childId, …)`，而它的返回是 messageId，结构化结果是从父会话的异步注入来的，拿不到 `result.structured`；`prompt()` 这条路径又要求处理冷恢复与授权。v0 先用「每次带着完整材料重开」保证语义正确。
- **代价**：成本更高（重复材料）。
- **何时回头**：P2，把 `puzzleId → childId` 记进 `state.sources`，续接时走 `prompt()` 并订阅子会话的 `assistant/message` 取 `structured_output`。

> **2026-12-01 复核（读安装包里的 `@deepseek-ai/dsh-subagent`）**：续接的真实入口是
> `subagents.sendMessage(sender, targetId, content, options)`，它**只返回被接受的 inbox 消息 id**，
> 没有结果 promise；结构化产出来自父会话的异步注入（settlement）。所以要续接，必须自己订阅
> `assistant/message` 并做超时/中止，收益不抵风险——v0 的「每次带齐材料重开」继续保留，
> D-4 不改，等有稳定的「等待子会话回合结束」接口再说。

### D-5 单 bundle 分层目录，不是 pnpm workspace monorepo

- **任务说**：monorepo 骨架。
- **实际**：一个可安装包 `@whalehunt/whalehunt`，用 `exports` 暴露 `./host`、`./browser`、`./corpus`、`./qq`、`./tools`、`./preset`，每个子路径是一行插件；**目录分层代替了包分层**。
- **原因**：① DSH 的 `install_bundle` 以"一个目录 = 一个 bundle"为单位，拆成多包就要装多次、版本要对齐；② preset 里的工具行要解析到同包 subpath，拆包会让服务单例变成两份（Host 一份、preset 一份），状态就分叉了；③ link 安装下改文件即生效，拆包会变成"改一行要重装一个包"。
- **代价**：没有逐包独立的版本号与发布粒度；`src/core` 的边界靠约定（它不 import 任何 DSH 包，用测试守住）。
- **何时回头**：某一层需要独立发版（例如语料要单独打数据包），再把它拆成独立包，由 bundle 声明依赖。

## 3. 待解（按优先级）

| # | 事项 | 卡在哪 | 下一步 |
|---|---|---|---|
| U11 | GPT Astra6.2 / GLM 路由 | **配置已落盘，等一次 DSH 重启** | 重启后 `list_subagent_models` 应出现 `glm`；再验「派单 → 子会话收到图像块」（详见 `docs/models.md`） |
| U1 | 腾讯文档节点粒度 | 连接器 disconnected | 人在 DSH 里登录连接器；再看它暴露的节点操作，决定 `#3-主`/`#3-草稿` 两节点还是同文档双区块 |
| U2 | CDP 接管已开 Chrome | 适配层已实现；本机 9222 没开 | 带 `--remote-debugging-port=9222` 重启 Chrome，跑 `node scripts/p0/run.mjs` 看第 7 项转绿 |
| §4.1 | QQ WebSocket 握手 | 未实现（有凭据可验） | 先跑 `node scripts/p0/qq-token.mjs`；再实现 `identify`/心跳/`GROUP_AT_MESSAGE_CREATE` |
| R9 | 入站图片落盘 | 需要 `ctx.attachments.saveImage` 真实签名 | 与 QQ 握手一起做；落盘后登记进 `attachmentRegistry` |
| U3 | 审批能否挂 30 分钟 | 代码上能（`approval/request` 无内部超时） | 用探针实测一次；注意 Web 端 `ui-approval` 会先抢走请求，需要 `prepend: true` |
| U13 | 答案规范化边界 | 已按「全角折半角 + Unicode 标点/符号全剥 + 码点长度」实现 | 拿真实比赛的答案回归一遍 |
| U6 | 阈值与上限 | 用了初值（卡壳 8 轮 / 置信 0.7 / 单题 12 次派单 / 40 万 token） | 一局真实比赛后校准 |
| P3 | 语料数据源清单 | 未开工 | 先列「哪些库、多大、怎么建」，再建 2~3 个 |

## 5. 配置清单（2026-12-01 重启后核对）

证据来源：`list_plugins`（行状态）、`~/.dsh/whalehunt/doctor.json`（进程内自检）、`scripts/p0/run.mjs`。

### 5.1 已配好且有证据

| 项 | 值 | 证据 |
|---|---|---|
| 六行插件 | host / doctor / browser / corpus / qq / preset-whalehunt | 全部 `fiberPhase: active` |
| 推理路由 | `glm` → `glm-5.4`，`input: ["text","image"]` | doctor：`routes["glm/glm-5.4"].ok = true` |
| 凭据 | `GLM_API_KEY` 在 `.credentials.yaml` 的 `refs` | doctor：`configured: true`、`source: file` |
| 鲸寻派单指向 | `reasonerProvider: glm` / `reasonerModel: glm-5.4` | 本仓库 patch |
| 子会话可选模型 | `enabled` + glm-5.4 / deepseek-flash / deepseek-v4-pro | 本仓库 patch（**只对重启后新建的会话生效**，策略在 `agent/created` 时盖章） |
| 数据目录 | `~/.dsh/whalehunt/`（state.json、board/、doctor.json） | 文件存在 |
| 技巧库目录 | `D:/code/whalehunt/skills` | 已加进 preset 的 `skill-filesystem.customSkillDirs` |

> **一个必须记住的运行时事实**：Host 进程里 `DSH_HOME` 和 `DSH_PROFILE` 都是 **null**（doctor 实测）。任何插件都不能用 `$DSH_HOME` 拼路径，必须回退到 `os.homedir()/.dsh`——`src/host/state.js` 的 `defaultDataDir()` 就是这么写的，doctor 踩过一次并已修好。

### 5.2 还差配置（需要人动手）

| # | 事项 | 卡在哪 | 谁做 |
|---|---|---|---|
| 1 | QQ 凭据 | `whalehunt-qq.appId/appSecret` 为空，通道保持待命 | 人填 → 我跑 `scripts/p0/qq-token.mjs` 验 |
| 2 | 腾讯文档 | 连接器 `disconnected`，白板仍是本地文件后端 | 人登录一次 |
| 3 | Chrome CDP | 9222 端口没开 | 人带 `--remote-debugging-port=9222` 重启 Chrome |
| 4 | 「接收所有消息」 | 机器人后台开关（R7 要看群讨论才需要） | 人在后台开 |
| 5 | 语料数据源（U7） | 还没列「哪些库、多大、怎么建」 | 人定选型，我建库 |
| 6 | 阈值校准（U6） | 卡壳 8 轮 / 置信 0.7 / 单题 12 次派单是初值 | 一局真实比赛后一起调 |

### 5.3 还差实现（不需要外部条件，我可以继续）

| # | 事项 | 对应 |
|---|---|---|
| 1 | QQ WebSocket 握手 + 入站图片落盘 + 审批应答者 | §4.1、R9、U3 |
| 2 | `TencentDocsBoard`（与 `LocalBoard` 同接口） | §8.3、U1 |
| 3 | 派单续接（同题复用子会话，上下文过 60% 重开） | §7.3、D-4 |
| 4 | 收尾沉淀与「建议做成工具」提案流程 | §5.4、§10 |
| 5 | 一致性校验（主区 vs 答案册）暴露成工具 | R18 |
| 6 | 语料统一检索 + 目录查询的真实实现 | §6.6、P3 |

### 5.4 只有真实会话能验的三件事

1. 「鲸寻」preset 是否真的挂上 14 个工具（新开会话看工具列表）。
2. `whalehunt_dispatch` 派一次 GLM 子会话，**从子会话日志确认收到的是图像块**——这一步才算 D11 验过。
3. 审批能否挂起 30 分钟（U3）：注意 Web 端 `ui-approval` 会先抢走请求，外部应答者必须 `prepend`。

### 5.5 首次真实派单记录（2026-12-01 16:09，`#T1`）

从子会话日志（`~/.dsh/sessions/--D-code-whalehunt--/26459749-…/session.v4.jsonl.zstd`，23 个事件）解出的证据：

- `subagent/descriptor`：`provider: spawn`、`agentProvider: glm`、`agentModel: glm-5.4`、`mode: continuable`
- `request/header`：`{provider: glm, model: glm-5.4}`
- `assistant/message`：`inputTokens 10612 / outputTokens 2599`
- `tool/call`：`structured_output` —— 结构化结论确实走通，不是解析文本猜的
- 输入是一个文字块（Brief 正文），**没有图像块**——因为这轮没有图，符合预期

两个由此暴露的问题：

1. **子会话在界面上不可见**：它有 `origin: subagent`、`delegationDepth: 1`，不进左侧顶层会话列表；而派单走的是服务层 `startActivation`，也不生成 `subagent` 工具卡片。已给子会话加名字（`#T1` → `qT1`），让它以「父/子」形式出现在 subagent 树里；**只对重装后新建的会话生效**（已有会话保留启动时的插件版本）。
2. **上下文窗口用了 pi-ai 默认的 1,000,000**：`request/context` 实测 `contextWindow: 1000000`，不是 GLM-5.4 的真实上限。短派单碰不到，但长材料会撞硬报错。补法是在 `llm-pi-ai` 的该模型下加 `contextWindow: 131072`——这个文件在 DSH 运行时被占用，**要关掉 DSH 才能改**，或在「设置 → Models」里改。

### 5.6 首次闭环验证与三处修复（2026-12-01 18:06–19:05，`#T1` 验链）

已跑通并留痕（全部可在 `state.json` / `board/` 里核对）：

- 派单记账：`budgets.dispatches` 1→2，`sources[f3aead50].produced = ["answer_candidate"]`。
- **D23 负向验证**：用伪造的子会话 id 提交结论 → 被拒（`UNKNOWN_CONCLUSION_SOURCE`），说明"没有来源写不进去"是结构约束而不是提示词。
- 闭环后半段首次跑通：`submit_conclusion` → 草稿 v3 → `propose_conclusion` → `ap-1`（binding 待审、`channel.log` 外发且答案脱敏为「没…（3 字）」）→ 人回「过」→ 主区「结论候选」一行 + 答案册 `a-1`（已确认，provenance 齐全）→ 草稿 v3 转 approved、binding 已回填 → 再判一次为 no-op（幂等成立）。

顺带修掉三处（`src/host/service.js`、`src/core/template.js`，测试从 79 项加到 80 项）：

1. **答案册整页从没生成**：`LocalBoard.renderLedger` 全仓没有调用点，`board/ledger.md` 不存在——账本只在 state 里，白板页是空的。新增 `service.syncLedgerPage()`，审批通过后重建整页；失败不吞，错误进工具输出。线上旧数据已用一次性脚本补出。
2. **「结论候选」每审一次多一张表**：`renderConclusionRow` 原来返回「表头 + 行」，append 后页面留两张表（第一张空）。改为只返回行，新增 `core/template.js: appendConclusionRow()` 统一维护表头与历史戳。
3. **`binding.pageVersion` 不跟页面走**：回填、驳回、写草稿三条路径都补上版本号，否则「主区版本」这个戳是假的。

仍未验（D11 图像块）：本会话工具面没有 `whalehunt_attach_image`（调用返回 unknown tool），而源码 `TOOLS` 是 15 个。时间戳上进程启动（17:31:2x）早于该工具落盘（17:31:31），怀疑是模块加载快照——**需重启 DSH 后新开会话再验一次「派单 → 子会话收到 image 块」**。

另记一笔旧账：验证前发现较早一次派单的 `#T1#v2` 与派单记录曾从 `state.json` 消失（题页还留着），像丢过一次更新；本轮派单记账正常，根因未查明。

### 5.7 重启后验 D11：卡在 `inject`（2026-12-01 19:36）

重启后工具面确实变成 15 个（`whalehunt_attach_image` 出现了），但调用直接失败：

```
Error: cannot get property "attachments" without inject
```

原因是 `src/tools/index.js` 的 `export const inject = ['tools', 'subagents']` 少了 `attachments`：
Cordis 在未声明 inject 时，**读 `ctx.attachments` 会抛错**，不是返回 undefined。已修为
`['tools', 'subagents', 'attachments']`，并加 `test/tools-surface.test.js` 把「15 个工具齐全 + inject 含 attachments」钉住。

同一次排查还发现两件事：

1. **`inject` 改动无法热生效**——模块级声明在进程启动时固定，必须重启 DSH。已把 README 里
   「link 安装、改文件即生效」改成「必须重启」。
2. **浏览器截图有同一个坑**：`src/browser/index.js` 读 `options.ctx?.attachments?.saveImage`，
   Cordis 抛错时可选链也拦不住。已包一层 try 降级（截图落盘、不登记原图），待 CDP 接通后复核。

同时补了两件工具：

- `scripts/inspect-session.mjs`：直接判定子会话**有没有收到图像块**（D11 的验收手段）。
  注意会话日志是**多帧 zstd**，`zstdDecompressSync` 只解第一帧（踩过：94KB 只解出 1 个事件），脚本按帧切分。
- 用它在历史子会话上复核到 `request/context.contextWindow = 1000000`——profile 里缺
  `contextWindow`，已补 `131072`。这条要重启后才会生效。

**下一步（重启后一趟做完）**：attach_image → dispatch 带 `附件:no-time` → `node scripts/inspect-session.mjs <子会话id>`
应显示「图像块 1 ✅」，且 `上下文窗 131072`。

**结果（2026-12-01 20:10）：D11 通过。** 子会话 `6e49512f` 的日志里有两个 `image` 块
（`sha256:8ead186…`、640×360、10729 字节，与 `sample/no-time.png` 一致），
`request/context.contextWindow = 131072` 也生效了；子会话还描述出了 **我没告诉它** 的细节
（浅灰底、NO 下一条细红线、左下角「sample image for D11 test」），说明进去的是原图而不是转述。
顺带纠正：图上其实是两个英文单词 + 一条红线，「三个字」不是图上元素数。

另一个值得记的教训：**「重启」不等于进程真的重启**——20:09 那次新实例抢不到单实例锁就自己退了，
旧进程还占着端口，于是改了 `inject` 也照样报旧错。排查手段：`Get-NetTCPConnection -LocalPort <GUI端口>`
看持有者 PID 的启动时间。

### 5.8 P2 收尾 + P4 起步（2026-12-01 20:2x）

**P2 三项场景验收全部通过**（都在真会话里跑，不是单测）：

| 场景 | 结果 |
|---|---|
| meta 缺题 | `#M1` 派单后子会话先报「应有 3 / 空缺 3，还缺 #2-1、#2-2、#2-3」，明确说「在现有答案上推进步数为 0」，没有硬拼；还指出这三道小题**根本没建档** |
| 随笔筛选 | 造了 i-1~i-5：Brief 只带 i-1、i-2（生）与 i-3（废 → 标〔已排除〕）；i-4（通用）与 i-5（鲸寻自产）按规则被挡掉 |
| 该派没派（D23 负向） | 伪造来源提交被拒；阈值再低也绕不过结构约束 |

**顺带修/加的东西**：

1. **状态层丢更新的根因修掉了**：`StateStore.transaction` 原来直接用内存副本覆盖磁盘，别人（另一个实例、脚本）写进来的东西会被静默盖掉——`#T1#v2` 当初就是这么没的。现在每次事务开头先比对磁盘指纹，变了就重新载入再做读—改—写，并记 `store.reloads`。有两条测试钉住（两个实例 + 无误判）。
2. **R18 一致性校验暴露成工具**：`whalehunt_check_consistency` 读主区「结论候选」表，与答案册逐条比对；`core/template.js` 新增 `parseConclusionRows`（与 `appendConclusionRow` 互为逆运算）。
3. **阈值策略走配置**（U6 前置）：Host 行支持 `policy: {confidenceThreshold, stuckRounds, maxDispatchesPerPuzzle, approvalTimeoutMs}`，校准时不用改代码。
4. **P4 收尾沉淀落地**：新增 `src/core/skill.js`（三条门槛强制 + `renderSkillFile`）与 `whalehunt_close_puzzle`（过程轨进「收尾」节、0~3 条技巧进草稿区、状态转「已解」）；**skill 文件仍要人审后才落盘**（D22）。

工具面从 15 个增到 17 个，测试 84 → 91 项全绿。**这两个新工具要重启 DSH 才会出现在工具面上**。

### 5.9 收尾与技巧落盘跑通（2026-12-01 20:2x）

- `whalehunt_close_puzzle` 在 `#T1` 上真跑了一次：过程轨（复盘/路径/转折/死路/工具提案）写进「收尾」节，`#T1` 状态转「已解」，同时草拟了一条技巧 `verify-image-block-reached`（草稿 `#T1#v6`）。
- `whalehunt_check_consistency` 在真数据上返回「一致：1 条主区结论与答案册逐条对上（#M1 还没有结论行，跳过）」。
- 新增 `whalehunt_review_skill` + `state.skills`：**批准才写 `skills/<name>.md`**（先写文件再改状态，写失败就当没批）；驳回必须带理由；已判过的再判是幂等；**同名技巧不覆盖**。
- 顺手修了节占位符：`（解题路径复盘…）` 这类提示现在会被第一节真内容替换，不再留在页面上（表格类占位除外）。

工具面 17 → 18 个，测试 91 → 92 项。**`review_skill` 要重启后才会在工具面上出现**；`#T1#v6` 这条草稿是在 `state.skills` 存在之前生成的，重启后它只有 markdown、没有结构化记录，所以审不了——需要再收一次尾（或人工补记录）才能演示批准落盘。

### 5.10 可部署资产（2026-12-01 20:4x）

把这一路上踩的坑写成了**能跑的检查**而不是只有文档：

| 资产 | 作用 |
|---|---|
| `scripts/doctor-env.mjs` | 18 项环境自检：Node、profile 补丁、glm 路由、`contextWindow`、凭据、数据目录、state 可解析、技巧库、QQ/Chrome（可选）、git 钩子。阻塞项不全绿才非零退出 |
| `docs/deploy.md` | 换机器从 clone 到验收的十步，每步带验收命令与「18 个工具」这种硬指标 |
| `docs/troubleshooting.md` | 12 条真踩过的坑：`inject`、重启假成功、`contextWindow` 默认值、多帧 zstd、占位提示、丢更新、Windows 沙箱授权、执行策略、EIO、通道没接、技巧审、QQ 节流 |
| `deploy/profile.patch.example.yml` | 需要合并进 profile 的三段补丁（含 `contextWindow: 131072`） |

同时补了派单的材料解析（U16）：`文档:`/`草稿:` 引用在派单前被解析成正文附在 Brief 后面，
解析不到（空节、只有占位提示、草稿版本不存在）会写进 anomalies，而不是把一个读不到的标签丢给子会话。

测试 93 → 95 项。自检结果：本机 16/18（两项可选：QQ 凭据、Chrome 9222）。

### 5.11 QQ 通道接通（2026-12-01 20:5x）

按官方 v2 文档实现了网关，**没有凭据也能验证状态机**（协议层纯函数 + 可注入 socket/fetch）：

| 件 | 位置 | 说明 |
|---|---|---|
| 协议 | `src/qq/protocol.js` | Identify（`QQBot {token}`、intents `1<<25`）、首帧心跳必须是 `null`、Resume、`/gateway` 解析、群消息体（被动回复要 `msg_id + msg_seq`）、群@事件折叠（只取 image/* 附件） |
| 客户端 | `src/qq/client.js` | token 复用与提前 60s 刷新、Hello→Identify、心跳定时、`op 7` 重连、`op 9` 清 session、READY/RESUMED 不当业务事件、断线退避重连 |
| 插件 | `src/qq/index.js` | 入站图片**收到即落盘**（sha256 命名）+ 尽量登记成原图附件；事件交给 `handleInbound`；回复一轮一条并按 `msg_id` 分配 `msg_seq`；**把编排层出站通道换成 QQ**（审批/回填通知发回最近活跃的群） |
| 测试 | `test/qq.test.js` | 8 项：协议 6 + 假 socket/fetch 的状态机与发送 2 |

还差的一步是**真凭据实测**：填 `appId/appSecret` → `node scripts/p0/qq-token.mjs` 验 token → 群里 @ 一次看是否收到回执与审批消息。

### 5.12 白板后端可替换（2026-12-01 20:5x）

- 抽出**白板契约测试** `test/board-contract.test.js`：建档幂等、append/replace、占位提示替换、不存在的页返回 null、答案册/随笔整页可读回、写未建档页要报错。腾讯文档后端写出来直接套这套测试，编排层不用改。
- 新增 `src/board/index.js: createBoard()`：Host 配置 `board: local | tencent-docs`。**选到未实现的后端会启动即报错**（`BOARD_UNAVAILABLE`，并说明先做 U1），不会静默回退到本地文件。
- 顺带修了 `package.json` 里 `./board` 导出指向不存在文件的问题。
- 连接器现状（**2026-12-01 22:1x 更正**）：`@deepseek-ai/dsh-tencent-docs` **当前没装**——21:30 重建 profile 时丢了，21:30:47 的 profile 备份里只有 `dsh-base` / `dsh-web-app`，`p0` 第 6 项报「连接器没装」。它也不在应用安装包里，需要从插件页装一次再 OAuth 授权（`docs:read docs:write docs:manage`）；装好前白板只能用本地文件后端。

### 5.13 本机配置收口（2026-12-01 22:1x）

> §5.2 / §5.3 的清单已过时，以本节为准。证据来源：`node --test`、`node scripts/doctor-env.mjs`、`~/.dsh/profiles/desktop/cordis.patch.yml`、`src/host/reasoner.js`。

**真实路由换成了订阅，不是 GLM**：这个 DSH 构建（desktop-runtime `0.2.1-rc.3`）只注册**内置** provider，自定义 `glm` 报 `no adapter registered`。profile 层已把派单路由覆盖为：

| 项 | 值 | 证据 |
|---|---|---|
| 派单路由 | `openai-codex` / `gpt-6.2-astra`（ChatGPT 订阅 OAuth，非 env key） | 21:59 启动自检：`routes["openai-codex/gpt-6.2-astra"].ok=true`、`input=text+image` |
| 推理强度 | `reasonerEffort: max` | profile `whalehunt-host.config` |
| 上下文窗 | `272000` / 输出 `128000` | profile `llm-pi-ai` 的模型声明 |
| 子会话可选模型 | openai-codex/gpt-6.2-astra + deepseek-flash/v4-pro | profile 覆盖 `subagent-model-selection-settings`（仓库默认那行还写着 glm） |

**本次修的两处**：

1. **派单 API 漂移（会挡住所有派单）**：`subagents.startActivation` 在本版本要求 `request` 包装，旧写法报 `Cannot read properties of undefined (reading 'maxDepth')`。改了 `src/host/reasoner.js`，删掉已失效的 `childName()`/撞名重试（新规格用 `label`），测试钉住形状。详见 troubleshooting §13。
2. **`npm test` 在 Node 24 下必挂**：`node --test test/` 会把目录当文件；改成 `node --test`。

**当前红的三项都是同一个原因**：上一轮验证误删了 `~/.dsh/whalehunt/doctor.json`（它只在启动时写），`doctor-env` 的「派单路由 / 模型在目录里 / 收图」三行因此读不到证据。**重启 DSH 即自愈**，不是配置问题；另两项（QQ、Chrome 9222）是可选项。

**唯一还没验的一环**：真派一单。`#T0` 已建档（冒烟测试），原图 `附件:no-time` 已登记；重启后派单应产生子会话，`node scripts/inspect-session.mjs <id>` 需看到 `provider: openai-codex`、`model: gpt-6.2-astra`、图像块 ≥ 1。

**2026-12-01 22:13 重启后实测**（`#T0`，三次派单）：

- 请求层**全部对上**：子会话日志 `subagent/descriptor` 是 `agentProvider: openai-codex / agentModel: gpt-6.2-astra / effort max`；`request/context.contextWindow = 272000`；**图像块 2 个**（`sha256:8ead186…`、640×360、10729 字节，与 `sample/no-time.png` 一致）——**D11 在这台机器上通过**，`startActivation` 的 request 包装也证明修对了。
- 模型调用**被上游挡住**：三次都在 `turn/end` 收到同一个错误 `Codex error: Our servers are currently overloaded. Please try again later.`（`PI_AI_ERROR`），`usage` 全 0。这是 ChatGPT 后端的 5xx，不是本机配置。
- 代价：`#T0` 留下三版「白跑了」占位草稿（v1~v3）、预算记了 3 次派单。等上游恢复后重派一单即可覆盖。

**结论**：链路只差「模型真的回话」这一步；要么等订阅后端恢复，要么临时把 `reasonerProvider/Model` 换成 doctor 里同样 `ok=true` 且收图的 `deepseek-account/deepseek-flash`（会退化成主循环同款快模型，只适合验证与应急，改完要再重启一次）。

**当前数字**：`node --test` **117 项全绿**（Node 24 下 `node --test test/` 会挂，脚本已改）；工具面 **18 个**；`doctor-env` **18/20**（只剩 QQ、Chrome 两个可选项）。

**要人动手的**：QQ 凭据（含后台「接收所有消息」）、Chrome 带 `--remote-debugging-port=9222` 重启、语料源选型（U7）、真实比赛后的阈值校准（U6）。腾讯文档见 §5.14（已不需要装连接器）。

### 5.14 腾讯文档白板接通（2026-12-01 23:0x）

**为什么没用官方连接器**：`@deepseek-ai/dsh-tencent-docs` 在 `apply` 里 `inject(['mcpManager','systemPrompt'])`，靠 `mcpManager` 的 OAuth 能力授权。实测：

- npm 上连接器只有 `0.2.3-alpha.1/2/3`，peer 依赖 `cordis ~4.1.0`（alpha.3 要 `~4.2`）；
- DSH **0.2.2-rc.5** 带 `mcp-manager`，但它的文档明确写「没有 OAuth 流程」；带 OAuth 的是 **0.2.3** 的 `mcp-manager`；
- 桌面版更新源（`download.deepseek.com/dsh-desk/feeds/win-x64/nightly.yml`）目前最高 **0.2.2-rc.5**，没有 0.2.3 桌面构建。

结论：官方连接器在这台机器上装不上也授权不了。改走**自建 MCP 客户端**——这条路本来也绕不开：连接器只把腾讯文档工具给**模型**，而白板需要 Host 侧**程序化读写**。

**这条链的物理形态**（实测确定，U1 结案）：

| 层 | 实现 |
|---|---|
| 授权 | [`scripts/tencent-oauth.mjs`](../scripts/tencent-oauth.mjs)：动态客户端注册 + 授权码 + PKCE(S256) + 本机 `127.0.0.1:8765` 回调；token 存 `~/.dsh/whalehunt/tencent-oauth.json`（不进仓库，1 年有效，带 refresh_token） |
| 协议 | [`src/board/tencent-mcp.js`](../src/board/tencent-mcp.js)：Streamable HTTP + JSON-RPC，SSE/JSON 两种响应都解析；腾讯的业务错误在 `content[0].text` 的 `error` 字段里，单独识别 |
| 白板 | [`src/board/tencent-docs.js`](../src/board/tencent-docs.js)：**一个智能文档 = 一块白板**；每题一页（标题 `#T1`）、`答案册` 一页、`随笔` 一页；整页覆写用 `smartcanvas.overwrite_page`，读回 MDX 再折回模板用的 Markdown 子集 |
| 接线 | `whalehunt-host.config.board: tencent-docs` + `boardOptions.fileId`；`LocalBoard` 保留作离线调试 |

实测证据（真实账号、真实文档「鲸寻白板」`fileId ETBQEoQcEwoM`）：

- `manage.create_file(smartcanvas)` → 建文档；`smartcanvas.create_page` → 建页；
- 模板页写入 → 读回：标题/段落/引用/表格/分隔线/列表全部折回模板子集（`\#T0` 这类 JSX 转义会还原）；
- `TencentDocsBoard` 在真文档上跑通 `ensurePuzzlePage` → `readPuzzleSection`（读到占位）→ `writePuzzleSection`（append）→ 再读；`renderLedger` 写出的整页也能读回 `# 答案册`；
- 已知代价：新智能文档自带「欢迎使用智能文档」+ 3 个示例子页面（模板内容），不影响按标题查找，但会留在文档树里；要清掉用 `smartcanvas.delete_page`（危险操作，需人确认）。

**还没做的**：这份自建后端要**再重启一次 DSH** 才生效（Host 插件启动时才读 `board` 配置）；重启后 `whalehunt_new_puzzle` / 写节 / 答案册都会直接落到腾讯文档。

**重启后实测（22:51 进程）**：

- `whalehunt_note_idea` → 本地 `board/ideas.md` mtime 停在 22:11，腾讯文档「随笔」页出现新条目——**写入确实走了腾讯文档**；
- `whalehunt_write_section`（#T0 死路）→ 读—改—写全在腾讯文档上完成，页面上 8 个节齐全，结论候选/假设与验证两张表头都在；
- 顺带抓到并修掉一个真 bug：分页读取每块都重复 frontmatter，只剥整串开头会让第二块的 `title: …` 被写成 `## title: '#T0'`；`ReadPageMdx` 改逐块剥，脏页用本地底稿重建（详见 troubleshooting §16）。

**当前数字**：`node --test` **120 项全绿**（白板契约 ×5 + MDX/分页/表格折算 ×5）；工具面 18 个；`doctor-env` 18/20（QQ、Chrome 可选）。

### 5.15 白板改成「在线表格 + 一题一页签」（2026-12-01 23:2x，按使用者要求）

使用者明确：**不用文档分节的白板格式，用表格格式**；并确认「一个页签是一道题」。于是新增第三个后端：

| 项 | 形态 |
|---|---|
| 载体 | 腾讯**在线表格**（sheet）「鲸寻白板」，`fileId EgaTxGAoQWWQ`（sheet 链接 `https://docs.qq.com/sheet/DRWdhVHhHQW9RV1dR`） |
| 题页 | 一个页签 = 一道题，页签名就是题号（`#T0`）；列固定 **A=节/字段、B=内容、C=最后写入** |
| 题页行 | 先 7 行元信息（题号/题名/类型/链接/来源/难度/状态），再 8 行节（题面/人的思路/鲸寻的理解/假设与验证/草稿区/结论候选/死路/收尾） |
| 其它页签 | `题目总表`（一行一题：题号/题名/状态）、`答案册`（9 列表格）、`随笔`（状态/范围/作者/时间/想法） |
| 代码 | [`src/board/tencent-sheet.js`](../src/board/tencent-sheet.js) `TencentSheetBoard`；backend 名 `tencent-sheet` |

实测（真实表格）：

- `ensurePuzzlePage` 建页签 + 骨架 + 总表行；`readPuzzleSection` 读占位；`writePuzzleSection` append 后读回；`renderLedger`/`renderIdeas` 各自建页签并落表；
- 页面布局已核对：`#T0` 页签 A1:C3 是表头，B 列逐行为题面/人的思路/…/死路；`题目总表` 有 `#T0` 行；`随笔` 三行；
- 三个后端（local / tencent-docs / tencent-sheet）**跑同一套契约测试**，`node --test` **125 项全绿**。

旧的 smartcanvas 文档白板已停用（腾讯侧状态显示已删除），`#T0` 的 8 个节与 3 条随笔已迁进表格。

**踩到的坑**：`sheet.delete_sheet` 不能删最后一个页签（`code 12009, cannot delete last displayed sheet`）；所以 `ensurePuzzlePage` 遇到"页签在但骨架缺"时会**重建骨架**，而不是把坏页当真。

**重启后实测（23:03 进程）**：

- `whalehunt_write_section`（#T0 死路）→ 表格 `#T0` 页签「死路」行出现新内容，本地 `board/pT0.md` mtime 停在 22:18——**Host 的写确实走了表格**；
- `whalehunt_note_idea` → 「随笔」页签追加第 4 行，本地 `board/ideas.md` mtime 停在 22:11；
- 工具返回的 `ref` 是 `文档:#T0` / `文档:ledger` 这类**页名**（内部主键），不是表格标题——这是与其它后端一致的口径；
- 新页签创建走的是同一个 `ensurePuzzlePage`（直连实测已验）；为了不给你留垃圾题，没在 Host 上建测试题，等第一道真题自然验。

### 5.16 派单链路闭环实测（2026-12-01 23:05–23:09，`#T0`）

**第一单（子会话 `38f92112`）**：路由/图像/上下文窗全对（`openai-codex/gpt-6.2-astra`、2 个图像块、272000），
子会话也**答对了**（`no time`，置信度 0.99，还注意到图底部那行 `sample image for D11 test`）；但它把结论用
`send_message` 发给了父会话，而父会话只读 `structured_output`——于是草稿 v5 记成「白跑」，随后第二步又撞上上游 5xx。

**修复**：`REPLY_CONTRACT` 增加「提交渠道」硬要求（用 `structured_output`，不许 `send_message`/普通文本）；
代码修复要重启才生效，所以先把同样要求写进 `#T0` 题面做运行期验证。

**第二单（子会话 `d2459ffc`）——完全成功**：

- 子会话：`openai-codex/gpt-6.2-astra`、`contextWindow 272000`、**图像块 2 个**、入 9931 / 出 443 tokens；
- `structured_output` 捕获到完整 JSON（`answerCandidate: no time`，confidence 1）；
- 草稿 `#T0#v6` 在**表格白板**的「草稿区」行渲染成人话（结论候选/看到了什么/假设/死路判断）；
- 子会话正常结束（上一单那种 `failed before it finished` 没再出现）。

**结论**：派单全链路（Host → 子会话 → 原图 → 结构化产出 → 表格草稿）已打通。`REPLY_CONTRACT` 的渠道修复
要等下一次重启生效；在此之前，派单材料里带一句渠道要求即可（`#T0` 就是这么过的）。

### 5.17 QQ 通道实测（2026-12-01 23:1x）

凭据写进两处（都不进仓库）：`~/.dsh/.env`（给 `scripts/p0/qq-token.mjs` 等命令行用）与 profile 的
`whalehunt-qq.config`（运行时用，保证不依赖 .env 是否被宿主加载）。

| 检查 | 结果 |
|---|---|
| access_token | ✅ 换到了（长度 78，有效期 7200 秒） |
| 网关握手 | ✅ `READY`，527ms（`scripts/p0/qq-handshake.mjs`） |
| 入站事件 | ✅ 群里 @ 机器人后收到事件（独立监听进程实测） |

**抓到的事件名不同**：平台下发的不是文档里的 `GROUP_AT_MESSAGE_CREATE`，而是 **`GROUP_MESSAGE_CREATE`**
（机器人开了「接收所有消息」时，群里所有消息都走这个；`d.mentions[].is_you === true` 表示 @ 了机器人，
`content` 里还带着 `<@…>` 标记）。原解析器只认 `GROUP_AT_MESSAGE_CREATE`，会把这条丢掉 → 机器人不吭声。

**修复**：`src/qq/protocol.js` 两种事件都接；`GROUP_MESSAGE_CREATE` 只处理 `is_you` 的消息（否则群里每句话都接话），
正文统一剥 `<@…>` 标记。`test/qq.test.js` 钉住三种情况（@ 消息、非 @ 消息、@ 标记剥离）。

之后在真群里实测通了：机器人回执、`seen` 记到两条事件、`qq-runtime.json` 有 `lastEventType/lastReplyAt`。

### 5.18 QQ 接入主循环（2026-12-01 23:3x）

此前 QQ 通道只做"回执"：收到消息 → `handleInbound` 路由 → 回一句声明，**没有任何 agent 去解题**。
这次把主循环接上：

| 环节 | 做法 |
|---|---|
| 会话 | 用 `ctx.sessionController.createSession({ agentPreset: 'whalehunt', cwd })` 建一个**持久**会话，id 存 `qq-session.json`，重启后 `claim` 恢复 |
| 入站 | 非审批消息 → `agent.followup(content)`，正文带出处（`（QQ 群消息，来自 X）`），附图以 `{type:'image', attachment}` 原图块一起送进去 |
| 出站 | 订阅 agent 的 `session/event`，在 `turn/end` 把本回合最终文本发回群（走通道的主动消息，带节流） |
| 审批 | 群里回「过/驳回」仍由 `handleInbound` 直接落账，不叫醒 agent |
| 兜底 | `sessionController` 不可用 / 建会话失败 → 退回"只回声明"，原因写进 `qq-runtime.json.agentError` |

`qq-runtime.json` 新增 `agentReady / agentSessionId / lastWakeAt / lastAgentTurnAt / agentError`，
排查时一眼能看出"主循环起没起来、消息有没有喂进去、回合有没有跑完"。

**要生效还得重启一次 DSH**（`sessionController` 的反射读取、agent 会话创建都在启动后生效）。

## 6. 下一步建议顺序

1. **重启让 QQ 主循环生效**：然后群里 @ 鲸寻 发一道题（文字或图），它应当建档 → 写表格 → 派单 → 在群里提审。
2. **派单已闭环**（`#T0` 实测）。继续的话有两种走法：
   - 走一遍完整审批闭环：`submit_conclusion` → `propose_conclusion` → 人回「过」→ 答案册写进表格（会给 `#T0` 留一条测试答案）；
   - 直接开始第一道真题：你发题（图/链接/文字），我用 `whalehunt_new_puzzle` 建档 → 派单。
3. **浏览器**（U2）：带调试端口重启 Chrome，用 `whalehunt_browse` 抓一道真题。
4. **语料层（P3）**：先出数据源清单（U7），再建 2~3 个库。
6. **阈值校准（U6）**：一局真实比赛后调 `whalehunt-host.config.policy`。

