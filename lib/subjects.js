/**
 * 科目包加载器。
 *
 * 扫描两处：
 *   1. <插件>/data/<id>/            内置科目（只读）
 *   2. $DSH_HOME/self-quiz/subjects/<id>/   用户自建（可增删改）
 * 用户目录优先 —— 同名时覆盖内置。
 *
 * 每个科目目录含 spec.json + bank.json；可选 cards.json。
 */
import { existsSync, readFileSync, readdirSync, mkdirSync, writeFileSync, rmSync, cpSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { homedir } from 'node:os'
import { readJson } from './util.js'
import {
  typesOf, serializeTypes, typeMapOf, newTypeFrom, validateType, sectionHeading,
} from './quality.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const BUILTIN_ROOT = resolve(HERE, '..', 'data')
const DSH_HOME = process.env.DSH_HOME || join(homedir(), '.dsh')
const USER_ROOT = join(DSH_HOME, 'self-quiz', 'subjects')

let cache = null

/** 扫描一个根目录下的科目。 */
function scanRoot(root, source) {
  const out = []
  let entries = []
  try {
    entries = readdirSync(root, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => e.name)
  } catch { return out }

  for (const dir of entries) {
    const base = join(root, dir)
    const spec = readJson(join(base, 'spec.json'))
    const bank = readJson(join(base, 'bank.json'))
    if (!spec || !bank) continue
    const whole = {
      id: dir,
      source,
      baseDir: base,
      spec,
      name: spec.subjectName ?? spec.title ?? dir,
      title: spec.title ?? dir,
      formulaFormat: spec.formulaFormat ?? (dir === 'gaoshu' ? 'latex' : 'html'),
      calculator: Boolean(spec.calculator),
      duration: spec.duration ?? 150,
      note: spec.note ?? '',
      sections: spec.sections ?? [],
      chapters: normalizeChapters(spec, bank.items ?? []),
      items: bank.items ?? [],
      cards: readJson(join(base, 'cards.json')),
      // false = 解析文件没有可靠目录，不按章节展示（如高数笔记）
      cardChapters: spec.cardChapters !== false,
    }
    whole.questionTypes = typesOf(whole)
    out.push(whole)
  }
  return out
}

/**
 * 章节列表：优先用 spec.chapters（带序号与标题），
 * 否则从题库的 chapter / chapterTitle 汇总。
 */
function normalizeChapters(spec, items) {
  if (Array.isArray(spec.chapters) && spec.chapters.length) {
    const counts = new Map()
    for (const q of items) {
      const no = Number(q.chapter) || 0
      counts.set(no, (counts.get(no) ?? 0) + 1)
    }
    return spec.chapters.map(c => ({
      chapter: Number(c.no) || 0,
      title: String(c.title ?? ''),
      count: counts.get(Number(c.no)) ?? 0,
    }))
  }
  const map = new Map()
  for (const q of items) {
    const no = Number(q.chapter) || 0
    if (no <= 0) continue
    if (!map.has(no)) map.set(no, { chapter: no, title: q.chapterTitle || `第 ${no} 章`, count: 0 })
    map.get(no).count += 1
  }
  return [...map.values()].sort((a, b) => a.chapter - b.chapter)
}

/** 重新扫描。用户目录覆盖内置。 */
export function reload() {
  const builtin = scanRoot(BUILTIN_ROOT, 'builtin')
  const user = scanRoot(USER_ROOT, 'user')
  const byId = new Map()
  for (const s of builtin) byId.set(s.id, s)
  for (const s of user) byId.set(s.id, s)   // 同名覆盖
  cache = [...byId.values()].sort((a, b) => (a.id === 'gaoshu' ? -1 : b.id === 'gaoshu' ? 1 : a.name.localeCompare(b.name)))
  return cache
}

function ensure() {
  if (!cache) reload()
  return cache
}

/** 卡片统计 + 是否按章节展示。单章「正文」视为没有可靠章节。 */
export function cardsMeta(s) {
  const chapters = s?.cards?.chapters ?? []
  const cardCount = chapters.reduce((n, ch) => n + (ch.cards?.length ?? 0), 0)
  const only = chapters.length === 1 ? String(chapters[0].title ?? '').trim() : ''
  const blankSingle = chapters.length === 1 && /^(正文|全文|未分章|知识点|无章节)$/.test(only)
  const flat = s?.cardChapters === false || chapters.length === 0 || blankSingle
  return { hasCards: Boolean(s?.cards) && cardCount > 0, cardCount, cardChapters: !flat, flat }
}

/** 科目列表（给 UI，不含题库实体）。 */
export function listSubjects() {
  return ensure().map(s => {
    const meta = cardsMeta(s)
    return {
      id: s.id,
      name: s.name,
      source: s.source,
      formulaFormat: s.formulaFormat,
      calculator: s.calculator,
      duration: s.duration,
      sections: s.sections,
      chapters: s.chapters,
      questionTypes: (s.questionTypes ?? []).map(t => ({
        id: t.id, label: t.label, options: t.options, rubric: t.rubric,
        scorePer: t.scorePer, builtin: t.builtin,
      })),
      total: s.items.length,
      counts: countByType(s.items),
      rules: Array.isArray(s.rules) ? s.rules : [],
      hasCards: meta.hasCards,
      cardCount: meta.cardCount,
      cardChapters: meta.cardChapters,
    }
  })
}

export function getSubject(id) {
  return ensure().find(s => s.id === id) ?? null
}

export function getBank(id) {
  const s = getSubject(id)
  return s ? s.items : null
}

function countByType(items) {
  const out = {}
  for (const q of items) out[q.type] = (out[q.type] ?? 0) + 1
  return out
}

/* ───────── 新建 / 重命名 / 删除 / 恢复科目 ───────── */

const SUBJECT_TRASH = join(DSH_HOME, 'self-quiz', 'recycle', 'subjects')

/** 生成合法 id：小写字母数字与连字符。 */
function makeSubjectId(name) {
  const base = String(name ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5]+/g, '-')
    .replace(/^-+|-+$/g, '')
  const ascii = /^[a-z0-9-]+$/.test(base) ? base : 'subject'
  let id = ascii
  let n = 2
  while (existsSync(join(USER_ROOT, id))) { id = `${ascii}-${n}`; n += 1 }
  return id
}

