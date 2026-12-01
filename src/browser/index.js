/**
 * 浏览器取题（D13、§5.1、U2）。
 *
 * 目标：**接管你已经登录的浏览器**（Chrome/Edge 都行，走 CDP），而不是自己开一个干净实例——干净实例没有登录态，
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
  evaluateJson,
  fetchImage,
  listImages,
  listTargets,
  readPage,
  waitForLoad,
  waitForTextStable,
} from './cdp.js'
import { attachmentRegistry, rememberImagePath } from '../host/reasoner.js'
import { getSingleton } from '../shared/registry.js'
import { createLauncher } from './launch.js'

export const name = 'whalehunt-browser'

// 声明了才拿得到 ctx.attachments（D11 的原图入口）；不声明时 Cordis 访问它会抛错，
// 截图/题图就只能落盘、登记不成 `附件:`，派单也就带不上原图。
export const inject = ['attachments']

/**
 * 把一张图存成文件，并尽量登记成"原图附件"，好让派单能直接引用它。
 * @param {{dataDir: string, ctx?: any}} options 数据目录与插件上下文。
 * @param {{base64: string, mediaType?: string}} image 图片数据。
 * @param {string} name 附件名（派单里写 `附件:<name>`）。
 * @returns {Promise<{path: string, registered: boolean, attachmentRef: any, mediaType: string}>} 落盘结果。
 */
async function persistImage(options, image, name) {
  const dir = join(options.dataDir, 'shots')
  await mkdir(dir, { recursive: true })
  const bytes = Buffer.from(image.base64, 'base64')
  const mediaType = image.mediaType === undefined || image.mediaType === '' ? 'image/png' : image.mediaType.split(';')[0].trim()
  const extension = mediaType.endsWith('webp') ? 'webp' : mediaType.endsWith('jpeg') ? 'jpg' : mediaType.endsWith('gif') ? 'gif' : 'png'
  const sha = createHash('sha256').update(bytes).digest('hex')
  const path = join(dir, `${sha.slice(0, 12)}.${extension}`)
  await writeFile(path, bytes)
  // 路径登记放在 saveImage 之前：即使 DSH 的 attachments 服务不可用（图没法进派单），
  // 这张图仍然能被人看见——放进白板用的是文件，不是 attachment。
  rememberImagePath(name, path)
  let attachmentRef = null
  let saveImage = null
  // Cordis 在未声明 inject 时，读 `ctx.attachments` 会**抛错**而不是返回 undefined，
  // 所以这里必须包一层 try：读不到就降级成"图片落盘、没登记原图"，而不是让整次取图失败。
  try {
    saveImage = options.ctx?.attachments?.saveImage
  } catch {
    saveImage = null
  }
  if (typeof saveImage === 'function') {
    try {
      attachmentRef = await saveImage.call(options.ctx.attachments, {
        data: new Uint8Array(bytes),
        mediaType,
        name: `${name}.${extension}`,
      })
      attachmentRegistry().set(name, attachmentRef)
    } catch {
      attachmentRef = null
    }
  }
  return { path, registered: attachmentRef !== null, attachmentRef, mediaType }
}

/** 把异常转成一句能读的原因。 */
const describe = error => (error instanceof Error ? error.message : String(error))

/**
 * 建一个浏览器端口。`connect` 可注入，便于在没有 Chrome 的环境里测。
 *
 * `ensureReady` 是「端点不通时把浏览器拉起来」的钩子（`launch.js` 的 `createLauncher().ensure`）。
 * 没有它时行为与以前完全一样：只接管、连不上就报错。
 * @param {{
 *   endpoint?: string,
 *   dataDir: string,
 *   ctx?: any,
 *   connect?: typeof attachToPage,
 *   list?: typeof listTargets,
 *   ensureReady?: (() => Promise<Record<string, any>>)|null,
 * }} options 依赖。
 * @returns {Record<string, Function>} 端口方法。
 */
