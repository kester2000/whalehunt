/**
 * 进程内单例登记表。
 *
 * 为什么不用 Cordis Service：Host 行与 preset 行在**同一个包里**，直接共享一个模块单例
 * 就能拿到同一份状态，不需要为了一个共享对象去 import `@deepseek-ai/cordis`
 * （profile 里没有这个包，解析失败会让整个插件加载失败）。
 * 同时仍然尝试 `ctx.provide`，让它在 DSH 的 inspection 里可见。
 *
 * 挂在 `globalThis` 而不是模块顶层 let：本包是 link 安装的目标，HMR 重载时
 * `whalehunt-host` 行会被重新 import（新模块实例），而暂未变化的 `whalehunt-tools`
 * 行仍持有旧模块实例。若登记表只活在模块作用域，两边会各拿一份 Map，
 * 工具侧就再也看不到新的 Host 服务（状态层是内存单份，等于双份状态互相覆盖）。
 * 用 `Symbol.for` 取进程级同一张表，重载前后是同一份。
 * @module @whalehunt/whalehunt/shared/registry
 */

/** 进程级登记表的键。 */
const SINGLETONS_KEY = Symbol.for('@whalehunt/whalehunt#singletons')

/** @type {Map<string, any>} */
const singletons = (globalThis[SINGLETONS_KEY] ??= new Map())


/**
 * 登记一个进程级单例；已存在时返回已有实例（先到者是赢家，避免两次初始化打架）。
 * @template T
 * @param {string} name 单例名。
 * @param {() => T} factory 首次创建时调用。
 * @returns {T} 单例。
 */
export function getSingleton(name, factory) {
  if (!singletons.has(name)) singletons.set(name, factory())
  return singletons.get(name)
}

/**
 * 无条件写入单例（后到者覆盖先到者）。
 *
 * 给"插件重载后必须换成新实例"的场景用：Host 行重新 apply 时要把新服务顶掉旧的，
 * 否则工具侧会一直用重载前那份内存状态。
 * @template T
 * @param {string} name 单例名。
 * @param {T} value 新实例。
 * @returns {T} 同一个值，便于链式使用。
 */
export function setSingleton(name, value) {
  singletons.set(name, value)
  return value
}

/**
 * 取已登记的单例，没有则返回 undefined（用于"可选的消费方"）。
 * @param {string} name 单例名。
 * @returns {any} 单例或 undefined。
 */
export function peekSingleton(name) {
  return singletons.get(name)
}

/**
 * 在插件激活时把单例挂到 ctx 上，尽力让 DSH 的 inspection 看得到。
 * 失败不影响功能（功能靠 {@link getSingleton}）。
 * @param {any} ctx 插件上下文。
 * @param {string} name 服务名。
 * @param {any} value 服务对象。
 * @returns {() => void} 清理函数。
 */
export function exposeOnContext(ctx, name, value) {
  try {
    if (typeof ctx.provide === 'function') {
      ctx.provide(name, value)
      return () => {}
    }
    if (typeof ctx.set === 'function') {
      ctx.set(name, value)
      return () => {}
    }
    ctx[name] = value
    return () => { delete ctx[name] }
  } catch {
    return () => {}
  }
}