/** 从题库反推章节（新建科目且没有章节时用）。 */
export function chaptersFromItems(items) {
  const map = new Map()
  for (const q of items ?? []) {
    const no = Number(q.chapter) || 0
    if (no <= 0 || map.has(no)) continue
    map.set(no, String(q.chapterTitle ?? '').trim() || `第 ${no} 章`)
  }
  return [...map.entries()].sort((a, b) => a[0] - b[0]).map(([no, title]) => ({ no, title }))
}

/**
 * 创建用户科目。
 * @param {Object} input { name, formulaFormat, chapters, sections, demand, items }
 */
export function createSubject(input) {
  const name = String(input?.name ?? '').trim()
  if (!name) throw new Error('科目名称不能为空')
  const id = makeSubjectId(input.id || name)
  const dir = join(USER_ROOT, id)
  mkdirSync(dir, { recursive: true })

  const items = Array.isArray(input.items) ? input.items : []
  const provided = (input.chapters ?? []).map((c, i) => ({ no: i + 1, title: String(c.title ?? c).trim() })).filter(c => c.title)
  const chapters = provided.length ? provided : chaptersFromItems(items)

  const spec = {
    version: 1,
    subject: id,
    subjectName: name,
    title: input.title || name,
    formulaFormat: input.formulaFormat === 'latex' ? 'latex' : 'html',
    calculator: Boolean(input.calculator),
    duration: Number(input.duration) || 150,
    note: String(input.note ?? ''),
    demand: String(input.demand ?? ''),
    cardChapters: chapters.length ? input.cardChapters !== false : false,
    chapters,
    sections: (input.sections ?? []).map(s => ({
      type: s.type,
      label: s.label ?? s.type,
      instruction: s.instruction ?? '',
      count: Number(s.count) || 0,
      scorePer: Number(s.scorePer) || 1,
    })),
  }

  const bank = { version: 1, subject: id, generatedAt: new Date().toISOString(), items }

  writeFileSync(join(dir, 'spec.json'), JSON.stringify(spec, null, 2) + '\n', 'utf8')
  writeFileSync(join(dir, 'bank.json'), JSON.stringify(bank, null, 2) + '\n', 'utf8')
  reload()
  return { ok: true, id, name, bankPath: join(dir, 'bank.json'), specPath: join(dir, 'spec.json') }
}

/** 重命名科目（只改显示名，不改目录）。 */
export function renameSubject(id, name) {
  const s = getSubject(id)
  if (!s) throw new Error('科目不存在')
  const clean = String(name ?? '').trim()
  if (!clean) throw new Error('科目名称不能为空')
  const specPath = join(s.baseDir, 'spec.json')
  const spec = readJson(specPath, null)
  if (!spec) throw new Error('科目配置缺失')
  spec.subjectName = clean
  writeFileSync(specPath, JSON.stringify(spec, null, 2) + '\n', 'utf8')
  reload()
  return { ok: true, id, name: clean }
}

