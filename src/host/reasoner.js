/**
 * 推理子会话端口（D11、§7.3）。
 *
 * 这一层是**唯一**碰 `ctx.subagents` 的地方；编排层只认 `{dispatch}` 这个形状，
 * 所以 U11（GPT 路由没接上）不会污染其它代码——接上以后只改这个文件。
 * @module @whalehunt/whalehunt/host/reasoner
 */
import { WhaleError } from '../core/errors.js'
import { REPLY_CONTRACT, renderBrief, renderStructuredReply } from '../core/brief.js'
import { getSingleton } from '../shared/registry.js'

/**
 * 子会话必须返回的结构。字段与 {@link REPLY_CONTRACT} 一致，宽松以便模型填。
 *
 * 只用 DSH `assertObjectJsonSchema` 支持的子集：单个 `type` 字符串、
 * `properties`/`required`/`additionalProperties`、`items`、`enum`/`const`，以及
 * "恰好命中一支"的 `oneOf`（且 `oneOf` 旁边不许挂别的约束关键字）。
 * 所以 `answerCandidate` 的可空用 `oneOf: [object, null]` 表达——写 `type: ['object','null']`
 * 会被直接拒绝（`type arrays are not supported`）。
 */
export const REPLY_SCHEMA = Object.freeze({
  type: 'object',
  additionalProperties: true,
  properties: {
    expect: { type: 'string' },
    sawWhat: { type: 'array', items: { type: 'string' } },
    hypotheses: { type: 'array', items: { type: 'object', additionalProperties: true } },
    answerCandidate: {
      oneOf: [
        { type: 'object', additionalProperties: true },
        { type: 'null' },
      ],
    },
    usedAnswers: { type: 'array', items: { type: 'string' } },
    priorAttemptsStatus: { type: 'array', items: { type: 'object', additionalProperties: true } },
    anomalies: { type: 'array', items: { type: 'string' } },
  },
  required: ['anomalies'],
})

/**
 * 附件登记表：QQ 通道把落盘后的图片引用登记在这里，派单时按 `附件:名称` 取回**原图**。
 * 没有登记就是没有原图——这时宁可报缺，也不许用一段文字描述冒充（R16）。
 * @returns {Map<string, Record<string, any>>} 登记表。
 */
export function attachmentRegistry() {
  return getSingleton('whalehunt:attachments', () => new Map())
}

/**
 * 组装派单的输入内容：文字契约 + 原图块。
 * @param {Record<string, any>} brief 已校验的 Brief。
 * @returns {Promise<{content: Array<Record<string, any>>, anomalies: string[]}>} 内容块与缺件说明。
 */
export async function buildPromptContent(brief) {
  /** @type {Array<Record<string, any>>} */
  const content = [{ type: 'text', text: `${renderBrief(brief)}\n\n${REPLY_CONTRACT}` }]
  const anomalies = []
  // 主循环派单前已经把 文档:/草稿: 引用解析成正文，这里直接附在 Brief 后面。
  for (const item of brief.resolvedMaterials ?? []) {
    if (item.ok !== true) {
      anomalies.push(`${item.ref} 没解析到正文：${item.note ?? '原因未知'}`)
      continue
    }
    const tail = item.note === undefined || item.note === '' ? '' : `\n（${item.note}）`
    content.push({ type: 'text', text: `【材料 ${item.ref}】\n${item.text}${tail}` })
  }
  const registry = attachmentRegistry()
  for (const material of brief.materials) {
    if (material.kind !== 'image') continue
    const name = material.ref.slice('附件:'.length)
    const ref = registry.get(name)
    if (ref === undefined) {
      anomalies.push(`附件 ${name} 没有登记到原始附件引用，这次派单缺图。`)
      continue
    }
    content.push({ type: 'image', attachment: ref })
  }
  return { content, anomalies }
}

/**
 * 把子会话结果折成编排层要的形状。
 * @param {Record<string, any>} started `startActivation` 的返回。
 * @param {Record<string, any>} result `started.result` 的结果。
 * @returns {Record<string, any>} 派单结果。
 */
