/**
 * 白板后端的唯一入口（§8.3）。
 *
 * 编排层只认 `BoardPort` 这一套方法（见 `test/board-contract.test.js` 的契约测试），
 * 换后端不应该改编排层一行。现在只有 `local`；腾讯文档要等你连上连接器、
 * 把节点粒度（U1）定下来之后再实现——**在此之前不会静默回退到本地文件**。
 * @module @whalehunt/whalehunt/board
 */
import { WhaleError } from '../core/errors.js'
import { LocalBoard } from './local.js'

export { LocalBoard }

/** 已实现的后端。 */
export const BOARD_BACKENDS = Object.freeze(['local'])

/**
 * 按配置造一个白板后端。
 * @param {{backend?: string, dir: string}} options 后端名与数据目录。
 * @returns {{board: any, backend: string}} 后端实例与名字。
 * @throws {WhaleError} 后端未实现或名字不认识时抛错（宁可启动失败，也不要悄悄换后端）。
 */
export function createBoard(options) {
  const backend = options.backend ?? 'local'
  if (backend === 'local') {
    return { board: new LocalBoard({ dir: options.dir }), backend }
  }
  if (backend === 'tencent-docs') {
    throw new WhaleError(
      'BOARD_UNAVAILABLE',
      '腾讯文档白板后端还没实现（U1）：先在 DSH 的插件页连上腾讯文档连接器，'
      + '确认「一道题一个文档」还是「同文档双区块」之后再接。在此之前请用 board: local。',
    )
  }
  throw new WhaleError(
    'BOARD_UNAVAILABLE',
    `不认识的白板后端 ${JSON.stringify(backend)}；可选：${BOARD_BACKENDS.join(' / ')}。`,
  )
}
