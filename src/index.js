/**
 * 包的默认出口：只导出领域核心（纯函数），供其它工具/脚本/测试复用。
 * 插件行请分别引用 `./host`、`./tools`、`./preset`、`./board`、`./corpus`、`./qq`。
 * @module @whalehunt/whalehunt
 */
export * from './core/index.js'
