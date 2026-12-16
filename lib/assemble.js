/**
 * 组卷工具：换题、候选题、可种子洗牌。
 *
 * 从题库抽题组卷的旧逻辑已删除 —— 0.2.0 起出卷全部走 AI 新题流水线
 * （blueprint.js + ai-questions.js）。这里只保留预览里「换一题」需要的部分。
 */
import { createHash } from 'node:crypto'

/* ───────────────────────── PRNG ───────────────────────── */

function hashSeed(str) {
  const h = createHash('sha256').update(String(str)).digest()
  return h.readUInt32LE(0)
}

/** mulberry32：小而稳的可种子 PRNG。 */
function mulberry32(seed) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** Fisher-Yates，可种子。返回新数组，不改原数组。 */
function shuffle(items, seed) {
  const arr = [...items]
  const rand = mulberry32(hashSeed(seed))
  for (let i = arr.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rand() * (i + 1))
    const tmp = arr[i]
    arr[i] = arr[j]
    arr[j] = tmp
  }
  return arr
}

/* ───────────────────────── 抽题 ───────────────────────── */

/**
 * 从题库里挑一组题。
 *
 * @param {Object} input
 *   bank       基础题库（数组）
 *   spec       卷面规格 { sections: [{type, count, scorePer}] }
 *   chapters   章节过滤（无机用章号数组；高数留空表示全部）
 *   difficulty 难度过滤：0=不限，1/2/3=指定
 *   seed       随机种子
 *   blueprint  可选，章节配额 { chapters: [{chapter, count}] } 或考点权重
 *   exclude    Set<uid>，本次组卷已用过的题
 * @returns {{sections, gaps, totalScore, totalCount, seed}}
 */

/**
 * 按章配额抽题。
 * 例：blueprint.chapters = [{chapter:1,count:22},...] 表示各章的历史题量；
 * 按这个比例把 count 个名额分配到各章，再在章内随机取。
 */

/* ───────────────────────── 换题 ───────────────────────── */

/**
 * 为某一题的某个位置换一道同题型、同章节、尽量同难度的题。
 * 只影响这一张卷，不改其他位置。
 *
 * @returns {{ok, uid?, item?, reason?}}
 */
export function swapOne({ bank, paper, sectionIndex, itemIndex, pickUid = null, seed = Date.now() }) {
  const section = paper.sections[sectionIndex]
  if (!section) return { ok: false, reason: '该题型不存在' }
  const currentUid = section.items[itemIndex]
  if (!currentUid) return { ok: false, reason: '该位置没有题目' }

  const current = bank.find(q => q.uid === currentUid)
  if (!current) return { ok: false, reason: '当前题不在题库中' }

  const usedInPaper = new Set(paper.sections.flatMap(s => s.items))

  if (pickUid) {
    const target = bank.find(q => q.uid === pickUid)
    if (!target) return { ok: false, reason: '指定的题不存在' }
    if (usedInPaper.has(pickUid)) return { ok: false, reason: '这道题已在当前卷中' }
    if (target.type !== current.type) return { ok: false, reason: '题型必须一致' }
    return { ok: true, uid: pickUid, item: target }
  }

  // 自动挑选：同题型 → 同章优先 → 同难度优先 → 排除已用
  let candidates = bank.filter(q =>
    q.type === current.type &&
    !usedInPaper.has(q.uid),
  )
  if (!candidates.length) return { ok: false, reason: '没有可替换的同题型题目' }

  candidates.sort((a, b) => {
    const scoreA = (a.chapter === current.chapter ? 0 : 1) * 10 + Math.abs(a.difficulty - current.difficulty)
    const scoreB = (b.chapter === current.chapter ? 10 : 0) * (b.chapter === current.chapter ? 0 : 1) + Math.abs(b.difficulty - current.difficulty)
    return scoreA - scoreB
  })

  const picked = shuffle(candidates.slice(0, Math.min(6, candidates.length)), seed)[0]
  return { ok: true, uid: picked.uid, item: picked }
}

/** 返回同考点/同章节的候选题，供 UI 展示。 */
export function candidatesFor({ bank, paper, sectionIndex, itemIndex, limit = 12 }) {
  const section = paper.sections[sectionIndex]
  if (!section) return []
  const current = bank.find(q => q.uid === section.items[itemIndex])
  if (!current) return []
  const usedInPaper = new Set(paper.sections.flatMap(s => s.items))

  return bank
    .filter(q => q.type === current.type && !usedInPaper.has(q.uid))
    .map(q => ({
      uid: q.uid,
      kp: q.kp,
      chapter: q.chapter,
      difficulty: q.difficulty,
      difficultyLabel: q.difficultyLabel,
      stem: String(q.stem).slice(0, 120),
      sameChapter: q.chapter === current.chapter,
      sameKp: q.kp === current.kp,
    }))
    .sort((a, b) => (Number(b.sameKp) - Number(a.sameKp)) || (Number(b.sameChapter) - Number(a.sameChapter)))
    .slice(0, limit)
}

/* ───────────────────────── 试卷对象 ───────────────────────── */

/*
 * 从题库抽题组卷的 createPaper 已删除：0.2.0 起出卷全部走 AI 新题流水线
 * （lib/blueprint.js + lib/ai-questions.js），本文件只保留「换题」相关的工具。
 */

export { hashSeed, mulberry32 }

