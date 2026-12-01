/**
 * 语料层的 Host 半边：注册表 + 目录（§9、D14）。
 *
 * 真正的检索在 P3 落（U7 的数据源清单还没出），但**契约现在就生效**：
 * 没有库时工具只会说"库里没有"，不会编一个像样的结果（R10）。
 * @module @whalehunt/whalehunt/corpus
 */
import { assertRegistration, describeCatalog } from '../core/corpus.js'
import { getSingleton } from '../shared/registry.js'

export const name = 'whalehunt-corpus'

/**
 * 语料库注册表。
 * @returns {{list: () => Array<Record<string, any>>, register: (entry: Record<string, any>) => void, catalog: () => string}} 注册表。
 */
export function corpusRegistry() {
  return getSingleton('whalehunt:corpus', () => {
    /** @type {Map<string, Record<string, any>>} */
    const kinds = new Map()
    return {
      list: () => [...kinds.values()],
      register: entry => {
        assertRegistration(entry)
        kinds.set(entry.kind, entry)
      },
      catalog: () => describeCatalog([...kinds.values()]),
    }
  })
}

/**
 * 激活语料插件：把配置里的库登记进来。
 * @param {any} ctx 插件上下文。
 * @param {{catalogs?: Array<Record<string, any>>}} config 行配置。
 * @returns {void}
 */
export function apply(ctx, config = {}) {
  const registry = corpusRegistry()
  for (const entry of config.catalogs ?? []) {
    try {
      registry.register(entry)
    } catch (error) {
      ctx.logger?.warn?.(`whalehunt-corpus: 跳过非法的库登记 ${JSON.stringify(entry?.kind)}：${/** @type {Error} */ (error).message}`)
    }
  }
  ctx.logger?.info?.(`whalehunt-corpus: 已登记 ${registry.list().length} 个库`)
}
