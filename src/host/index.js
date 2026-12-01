/**
 * Host 插件入口：打开按群分租户的数据层，把推理端口接上子会话。
 *
 * 配置（都是可选的）：
 * - `dataDir`：状态与白板落盘目录，默认 `$DSH_HOME/whalehunt`；也可用环境变量 `WHALEHUNT_DATA_DIR`。
 *   每个群一个子目录（`groups/<群id指纹>/`），见 `tenants.js`。
 * - `reasonerProvider` / `reasonerModel` / `reasonerEffort`：推理子会话的路由（U11 接上后填）。
 * - `policy`：阈值与上限（U6）——`confidenceThreshold`（默认 0.7）、`stuckRounds`（8）、
 *   `maxDispatchesPerPuzzle`（12）、`approvalTimeoutMs`（30 分钟）。不配就用默认值。
 * - `board`：`local`（默认）。腾讯在线表格在群里 `/配置` 之后按群生效。
 *
 * 注意这里**不能**声明 `inject: ['subagents']`：Host 行是 loader 根上下文的插件，而
 * `subagents` 只在会话作用域里可解析（和 preset 里的 `tool-subagent-control` 同一个作用域）。
 * 在根上下文等它，插件会永远停在 INACTIVE、`apply` 一次都不跑。派单时的子会话端口因此
 * 由调用方（`whalehunt-tools`，preset 作用域）把自己的 ctx 传进来，见 `reasoner.js`。
 * @module @whalehunt/whalehunt/host
 */
import { exposeOnContext, setSingleton } from '../shared/registry.js'
import { createDshReasoner } from './reasoner.js'
import { defaultDataDir } from './state.js'
import { createServiceProxy, TenantRegistry } from './tenants.js'

export const name = 'whalehunt-host'

/**
 * 激活 Host 插件。
 * @param {any} ctx Cordis 上下文。
 * @param {Record<string, any>} config 行配置。
 * @returns {Promise<() => void>} 清理函数。
 */
export async function apply(ctx, config = {}) {
  const dir = config.dataDir ?? process.env.WHALEHUNT_DATA_DIR ?? defaultDataDir()
  const registry = new TenantRegistry({
    root: dir,
    // 后端仍由 profile 决定：群里 /配置 只决定"用哪张表"，不决定"用哪种白板"。
    backend: config.board ?? 'local',
    boardOptions: config.boardOptions ?? {},
    reasoner: createDshReasoner(ctx, config),
    policy: config.policy ?? {},
    ...(config.skillsDir === undefined ? {} : { skillsDir: config.skillsDir }),
  })
  // 盘上已有的群在启动时恢复：配置、状态、白板注册表都在各自目录里。
  const restored = await registry.load()
  // 工具面仍然写 `peekSingleton('whalehunt')`：交给它一个"转发到当前群"的代理，
  // 这样 18 个工具一行都不用改，也不会把 A 群的东西写进 B 群的表里。
  const service = createServiceProxy(registry)
  setSingleton('whalehunt', service)
  setSingleton('whalehunt:tenants', registry)
  const dispose = exposeOnContext(ctx, 'whalehunt', service)
  ctx.logger?.info?.(`whalehunt: 数据目录 ${dir}（按群分租户，已恢复 ${restored.length} 个群）`)
  return () => { dispose() }
}
