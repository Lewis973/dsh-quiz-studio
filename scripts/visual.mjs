/**
 * 实机验证（0.2.0）：六阶段出题流水线、后台任务进度、逐题审稿、预览、分享。
 *
 * 需要 DSH Web 正在运行（读 DSH_WEB_URL）。
 * 输出截图到 ../_shots。
 */
import { readFileSync, mkdirSync } from 'node:fs'
import { createHash, createHmac } from 'node:crypto'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { createRequire } from 'node:module'

const OUT = 'D:/Deepseek Harness/Work/自学出题/_shots'
mkdirSync(OUT, { recursive: true })
const BASE = process.env.DSH_WEB_URL
const b64url = b => Buffer.from(b).toString('base64').replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/u, '')
const text = readFileSync(join(homedir(), '.dsh', '.credentials.yaml'), 'utf8')
const secretB64 = /client-connection\/browser-session:[\s\S]*?secret:\s*([A-Za-z0-9_-]+)/.exec(text)[1]
const authority = new URL(BASE).host
const secret = Buffer.from(secretB64.replaceAll('-', '+').replaceAll('_', '/'), 'base64')
const now = Date.now()
const body = b64url(Buffer.from(JSON.stringify({ version: 1, authority, issuedAt: now, expiresAt: now + 86400000 }), 'utf8'))
const sig = b64url(createHmac('sha256', secret).update(body).digest())
const cookieName = 'dsh-auth-' + b64url(createHash('sha256').update(authority).digest())
const req = createRequire('C:/Users/Administrator/.dsh/profiles/desktop/node_modules/')
const { chromium } = req('playwright')
const browser = await chromium.launch({ headless: true, executablePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', args: ['--no-sandbox', '--disable-gpu'] })
const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, colorScheme: 'dark' })
await ctx.addCookies([{ name: cookieName, value: 'v1.' + body + '.' + sig, domain: '127.0.0.1', path: '/', httpOnly: true, sameSite: 'Strict' }])
const page = await ctx.newPage()
const errs = []
page.on('console', m => { if (m.type() === 'error' && !m.text().includes('plugin-updates')) errs.push(m.text()) })
page.on('pageerror', e => errs.push('PAGEERROR: ' + e.message))
const sleep = ms => new Promise(r => setTimeout(r, ms))

await page.goto(BASE, { waitUntil: 'domcontentloaded', timeout: 60000 })
await sleep(5000)
const cont = page.locator('button', { hasText: /^\s*继续\s*$/ })
if (await cont.count()) { await cont.first().click().catch(() => {}); await sleep(700) }
await page.evaluate(() => { [...document.querySelectorAll('button')].find(x => (x.innerText || '').includes('自学出题'))?.click() })
await sleep(3000)

console.log('导航:', JSON.stringify(await page.evaluate(() => [...document.querySelectorAll('.sq-nav-item')].map(b => b.textContent.trim()))))

await page.evaluate(() => { [...document.querySelectorAll('.sq-subj-item')].find(b => b.textContent.includes('高等数学'))?.click() })
await sleep(1000)

console.log('配置区:', JSON.stringify(await page.evaluate(() => ({
  sections: [...document.querySelectorAll('.sq-side h4')].map(h => h.textContent.trim()),
  genBtn: [...document.querySelectorAll('.sq-bar .sq-btn')].map(b => b.textContent.trim()),
}))))
await page.screenshot({ path: join(OUT, '01-paper-tab.png') })

// 2 道单选 + 1 道判断，跑完整流水线
await page.evaluate(() => {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set
  const set = (el, v) => { setter.call(el, String(v)); el.dispatchEvent(new Event('input', { bubbles: true })) }
  const inputs = [...document.querySelectorAll('.sq-type input[type="number"]')]
  set(inputs[0], 2)
  for (const el of inputs.slice(1)) set(el, 0)
})
await sleep(500)
await page.evaluate(() => { [...document.querySelectorAll('.sq-bar .sq-btn')].find(b => b.textContent.includes('生成新题卷'))?.click() })

let done = false
let sawStage = []
for (let i = 0; i < 180; i += 1) {
  await sleep(2000)
  const st = await page.evaluate(() => document.querySelector('.sq-phase')?.textContent ?? '')
  if (st && sawStage[sawStage.length - 1] !== st) sawStage.push(st)
  if (st.startsWith('完成') || st.startsWith('失败')) { done = true; break }
}
console.log('生成结束:', done)
console.log('进度文案:', JSON.stringify(sawStage.slice(0, 12), null, 1))
console.log('生成结果:', JSON.stringify(await page.evaluate(() => ({
  phase: document.querySelector('.sq-phase')?.textContent,
  flowSteps: [...document.querySelectorAll('.sq-flow-step')].map(x => x.textContent.trim()),
  rows: [...document.querySelectorAll('.sq-paper-row')].map(r => r.innerText.replace(/\s+/g, ' ').slice(0, 80)),
  gaps: [...document.querySelectorAll('.sq-gaps')].map(x => x.innerText.replace(/\s+/g, ' ')),
  dropped: document.querySelector('.sq-dropped summary')?.textContent ?? '',
}))))
await page.screenshot({ path: join(OUT, '02-paper-generated.png') })

// 预览
await page.evaluate(() => { [...document.querySelectorAll('.sq-paper-row .sq-btn')].find(b => b.textContent.includes('预览'))?.click() })
await sleep(6000)
console.log('预览:', JSON.stringify(await page.evaluate(() => {
  const f = document.querySelector('.sq-preview-frame')
  let len = -1
  let katex = 0
  try {
    len = f?.contentDocument?.body?.innerText?.length ?? -1
    katex = f?.contentDocument?.querySelectorAll('.katex').length ?? 0
  } catch {}
  return { exists: Boolean(f), bodyLen: len, katexCount: katex }
})))
await page.screenshot({ path: join(OUT, '03-preview.png') })

// 逐题审稿（按钮在预览顶部工具条里）
await page.evaluate(() => { [...document.querySelectorAll('.sq-preview-acts .sq-btn')].find(b => b.textContent.includes('AI 审题'))?.click() })
for (let i = 0; i < 150; i += 1) {
  await sleep(2000)
  const t = await page.evaluate(() => document.querySelector('.sq-ai-text')?.textContent ?? '')
  if (t && !t.startsWith('正在审题')) break
}
console.log('审题结果:', JSON.stringify(await page.evaluate(() => document.querySelector('.sq-ai-text')?.textContent?.slice(0, 400))))
await page.screenshot({ path: join(OUT, '04-review.png') })

// 分享包
await page.evaluate(() => { [...document.querySelectorAll('.sq-preview-acts .sq-btn')].find(b => b.textContent.includes('分享包'))?.click() })
await sleep(40000)
console.log('分享包:', JSON.stringify(await page.evaluate(() => document.querySelector('.sq-phase')?.textContent)))

console.log('错误:', errs.length ? errs.slice(0, 6).join('\n') : '（无）')
await browser.close()
