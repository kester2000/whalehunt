/**
 * 白板后端的唯一入口（§8.3）。
 *
 * 编排层只认 `BoardPort` 这一套方法（见 `test/board-contract.test.js` 的契约测试），
 * 换后端不应该改编排层一行。现有三个实现：
 * - `local`：`<数据目录>/board/*.md`，离线调试用；
 * - `tencent-sheet`：**在线表格**，一个页签一道题（当前默认，U1 的最终形态）；
 * - `tencent-docs`：智能文档，一题一页（保留，适合要长文排版的场合）。
 *
 * 注意：腾讯文档后端是**懒连接**的——构造时不碰网络，第一次读写才去读 token
 * 并连 MCP。这样 token 没配好不会把整个 Host 插件拖挂，而是在需要白板时给出
 * 一条「先跑 scripts/tencent-oauth.mjs」的明确错误。
 * @module @whalehunt/whalehunt/board
 */
import { WhaleError } from '../core/errors.js'
import { LocalBoard } from './local.js'
import { TencentDocsBoard, defaultRegistryPath } from './tencent-docs.js'
import { TencentSheetBoard, defaultSheetRegistryPath } from './tencent-sheet.js'

export { LocalBoard, TencentDocsBoard, TencentSheetBoard }

/** 已实现的后端。 */
export const BOARD_BACKENDS = Object.freeze(['local', 'tencent-docs', 'tencent-sheet'])

/**
 * 按配置造一个白板后端。
 * @param {{backend?: string, dir: string, boardOptions?: Record<string, any>}} options 后端名、数据目录与后端专属参数。
 * @returns {{board: any, backend: string}} 后端实例与名字。
 * @throws {WhaleError} 后端名字不认识时抛错（宁可启动失败，也不要悄悄换后端）。
 */
export function createBoard(options) {
  const backend = options.backend ?? 'local'
  if (backend === 'local') {
    return { board: new LocalBoard({ dir: options.dir }), backend }
  }
  if (backend === 'tencent-docs') {
    const boardOptions = options.boardOptions ?? {}
    const board = new TencentDocsBoard({
      fileId: boardOptions.fileId ?? null,
      docTitle: boardOptions.docTitle ?? '鲸寻白板',
      ...(boardOptions.tokenPath === undefined ? {} : { tokenPath: boardOptions.tokenPath }),
      registryPath: boardOptions.registryPath ?? defaultRegistryPath(options.dir),
      ...(boardOptions.mcp === undefined ? {} : { mcp: boardOptions.mcp }),
    })
    return { board, backend }
  }
  if (backend === 'tencent-sheet') {
    const boardOptions = options.boardOptions ?? {}
    const board = new TencentSheetBoard({
      fileId: boardOptions.fileId ?? null,
      title: boardOptions.title ?? '鲸寻白板',
      ...(boardOptions.tokenPath === undefined ? {} : { tokenPath: boardOptions.tokenPath }),
      registryPath: boardOptions.registryPath ?? defaultSheetRegistryPath(options.dir),
      ...(boardOptions.mcp === undefined ? {} : { mcp: boardOptions.mcp }),
    })
    return { board, backend }
  }
  throw new WhaleError(
    'BOARD_UNAVAILABLE',
    `不认识的白板后端 ${JSON.stringify(backend)}；可选：${BOARD_BACKENDS.join(' / ')}。`,
  )
}
