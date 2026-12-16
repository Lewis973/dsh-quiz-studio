/**
 * 知识点回收站。
 *
 * 删除 → 进回收站；回收站只在两次启动之间保留，
 * 下次启动 DSH 时清空（用户要求的「下次重启就删掉」）。
 */
import { existsSync, readFileSync, writeFileSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { getSubject, reload as reloadSubjects, restoreSubject } from './subjects.js'
import { STATE_DIR } from './storage.js'

function recycleDir() {
  return join(STATE_DIR, 'recycle')
}

/** 启动时清空回收站：同一进程内插件热重载不清，进程重启才清。 */
export function purgeRecycle() {
  try {
    const dir = recycleDir()
    const pidFile = join(dir, '.pid')
    if (existsSync(pidFile)) {
      const oldPid = readFileSync(pidFile, 'utf8').trim()
      if (oldPid === String(process.pid)) return
    }
    if (existsSync(dir)) rmSync(dir, { recursive: true, force: true })
    mkdirSync(dir, { recursive: true })
    writeFileSync(pidFile, String(process.pid), 'utf8')
  } catch { /* 忽略 */ }
}

function readCards(subject) {
  const path = join(subject.baseDir, 'cards.json')
  if (!existsSync(path)) throw new Error('该科目没有知识点卡片')
  return { path, data: JSON.parse(readFileSync(path, 'utf8')) }
}

function writeCards(path, data) {
  data.totals = {
    chapters: (data.chapters ?? []).length,
    cards: (data.chapters ?? []).reduce((s, c) => s + (c.cards?.length ?? 0), 0),
    byLevel: (data.chapters ?? []).reduce((acc, c) => {
      for (const card of c.cards ?? []) acc[card.level] = (acc[card.level] ?? 0) + 1
      return acc
    }, {}),
  }
  writeFileSync(path, JSON.stringify(data, null, 2) + '\n', 'utf8')
  return data.totals
}

/** 删除一张卡片 → 回收站。 */
export function deleteCard(subjectId, cardId) {
  const subject = getSubject(subjectId)
  if (!subject) throw new Error('科目不存在')
  const { path, data } = readCards(subject)

  let removed = null
  for (const ch of data.chapters ?? []) {
    const idx = (ch.cards ?? []).findIndex(c => c.id === cardId)
    if (idx >= 0) {
      removed = { card: ch.cards[idx], chapterNo: ch.no, chapterTitle: ch.title }
      ch.cards.splice(idx, 1)
      break
    }
  }
  if (!removed) throw new Error('卡片不存在')

  const dir = recycleDir()
  mkdirSync(dir, { recursive: true })
  const file = join(dir, `${subjectId}__${cardId}__${Date.now()}.json`)
  writeFileSync(file, JSON.stringify({ subjectId, ...removed, deletedAt: new Date().toISOString() }, null, 2) + '\n', 'utf8')

  const totals = writeCards(path, data)
  reloadSubjects()
  return { ok: true, removed: cardId, totals, recycled: file }
}

/** 删除一整章 → 回收站（一次恢复整章）。 */
export function deleteChapter(subjectId, chapterNo) {
  const subject = getSubject(subjectId)
  if (!subject) throw new Error('科目不存在')
  const { path, data } = readCards(subject)

  const idx = (data.chapters ?? []).findIndex(c => Number(c.no) === Number(chapterNo))
  if (idx < 0) throw new Error('章节不存在')
  const ch = data.chapters[idx]
  const removed = {
    kind: 'chapter',
    chapterNo: ch.no,
    chapterTitle: ch.title,
    cards: ch.cards ?? [],
    quickref: ch.quickref ?? [],
  }
  data.chapters.splice(idx, 1)

  const dir = recycleDir()
  mkdirSync(dir, { recursive: true })
  const stamp = `${subjectId}__chapter-${chapterNo}__${Date.now()}.json`
  const file = join(dir, stamp)
  writeFileSync(file, JSON.stringify({ subjectId, ...removed, deletedAt: new Date().toISOString() }, null, 2) + '\n', 'utf8')

  const totals = writeCards(path, data)
  reloadSubjects()
  return { ok: true, removedChapter: Number(chapterNo), removedCards: removed.cards.length, totals, recycled: file }
}

/** 删除当前科目的全部知识点 → 回收站。 */
export function deleteAllCards(subjectId) {
  const subject = getSubject(subjectId)
  if (!subject) throw new Error('科目不存在')
  const { path, data } = readCards(subject)
  const chapters = data.chapters ?? []
  const cardCount = chapters.reduce((s, c) => s + (c.cards?.length ?? 0), 0)
  if (!cardCount) return { ok: true, removedCards: 0, totals: writeCards(path, data) }

  const dir = recycleDir()
  mkdirSync(dir, { recursive: true })
  const file = join(dir, `${subjectId}__all__${Date.now()}.json`)
  writeFileSync(file, JSON.stringify({
    subjectId, kind: 'all', chapters, deletedAt: new Date().toISOString(),
  }, null, 2) + '\n', 'utf8')

  data.chapters = []
  const totals = writeCards(path, data)
  reloadSubjects()
  return { ok: true, removedCards: cardCount, totals, recycled: file }
}

/** 重命名单张卡片。 */
export function renameCard(subjectId, cardId, name) {
  const subject = getSubject(subjectId)
  if (!subject) throw new Error('科目不存在')
  const clean = String(name ?? '').trim()
  if (!clean) throw new Error('名称不能为空')
  const { path, data } = readCards(subject)
  let hit = null
  for (const ch of data.chapters ?? []) {
    hit = (ch.cards ?? []).find(c => c.id === cardId)
    if (hit) break
  }
  if (!hit) throw new Error('卡片不存在')
  hit.name = clean
  const totals = writeCards(path, data)
  reloadSubjects()
  return { ok: true, id: cardId, name: clean, totals }
}

/** 重命名整章。 */
export function renameChapter(subjectId, chapterNo, title) {
  const subject = getSubject(subjectId)
  if (!subject) throw new Error('科目不存在')
  const clean = String(title ?? '').trim()
  if (!clean) throw new Error('章节名不能为空')
  const { path, data } = readCards(subject)
  const ch = (data.chapters ?? []).find(c => Number(c.no) === Number(chapterNo))
  if (!ch) throw new Error('章节不存在')
  ch.title = clean
  const totals = writeCards(path, data)
  reloadSubjects()
  return { ok: true, chapterNo: Number(chapterNo), title: clean, totals }
}

/** 回收站操作：list / restore / purge。 */
export function recycle(action = 'list', file) {
  const dir = recycleDir()

  if (action === 'purge') {
    if (existsSync(dir)) rmSync(dir, { recursive: true, force: true })
    return { ok: true, items: [] }
  }

  if (action === 'restore') {
    if (!file || !existsSync(file)) throw new Error('回收站里没有这一项')
    if (statSync(file).isDirectory()) {
      return restoreSubject(file)
    }
    const item = JSON.parse(readFileSync(file, 'utf8'))
    const subject = getSubject(item.subjectId)
    if (!subject) throw new Error('原科目已不存在')
    const { path, data } = readCards(subject)

    if (item.kind === 'all' && Array.isArray(item.chapters)) {
      for (const ch of item.chapters) {
        const exist = (data.chapters ?? []).find(c => Number(c.no) === Number(ch.no))
        if (exist) exist.cards.push(...(ch.cards ?? []))
        else data.chapters.push(ch)
      }
      data.chapters.sort((a, b) => Number(a.no) - Number(b.no))
      const totals = writeCards(path, data)
      rmSync(file, { force: true })
      reloadSubjects()
      return { ok: true, restoredCards: item.chapters.reduce((s, c) => s + (c.cards?.length ?? 0), 0), totals }
    }

    if (item.kind === 'chapter' && Array.isArray(item.cards)) {
      let ch = (data.chapters ?? []).find(c => Number(c.no) === Number(item.chapterNo))
      if (!ch) {
        ch = { no: item.chapterNo, title: item.chapterTitle, cards: [], quickref: item.quickref ?? [] }
        data.chapters.push(ch)
        data.chapters.sort((a, b) => Number(a.no) - Number(b.no))
      }
      ch.cards.push(...item.cards)
      const totals = writeCards(path, data)
      rmSync(file, { force: true })
      reloadSubjects()
      return { ok: true, restoredCards: item.cards.length, totals }
    }

    let ch = (data.chapters ?? []).find(c => Number(c.no) === Number(item.chapterNo))
    if (!ch) {
      ch = { no: item.chapterNo, title: item.chapterTitle, cards: [], quickref: [] }
      data.chapters.push(ch)
      data.chapters.sort((a, b) => Number(a.no) - Number(b.no))
    }
    ch.cards.push(item.card)
    const totals = writeCards(path, data)
    rmSync(file, { force: true })
    reloadSubjects()
    return { ok: true, totals }
  }

  const items = []
  if (existsSync(dir)) {
    for (const name of readdirSync(dir)) {
      if (!name.endsWith('.json')) continue
      try {
        const j = JSON.parse(readFileSync(join(dir, name), 'utf8'))
        const kind = j.kind === 'chapter' || j.kind === 'all' ? j.kind : 'card'
        const cardCount = kind === 'all'
          ? (j.chapters ?? []).reduce((s, c) => s + (c.cards?.length ?? 0), 0)
          : 0
        items.push({
          file: join(dir, name),
          kind,
          name: kind === 'all'
            ? `全部知识点（${cardCount} 张）`
            : kind === 'chapter'
              ? `第 ${j.chapterNo} 章 ${j.chapterTitle || ''}（${(j.cards ?? []).length} 张）`
              : (j.card?.name ?? '未命名'),
          level: kind === 'card' ? (j.card?.level ?? '') : '',
          subjectId: j.subjectId,
          deletedAt: j.deletedAt,
        })
      } catch { /* 跳过损坏项 */ }
    }
    // 被删除的科目（整目录）
    const subjectsDir = join(dir, 'subjects')
    if (existsSync(subjectsDir)) {
      for (const name of readdirSync(subjectsDir)) {
        const manifest = join(subjectsDir, name, '_manifest.json')
        if (!existsSync(manifest)) continue
        try {
          const j = JSON.parse(readFileSync(manifest, 'utf8'))
          items.push({
            file: join(subjectsDir, name),
            kind: 'subject',
            name: `科目「${j.name}」`,
            level: '',
            subjectId: j.id,
            deletedAt: j.deletedAt,
          })
        } catch { /* 跳过损坏项 */ }
      }
    }
  }
  items.sort((a, b) => String(b.deletedAt).localeCompare(String(a.deletedAt)))
  return { ok: true, items }
}