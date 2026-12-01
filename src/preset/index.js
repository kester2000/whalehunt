/**
 * preset 的人格插件：注册鲸寻的系统提示词段落。
 * @module @whalehunt/whalehunt/preset
 */
import { PERSONA_TEXT } from './persona.js'

export const name = 'whalehunt-persona'
export const inject = ['systemPrompt']

/**
 * 注册人格段落。
 * @param {any} ctx 插件上下文。
 * @returns {void}
 */
export function apply(ctx) {
  ctx.systemPrompt.section({
    name: 'whalehunt:persona',
    order: 150,
    text: PERSONA_TEXT,
    interpolate: false,
  })
}