/** 出卷章节重命名（同步知识点章节标题）。 */
export function renameSubjectChapter(id, chapterNo, title) {
  const s = getSubject(id)
  if (!s) throw new Error('科目不存在')
  const clean = String(title ?? '').trim()
  if (!clean) throw new Error('章节名不能为空')
  const specPath = join(s.baseDir, 'spec.json')
  const spec = readJson(specPath, null)
  if (!spec) throw new Error('科目配置缺失')
  const ch = (spec.chapters ?? []).find(c => Number(c.no) === Number(chapterNo))
  if (!ch) throw new Error('章节不存在')
  ch.title = clean
  writeFileSync(specPath, JSON.stringify(spec, null, 2) + '\n', 'utf8')

  const cardsPath = join(s.baseDir, 'cards.json')
  const cards = readJson(cardsPath, null)
  if (cards) {
    const cch = (cards.chapters ?? []).find(c => Number(c.no) === Number(chapterNo))
    if (cch) {
      cch.title = clean
      writeFileSync(cardsPath, JSON.stringify(cards, null, 2) + '\n', 'utf8')
    }
  }
  reload()
  return { ok: true, chapterNo: Number(chapterNo), title: clean }
}

/** 从出卷章节里移除一章（不删题库与知识点）。 */
export function deleteSubjectChapter(id, chapterNo) {
  const s = getSubject(id)
  if (!s) throw new Error('科目不存在')
  const specPath = join(s.baseDir, 'spec.json')
  const spec = readJson(specPath, null)
  if (!spec) throw new Error('科目配置缺失')
  const before = (spec.chapters ?? []).length
  spec.chapters = (spec.chapters ?? []).filter(c => Number(c.no) !== Number(chapterNo))
  if (spec.chapters.length === before) throw new Error('章节不存在')
  writeFileSync(specPath, JSON.stringify(spec, null, 2) + '\n', 'utf8')
  reload()
  return { ok: true, removed: Number(chapterNo) }
}

/** 写入自动识别的章节。 */
/** 本科目出题守则（借鉴 StudyHub）：最多 12 条、每条不超过 200 字。 */
export function setSubjectRules(id, rules) {
  const s = getSubject(id)
  if (!s) throw new Error('科目不存在')
  const specPath = join(s.baseDir, 'spec.json')
  const spec = readJson(specPath, null)
  if (!spec) throw new Error('科目配置缺失')
  const clean = []
  for (const r of Array.isArray(rules) ? rules : []) {
    const t = String(r ?? '').trim()
    if (!t) continue
    if (t.length > 200) throw new Error(`第 ${clean.length + 1} 条守则超过 200 字，请缩短`)
    clean.push(t)
    if (clean.length > 12) throw new Error('出题守则最多 12 条')
  }
  spec.rules = clean
  writeFileSync(specPath, JSON.stringify(spec, null, 2) + '\n', 'utf8')
  reload()
  return { ok: true, rules: clean }
}

export function setSubjectChapters(id, chapters, cardChapters = true) {
  const s = getSubject(id)
  if (!s) throw new Error('科目不存在')
  const specPath = join(s.baseDir, 'spec.json')
  const spec = readJson(specPath, null)
  if (!spec) throw new Error('科目配置缺失')
  const clean = (chapters ?? [])
    .map((c, i) => ({ no: Number(c.no) || i + 1, title: String(c.title ?? '').trim() }))
    .filter(c => c.title)
  if (!clean.length) return { ok: true, chapters: 0 }
  spec.chapters = clean
  spec.cardChapters = cardChapters !== false
  writeFileSync(specPath, JSON.stringify(spec, null, 2) + '\n', 'utf8')
  reload()
  return { ok: true, chapters: clean.length }
}

/* ───────── 题型：新增 / 重命名 / 改分值 / 删除 ───────── */

function writeSpec(s, spec) {
  writeFileSync(join(s.baseDir, 'spec.json'), JSON.stringify(spec, null, 2) + '\n', 'utf8')
}

/** 当前题型列表（含自定义）。 */
export function listTypes(id) {
  const s = getSubject(id)
  if (!s) throw new Error('科目不存在')
  return { ok: true, types: typesOf(s) }
}