export function createBrowserPort(options) {
  const endpoint = options.endpoint ?? DEFAULT_ENDPOINT
  const connect = options.connect ?? attachToPage
  const list = options.list ?? listTargets
  const ensureReady = options.ensureReady ?? null

  /**
   * 借一条连接跑一次操作，跑完必断。
   *
   * 连不上时先让 `ensureReady` 把浏览器拉起来，再重试**一次**：连不上是外部状态问题，
   * 重试不会重复执行页面上的动作（动作还没开始）。第二次还连不上就原样报错，不再重试。
   * @param {{urlIncludes?: string, pageUrl?: string}} target 目标页。
   * @param {(connection: any) => Promise<any>} run 操作。
   * @returns {Promise<any>} 操作结果。
   */
  const withPage = async (target, run) => {
    let hooked
    try {
      hooked = await connect({ endpoint, ...target })
    } catch (error) {
      if (ensureReady === null) throw error
      try {
        await ensureReady()
      } catch (launchError) {
        throw new Error(`${describe(error)}；自动拉起失败：${describe(launchError)}`)
      }
      hooked = await connect({ endpoint, ...target })
    }
    const { connection, target: page } = hooked
    try {
      return await run(connection, page)
    } finally {
      connection.close()
    }
  }

  /**
   * 当前可调试的页面清单。
   * @returns {Promise<Array<{url: string, title: string}>>} 页面。
   */
  const pages = async () => {
    const targets = await list({ endpoint })
    return targets.filter(item => item.type === 'page').map(item => ({ url: item.url, title: item.title }))
  }

  return {
    endpoint,

    /**
     * 浏览器是否可用（调试端口通不通）。配了自动拉起时，端点不通会先拉起再报。
     * @returns {Promise<{ok: boolean, pages: Array<{url: string, title: string}>, message: string, launched?: boolean}>} 探测结果。
     */
    async probe() {
      try {
        const found = await pages()
        return { ok: found.length > 0, pages: found, message: found.length === 0 ? '端口通了，但没有可调试的页面。' : `可用页面 ${found.length} 个。` }
      } catch (error) {
        if (ensureReady === null) return { ok: false, pages: [], message: describe(error) }
        let launched
        try {
          launched = await ensureReady()
        } catch (launchError) {
          return { ok: false, pages: [], message: `${describe(error)}；自动拉起失败：${describe(launchError)}` }
        }
        try {
          const found = await pages()
          const prefix = launched?.launched === true ? '已自动拉起本地浏览器。' : ''
          return {
            ok: found.length > 0,
            pages: found,
            message: `${prefix}${found.length === 0 ? '端口通了，但没有可调试的页面。' : `可用页面 ${found.length} 个。`}`,
            launched: launched?.launched === true,
          }
        } catch (again) {
          return { ok: false, pages: [], message: `${describe(again)}（刚自动拉起过，仍连不上）` }
        }
      }
    },

    /**
     * 新开一个标签页并读它。
     *
     * 除了等 `load`，还要等正文不再变：SPA 题面站在 complete 之后才填内容，
     * 早读会把「正在加载…」当成题面（R8：半个/空白题面比没有更危险）。
     * @param {{url: string, maxChars?: number, waitMs?: number}} input 地址、上限与最长等待。
     * @returns {Promise<Record<string, any>>} 页面快照。
     */
    async open(input) {
      return withPage({ pageUrl: input.url }, async connection => {
        await connection.request('Page.enable')
        await waitForLoad(connection, { timeoutMs: input.waitMs ?? 8000, notBlank: true })
        await waitForTextStable(connection)
        return readPage(connection, { maxChars: input.maxChars })
      })
    },

    /**
     * 读当前（或指定）页面。
     * @param {{urlIncludes?: string, maxChars?: number, waitMs?: number}} [input] 选择条件。
     * @returns {Promise<Record<string, any>>} 页面快照。
     */
    async read(input = {}) {
      return withPage({ urlIncludes: input.urlIncludes }, async connection => {
        if (input.waitMs !== undefined) await waitForLoad(connection, { timeoutMs: input.waitMs })
        return readPage(connection, { maxChars: input.maxChars })
      })
    },

    /**
     * 点一下，跳转完再回话（否则返回的还是点击前的地址）。
     * @param {{selector?: string, text?: string, urlIncludes?: string, waitMs?: number}} input 目标。
     * @returns {Promise<Record<string, any>>} 点击结果。
     */
    async click(input = {}) {
      return withPage({ urlIncludes: input.urlIncludes }, async connection => {
        const clicked = await clickElement(connection, input)
        if (clicked?.clicked !== true) return clicked
        await waitForLoad(connection, { timeoutMs: input.waitMs ?? 4000 })
        return { ...clicked, url: await evaluateJson(connection, 'location.href') }
      })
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
        const saved = await persistImage(options, shot, name)
        return { ...saved, bytes: shot.bytes, ref: `附件:${name}` }
      })
    },

    /**
     * 把页面上的图逐张取下来存盘，并尽量登记成原图附件。
     *
     * 为什么必须走浏览器取：题图常常挂在登录墙后面，Node 侧直接 fetch 会拿到 401/重定向登录页，
     * 而页面里 fetch 带的是浏览器自己的 cookie。
     * @param {{urlIncludes?: string, name?: string, minWidth?: number, maxImages?: number}} [input] 参数。
     * @returns {Promise<Array<Record<string, any>>>} 每张图的结果（附件名、尺寸或错误原因）。
     */
    async saveImages(input = {}) {
      const prefix = input.name ?? 'img'
      return withPage({ urlIncludes: input.urlIncludes }, async connection => {
        const found = await listImages(connection, { minWidth: input.minWidth, maxImages: input.maxImages })
        const saved = []
        for (const [index, image] of found.entries()) {
          const name = `${prefix}-${String(index + 1).padStart(2, '0')}`
          try {
            const fetched = await fetchImage(connection, image.src)
            const written = await persistImage(options, fetched, name)
            saved.push({ name, src: image.src, width: image.width, height: image.height, ...written, ref: `附件:${name}`, bytes: fetched.bytes })
          } catch (error) {
            // 单张失败不该拖垮整页，但要原样报出来——半个题图比没有更危险。
            saved.push({ name, src: image.src, width: image.width, height: image.height, error: /** @type {Error} */ (error).message })
          }
        }
        return saved
      })
    },
  }
}