export function toDispatchReply(started, result) {
  const structured = result?.structured ?? null
  const spoken = Array.isArray(result?.output)
    ? result.output.filter(block => block?.type === 'text').map(block => block.text).join('\n').trim()
    : ''
  // 子会话常常只调 structured_output、不产文本；这时必须自己渲染，否则白板上只剩占位。
  const text = spoken !== '' ? spoken : renderStructuredReply(structured)
  const hasCandidate = structured?.answerCandidate != null
  return {
    sourceId: String(started?.childId ?? started?.name ?? 'sa-unknown'),
    text: text === '' ? '（子会话没有返回文本，也没有结构化结果——这一单白跑了，先别写结论。）' : text,
    structured,
    produced: hasCandidate ? 'answer_candidate' : 'hypothesis',
    newHypothesis: (structured?.hypotheses ?? []).length > 0 || hasCandidate,
    anomalies: structured?.anomalies ?? [],
    notes: [],
    tokens: 0,
  }
}

/**
 * 按扩展名猜媒体类型。猜不到就给 `application/octet-stream`，让下游自己拒绝。
 * @param {string} path 文件路径。
 * @returns {string} media type。
 */
export function guessMediaType(path) {
  const lower = String(path).toLowerCase()
  if (lower.endsWith('.png')) return 'image/png'
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg'
  if (lower.endsWith('.webp')) return 'image/webp'
  if (lower.endsWith('.gif')) return 'image/gif'
  return 'application/octet-stream'
}

/**
 * 把一张本地图片登记成「原图附件」，好让派单里能写 `附件:<name>`。
 *
 * 这是 D11 的关键入口：**只有真的走了 `ctx.attachments.saveImage` 的图**，
 * 才会变成模型请求里的图像块。把文件路径塞给子会话是没用的——它读不到你的磁盘。
 * @param {any} ctx 插件上下文（需要 `ctx.attachments`）。
 * @param {{path: string, name?: string}} input 本地文件与附件名。
 * @returns {Promise<{name: string, ref: string, bytes: number, mediaType: string}>} 登记结果。
 */
export async function saveLocalImage(ctx, input) {
  const { readFile } = await import('node:fs/promises')
  const path = String(input.path ?? '')
  if (path === '') throw new WhaleError('INVALID_BRIEF', '要登记图片得给本地文件路径。')
  const attachments = ctx?.attachments
  const saveImage = attachments?.saveImage
  if (typeof saveImage !== 'function') {
    throw new WhaleError('NO_ATTACHMENTS', '这个 Host 里没有 attachments 服务，没法把图片变成模型能看的图像块。')
  }
  const bytes = await readFile(path)
  const mediaType = guessMediaType(path)
  if (!mediaType.startsWith('image/')) {
    throw new WhaleError('INVALID_BRIEF', `${path} 看起来不是图片（${mediaType}）。目前只支持 png/jpg/webp/gif。`)
  }
  const name = (input.name === undefined || input.name === ''
    ? `img${Date.now()}`
    : String(input.name)).replace(/[^0-9A-Za-z_-]/g, '')
  const ref = await saveImage.call(attachments, { data: new Uint8Array(bytes), mediaType, name })
  attachmentRegistry().set(name, ref)
  return { name, ref: `附件:${name}`, bytes: bytes.length, mediaType }
}

/**
 * 子会话在树里的名字：题号去掉符号、转小写，前缀 q（`#T1` → `qt1`）。
 *
 * DSH 对名字有硬约束：1–32 个字符、只允许小写字母/数字/连字符、必须以字母开头、
 * 不能是保留名 `lead`。所以 `#T1` 不能直接变成 `qT1`（大写 T 会被拒：INVALID_AGENT_NAME）。
 * @param {string} puzzleId 题号。
 * @returns {string} 符合 DSH 规则的子会话名。
 */
export function childName(puzzleId) {
  const cleaned = String(puzzleId).toLowerCase().replace(/[^a-z0-9]/g, '')
  return `q${cleaned === '' ? 'x' : cleaned}`.slice(0, 32)
}

