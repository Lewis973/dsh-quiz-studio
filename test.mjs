/**
 * node --test 自检：只测清单不变量与纯函数，不启动 DSH，不读写用户数据。
 * 跑：node --test test.mjs（或 npm test）
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { runPool, esc, block, clamp, readJson } from './lib/util.js'
import { parseJson } from './lib/blueprint.js'
import { normalizeQuestion } from './lib/ai-questions.js'
import { CARD_PROFILES } from './lib/card-profiles.js'
import { chaptersFromItems } from './lib/subjects.js'
import { katexAutoRenderScript } from './lib/render.js'

const ROOT = dirname(fileURLToPath(import.meta.url))
const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))

test('manifest: name, version, engines.dsh, scripts.test', () => {
  assert.equal(pkg.name, 'dsh-quiz-studio')
  assert.match(pkg.version, /^\d+\.\d+\.\d+$/)
  assert.equal(pkg.type, 'module')
  assert.match(pkg.engines?.dsh ?? '', /^\^?\d/)
  assert.match(pkg.scripts?.test ?? '', /node --test/)
  assert.ok(pkg.dsh?.bundle?.patch)
  assert.equal(pkg.dsh?.client?.platform, 'web')
})

test('manifest: exported files exist', () => {
  assert.ok(existsSync(join(ROOT, pkg.dsh.bundle.patch)))
  assert.ok(existsSync(join(ROOT, pkg.exports['./client'])))
  assert.ok(existsSync(join(ROOT, pkg.exports['./icon'])))
  assert.match(readFileSync(join(ROOT, pkg.dsh.bundle.patch), 'utf8'), /dsh-quiz-studio/)
  assert.ok(existsSync(join(ROOT, 'CHANGELOG.md')))
})

test('util: esc / clamp / block', () => {
  assert.equal(esc('<b>&"'), '&lt;b&gt;&amp;&quot;')
  assert.equal(clamp(5, 1, 3), 3)
  assert.equal(clamp(-1, 0, 10), 0)
  assert.deepEqual(block('p', '  x  '), { type: 'p', text: 'x' })
})

test('util: runPool keeps order', async () => {
  const out = await runPool([async () => 1, async () => 2, async () => 3], 2)
  assert.deepEqual(out, [1, 2, 3])
})

test('util: readJson falls back when missing', () => {
  assert.equal(readJson(join(ROOT, 'no-such.json'), 'fallback'), 'fallback')
  assert.equal(readJson(join(ROOT, 'package.json')).name, 'dsh-quiz-studio')
})

test('blueprint: parseJson reads fenced JSON', () => {
  assert.deepEqual(parseJson('```json\n{"a":1}\n```'), { a: 1 })
  assert.throws(() => parseJson('nope'))
})

test('ai-questions: normalizeQuestion rejects an empty answer', () => {
  assert.equal(normalizeQuestion(null, { type: 'single' }).ok, false)
})

test('card-profiles: profiles present', () => {
  assert.ok(Object.keys(CARD_PROFILES).includes('general'))
  assert.ok(Object.keys(CARD_PROFILES).length >= 3)
})

test('subjects: chaptersFromItems dedupes chapters in order', () => {
  const out = chaptersFromItems([{ chapter: 2, chapterTitle: '二' }, { chapter: 1 }, { chapter: 2, chapterTitle: 'again' }])
  assert.deepEqual(out, [{ no: 1, title: '第 1 章' }, { no: 2, title: '二' }])
})

test('render: katexAutoRenderScript returns the auto-render snippet', () => {
  const html = katexAutoRenderScript("        { left: '$', right: '$', display: false }")
  assert.ok(html.startsWith('<script>'))
  assert.ok(html.includes('renderMathInElement'))
  assert.ok(html.includes("left: '$'"))
})
