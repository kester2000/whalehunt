#!/usr/bin/env node
/**
 * QQ 凭据探针：只做一次 access_token 交换，不连 WebSocket、不读群消息。
 *
 * 用法（PowerShell）：
 *   $env:QQ_APP_ID='123456'; $env:QQ_APP_SECRET='xxxx'; node scripts/p0/qq-token.mjs
 *
 * 成功时只打印 token 的位数与到期时间，**不打印 token 本身**。
 */
const appId = process.env.QQ_APP_ID ?? ''
const appSecret = process.env.QQ_APP_SECRET ?? ''

if (appId === '' || appSecret === '') {
  console.log('没有设置 QQ_APP_ID / QQ_APP_SECRET，跳过。')
  console.log('（凭据填进 cordis.patch.yml 的 whalehunt-qq.config；探针用环境变量，避免把密钥写进仓库）')
  process.exit(0)
}

const endpoint = 'https://bots.qq.com/app/getAppAccessToken'
const controller = new AbortController()
const timer = setTimeout(() => controller.abort(), 10_000)
try {
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ appId, clientSecret: appSecret }),
    signal: controller.signal,
  })
  const text = await response.text()
  let payload
  try {
    payload = JSON.parse(text)
  } catch {
    console.log(`❌ 返回的不是 JSON（HTTP ${response.status}）：${text.slice(0, 200)}`)
    process.exit(1)
  }
  if (typeof payload.access_token === 'string' && payload.access_token !== '') {
    console.log(`✅ 换到了 access_token：长度 ${payload.access_token.length}，有效期 ${payload.expires_in ?? '未知'} 秒`)
    console.log('下一步：实现 WebSocket 握手（identify → READY → 订阅 GROUP_AT_MESSAGE_CREATE），再做入站图片落盘。')
    process.exit(0)
  }
  console.log(`❌ 平台没有返回 access_token（HTTP ${response.status}）：${text.slice(0, 300)}`)
  console.log('常见原因：appId/appSecret 不对、机器人未上线、IP 不在白名单。')
  process.exit(1)
} catch (error) {
  console.log(`❌ 请求失败：${error instanceof Error ? error.message : String(error)}`)
  process.exit(1)
} finally {
  clearTimeout(timer)
}