/**
 * 起一个有名字的子会话；名字冲突或不合规时逐级退让，最终退回匿名（`agent-N`）。
 *
 * 名字在"同一个父的兄弟之间"必须唯一，所以同一道题第二次派单会撞名。
 * 撞名时不该让整次派单失败——可读名字只是便利，不是正确性要求。
 * @param {any} subagents 子会话服务。
 * @param {Record<string, any>} spec 除 `name` 外的启动参数。
 * @param {string} base 期望的名字。
 * @returns {Promise<Record<string, any>>} `startActivation` 的返回。
 */
async function startNamed(subagents, spec, base) {
  for (let attempt = 0; attempt <= 2; attempt += 1) {
    const name = attempt === 0 ? base : `${base}-${attempt + 1}`
    try {
      return await subagents.startActivation({ ...spec, name })
    } catch (error) {
      const code = /** @type {any} */ (error)?.code
      if (code !== 'DUPLICATE_AGENT_NAME' && code !== 'INVALID_AGENT_NAME') throw error
    }
  }
  return subagents.startActivation(spec)
}

/**
 * 建一个基于 DSH 子会话的推理端口。
 *
 * 关键点：`ctx.subagents` 只有**声明过 `inject` 的插件上下文**读得到，而且 `subagents`
 * 只在会话作用域里可解析。Host 行在 loader 根上下文，所以它自己的 `ctx` 拿不到；
 * 真正的调用方是 preset 里的 `whalehunt-tools`（和 `tool-subagent-control` 同作用域），
 * 它把 `ctx` 一起传进来，这里优先用调用方的上下文，Host 的只作兜底。
 * @param {any} ctx 插件上下文（Host 行的根上下文，兜底用）。
 * @param {{reasonerProvider?: string, reasonerModel?: string, reasonerEffort?: string}} [config] 路由配置。
 * @returns {{dispatch: (input: {brief: Record<string, any>, agent?: any, signal?: any, ctx?: any}) => Promise<Record<string, any>>}} 端口。
 */
export function createDshReasoner(ctx, config = {}) {
  return {
    async dispatch({ brief, agent, signal, ctx: callerCtx }) {
      let subagents
      try {
        // 先试调用方（会话作用域，已声明 inject），再退回 Host 自己的上下文。
        subagents = callerCtx?.subagents ?? ctx.subagents
      } catch (error) {
        throw new WhaleError(
          'NO_REASONER',
          `拿不到 subagents 服务（${/** @type {Error} */ (error).message}）：派单需要会话作用域的上下文。`,
        )
      }
      if (subagents === undefined || typeof subagents.startActivation !== 'function') {
        throw new WhaleError('NO_REASONER', '这个 Host 里没有 subagents 服务，派单没法建立推理子会话。')
      }
      if (agent === undefined) {
        throw new WhaleError('NO_REASONER', '派单需要当前会话的 agent（工具调用里带了 exec.agent 才有）。')
      }
      const provider = config.reasonerProvider
      const model = config.reasonerModel
      if (typeof provider !== 'string' || typeof model !== 'string') {
        throw new WhaleError(
          'NO_REASONER',
          '推理子会话还没有配置路由（U11）：在 Host 插件配置里给 reasonerProvider / reasonerModel，'
          + '并在 Models 设置里启用一个多模态 provider。没接上之前我不会自己下结论。',
        )
      }
      const { content, anomalies } = await buildPromptContent(brief)
      const started = await startNamed(subagents, {
        provider: 'spawn',
        // 给子会话一个可读名字：它才会以「父/子」的形式出现在 subagent 树里。
        // 没名字的子会话在界面上几乎不可见，人只能去翻 session 日志。
        label: `whalehunt ${brief.puzzleId}`,
        delivery: 'parent',
        prompt: content,
        parent: agent,
        signal,
        agentOptions: {
          provider,
          model,
          ...(config.reasonerEffort === undefined ? {} : { reasoningEffort: config.reasonerEffort }),
        },
        outputSchema: REPLY_SCHEMA,
      }, childName(brief.puzzleId))
      const result = await started.result
      const reply = toDispatchReply(started, result)
      if (anomalies.length > 0) reply.anomalies = [...reply.anomalies, ...anomalies]
      if (result?.diagnostic) reply.notes = [String(result.diagnostic)]
      return reply
    },
  }
}
