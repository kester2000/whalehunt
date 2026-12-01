/**
 * 读图片的像素尺寸（不依赖任何图像库）。
 *
 * 为什么需要它：把图放进白板时要知道显示多大——表格里的图片是按**单元格大小等比缩放**的，
 * 行高设错会得到一个缩略图（实测 970×933 的题图被默认单元格压成 61×37，人根本看不清）。
 * 浏览器取图时有 DOM 尺寸，但本地文件 / QQ 入站图 / 命令行补图都只有字节，
 * 所以在领域层读文件头，比在工具层各写一份解析可靠。
 *
 * 支持 PNG / JPEG / GIF / WebP / BMP。读不出来返回 null——调用方应当明确报错，
 * 不要拿一个猜的尺寸去排版。
 * @module @whalehunt/whalehunt/core/image-size
 */

/**
 * @typedef {{type: 'png'|'jpeg'|'gif'|'webp'|'bmp', width: number, height: number}} ImageSize
 */

/**
 * 读图片尺寸。
 * @param {Uint8Array|Buffer} input 文件字节。
 * @returns {ImageSize|null} 尺寸；格式不认识或数据太短时 null。
 */
export function imageSize(input) {
  if (input === null || input === undefined) return null
  const buffer = Buffer.isBuffer(input) ? input : Buffer.from(input)
  return png(buffer) ?? gif(buffer) ?? bmp(buffer) ?? webp(buffer) ?? jpeg(buffer)
}

/**
 * PNG：8 字节签名 + IHDR 里的宽高（大端）。
 * @param {Buffer} b 字节。
 * @returns {ImageSize|null} 尺寸。
 */
function png(b) {
  if (b.length < 24) return null
  if (b[0] !== 0x89 || b[1] !== 0x50 || b[2] !== 0x4e || b[3] !== 0x47) return null
  return { type: 'png', width: b.readUInt32BE(16), height: b.readUInt32BE(20) }
}

/**
 * GIF：逻辑屏幕描述符里的宽高（小端）。
 * @param {Buffer} b 字节。
 * @returns {ImageSize|null} 尺寸。
 */
function gif(b) {
  if (b.length < 10) return null
  if (b.toString('ascii', 0, 3) !== 'GIF') return null
  return { type: 'gif', width: b.readUInt16LE(6), height: b.readUInt16LE(8) }
}

/**
 * BMP：BITMAPINFOHEADER 的宽高（小端，高可为负表示自上而下）。
 * @param {Buffer} b 字节。
 * @returns {ImageSize|null} 尺寸。
 */
function bmp(b) {
  if (b.length < 26) return null
  if (b[0] !== 0x42 || b[1] !== 0x4d) return null
  return { type: 'bmp', width: Math.abs(b.readInt32LE(18)), height: Math.abs(b.readInt32LE(22)) }
}

/**
 * WebP：RIFF 容器里的三种编码（VP8 / VP8L / VP8X）各读各的。
 * @param {Buffer} b 字节。
 * @returns {ImageSize|null} 尺寸。
 */
function webp(b) {
  if (b.length < 30) return null
  if (b.toString('ascii', 0, 4) !== 'RIFF' || b.toString('ascii', 8, 12) !== 'WEBP') return null
  const chunk = b.toString('ascii', 12, 16)
  if (chunk === 'VP8X') {
    // 扩展格式：24 位宽高减一，紧跟在 1 字节 flag + 3 字节保留之后。
    return { type: 'webp', width: readUInt24LE(b, 24) + 1, height: readUInt24LE(b, 27) + 1 }
  }
  if (chunk === 'VP8L') {
    // 无损：1 字节签名 0x2f，之后 14 位宽减一 + 14 位高减一。
    if (b[20] !== 0x2f) return null
    const bits = b.readUInt32LE(21)
    return { type: 'webp', width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 }
  }
  if (chunk === 'VP8 ') {
    // 有损：帧头 3 字节之后是 9d 01 2a，再 2 字节宽 + 2 字节高（各取低 14 位）。
    const start = b.indexOf(Buffer.from([0x9d, 0x01, 0x2a]), 20)
    if (start === -1 || start + 7 > b.length) return null
    return {
      type: 'webp',
      width: b.readUInt16LE(start + 3) & 0x3fff,
      height: b.readUInt16LE(start + 5) & 0x3fff,
    }
  }
  return null
}

/**
 * JPEG：扫到 SOFn 段读宽高。
 * @param {Buffer} b 字节。
 * @returns {ImageSize|null} 尺寸。
 */
function jpeg(b) {
  if (b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8) return null
  let at = 2
  while (at + 9 < b.length) {
    // 段之间允许有填充的 0xFF。
    if (b[at] !== 0xff) { at += 1; continue }
    let marker = b[at + 1]
    while (marker === 0xff && at + 2 < b.length) {
      at += 1
      marker = b[at + 1]
    }
    // 无长度的独立标记。
    if (marker === 0xd8 || marker === 0xd9 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      at += 2
      continue
    }
    const length = b.readUInt16BE(at + 2)
    if (length < 2) return null
    const isSof = (marker >= 0xc0 && marker <= 0xc3)
      || (marker >= 0xc5 && marker <= 0xc7)
      || (marker >= 0xc9 && marker <= 0xcb)
      || (marker >= 0xcd && marker <= 0xcf)
    if (isSof) {
      return { type: 'jpeg', width: b.readUInt16BE(at + 7), height: b.readUInt16BE(at + 5) }
    }
    at += 2 + length
  }
  return null
}

/**
 * 读 24 位小端整数。
 * @param {Buffer} b 字节。
 * @param {number} at 偏移。
 * @returns {number} 值。
 */
function readUInt24LE(b, at) {
  return b[at] | (b[at + 1] << 8) | (b[at + 2] << 16)
}

/**
 * 按扩展名猜媒体类型；认不出就 application/octet-stream（让上传端自己拒绝）。
 * @param {string} path 文件路径或文件名。
 * @returns {string} 媒体类型。
 */
export function mediaTypeOf(path) {
  const lower = String(path ?? '').toLowerCase()
  if (lower.endsWith('.png')) return 'image/png'
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg'
  if (lower.endsWith('.gif')) return 'image/gif'
  if (lower.endsWith('.webp')) return 'image/webp'
  if (lower.endsWith('.bmp')) return 'image/bmp'
  if (lower.endsWith('.svg')) return 'image/svg+xml'
  return 'application/octet-stream'
}

/**
 * 把像素尺寸缩进一个上限框（等比，不放大）。
 * @param {{width: number, height: number}} size 原尺寸。
 * @param {{maxWidth: number, maxHeight: number}} box 上限框。
 * @returns {{width: number, height: number}} 显示尺寸（至少 1px）。
 */
export function fitSize(size, box) {
  const width = Number(size?.width)
  const height = Number(size?.height)
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return { width: 0, height: 0 }
  }
  const scale = Math.min(1, box.maxWidth / width, box.maxHeight / height)
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  }
}
