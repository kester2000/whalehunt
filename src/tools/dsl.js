/**
 * 工具定义的最小 DSL。
 *
 * 为什么自己写而不 import `@deepseek-ai/dsh-tools` 的 `defineTool`：
 * 这个 bundle 要能在 profile 里**零依赖安装**。内置包虽然号称从 dsh 安装目录解析，
 * 但一旦解析失败，整个插件模块加载失败、所有工具一起消失，排查成本远高于这 60 行编译。
 * 我们只用到 DSL 的一个子集：标量 / 数组 / 嵌套对象 / enum / required，
 * 编译结果就是 register() 期望的原始 JSON Schema（`required` 是数组，写在 object 上）。
 * @module @whalehunt/whalehunt/tools/dsl
 */

/** 标量类型直通表。 */
const SCALARS = new Set(['string', 'integer', 'number', 'boolean', 'null'])

/**
 * 把"参数名 → 节点"的授权 DSL 编译成原始 JSON Schema。
 * @param {Record<string, any>} parameters 参数表；每个节点的 `required: true` 会被提到 `required` 数组里。
 * @returns {{type: 'object', additionalProperties: false, properties: Record<string, any>, required: string[]}} JSON Schema。
 */
export function compileParameters(parameters) {
  /** @type {Record<string, any>} */
  const properties = {}
  /** @type {string[]} */
  const required = []
  for (const [name, spec] of Object.entries(parameters ?? {})) {
    if (spec.required === true) required.push(name)
    properties[name] = compileNode(spec)
  }
  return {
    type: 'object',
    additionalProperties: false,
    properties,
    ...(required.length > 0 ? { required } : {}),
  }
}

/**
 * 编译单个 schema 节点。
 * @param {Record<string, any>} spec 授权 DSL 节点。
 * @returns {Record<string, any>} JSON Schema 节点。
 */
export function compileNode(spec) {
  if (spec === null || typeof spec !== 'object') throw new TypeError('schema 节点必须是对象')
  const { required: _ignored, description, ...rest } = spec
  const node = {}
  if (description !== undefined) node.description = description
  if (rest.enum !== undefined) {
    node.enum = rest.enum
    return node
  }
  if (rest.const !== undefined) {
    node.const = rest.const
    return node
  }
  const type = rest.type
  if (type === 'array') {
    node.type = 'array'
    node.items = compileNode(rest.items ?? { type: 'string' })
    return node
  }
  if (type === 'object') {
    const compiled = compileParameters(rest.properties ?? {})
    node.type = 'object'
    node.properties = compiled.properties
    if (compiled.required !== undefined) node.required = compiled.required
    node.additionalProperties = rest.additionalProperties === true
    return node
  }
  if (SCALARS.has(type)) {
    node.type = type
    return node
  }
  if (type === 'json') {
    // 自由 JSON：任何值。
    node.type = ['object', 'array', 'string', 'number', 'boolean', 'null']
    return node
  }
  throw new TypeError(`不支持的 schema type：${String(type)}`)
}

/**
 * 定义一个工具。返回值可以直接交给 `ctx.tools.register(...)`。
 *
 * 与官方 `defineTool` 的差别只有两处，都是有意为之：
 * 1. 不做参数预校验——每个工具在 `execute` 里用自己的领域校验器报中文原因，模型更容易改对；
 * 2. 不做 `presentationMeta` 投影。
 * @param {{
 *   name: string,
 *   description: string,
 *   parameters?: Record<string, any>,
 *   output: {schema: Record<string, any>, render: (args: any, value: any) => any[]},
 *   execute: (args: any, exec: any) => Promise<any>|any,
 *   timeoutMs?: number,
 *   isConcurrencySafe?: (args: any) => boolean,
 *   presentCall?: (args: any) => any,
 * }} options 工具定义。
 * @returns {Record<string, any>} register() 接受的工具定义。
 */
export function defineTool(options) {
  if (typeof options.name !== 'string' || options.name === '') throw new TypeError('工具必须有 name')
  if (typeof options.description !== 'string' || options.description === '') throw new TypeError(`工具 ${options.name} 必须有 description`)
  if (typeof options.execute !== 'function') throw new TypeError(`工具 ${options.name} 必须有 execute`)
  const output = options.output
  if (output === undefined || typeof output.render !== 'function' || output.schema === undefined) {
    throw new TypeError(`工具 ${options.name} 必须声明 output { schema, render }`)
  }
  return {
    name: options.name,
    description: options.description,
    parameters: compileParameters(options.parameters ?? {}),
    output: { schema: output.schema, render: output.render },
    execute: options.execute,
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    ...(options.isConcurrencySafe === undefined ? {} : { isConcurrencySafe: options.isConcurrencySafe }),
    ...(options.presentCall === undefined ? {} : { presentCall: options.presentCall }),
  }
}

/**
 * 生成一段文本内容块（工具结果最常见的形状）。
 * @param {string} text 文本。
 * @returns {Array<{type: 'text', text: string}>} 内容块数组。
 */
export function textBlock(text) {
  return [{ type: 'text', text }]
}

/**
 * 把若干段文本拼成一段内容块。
 * @param {Array<string|null|undefined>} parts 片段；空值会被丢掉。
 * @returns {Array<{type: 'text', text: string}>} 内容块数组。
 */
export function textBlocks(...parts) {
  return textBlock(parts.filter(part => typeof part === 'string' && part !== '').join('\n\n'))
}
