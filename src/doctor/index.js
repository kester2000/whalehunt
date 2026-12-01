/**
 * 自检（doctor）：把「这台 DSH 现在到底注册了哪些 LLM 路由、凭据能不能解析」写成一份报告。
 *
 * 为什么需要它：`llm.listProviders()` 只在进程内可用，而 `list_subagent_models` 那个工具
 * 会按**本会话被授权的路由**过滤（没策略时只回显父会话的模型），所以它既不能证明
 * 某条 provider 注册了、也不能证明没注册。P0 里"路由有没有起来"这件事必须直接看。
 *
 * 写法上刻意"先落盘、再探测"：一份只有 `phase: start` 的报告本身就说明 `apply` 跑过了，
 * 后面的错误不会把证据一起吞掉。
 * @module @whalehunt/whalehunt/doctor
 */
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { defaultDataDir } from '../host/state.js'

export const name = 'whalehunt-doctor'

/**
 * 取数据目录：与 Host 行用同一个回退（`$DSH_HOME/whalehunt`，没有就用 `~/.dsh/whalehunt`）。
 * Host 进程里 `DSH_HOME` 是空的，所以这里绝不能退到 cwd。
 * @param {Record<string, any>} config 行配置。
 * @returns {string} 目录。
 */
function dataDirOf(config) {
  return config.dataDir ?? process.env.WHALEHUNT_DATA_DIR ?? defaultDataDir()
}

/**
 * 取一个服务，避开 `ctx.x` 需要 inject 的限制。
 *
 * 用 reflection 的非严格读取：`ctx.reflect.get(name, false)` 不看插件有没有声明 inject、
 * 也不要求提供方 fiber 正 ACTIVE。自检的目的正是"缺了什么也要报"，所以它不能为此声明
 * inject——那样会等到依赖齐了才跑，缺东西时反而一句话都写不出来。
 * @param {any} ctx 插件上下文。
 * @param {string} name 服务名。
 * @returns {any} 服务或 undefined。
 */
function serviceOf(ctx, name) {
  try {
    return ctx.reflect?.get?.(name, false)
  } catch {
    return undefined
  }
}

/**
 * 写一份报告。
 * @param {string} dir 目录。
 * @param {Record<string, any>} report 内容。
 * @returns {Promise<void>} 完成。
 */
async function dump(dir, report) {
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'doctor.json'), `${JSON.stringify(report, null, 2)}\n`, 'utf8')
}

/**
 * 跑一次自检并落盘。
 * @param {any} ctx 插件上下文。
 * @param {Record<string, any>} config 行配置（`dataDir`、`probe`）。
 * @returns {Promise<Record<string, any>>} 报告。
 */
export async function diagnose(ctx, config = {}) {
  const dir = dataDirOf(config)
  /** @type {Record<string, any>} */
  const report = {
    at: new Date().toISOString(),
    phase: 'start',
    env: { DSH_HOME: process.env.DSH_HOME ?? null, DSH_PROFILE: process.env.DSH_PROFILE ?? null },
    providers: [],
    models: {},
    routes: {},
    credential: null,
    errors: [],
  }
  await dump(dir, report)
  try {
    const llm = serviceOf(ctx, 'llm')
    if (llm === undefined) {
      report.errors.push('没有 llm 服务（ctx.get("llm") 为空）')
    } else {
      report.providers = llm.listProviders().map(provider => ({ id: provider.id, name: provider.name }))
      for (const provider of report.providers) {
        try {
          report.models[provider.id] = (await llm.listModels(provider.id)).map(model => model.id)
        } catch (error) {
          report.errors.push(`listModels(${provider.id}) 失败：${/** @type {Error} */ (error).message}`)
        }
      }
      for (const [provider, model] of config.probe ?? []) {
        try {
          const info = await llm.resolveModelInfo(provider, model)
          report.routes[`${provider}/${model}`] = {
            ok: true,
            id: info?.id,
            name: info?.name,
            input: info?.inputModalities ?? info?.input ?? null,
          }
        } catch (error) {
          report.routes[`${provider}/${model}`] = { ok: false, error: /** @type {Error} */ (error).message }
        }
      }
    }
  } catch (error) {
    report.errors.push(`探测失败：${/** @type {Error} */ (error).message}`)
  }
  try {
    const presets = serviceOf(ctx, 'agentPresets')
    if (typeof presets?.list === 'function') {
      report.presets = await presets.list()
      report.presetDefault = (() => {
        try {
          return presets.defaultId ?? null
        } catch {
          return null
        }
      })()
      report.whalehuntPreset = report.presets.find(row => row.id === 'whalehunt') ?? null
    } else {
      report.errors.push('没有 agentPresets 服务，跳过了 preset roster 检查')
    }
  } catch (error) {
    report.errors.push(`列举 preset 失败：${/** @type {Error} */ (error).message}`)
  }
  try {
    const credentials = serviceOf(ctx, 'credentials')
    if (typeof credentials?.describe === 'function') {
      report.credential = await credentials.describe(config.credentialRef ?? 'GLM_API_KEY')
    } else {
      report.errors.push('没有 credentials 服务，跳过了凭据检查')
    }
  } catch (error) {
    report.errors.push(`describe 凭据失败：${/** @type {Error} */ (error).message}`)
  }
  report.phase = 'done'
  await dump(dir, report)
  try {
    ctx.logger?.info?.(`whalehunt-doctor: 路由 ${report.providers.map(provider => provider.id).join(', ') || '(none)'}`)
  } catch {
    // 日志失败不影响报告。
  }
  return report
}

/**
 * 激活自检。
 * @param {any} ctx 插件上下文。
 * @param {Record<string, any>} config 行配置。
 * @returns {Promise<void>} 完成。
 */
export async function apply(ctx, config = {}) {
  try {
    await diagnose(ctx, config)
  } catch (error) {
    // 自检绝不能把宿主拖下去：失败就写一份错误报告。
    try {
      await dump(dataDirOf(config), { at: new Date().toISOString(), phase: 'failed', errors: [/** @type {Error} */ (error).message] })
    } catch {
      // 连报告都写不了，只能认了。
    }
  }
}
