# 接入外部模型（推理子会话的路由，U11）

> **2026-12-01 更正（本机实测）**：本文下面的「自定义 `glm` provider」在本机 DSH 构建
> （desktop-runtime `0.2.1-rc.3`）里**注册不出来**——provider 适配器是编译进 pi-ai 的模块，
> `providers` 里新起的 id 没有适配器，`resolveModelInfo` 直接报 `no adapter registered for provider "glm"`。
> 本机实际路由已改为内置的 `openai-codex` + 手写模型声明 `gpt-6.2-astra`（ChatGPT 订阅 OAuth，
> 支持 text+image，contextWindow 272000），覆盖写在 profile 的 `cordis.patch.yml`。
> 下文的 GLM 段落只作为「如果这个构建以后支持自定义 provider」的历史参考。

设计书 §7 要求推理子会话跑一个**多模态强模型**（原图直发）。DSH 已内置 `@deepseek-ai/dsh-llm-pi-ai`，它默认是 zero-route（零路由）待命状态，给它一条 provider profile 就能用——**不需要写插件代码**。

## 1. 当前配置（2026-12-01 已落盘，待一次 DSH 重启生效）

| 项 | 值 |
|---|---|
| provider 名 | `glm` |
| 协议 | `openai-completions` |
| baseURL | `https://open.bigmodel.cn/api/coding/paas/v4` |
| 模型 | `glm-5.4`（`input: ['text','image']`） |
| 凭据 | `.credentials.yaml` 的 `refs.GLM_API_KEY`（coding-plan key，已实测可换到 token） |
| 鲸寻侧 | `whalehunt-host.config.reasonerProvider: glm` / `reasonerModel: glm-5.4` |

写在哪：
- provider 定义 → `%DSH_HOME%/profiles/desktop/cordis.patch.yml`（覆盖 `llm-pi-ai` 行的 config，**整体替换不深合并**）
- key → `%DSH_HOME%/.credentials.yaml` 的 `refs`（凭据文件热加载，不需要重启）
- 路由指向 → 本仓库 `cordis.patch.yml` 的 `whalehunt-host.config`

## 2. 已实测的事实（不是推断）

| 检查 | 结果 |
|---|---|
| coding-plan key 换模型列表 | `GET /api/coding/paas/v4/models` → **HTTP 200**，13 个模型 |
| 模型清单 | `glm-4.5 / 4.5-air / 4.6 / 4.7 / glm-5 / 5-turbo / 5.1 / 5.2 / 5.3 / 5.3-flash / 5.3-flashx / 5.3-flashx-legal / **glm-5.4**` |
| `glm-5.4` 文本对话 | HTTP 200（返回带 `reasoning_content`，是思考型模型） |
| `glm-5.4` **看图** | HTTP 200，240×240 纯红方块 → 回答「红色」。**原图直发可行（D11 成立）** |
| 模型元信息 | `/models` 只给 id/created/owned_by，**没有** contextWindow / maxTokens |

因为拿不到上下文与输出上限，配置里**故意不填** `contextWindow` / `maxTokens`，交给 pi-ai 的默认值（`defaultContextWindow` / `defaultMaxTokens`）。宁可吃默认值，也不要编一个数字。

注意一个坑：coding plan 会做模型映射——请求 `glm-4.7` 实际由 `glm-5.3-flash` 服务，请求 `glm-5` 由 `glm-5.3` 服务。`glm-5.4` 请求由 `glm-5.4` 服务（响应体 `model` 字段原样返回）。所以别用别的名字去"借用"GLM-5.4。

## 3. 为什么还差一次重启

`providers` 在 schema 里是 `z.dict(profile).default({}).volatile()`。实测：把 provider 写进 profile patch、甚至对 `include:llm-pi-ai` 那一行做 disable→enable 强制重挂，`list_subagent_models` 仍然只有 `deepseek-account`——**patch 层是启动时组装的，运行中的进程不会重读**。

所以：关掉 DSH 再打开一次。重启后 `list_subagent_models` 应出现 `glm`，那才算路由真的注册上了。

## 4. 重启后要验的三件事

1. `list_subagent_models` 出现 `glm`（否则是 config 被拒，去 Plugins 页看 `llm-pi-ai` 的诊断）。
2. 新开一个「鲸寻」会话，`whalehunt_dispatch` 派一次单，看子会话有没有真的跑起来。
3. **验原图直发**（D11/R16）：从子会话日志确认它收到的是**图像块**，不是一段文字描述。只看到"派单成功"不算验过。

## 5. 被排除的组合（历史记录）

第一版给的 key（`e202c819…`，id 段 31 位、整串 48 位）在以下端点全部 `HTTP 401 身份验证失败`：

`open.bigmodel.cn/api/paas/v4`、`api.z.ai/api/paas/v4`、`api.z.ai/api/coding/paas/v4`、`open.bigmodel.cn/api/coding/paas/v4`、两家的 `/api/anthropic/v1/messages`（Bearer 与 `x-api-key` 都试过）、以及智谱老式 HMAC-JWT 签名。

换 coding-plan key（id 段 32 位、整串 49 位）后全部正常——所以**key 的长度/来源是这次排查的关键线索**，以后遇到 401 先数位数。

## 6. 备选：先用 DeepSeek 当推理模型

若 GLM 一时不可用，可以把 `reasonerProvider`/`reasonerModel` 指向 `deepseek-account`：整条链路（派单 → 子会话 → 结构化结论 → 来源校验）立刻可验，DeepSeek 也识图。代价是 §7.1 的"两个模型"退化成同模型的两个角色。切换只改 Host 两行，代码不动。
