/**
 * node --test 自检：只测清单不变量与纯函数，不启动 DSH，不读写用户数据。
 * 跑：node --test test.mjs（或 npm test）
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'

const ROOT = dirname(fileURLToPath(import.meta.url))
const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
const tmpHome = mkdtempSync(join(tmpdir(), 'dsh-quiz-test-'))
process.env.DSH_HOME = tmpHome
process.env.DSH_SELF_QUIZ_WORKSPACE = join(tmpHome, 'workspace')
test.after(() => rmSync(tmpHome, { recursive: true, force: true }))

// Dynamic imports: storage.js reads DSH_HOME at module load.
const { runPool, esc, block, clamp, readJson } = await import('./lib/util.js')
const { parseJson } = await import('./lib/blueprint.js')
const { normalizeQuestion } = await import('./lib/ai-questions.js')
const { CARD_PROFILES } = await import('./lib/card-profiles.js')
const { chaptersFromItems } = await import('./lib/subjects.js')
const { katexAutoRenderScript } = await import('./lib/render.js')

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

test('batch: claimMissingSets matches by structure and fills missing setIndex', async () => {
  const { claimMissingSets, missingSetsOf } = await import('./lib/storage.js')
  const batch = { totalSets: 2, done: [], params: { counts: { a: 5, b: 5 }, totalScore: 100 } }
  const good = { id: 'p1', title: 'T', totalCount: 10, totalScore: 100, gaps: [], sections: [{ type: 'a', count: 5 }, { type: 'b', count: 5 }] }
  const wrongScore = { ...good, id: 'p2', totalScore: 99 }
  const withGap = { ...good, id: 'p3', gaps: [{ missing: 1 }] }
  const wrongShape = { ...good, id: 'p4', sections: [{ type: 'a', count: 4 }, { type: 'b', count: 6 }] }
  const add = claimMissingSets(batch, [wrongScore, withGap, wrongShape, good])
  assert.deepEqual(add, [{ setIndex: 0, paperId: 'p1', title: 'T', totalCount: 10 }])
  assert.deepEqual(missingSetsOf({ totalSets: 2, done: [{ setIndex: 0 }] }), [1])
  assert.deepEqual(claimMissingSets({ ...batch, done: [{ setIndex: 0, paperId: 'p1' }] }, [good]), [])
})

test('batch: shouldDropBatch is true only for zero-done batches', async () => {
  const { shouldDropBatch } = await import('./lib/index.js')
  assert.equal(shouldDropBatch(null), false)
  assert.equal(shouldDropBatch({ done: [] }), true)
  assert.equal(shouldDropBatch({}), true)
  assert.equal(shouldDropBatch({ done: [{ setIndex: 0 }] }), false)
})

test('assemble: assertAssembleParams rejects empty counts before any batch is created', async () => {
  const { assertAssembleParams } = await import('./lib/index.js')
  const subject = { sections: [{ type: 'a' }, { type: 'b' }], chapters: [{ chapter: 1 }] }
  assert.throws(() => assertAssembleParams({ subjectId: 's1', counts: { a: 0, b: 0 }, totalScore: 100 }, subject), /至少要选一个题型/)
  assert.throws(() => assertAssembleParams({ subjectId: 's1', counts: { a: 5 }, totalScore: 3 }, subject), /总分至少 5 分/)
  assert.doesNotThrow(() => assertAssembleParams({ subjectId: 's1', counts: { a: 1 }, totalScore: 100 }, subject))
})

test('papers: partial batch auto-reconciles from structurally matching complete papers', async () => {
  const state = join(tmpHome, 'self-quiz')
  mkdirSync(join(state, 'papers'), { recursive: true })
  mkdirSync(join(state, 'batches'), { recursive: true })
  const mkPaper = (id, createdAt) => ({
    id, subject: 's1', title: 'T', totalScore: 100, totalCount: 10, gaps: [],
    createdAt, updatedAt: createdAt, setIndex: 0, totalSets: 1,
    sections: [{ type: 'a', count: 5 }, { type: 'b', count: 5 }],
  })
  writeFileSync(join(state, 'papers', 'p1.json'), JSON.stringify(mkPaper('p1', '2026-01-01T00:00:00.000Z')))
  writeFileSync(join(state, 'papers', 'p2.json'), JSON.stringify(mkPaper('p2', '2026-01-02T00:00:00.000Z')))
  writeFileSync(join(state, 'batches', 'batch-test-1.json'), JSON.stringify({
    version: 1, batchId: 'batch-test-1', subjectId: 's1', title: '',
    params: { subjectId: 's1', counts: { a: 5, b: 5 }, totalScore: 100 },
    totalSets: 2, done: [], status: 'partial', error: '模型调用失败',
    createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
  }))
  const { actions } = await import('./lib/index.js')
  const out = await actions.papers({ subjectId: 's1' })
  const b = out.batches.find(x => x.batchId === 'batch-test-1')
  assert.deepEqual(b.missing, [])
  assert.deepEqual(b.done.map(d => [d.setIndex, d.paperId]), [[0, 'p1'], [1, 'p2']])
  const saved = JSON.parse(readFileSync(join(state, 'batches', 'batch-test-1.json'), 'utf8'))
  assert.equal(saved.status, 'done')
  assert.equal(saved.error, '')
  assert.equal(saved.done.length, 2)
  const out2 = await actions.papers({ subjectId: 's1' })
  assert.equal(out2.batches.find(x => x.batchId === 'batch-test-1').done.length, 2)
})

test('settings: saveSettings keeps aiReview (UI toggle persists)', async () => {
  const { actions } = await import('./lib/index.js')
  const r = await actions.saveSettings({ patch: { aiReview: false } })
  assert.equal(r.settings.aiReview, false)
  const back = await actions.saveSettings({ patch: { aiReview: true } })
  assert.equal(back.settings.aiReview, true)
})

test('import: detectImportKind treats question arrays as bank, block arrays as doc', async () => {
  const { detectImportKind } = await import('./lib/index.js')
  const dir = mkdtempSync(join(tmpdir(), 'dsh-quiz-import-kind-'))
  try {
    const bankFile = join(dir, 'bank-array.json')
    writeFileSync(bankFile, JSON.stringify([{ uid: 'q1', stem: 'x' }]))
    assert.equal(detectImportKind(bankFile), 'bank')
    const docFile = join(dir, 'blocks.json')
    writeFileSync(docFile, JSON.stringify([{ type: 'text', text: 'hello' }]))
    assert.equal(detectImportKind(docFile), 'doc')
    const itemsFile = join(dir, 'obj.json')
    writeFileSync(itemsFile, JSON.stringify({ items: [{ uid: 'q1' }] }))
    assert.equal(detectImportKind(itemsFile), 'bank')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('papers: deleting a paper syncs batch.done (no stale done, no duplicate legacy prompt)', async () => {
  const state = join(tmpHome, 'self-quiz')
  const mk = (id, setIndex) => ({ id, subject: 's2', title: 'T2', totalScore: 100, totalCount: 10, gaps: [], createdAt: '2026-02-0' + (setIndex + 1) + 'T00:00:00.000Z', updatedAt: '2026-02-01T00:00:00.000Z', setIndex, totalSets: 2, sections: [{ type: 'a', count: 5 }, { type: 'b', count: 5 }] })
  writeFileSync(join(state, 'papers', 'd0.json'), JSON.stringify(mk('d0', 0)))
  writeFileSync(join(state, 'papers', 'd1.json'), JSON.stringify(mk('d1', 1)))
  writeFileSync(join(state, 'batches', 'batch-del-1.json'), JSON.stringify({
    version: 1, batchId: 'batch-del-1', subjectId: 's2', title: '',
    params: { subjectId: 's2', counts: { a: 5, b: 5 }, totalScore: 100 },
    totalSets: 2, done: [
      { setIndex: 0, paperId: 'd0', title: 'T2', totalCount: 10 },
      { setIndex: 1, paperId: 'd1', title: 'T2', totalCount: 10 },
    ], status: 'done', error: '', createdAt: '2026-02-01T00:00:00.000Z', updatedAt: '2026-02-01T00:00:00.000Z',
  }))
  const { actions } = await import('./lib/index.js')
  const before = await actions.papers({ subjectId: 's2' })
  assert.deepEqual(before.batches.map(b => b.missing), [[]])
  await actions.deletePaper({ paperId: 'd1' })
  const after = await actions.papers({ subjectId: 's2' })
  assert.equal(after.batches.length, 1)
  assert.equal(after.batches[0].batchId, 'batch-del-1')
  // 删卷＝不要了：不再提示还差第 2 套，legacy 反推也不回来
  assert.deepEqual(after.batches[0].missing, [])
  const saved = JSON.parse(readFileSync(join(state, 'batches', 'batch-del-1.json'), 'utf8'))
  assert.equal(saved.done.length, 1)
  assert.equal(saved.done[0].paperId, 'd0')
  assert.deepEqual(saved.dismissed, [1])
  assert.equal(saved.status, 'done')
  assert.deepEqual(after.batches[0].dismissed, [1])
})

test('batch: dismissed sets are not missing', async () => {
  const { missingSetsOf } = await import('./lib/storage.js')
  assert.deepEqual(missingSetsOf({ totalSets: 3, done: [{ setIndex: 0 }], dismissed: [1] }), [2])
  assert.deepEqual(missingSetsOf({ totalSets: 2, done: [], dismissed: [0, 1] }), [])
})

test('errors: technical failures become plain Chinese', async () => {
  const { humanError } = await import('./lib/errors.js')
  assert.match(humanError('模型没有返回文本（chunk: 无；finish: {"kind":"error"}）'), /没有返回内容/)
  assert.match(humanError("Unexpected token '<' in JSON at position 3"), /格式不完整/)
  assert.match(humanError('没有可用的出题模型'), /还没有选出题模型/)
  assert.equal(humanError('这张卷子没有缺口，不需要补题'), '这张卷子没有缺口，不需要补题')
})

test('quality: subject rules capped to 12 x 200 chars', async () => {
  const { subjectRulesOf, subjectRulesText } = await import('./lib/quality.js')
  const got = subjectRulesOf({ rules: Array.from({ length: 15 }, (_, i) => String(i).padEnd(250, 'x')) })
  assert.equal(got.length, 12)
  assert.ok(got.every(r => r.length === 200))
  assert.match(subjectRulesText({ rules: ['先给条件', '多考应用'] }), /先给条件/)
})

test('topup: params are exact gap counts with merge target', async () => {
  const { topUpParamsOf } = await import('./lib/index.js')
  const p = topUpParamsOf({
    id: 'p1', subject: 's', gaps: [{ type: 'a', missing: 2 }, { type: 'b', missing: 1 }],
    sections: [{ type: 'a', scorePer: 3 }, { type: 'b', scorePer: 4 }],
    setIndex: 1, totalSets: 3, questions: [{ chapter: 2 }], difficulty: 2, version: 'student', customNote: 'x',
  })
  assert.deepEqual(p.counts, { a: 2, b: 1 })
  assert.equal(p.totalScore, 10)
  assert.equal(p.mergeIntoPaperId, 'p1')
  assert.equal(p.setIndex, 1)
  assert.equal(p.totalSets, 3)
  assert.deepEqual(p.chapters, [2])
  assert.equal(p.difficulty, 2)
  assert.equal(p.version, 'student')
  assert.equal(topUpParamsOf({ gaps: [] }), null)
})

test('assembleStart: auto tops up gaps within 3 rounds', async () => {
  const { actions, __setServices } = await import('./lib/index.js')
  await actions.saveSettings({ patch: { enabled: true, aiModel: { mode: 'custom', provider: 'fake', model: 'fake' } } })
  __setServices({ llm: {} })
  const made = await actions.createSubject({ input: { name: 'AutoTopup', chapters: [{ title: 'Ch1' }], sections: [{ type: 'single', label: '单选题', count: 5, scorePer: 10 }] } })
  const calls = []
  const orig = actions.assemble
  actions.assemble = async (params) => {
    calls.push(params)
    const round = calls.length
    const gaps = round <= 2 ? [{ type: 'single', label: '单选题', requested: 5, made: 1, missing: 4 }] : []
    const paper = { id: 'fake-' + round, title: 'T', totalCount: round <= 2 ? 1 : 5, totalScore: 50, gaps, sections: [{ type: 'single', count: round <= 2 ? 1 : 5 }], questions: [{ chapter: 1 }], pipeline: { steps: [], dropped: [] }, setIndex: 0, totalSets: 1 }
    return { ok: true, paper, gaps, dropped: [], repaired: 0, reviewed: 0 }
  }
  try {
    const started = await actions.assembleStart({ subjectId: made.id, chapters: [1], counts: { single: 5 }, totalScore: 50 })
    let poll
    for (let i = 0; i < 200; i += 1) {
      poll = await actions.assemblePoll({ jobId: started.jobId })
      if (poll.status !== 'running') break
      await new Promise(r => setTimeout(r, 20))
    }
    assert.equal(poll.status, 'done')
    assert.equal(calls.length, 3)
    assert.equal(calls[1].mergeIntoPaperId, 'fake-1')
    assert.deepEqual(calls[1].counts, { single: 4 })
    assert.equal(poll.sets[0].topupRounds, 2)
    assert.equal(poll.papers[0].totalCount, 5)
  } finally { actions.assemble = orig }
})

test('materials: list defaults all checked; selection persists and materialText only uses checked', async () => {
  const { actions } = await import('./lib/index.js')
  const { importDir } = await import('./lib/storage.js')
  const { listMaterials, materialText, selectedMaterialBatches } = await import('./lib/materials.js')
  const made = await actions.createSubject({ input: { name: 'MatOne', chapters: [{ title: 'Ch1' }], sections: [{ type: 'single', label: '单选题', count: 1, scorePer: 5 }] } })
  const base = importDir(made.name)
  for (const [b, txt, src, date] of [
    ['b1', 'Alpha 资料文本', 'D:\\docs\\Alpha.pdf-11111111-1111-1111-1111-111111111111', '2026-01-01'],
    ['b2', 'Beta 资料文本', 'D:\\docs\\Beta.docx', '2026-01-02'],
  ]) {
    mkdirSync(join(base, b), { recursive: true })
    writeFileSync(join(base, b, '_blocks.json'), JSON.stringify({ blocks: [{ type: 'text', text: txt }] }))
    writeFileSync(join(base, b, '_import.json'), JSON.stringify({ source: src, kind: 'mineru', createdAt: date }))
  }
  let list = listMaterials(made.name)
  assert.equal(list.length, 2)
  assert.ok(list.every(x => x.selected), '未动过勾选时默认全选')
  assert.equal(list[0].name, 'Alpha.pdf')
  const res = await actions.setMaterialSelection({ subjectId: made.id, selected: ['b1'] })
  assert.equal(res.materials.find(x => x.batch === 'b1').selected, true)
  assert.equal(res.materials.find(x => x.batch === 'b2').selected, false)
  assert.match(materialText(made.name), /Alpha/)
  assert.doesNotMatch(materialText(made.name), /Beta/)
  await actions.setMaterialSelection({ subjectId: made.id, selected: [] })
  assert.equal(materialText(made.name), '')
  assert.deepEqual(selectedMaterialBatches(made.name), [])
})

test('materials: generateCards uses only checked batches; empty selection falls back to bank and reports no material', async () => {
  const { actions } = await import('./lib/index.js')
  const { importDir } = await import('./lib/storage.js')
  await actions.saveSettings({ patch: { enabled: true } })
  const made = await actions.createSubject({ input: { name: 'MatGen', chapters: [{ title: '函数' }], sections: [{ type: 'single', label: '单选题', count: 1, scorePer: 5 }] } })
  const base = importDir(made.name)
  for (const [b, txt] of [['g1', '函数 定义域 值域 单调性'], ['g2', '导数 切线 极值']]) {
    mkdirSync(join(base, b), { recursive: true })
    writeFileSync(join(base, b, '_blocks.json'), JSON.stringify({ blocks: [{ type: 'title', text: '第一章 函数', level: 1 }, { type: 'title', text: '第一节 函数的概念', level: 2 }, { type: 'text', text: txt + '。' }, { type: 'text', text: txt + '，这是核心定义。' }] }))
    writeFileSync(join(base, b, '_import.json'), JSON.stringify({ source: 'D:\\docs\\' + b + '.pdf', kind: 'mineru', createdAt: '2026-01-0' + b.slice(-1) }))
  }
  await actions.setMaterialSelection({ subjectId: made.id, selected: ['g1'] })
  const r = await actions.generateCards({ subjectId: made.id, useImport: true })
  assert.equal(r.source, 'import')
  assert.ok(r.totals.cards > 0)
  await actions.setMaterialSelection({ subjectId: made.id, selected: [] })
  await assert.rejects(() => actions.generateCards({ subjectId: made.id, useImport: true }), /没有可用于生成知识点的材料/)
})

test('materials: parse artifact path auto-imports its folder; normal file path stays a file', async () => {
  const { actions } = await import('./lib/index.js')
  const { isParseArtifact } = await import('./lib/materials.js')
  assert.equal(isParseArtifact('full.md'), true)
  assert.equal(isParseArtifact('abc_content_list.json'), true)
  assert.equal(isParseArtifact('layout.json'), true)
  assert.equal(isParseArtifact('第一章.docx'), false)
  assert.equal(isParseArtifact('第一章.pdf'), false)
  const made = await actions.createSubject({ input: { name: 'MatAdd', chapters: [{ title: 'Ch1' }], sections: [{ type: 'single', label: '单选题', count: 1, scorePer: 5 }] } })
  const folder = join(tmpHome, 'MinerU', '测试资料.pdf-aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa')
  mkdirSync(folder, { recursive: true })
  writeFileSync(join(folder, 'full.md'), '# 第一章 函数\n函数是一种对应关系。')
  writeFileSync(join(folder, 'abc_content_list.json'), JSON.stringify([{ type: 'text', text: '函数是一种对应关系。' }]))
  const out = await actions.addMaterials({ subjectId: made.id, paths: [join(folder, 'full.md')] })
  assert.equal(out.failed.length, 0)
  assert.equal(out.added.length, 1)
  const m = out.materials[0]
  assert.equal(m.name, '测试资料.pdf')
  assert.equal(m.selected, true)
})

test('materials: rename persists; delete removes batch folders and selection entries', async () => {
  const { actions } = await import('./lib/index.js')
  const { importDir } = await import('./lib/storage.js')
  const { listMaterials, readMaterialSelection } = await import('./lib/materials.js')
  const made = await actions.createSubject({ input: { name: 'MatEdit', chapters: [{ title: 'Ch1' }], sections: [{ type: 'single', label: '单选题', count: 1, scorePer: 5 }] } })
  const base = importDir(made.name)
  for (const b of ['e1', 'e2', 'e3']) {
    mkdirSync(join(base, b), { recursive: true })
    writeFileSync(join(base, b, '_blocks.json'), JSON.stringify({ blocks: [{ text: '资料 ' + b }] }))
    writeFileSync(join(base, b, '_import.json'), JSON.stringify({ source: 'D:\\docs\\' + b + '.pdf', kind: 'mineru', createdAt: '2026-01-01' }))
  }
  await actions.setMaterialSelection({ subjectId: made.id, selected: ['e1', 'e2'] })
  const rn = await actions.renameMaterial({ subjectId: made.id, batch: 'e2', name: '新名字' })
  assert.equal(rn.materials.find(x => x.batch === 'e2').name, '新名字')
  assert.equal(listMaterials(made.name).find(x => x.batch === 'e2').name, '新名字')
  assert.ok(existsSync(join(base, 'e2')))
  const dl = await actions.deleteMaterials({ subjectId: made.id, batches: ['e1', 'e3'] })
  assert.deepEqual(dl.materials.map(x => x.batch), ['e2'])
  assert.equal(existsSync(join(base, 'e1')), false)
  assert.equal(existsSync(join(base, 'e3')), false)
  assert.equal(existsSync(join(base, 'e2')), true)
  assert.deepEqual(readMaterialSelection(made.name), ['e2'])
  await assert.rejects(() => actions.deleteMaterials({ subjectId: made.id, batches: ['nope'] }), /没有选中要删除的资料/)
})

test('materials: blueprint prompt carries checked material excerpt', async () => {
  const { buildBlueprint } = await import('./lib/blueprint.js')
  let seen = ''
  const complete = async (llm, selection, opts) => { seen = opts.prompt; return JSON.stringify({ points: [{ chapter: 1, type: 'single', point: '函数定义' }] }) }
  await buildBlueprint({
    complete, llm: {}, selection: { provider: 'x', model: 'y' },
    subject: { name: '测试科', chapters: [{ chapter: 1, title: '函数' }], sections: [{ type: 'single', label: '单选题', count: 1, scorePer: 5 }] },
    chapters: [{ chapter: 1, title: '函数' }], counts: { single: 1 }, materialText: 'MAGIC_MATERIAL_42',
  })
  assert.match(seen, /MAGIC_MATERIAL_42/)
})