/**
 * 激活浏览器插件。
 *
 * `launch` 段是「端点不通就自己起一个本地 Edge/Chrome」的开关；不给就只接管（老行为）。
 * 默认配置（仓库的 `cordis.patch.yml`）把它打开，所以 DSH 重启后第一次取题不用再手工跑脚本。
 * @param {any} ctx 插件上下文。
 * @param {{endpoint?: string, dataDir?: string, launch?: boolean|Record<string, any>}} config 行配置。
 * @returns {void}
 */
export function apply(ctx, config = {}) {
  const dataDir = config.dataDir ?? process.env.WHALEHUNT_DATA_DIR ?? join(process.env.DSH_HOME ?? '.', 'whalehunt')
  const endpoint = config.endpoint ?? DEFAULT_ENDPOINT
  const launcher = createLauncher({
    launch: config.launch,
    endpoint,
    log: message => ctx.logger?.info?.(`whalehunt-browser: ${message}`),
  })
  const port = getSingleton('whalehunt:browser', () => createBrowserPort({
    endpoint,
    dataDir,
    ctx,
    ensureReady: launcher.enabled ? async () => await launcher.ensure() : null,
  }))
  const launchText = launcher.enabled ? '端点不通时自动拉起本地 Edge/Chrome' : '只接管，不自动拉起（launch.enabled=false）'
  ctx.logger?.info?.(`whalehunt-browser: 端点 ${port.endpoint}（${launchText}）`)
}
