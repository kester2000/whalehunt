import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'

import { fitSize, imageSize, mediaTypeOf } from '../src/core/image-size.js'

const sample = readFileSync(join(import.meta.dirname, '..', 'sample', 'no-time.png'))

test('图片尺寸：PNG（真文件）', () => {
  assert.deepEqual(imageSize(sample), { type: 'png', width: 640, height: 360 })
})

test('图片尺寸：GIF / BMP / JPEG 头', () => {
  const gif = Buffer.alloc(16)
  gif.write('GIF89a', 0, 'ascii')
  gif.writeUInt16LE(321, 6)
  gif.writeUInt16LE(123, 8)
  assert.deepEqual(imageSize(gif), { type: 'gif', width: 321, height: 123 })

  const bmp = Buffer.alloc(32)
  bmp.write('BM', 0, 'ascii')
  bmp.writeInt32LE(200, 18)
  bmp.writeInt32LE(-100, 22)
  assert.deepEqual(imageSize(bmp), { type: 'bmp', width: 200, height: 100 })

  const jpeg = Buffer.from([
    0xff, 0xd8, // SOI
    0xff, 0xc0, 0x00, 0x11, 0x08, // SOF0、长度 17、精度 8
    0x02, 0x58, // 高 600
    0x03, 0x20, // 宽 800
    0x03, 0x01, 0x11, 0x00, 0x02, 0x11, 0x00, 0x03, 0x11, 0x00,
  ])
  assert.deepEqual(imageSize(jpeg), { type: 'jpeg', width: 800, height: 600 })
})

test('图片尺寸：WebP 三种编码（VP8 / VP8L / VP8X）', () => {
  const vp8x = Buffer.alloc(30)
  vp8x.write('RIFF', 0, 'ascii')
  vp8x.write('WEBP', 8, 'ascii')
  vp8x.write('VP8X', 12, 'ascii')
  vp8x.writeUIntLE(1023 - 1, 24, 3)
  vp8x.writeUIntLE(767 - 1, 27, 3)
  assert.deepEqual(imageSize(vp8x), { type: 'webp', width: 1023, height: 767 })

  const vp8l = Buffer.alloc(30)
  vp8l.write('RIFF', 0, 'ascii')
  vp8l.write('WEBP', 8, 'ascii')
  vp8l.write('VP8L', 12, 'ascii')
  vp8l[20] = 0x2f
  vp8l.writeUInt32LE(((500 - 1) & 0x3fff) | (((900 - 1) & 0x3fff) << 14), 21)
  assert.deepEqual(imageSize(vp8l), { type: 'webp', width: 500, height: 900 })

  const vp8 = Buffer.alloc(30)
  vp8.write('RIFF', 0, 'ascii')
  vp8.write('WEBP', 8, 'ascii')
  vp8.write('VP8 ', 12, 'ascii')
  vp8[20] = 0x30
  vp8[21] = 0x00
  vp8[22] = 0x00
  vp8[23] = 0x9d
  vp8[24] = 0x01
  vp8[25] = 0x2a
  vp8.writeUInt16LE(970, 26)
  vp8.writeUInt16LE(933, 28)
  assert.deepEqual(imageSize(vp8), { type: 'webp', width: 970, height: 933 })
})

test('图片尺寸：认不出的格式返回 null，不瞎猜', () => {
  assert.equal(imageSize(Buffer.from('not an image at all')), null)
  assert.equal(imageSize(Buffer.alloc(0)), null)
  assert.equal(imageSize(null), null)
})

test('显示尺寸：等比缩进上限框，小图不放大', () => {
  assert.deepEqual(fitSize({ width: 970, height: 933 }, { maxWidth: 1000, maxHeight: 1000 }), { width: 970, height: 933 })
  assert.deepEqual(fitSize({ width: 1681, height: 1280 }, { maxWidth: 1000, maxHeight: 1000 }), { width: 1000, height: 761 })
  assert.deepEqual(fitSize({ width: 10, height: 20 }, { maxWidth: 1000, maxHeight: 1000 }), { width: 10, height: 20 })
  assert.deepEqual(fitSize({ width: 0, height: 0 }, { maxWidth: 1000, maxHeight: 1000 }), { width: 0, height: 0 })
})

test('媒体类型：按扩展名；认不出给 octet-stream', () => {
  assert.equal(mediaTypeOf('a.PNG'), 'image/png')
  assert.equal(mediaTypeOf('a.webp'), 'image/webp')
  assert.equal(mediaTypeOf('a.jpeg'), 'image/jpeg')
  assert.equal(mediaTypeOf('a.txt'), 'application/octet-stream')
})
