# 设计书 → 代码映射

> 读设计书时想找"这句话落在了哪个文件"，看这张表。表里没有的章节，就是**还没实现**的。

| 设计书 | 代码 | 备注 |
|---|---|---|
| §2 D1–D2 通道推式 | `src/qq/index.js` | 待实现握手 |
| §2 D3–D5 本体/插件/复用 | `package.json` + `cordis.patch.yml` | 一个 bundle，四行插件 + 一个 preset |
| §2 D7–D9 白板三段式、审批 | `src/core/template.js`、`src/core/approval.js`、`src/host/service.js` | |
| §2 D10–D12 模型分工、图片原图 | `src/preset/persona.js`、`src/core/brief.js`、`src/host/reasoner.js` | 路由阻塞在 U11 |
| §2 D13–D15 浏览器/语料边界 | `src/corpus/index.js` | 语料 0 个库 |
| §2 D16 路由 | `src/core/routing.js` | 标签 > 引用 > 模型猜 > 不猜 |
| §2 D17 人人平等 | `src/host/service.js`（留痕戳） | |
| §2 D18 卡壳降级 | `src/core/budget.js` | |
| §2 D19 Host 最小强一致 | `src/host/state.js` | 单文档 + 事务（见 status.md D-1） |
| §2 D20 非常驻 | — | 不做守护进程，符合"不做" |
| §2 D21–D22 双轨沉淀、工具升格 | `src/core/ideas.js`（`已升skill`） | 提案流程未做 |
| §2 D23 结论来源 | `src/core/conclusion.js` | 工具层强制 |
| §2 D24 答案册 + 回填同审 | `src/core/ledger.js`、`src/host/service.js` | 一次事务 |
| R18 一致性校验 | `whalehunt_check_consistency` + `src/core/template.js: parseConclusionRows` | 主区结论 vs 答案册 |
| §2 D25 meta 一等题型 | `src/core/template.js`（META_SECTIONS）、`whalehunt_answers_for_round` | |
| §2 D26 随笔按需推 | `src/core/ideas.js` | |
| §3 分层 | `src/{core,host,board,tools,preset}` | 通道不知道题，编排不知道谜 |
| §4.1 qq 插件 | `src/qq/protocol.js`（协议纯函数）+ `src/qq/client.js`（网关状态机）+ `src/qq/index.js`（插件接线） | 握手/心跳/重连/入站图片落盘已实现；缺凭据实测 |
| §4.2 编排层四类状态 | `src/host/state.js` | `bindings/approvals/seen/budgets` |
| §4.3 两角色 | `src/preset/persona.js`、`src/host/reasoner.js` | |
| §4.4 工具面 | `src/tools/index.js`（19 个工具） | 新增 `whalehunt_board_images`：把题图真的插进表格（人看得见），`附件:名` 只留给派单 |
| §4.5 指令层（D27/D30/D31） | `src/core/command.js`、`src/host/commands.js`、`src/qq/index.js` | 斜杠指令、闸门、长任务先回收到、待审提醒搭回执 |
| §4.5 每群租户（D28） | `src/host/tenants.js`、`src/core/tenant-config.js` | `groups/<群id指纹>/`，每群一份 state/config |
| §4.5 题名主键（D29） | `src/core/puzzle-key.js`、`src/core/puzzle-id.js`（`normalizePuzzleId` 两种形状并存） | `#题名` 是身份；表格页签直接用题名（`tabTitleOf`，≤31 字截断、同名 `-2`） |
| §4.5 分区由人维护（D29） | `board.readIndex()` + 「题目总表」分区列 + `service.applyIndexRounds` | 三后端契约：文档后端明确返回空 |
| §4.4 / D13 浏览器 | `src/browser/cdp.js`、`src/browser/index.js`、`src/browser/launch.js`、工具 `whalehunt_browse` | 协议层有测试；接管需要调试端口，默认配置会在端点不通时自动拉起本地 Edge |
| §5.1 取题（浏览器那一步） | `whalehunt_browse` 的 `open`/`read` | 返回文字 + 交互元素 + iframe 告警 |
| §5.1 开新题 | `whalehunt_new_puzzle` | 免审 |
| §5.2 一轮推理 | `src/preset/persona.js`（判断表）、`whalehunt_dispatch` | |
| §5.3 审核与回填 | `whalehunt_propose_conclusion` + `whalehunt_answer_approval` | 两处落笔 |
| §5.4 一题收尾 | `whalehunt_close_puzzle` + `src/core/skill.js` | 过程轨进「收尾」节，技巧进草稿区；skill 文件待人审 |
| §10 经验沉淀 | `src/core/skill.js`（草稿）+ `whalehunt_close_puzzle` / `whalehunt_review_skill`（审后落盘） | 同名不覆盖；随笔「已升skill」联动未做 |
| §6.7 `SkillDraft` | `src/core/skill.js` | 三条门槛强制，`renderSkillFile` 已写，落盘待人审 |
| §5.5 meta 从答案册起手 | `whalehunt_dispatch`（`metaRound`） | 答案集由工具取，不许手抄 |
| §5.6 随笔 | `whalehunt_note_idea`、`service.prepareIdeas` | |
| §6.1 `InboundEvent` | `src/core/events.js` | 图片必须已落盘 |
| §6.2 `Brief` | `src/core/brief.js` `buildBrief` | 五条硬约束逐个校验 |
| §6.3 `Outcome` | `src/core/brief.js` `buildOutcome` | `anomalies` 必填 |
| §6.4 `DraftBlock` | `src/core/draft.js` | |
| §6.5 `ApprovalRecord` | `src/core/approval.js` | 幂等 + 驳回必须带理由 |
| §6.6 `CorpusQuery/Result` | `src/core/corpus.js` | `source` 必填、空结果必须解释 |
| §6.7 `SkillDraft` | 🟡 随笔的 `已升skill` 状态 | 文件模板未落 |
| §6.8 `AnswerEntry` | `src/core/ledger.js` | 只增不改 |
| §6.9 `IdeaEntry` | `src/core/ideas.js` | |
| §7.3 派单规则 | `src/core/budget.js` | 六条规则枚举化 |
| §7.4 图片策略 | `src/host/reasoner.js`（`attachmentRegistry` / `imagePathRegistry`）、`src/browser/index.js`（落盘+登记）、`whalehunt_board_images` | 原图直发；白板上的图必须是真图（`tencent-sheet.insertPuzzleImages`，按像素定行高） |
| §7.5 结构性约束 | `src/core/conclusion.js` | |
| §8.1 题页模板 | `src/core/template.js` `renderPuzzlePage` | 表格后端的题页是另一套排布：顶部题名/链接/状态，题面一行一段，题面图紧跟题面（`sheetSections`/`writeParagraphRows`） |
| §8.1 图片尺寸 | `src/core/image-size.js` | PNG/JPEG/GIF/WebP/BMP 文件头；表格图片按单元格等比缩放，行高=像素高度 |
| §8.2 人的思路 vs 理解 | 题页两节 | |
| §8.3 草稿区物理形态 | `src/board/index.js`（`createBoard`）+ `src/board/local.js` | 契约测试 `test/board-contract.test.js`；腾讯文档后端在 U1 之后实现 |
| §8.4 写入分级 | `SECTION_POLICY` + `sectionPolicy` | 工具层强制 |
| §8.5 答案册页 | `renderLedgerPage` | 空缺显式留行 |
| §8.6 随笔页 | `renderIdeaPage` | |
| §9 语料 | `src/core/corpus.js` + `src/corpus/index.js` | P3 |
| §10 经验沉淀 | 🟡 | |
| §11 R1–R19 | 见每张表旁的 `R#` 注释 | 大部分在 core 里有对应校验 |
| §13 P0 | `scripts/p0/run.mjs`、`scripts/p0/qq-token.mjs` | 7 项探针：核心/闭环/bundle/路由/QQ/腾讯文档/CDP |
| §13 P1 | 已达成（本机闭环） | 腾讯文档后端未换 |
| §13 P2 | 派单链路已搭，续接未做（D-4） | |
| §14 U1–U15 | `docs/status.md` §3 | |