/** 新增一个题型，并把它挂到卷面最后。 */
export function addSubjectType(id, input) {
  const s = getSubject(id)
  if (!s) throw new Error('科目不存在')
  const specPath = join(s.baseDir, 'spec.json')
  const spec = readJson(specPath, null)
  if (!spec) throw new Error('科目配置缺失')

  const current = typesOf(s)
  const def = newTypeFrom(input, current)
  const list = [...current, def]
  spec.questionTypes = serializeTypes(list)
  // 卷面同步加一栏；题量默认 0，用户自己填
  spec.sections = [
    ...(spec.sections ?? []),
    {
      type: def.id,
      label: sectionHeading(list.length - 1, def),
      instruction: String(input?.instruction ?? '').trim(),
      count: 0,
      scorePer: def.scorePer,
    },
  ]
  writeSpec(s, spec)
  reload()
  return { ok: true, type: def, types: typesOf(getSubject(id)) }
}

/** 改名 / 改每题分值 / 改卷面指令。 */
export function updateSubjectType(id, typeId, patch) {
  const s = getSubject(id)
  if (!s) throw new Error('科目不存在')
  const specPath = join(s.baseDir, 'spec.json')
  const spec = readJson(specPath, null)
  if (!spec) throw new Error('科目配置缺失')

  const current = typesOf(s)
  const target = current.find(t => t.id === typeId)
  if (!target) throw new Error('题型不存在')

  const nextLabel = patch?.label !== undefined ? String(patch.label).trim() : target.label
  const clean = validateType({
    label: nextLabel,
    options: target.options,
    rubric: target.rubric,
    scorePer: patch?.scorePer ?? target.scorePer,
    answerSpace: target.answerSpace,
  }, current, { selfId: target.id })

  const updated = {
    ...target,
    label: clean.label,
    scorePer: clean.scorePer,
    rule: target.builtin ? target.rule : (String(patch?.rule ?? '').trim() || target.rule),
  }
  spec.questionTypes = serializeTypes(current.map(t => (t.id === target.id ? updated : t)))

  // 卷面标题跟着改；序号按新顺序重排
  const list = typesOf({ ...spec, questionTypes: spec.questionTypes })
  spec.sections = (spec.sections ?? []).map(sec => {
    const def = list.find(t => t.id === sec.type)
    const index = list.findIndex(t => t.id === sec.type)
    return {
      ...sec,
      ...(def ? { label: sectionHeading(index, def) } : {}),
      ...(sec.type === target.id ? { scorePer: updated.scorePer } : {}),
      ...(patch?.instruction !== undefined && sec.type === target.id
        ? { instruction: String(patch.instruction) } : {}),
    }
  })
  writeSpec(s, spec)
  reload()
  return { ok: true, type: updated, types: typesOf(getSubject(id)) }
}

/**
 * 删除一个题型。
 * 题库里已有该题型的题不会删，只是不再出现在出卷选项里；
 * 返回 usedCount 让界面提示用户。
 */
export function deleteSubjectType(id, typeId) {
  const s = getSubject(id)
  if (!s) throw new Error('科目不存在')
  const specPath = join(s.baseDir, 'spec.json')
  const spec = readJson(specPath, null)
  if (!spec) throw new Error('科目配置缺失')

  const current = typesOf(s)
  const target = current.find(t => t.id === typeId)
  if (!target) throw new Error('题型不存在')
  const list = current.filter(t => t.id !== typeId)
  if (!list.length) throw new Error('至少要留一个题型')

  const usedCount = (s.items ?? []).filter(q => q.type === typeId).length
  spec.questionTypes = serializeTypes(list)
  // 卷面同步移除，并把剩下的大标题重排序号
  spec.sections = (spec.sections ?? [])
    .filter(sec => sec.type !== typeId)
    .map(sec => {
      const index = list.findIndex(t => t.id === sec.type)
      if (index < 0) return sec
      return { ...sec, label: sectionHeading(index, list[index]) }
    })
  writeSpec(s, spec)
  reload()
  return { ok: true, removed: target.label, usedCount, types: typesOf(getSubject(id)) }
}


/** 删除科目：整目录移入回收站，重启后清空。 */
export function deleteSubject(id) {
  const s = getSubject(id)
  if (!s) throw new Error('科目不存在')
  const dir = join(SUBJECT_TRASH, `${id}-${Date.now()}`)
  mkdirSync(dir, { recursive: true })
  for (const entry of readdirSync(s.baseDir, { withFileTypes: true })) {
    cpSync(join(s.baseDir, entry.name), join(dir, entry.name), { recursive: true })
  }
  writeFileSync(join(dir, '_manifest.json'), JSON.stringify({
    kind: 'subject', id: s.id, name: s.name, source: s.source, baseDir: s.baseDir,
    deletedAt: new Date().toISOString(),
  }, null, 2) + '\n', 'utf8')
  rmSync(s.baseDir, { recursive: true, force: true })
  reload()
  return { ok: true, id, name: s.name, recycled: dir }
}

