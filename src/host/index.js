/**
 * Host 插件入口：打开状态层、组装编排服务、把推理端口接上子会话。
 *
 * 配置（都是可选的）：
 * - `dataDir`：状态与白板落盘目录，默认 `$DSH_HOME/whalehunt`；也可用环境变量 `WHALEHUNT_DATA_DIR`。
 * - `reasonerProvider` / `reasonerModel` / `reasonerEffort`：推理子会话的路由（U11 接上后填）。
 * - `policy`：阈值与上限（U6）——`confidenceThreshold`（默认 0.7）、`stuckRounds`（8）、
 *   `maxDispatchesPerPuzzle`（12）、`approvalTimeoutMs`（30 分钟）。不配就用默认值。
 * - `board`：`local`（默认）。腾讯文档后端在 P1 接入，接口是同名的。
 *
 * 注意这里**不能**声明 `inject: ['subagents']`：Host 行是 loader 根上下文的插件，而
 * `subagents` 只在会话作用域里可解析（和 preset 里的 `tool-subagent-control` 同一个作用域）。
 * 在根上下文等它，插件会永远停在 INACTIVE、`apply` 一次都不跑。派单时的子会话端口因此
 * 由调用方（`whalehunt-tools`，preset 作用域）把自己的 ctx 传进来，见 `reasoner.js`。
 * @module @whalehunt/whalehunt/host
 */
import { createBoard } from '../board/index.js'
import { exposeOnContext, setSingleton } from '../shared/registry.js'
import { createDshReasoner } from './reasoner.js'
import { WhalehuntService } from './service.js'
import { defaultDataDir } from './state.js'

export const name = 'whalehunt-host'

/**
 * 激活 Host 插件。
 * @param {any} ctx Cordis 上下文。
 * @param {Record<string, any>} config 行配置。
 * @returns {Promise<() => void>} 清理函数。
 */
export async function apply(ctx, config = {}) {
  const dir = config.dataDir ?? process.env.WHALEHUNT_DATA_DIR ?? defaultDataDir()
  // 白板后端：没配就是 local；腾讯文档是懒连接（token 没配好不会拖挂 Host）。
  const { board } = createBoard({
    backend: config.board ?? 'local',
    dir,
    boardOptions: config.boardOptions ?? {},
  })
  // 每次 apply 都换一个新实例（不是 getSingleton 的"先到者赢"）：
  // 重载后状态层要从盘上重新读一份，推理端口的兜底 ctx 也要换成**这次**的。
  // 工具侧每次调用都从登记表现取，所以会立刻用上新的。
  const service = setSingleton('whalehunt', WhalehuntService.create({
    dir,
    board,
    reasoner: createDshReasoner(ctx, config),
    // 阈值与上限走配置（U6 要拿真实比赛的数据回来校准，硬编码就只能改代码）。
    policy: config.policy ?? {},
    // 技巧库目录（§10 技巧轨）：正式环境指向仓库里的 skills/，让 skill-filesystem 能加载。
    ...(config.skillsDir === undefined ? {} : { skillsDir: config.skillsDir }),
  }))
  const dispose = exposeOnContext(ctx, 'whalehunt', await service)
  ctx.logger?.info?.(`whalehunt: 状态目录 ${dir}`)
  return () => { dispose() }
}
