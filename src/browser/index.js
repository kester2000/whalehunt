/**
 * 浏览器取题（D13、§5.1、U2）。
 *
 * 目标：**接管你已经登录的 Chrome**，而不是自己开一个干净实例——干净实例没有登录态，
 * 遇到需要登录的题面就会给出一个"页面是空的"，还看不出来是登录失效（R8）。
 *
 * 这里是 Host 侧端口：每次操作独立建连、用完就断，不长期持有浏览器状态。
 * @module @whalehunt/whalehunt/browser
 */
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createHash } from 'node:crypto'

import {
  DEFAULT_ENDPOINT,
  attachToPage,
  captureScreenshot,
  clickElement,
  listTargets,
  readPage,
} from './cdp.js'
import { attachmentRegistry } from '../host/reasoner.js'
import { getSingleton } from '../shared/registry.js'

export const name = 'whalehunt-browser'

/**
 * 把截图存成文件，并尽量登记成"原图附件"，好让派单能直接引用它。
 * @param {{dataDir: string, ctx?: any}} options 数据目录与插件上下文。
 * @param {{base64: string}} shot 截图。
 * @param {string} name 附件名（派单里写 `附件:<name>`）。
 * @returns {Promise<{path: string, registered: boolean, attachmentRef: any}>} 落盘结果。
 */
async function persistScreenshot(options, shot, name) {
  const dir = join(options.dataDir, 'shots')
  await mkdir(dir, { recursive: true })
  const bytes = Buffer.from(shot.base64, 'base64')
  const sha = createHash('sha256').update(bytes).digest('hex')
  const path = join(dir, `${sha.slice(0, 12)}.png`)
  await writeFile(path, bytes)
  let attachmentRef = null
  let saveImage = null
  // Cordis 在未声明 inject 时，读 `ctx.attachments` 会**抛错**而不是返回 undefined，
  // 所以这里必须包一层 try：读不到就降级成"截图落盘、没登记原图"，而不是让整次截图失败。
  try {
    saveImage = options.ctx?.attachments?.saveImage
  } catch {
    saveImage = null
  }
  if (typeof saveImage === 'function') {
    try {
      attachmentRef = await saveImage.call(options.ctx.attachments, {
        data: new Uint8Array(bytes),
        mediaType: 'image/png',
        name: `${name}.png`,
      })
      attachmentRegistry().set(name, attachmentRef)
    } catch {
      attachmentRef = null
    }
  }
  return { path, registered: attachmentRef !== null, attachmentRef }
}

/**
 * 建一个浏览器端口。`connect` 可注入，便于在没有 Chrome 的环境里测。
 * @param {{
 *   endpoint?: string,
 *   dataDir: string,
 *   ctx?: any,
 *   connect?: typeof attachToPage,
 *   list?: typeof listTargets,
 * }} options 依赖。
 * @returns {Record<string, Function>} 端口方法。
 */
export function createBrowserPort(options) {
  const endpoint = options.endpoint ?? DEFAULT_ENDPOINT
  const connect = options.connect ?? attachToPage
  const list = options.list ?? listTargets

  /**
   * 借一条连接跑一次操作，跑完必断。
   * @param {{urlIncludes?: string, pageUrl?: string}} target 目标页。
   * @param {(connection: any) => Promise<any>} run 操作。
   * @returns {Promise<any>} 操作结果。
   */
  const withPage = async (target, run) => {
    const { connection, target: page } = await connect({ endpoint, ...target })
    try {
      return await run(connection, page)
    } finally {
      connection.close()
    }
  }

  return {
    endpoint,

    /**
     * 浏览器是否可用（调试端口通不通）。
     * @returns {Promise<{ok: boolean, pages: Array<{url: string, title: string}>, message: string}>} 探测结果。
     */
    async probe() {
      try {
        const targets = await list({ endpoint })
        const pages = targets.filter(item => item.type === 'page').map(item => ({ url: item.url, title: item.title }))
        return { ok: pages.length > 0, pages, message: pages.length === 0 ? '端口通了，但没有可调试的页面。' : `可用页面 ${pages.length} 个。` }
      } catch (error) {
        return { ok: false, pages: [], message: /** @type {Error} */ (error).message }
      }
    },

    /**
     * 新开一个标签页并读它。
     * @param {{url: string, maxChars?: number}} input 地址与上限。
     * @returns {Promise<Record<string, any>>} 页面快照。
     */
    async open(input) {
      return withPage({ pageUrl: input.url }, async connection => {
        await connection.request('Page.enable')
        return readPage(connection, { maxChars: input.maxChars })
      })
    },

    /**
     * 读当前（或指定）页面。
     * @param {{urlIncludes?: string, maxChars?: number}} [input] 选择条件。
     * @returns {Promise<Record<string, any>>} 页面快照。
     */
    async read(input = {}) {
      return withPage({ urlIncludes: input.urlIncludes }, connection => readPage(connection, { maxChars: input.maxChars }))
    },

    /**
     * 点一下。
     * @param {{selector?: string, text?: string, urlIncludes?: string}} input 目标。
     * @returns {Promise<Record<string, any>>} 点击结果。
     */
    async click(input = {}) {
      return withPage({ urlIncludes: input.urlIncludes }, connection => clickElement(connection, input))
    },

    /**
     * 截图并落盘（尽量登记成原图附件）。
     * @param {{urlIncludes?: string, name?: string, clip?: {x: number, y: number, width: number, height: number}}} [input] 参数。
     * @returns {Promise<Record<string, any>>} 落盘结果。
     */
    async screenshot(input = {}) {
      const name = input.name ?? `shot-${Date.now()}`
      return withPage({ urlIncludes: input.urlIncludes }, async connection => {
        await connection.request('Page.enable')
        const shot = await captureScreenshot(connection, { clip: input.clip })
        const saved = await persistScreenshot(options, shot, name)
        return { ...saved, bytes: shot.bytes, ref: `附件:${name}` }
      })
    },
  }
}

/**
 * 激活浏览器插件。
 * @param {any} ctx 插件上下文。
 * @param {{endpoint?: string, dataDir?: string}} config 行配置。
 * @returns {void}
 */
export function apply(ctx, config = {}) {
  const dataDir = config.dataDir ?? process.env.WHALEHUNT_DATA_DIR ?? join(process.env.DSH_HOME ?? '.', 'whalehunt')
  const port = getSingleton('whalehunt:browser', () => createBrowserPort({ endpoint: config.endpoint, dataDir, ctx }))
  ctx.logger?.info?.(`whalehunt-browser: 端点 ${port.endpoint}（需要 Chrome 带 --remote-debugging-port 启动）`)
}