/** 从回收站恢复科目。 */
export function restoreSubject(dir) {
  const manifestPath = join(dir, '_manifest.json')
  if (!existsSync(manifestPath)) throw new Error('回收站里没有这个科目')
  const m = JSON.parse(readFileSync(manifestPath, 'utf8'))
  if (existsSync(m.baseDir)) throw new Error('原科目目录已被占用，无法恢复')
  mkdirSync(m.baseDir, { recursive: true })
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === '_manifest.json') continue
    cpSync(join(dir, entry.name), join(m.baseDir, entry.name), { recursive: true })
  }
  rmSync(dir, { recursive: true, force: true })
  reload()
  return { ok: true, id: m.id, name: m.name, restored: true }
}

/** 更新一张知识点卡片的五段内容。 */
export function updateCard(id, cardId, patch) {
  const s = getSubject(id)
  if (!s) throw new Error('科目不存在')
  const cardsPath = join(s.baseDir, 'cards.json')
  const data = readJson(cardsPath, null)
  if (!data) throw new Error('该科目还没有知识点卡片')
  let card = null
  for (const ch of data.chapters ?? []) {
    card = (ch.cards ?? []).find(c => c.id === cardId)
    if (card) break
  }
  if (!card) throw new Error('卡片不存在')
  const p = patch ?? {}
  if (p.name !== undefined) {
    const value = String(p.name).trim()
    if (!value) throw new Error('名称不能为空')
    card.name = value
  }
  if (p.level !== undefined && ['A', 'B', 'C'].includes(String(p.level))) card.level = String(p.level)
  for (const key of ['what', 'symbols', 'pitfall']) {
    if (p[key] !== undefined) card[key] = String(p[key])
  }
  if (Array.isArray(p.formula)) card.formula = p.formula.map(x => String(x).trim()).filter(Boolean)
  if (Array.isArray(p.howto)) card.howto = p.howto.map(x => String(x).trim()).filter(Boolean)
  writeFileSync(cardsPath, JSON.stringify(data, null, 2) + '\n', 'utf8')
  reload()
  return { ok: true, id: cardId, card }
}
/** 用清洗后的卡片替换某一章。 */
export function replaceChapterCards(id, chapterNo, cards) {
  const s = getSubject(id)
  if (!s) throw new Error('科目不存在')
  const cardsPath = join(s.baseDir, 'cards.json')
  const data = readJson(cardsPath, null)
  if (!data) throw new Error('该科目还没有知识点卡片')
  const ch = (data.chapters ?? []).find(c => Number(c.no) === Number(chapterNo))
  if (!ch) throw new Error('章节不存在')
  ch.cards = (cards ?? []).map((card, i) => ({
    ...card,
    id: `ch${chapterNo}-${String(i + 1).padStart(2, '0')}`,
    what: String(card.what ?? ''),
    formula: Array.isArray(card.formula) ? card.formula.map(x => String(x).trim()).filter(Boolean) : [],
    symbols: String(card.symbols ?? ''),
    howto: Array.isArray(card.howto) ? card.howto.map(x => String(x).trim()).filter(Boolean) : [],
    pitfall: String(card.pitfall ?? ''),
    level: ['A', 'B', 'C'].includes(card.level) ? card.level : 'B',
  }))
  data.totals = {
    chapters: (data.chapters ?? []).length,
    cards: (data.chapters ?? []).reduce((n, c) => n + (c.cards?.length ?? 0), 0),
    byLevel: (data.chapters ?? []).reduce((acc, c) => {
      for (const card of c.cards ?? []) acc[card.level] = (acc[card.level] ?? 0) + 1
      return acc
    }, {}),
  }
  writeFileSync(cardsPath, JSON.stringify(data, null, 2) + '\n', 'utf8')
  reload()
  return { ok: true, chapterNo: Number(chapterNo), cards: ch.cards.length }
}

export function saveCards(id, cardsFile) {
  const s = getSubject(id)
  if (!s) throw new Error('科目不存在')
  const target = join(s.baseDir, 'cards.json')
  writeFileSync(target, JSON.stringify(cardsFile, null, 2) + '\n', 'utf8')
  reload()
  return target
}


export { USER_ROOT, BUILTIN_ROOT }
