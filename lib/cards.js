/**
 * 知识点：从题库或导入资料生成卡片，并把卡片排成 PDF。
 *
 * 两件事合在一个文件：
 *   1. 生成 —— 从 bank.json 或 MinerU 内容块推导卡片，含 A/B/C 分级与自检
 *   2. 排版 —— 整本（封面→目录→各章→速查表）与单章（章头→卡片流→速查表）
 */
import { renderMixed, renderTex } from './render.js'
import { resolveCardProfile, needsFormulaSection, needsSymbolsSection, examKindOf, fallbackSteps, CARD_PROFILES, fieldVisible, templateFor, labelFor } from './card-profiles.js'
import { esc } from './util.js'

/* ═════════════════════ 生成 ═════════════════════ */

/**
 * 知识点卡片生成（两条路径，都基于已有材料，不从零编造）。
 *
 *   A. 题库反推：从已审题库的 kp / analysis / pitfall / rubric 提炼五段式卡片。
 *      零幻觉、零模型成本 —— 因为题库本身已人工审核。
 *
 *   B. 文档抽取：从 MinerU 解析产物（full.md / content_list.json）按标题层级切分，
 *      公式保持 LaTeX 原样。只读你解析好的结果，不做识别。
 *
 * 五段式固定：是什么 / 公式 / 符号单位 / 怎么用 / 易错。
 */

/* ───────────────────── 通用工具 ───────────────────── */

/** 取第一句（到句号/问号/分号）。 */
function firstSentence(text, maxLen = 160) {
  const clean = String(text ?? '').replace(/\s+/g, ' ').trim()
  if (!clean) return ''
  const m = clean.match(/^[^。！？；\n]{6,}[。！？；]/)
  const picked = m ? m[0] : clean
  return picked.length > maxLen ? picked.slice(0, maxLen) + '…' : picked
}

/** 抽取公式：LaTeX `$...$` 优先；化学式 <sub>/<sup> 转成可读文本。 */
function extractFormulas(text) {
  const src = String(text ?? '')
  const out = []
  for (const m of src.matchAll(/\$\$([\s\S]*?)\$\$/g)) out.push(m[1].trim())
  for (const m of src.matchAll(/(?<!\$)\$([^$\n]*?)\$/g)) out.push(m[1].trim())
  // HTML 化学式：H<sub>2</sub>O → H₂O（进 formula 时用 Unicode 上标/下标，渲染端不跑 KaTeX）
  for (const m of src.matchAll(/[A-Za-z][A-Za-z0-9()·]*(?:<sub>[^<]*<\/sub>)+[A-Za-z0-9()·]*/g)) {
    const html = m[0]
    const plain = html
      .replace(/<sub>(.*?)<\/sub>/gi, (_x, s) => [...s].map(ch => SUB[ch] ?? ch).join(''))
      .replace(/<sup>(.*?)<\/sup>/gi, (_x, s) => [...s].map(ch => SUP[ch] ?? ch).join(''))
    if (plain.length <= 24) out.push(plain)
  }
  const counts = new Map()
  for (const f of out) {
    if (!f) continue
    counts.set(f, (counts.get(f) ?? 0) + 1)
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([f]) => f)
}

const SUB = { 0: '₀', 1: '₁', 2: '₂', 3: '₃', 4: '₄', 5: '₅', 6: '₆', 7: '₇', 8: '₈', 9: '₉', '+': '₊', '-': '₋' }
const SUP = { 0: '⁰', 1: '¹', 2: '²', 3: '³', 4: '⁴', 5: '⁵', 6: '⁶', 7: '⁷', 8: '⁸', 9: '⁹', '+': '⁺', '-': '⁻' }

/** 抽「符号/单位」：从解析里找 “X 表示…” “单位” 这类句子。 */
function extractSymbols(text) {
  const clean = String(text ?? '').replace(/\s+/g, ' ')
  const hits = []
  // 分号分隔的符号说明段
  for (const seg of clean.split(/[；;]/)) {
    if (/(表示|单位|记作|符号|量纲)/.test(seg) && seg.length < 200) hits.push(seg.trim())
  }
  return hits.slice(0, 6).join('；')
}

/** 从评分点转操作步骤：去掉结尾的分数标注。 */
function rubricToSteps(rubric) {
  if (!Array.isArray(rubric)) return []
  return rubric
    .map(r => String(r ?? '')
      .replace(/（\s*\d+\s*分\s*）/g, '')
      .replace(/\(\s*\d+\s*分\s*\)/g, '')
      .trim())
    .filter(Boolean)
}

/** 从文本里抽编号步骤。 */
function extractSteps(text) {
  const lines = String(text ?? '').split(/\n+/)
  const steps = []
  for (const line of lines) {
    const m = /^\s*(\d+)[.、)]\s*(.+)$/.exec(line.trim())
    if (m) steps.push(m[2].trim())
  }
  return steps
}

/** 抽易错点：找含关键词的句子。 */
function extractPitfall(text) {
  const clean = String(text ?? '').replace(/\s+/g, ' ')
  const m = String(clean).slice(0, 1200).match(/[^。；]{0,80}(注意|易错|容易错|不要|千万不要|陷阱|最常见)[^。；]{0,120}[。；]?/)
  return m ? m[0].trim() : ''
}

/** 合并多条易错点，去重。 */
function mergePitfalls(list) {
  const seen = new Set()
  const out = []
  for (const p of list) {
    const clean = String(p ?? '').trim()
    if (!clean || clean.length > 220) continue
    const key = clean.slice(0, 40)
    if (seen.has(key)) continue
    seen.add(key)
    out.push(clean)
  }
  return out.slice(0, 3).join('；')
}

/** 难度加权 → A/B/C。题库少的科目阈值要低一些，否则全是 C。 */
function assignLevel({ count, avgDifficulty, hasCalc, hasComp }) {
  const score = count * 1.5 + (avgDifficulty ?? 2) * 2 + (hasCalc ? 3 : 0) + (hasComp ? 2 : 0)
  if (score >= 9) return 'A'
  if (score >= 5) return 'B'
  return 'C'
}

/* ───────────────────── A. 题库反推 ───────────────────── */

/**
 * 从题库生成卡片。
 * @param {Array} items 统一 schema 的题目
 * @returns {Array} chapters
 */
export function cardsFromBank(items, opts = {}) {
  const profile = opts.profile ?? CARD_PROFILES.general
  const groups = new Map()
  for (const q of items) {
    const chapter = Number(q.chapter) || 0
    const kp = String(q.kp ?? '').trim() || '未分类'
    const key = `${chapter}\u0000${kp}`
    if (!groups.has(key)) {
      groups.set(key, {
        chapter, kp, items: [],
        chapterTitle: q.chapterTitle ?? '',
      })
    }
    groups.get(key).items.push(q)
  }

  // 先按章聚合
  const byChapter = new Map()
  for (const g of groups.values()) {
    if (!byChapter.has(g.chapter)) {
      byChapter.set(g.chapter, { no: g.chapter, title: g.chapterTitle || `第 ${g.chapter} 章`, cards: [], quickref: [] })
    }
    const ch = byChapter.get(g.chapter)
    const n = g.items.length
    const avgDiff = g.items.reduce((s, q) => s + (Number(q.difficulty) || 2), 0) / n
    const types = new Set(g.items.map(q => q.type))

    // 是什么：取题干首句
    const what = firstSentence(g.items[0].stem)
    // 公式：跨题汇总
    const allText = g.items.map(q => `${q.stem}\n${q.analysis}`).join('\n')
    const formula = profile.needsFormula ? extractFormulas(allText).slice(0, 4) : []
    // 符号：从解析里抽
    const symbols = profile.needsSymbols ? extractSymbols(g.items.map(q => q.analysis).join(' ')) : ''
    // 怎么用：优先评分点，其次解析里的编号步骤
    let howto = []
    for (const q of g.items) {
      const steps = rubricToSteps(q.rubric)
      if (steps.length >= 2) { howto = steps; break }
    }
    if (!howto.length) {
      for (const q of g.items) {
        const steps = extractSteps(q.analysis)
        if (steps.length >= 2) { howto = steps; break }
      }
    }
    // 兜底：按「本题数据」与设问拆分出可执行步骤，不编造做法
    if (!howto.length) {
      const q0 = g.items[0]
      const asks = String(q0.stem ?? '').split(/(?<=[。；])/).filter(s => /求|计算|判断|说明|证明|比较/.test(s))
      howto = asks.slice(0, 4).map(s => s.trim()).filter(Boolean)
    }
    // 兜底：按学科体例给步骤，不再默认「代入并检查单位」（非理科无意义）
    if (!howto.length) howto = fallbackSteps(profile)
    // 易错：跨题合并
    const pitfall = mergePitfalls([
      ...g.items.map(q => q.pitfall),
      ...g.items.map(q => extractPitfall(q.analysis)),
    ])

    const level = assignLevel({
      count: n,
      avgDifficulty: avgDiff,
      hasCalc: types.has('calc'),
      hasComp: types.has('comp'),
    })

    ch.cards.push({
      id: `ch${g.chapter}-${String(ch.cards.length + 1).padStart(2, '0')}`,
      name: g.kp,
      level,
      what,
      formula,
      formulaRaw: formula.map(f => `$$${f}$$`).join('\n'),
      symbols,
      howto,
      pitfall,
      section: '',
      sourceCount: n,
    })

    // 速查表：有公式的卡片
    for (const f of formula.slice(0, 1)) {
      ch.quickref.push({ item: g.kp, formula: f, condition: g.items[0].difficultyLabel ?? '' })
    }
  }

  return [...byChapter.values()].sort((a, b) => a.no - b.no)
}

/* ───────────────────── B. 文档抽取 ───────────────────── */

/**
 * 从 MinerU 解析块生成卡片。
 * @param {Array} blocks 统一块数组（来自 lib/mineru.js）
 * @param {Object} opts { maxCards }
 * @returns {Array} chapters
 */
export function cardsFromBlocks(blocks, opts = {}) {
  const maxCards = opts.maxCards ?? 60
  const docTitle = String(opts.title ?? '正文').trim() || '正文'

  // 哪些二级标题不适合当卡片名（题目、例题、笔记、目录这类）
  const BAD_TITLE = /^(注\s|笔记|关键词|目\s*录|小\s*结|题\s*\d|例\s*\d|例解|解\s*[:：]|练习|习题|答案)/

  const chapters = []
  let currentChapter = null
  let currentSection = null

  const ensureChapter = (title) => {
    if (!currentChapter) {
      currentChapter = { no: chapters.length + 1, title, cards: [], quickref: [] }
      chapters.push(currentChapter)
    }
    return currentChapter
  }

  const pushCard = (section) => {
    if (!section) return
    const rawName = String(section.title ?? '')
      .replace(/^第[一二三四五六七八九十百\d]+[章节部分]\s*/, '')
      .replace(/^[\d.、\s]+/, '')
      .replace(/[：:]\s*$/, '')
      .trim()
    if (!rawName || rawName.length > 40 || BAD_TITLE.test(rawName)) return
    // 没有真实二级标题时兜底出来的「正文」段落，多半是封面/摘要，不生成卡片
    if (rawName === docTitle && !section.fromHeading) return
    if (!section.texts.length && !section.equations.length) return

    const body = section.texts.join('\n')
    // 去掉「解：」「例解」这类引导词
    const cleaned = body.replace(/^\s*(例?解|分析|答)\s*[:：]\s*/g, '').trim()
    const what = firstSentence(cleaned) || (section.equations.length ? `本段给出 ${rawName} 的公式表达。` : '')
    if (!what) return

    const formula = section.equations.length
      ? section.equations.slice(0, 3)
      : extractFormulas(body).slice(0, 3)
    const symbols = extractSymbols(cleaned)
    const howto = extractSteps(cleaned)
    const pitfall = extractPitfall(cleaned)
    const level = formula.length >= 2 ? 'A' : formula.length === 1 ? 'B' : 'C'

    const ch = ensureChapter(docTitle)
    ch.cards.push({
      id: `ch${ch.no}-${String(ch.cards.length + 1).padStart(2, '0')}`,
      name: rawName,
      level,
      what,
      formula,
      formulaRaw: formula.map(f => `$$${f}$$`).join('\n'),
      symbols,
      howto,
      pitfall,
      section: '',
    })
    if (formula.length) {
      ch.quickref.push({ item: rawName, formula: formula[0], condition: '' })
    }
  }

  for (const b of blocks) {
    if (b.type === 'title') {
      if (b.level <= 1) {
        pushCard(currentSection)
        currentSection = null
        currentChapter = null
        ensureChapter(String(b.text).replace(/^[\d.、\s]+/, '').trim() || docTitle)
      } else if (b.level === 2) {
        pushCard(currentSection)
        currentSection = { title: b.text, texts: [], equations: [], fromHeading: true }
      }
      continue
    }
    if (!currentSection) {
      currentSection = { title: docTitle, texts: [], equations: [] }
    }
    if (b.type === 'text') currentSection.texts.push(b.text)
    else if (b.type === 'equation') currentSection.equations.push(b.text)
  }
  pushCard(currentSection)

  for (const ch of chapters) {
    ch.cards = ch.cards.slice(0, maxCards)
    ch.quickref = ch.quickref.slice(0, 30)
  }
  return chapters.filter(ch => ch.cards.length > 0)
}

/* ───────────────────── 包装 ───────────────────── */

/** 组装成持久化结构。 */
export function makeCardsFile(subjectId, chapters) {
  return {
    version: 1,
    subject: subjectId,
    generatedAt: new Date().toISOString(),
    chapters,
    totals: {
      chapters: chapters.length,
      cards: chapters.reduce((s, c) => s + c.cards.length, 0),
      byLevel: chapters.reduce((acc, c) => {
        for (const card of c.cards) acc[card.level] = (acc[card.level] ?? 0) + 1
        return acc
      }, {}),
    },
  }
}

/** 自检：公式能否渲染、五段是否齐全。返回问题列表。 */
export function selfCheckCards(chapters, profile = CARD_PROFILES.general) {
  // 公式段与符号段只在体例需要时才检查：解剖学这类没有公式的学科，
  // 以前会误报一片「无公式」，实际那不是问题。
  const issues = []
  for (const ch of chapters) {
    for (const card of ch.cards) {
      if (!card.what) issues.push({ uid: card.id, code: 'CARD_NO_WHAT', severity: 'warn', message: '缺「核心内容」' })
      if (profile.needsFormula && !(card.formula ?? []).length) {
        issues.push({ uid: card.id, code: 'CARD_NO_FORMULA', severity: 'info', message: '无公式' })
      }
      if (profile.needsSymbols && !String(card.symbols ?? '').trim()) {
        issues.push({ uid: card.id, code: 'CARD_NO_SYMBOLS', severity: 'info', message: '缺「符号/单位」' })
      }
      if (!(card.howto ?? []).length) issues.push({ uid: card.id, code: 'CARD_NO_HOWTO', severity: 'warn', message: '缺要点步骤' })
      if (!card.pitfall) issues.push({ uid: card.id, code: 'CARD_NO_PITFALL', severity: 'info', message: '缺「易错」' })
    }
  }
  return issues
}

/* ═════════════════════ 排版 ═════════════════════ */


const LEVEL_LABEL = { A: 'A 必会', B: 'B 理解', C: 'C 了解' }

/**
 * 生成知识点 HTML。
 * @param {Object} subject   科目包（含 cards）
 * @param {Object} filter    { chapter, level, query, scope: 'chapter' | 'book' }
 * @param {Object} assets    { katexJs, katexCss, katexAutoRender }
 */
export function buildCardsHtml(subject, filter = {}, assets = {}) {
  // 按学科体例渲染：没有公式的学科不输出公式/符号段
  const profile = resolveCardProfile(subject, { text: assets.sampleText ?? '' });
  const data = subject.cards
  if (!data) throw new Error('该科目没有知识点卡片')

  const bare = filter.bare === true
  const flat = filter.flat === true || isFlatData(data)
  const scope = !flat && filter.scope === 'chapter' ? 'chapter' : 'book'
  const onlyChapter = scope === 'chapter' ? Number(filter.chapter) : 0
  const level = filter.level || ''
  const q = String(filter.query ?? '').trim().toLowerCase()

  let chapters = data.chapters ?? []
  if (flat) {
    chapters = [{
      no: 0, title: '', intro: '', quickref: [],
      cards: chapters.flatMap(ch => ch.cards ?? []),
    }]
  } else if (onlyChapter) {
    chapters = chapters.filter(c => Number(c.no) === onlyChapter)
  }
  if (!chapters.length) throw new Error('没有匹配的章节')

  // 过滤卡片
  const filtered = chapters.map(ch => {
    let cards = ch.cards ?? []
    if (level) cards = cards.filter(c => c.level === level)
    if (q) {
      cards = cards.filter(c => {
        const hay = `${c.name} ${c.what} ${c.symbols} ${c.pitfall} ${(c.formula ?? []).join(' ')} ${(c.howto ?? []).join(' ')}`.toLowerCase()
        return hay.includes(q)
      })
    }
    return { ...ch, cards }
  }).filter(ch => ch.cards.length > 0)

  if (!filtered.length) throw new Error('没有匹配的知识点卡片')

  const totalCards = filtered.reduce((s, c) => s + c.cards.length, 0)
  const title = `${subject.name} · 知识点梳理`
  const subtitle = flat
    ? `共 ${totalCards} 张卡片`
    : scope === 'chapter'
      ? `第 ${onlyChapter} 章 ${filtered[0].title}`
      : `全 ${filtered.length} 章 · ${totalCards} 张卡片`

  const body = []
  if (!bare) body.push(renderCover({ title, subtitle, totalCards, scope, subject, chapters: filtered, flat, profile }))

  // 目录（整本才要；纯卡片版不要）
  // 无公式的学科产出的是「考点手册」，正文即分章卡片流，默认不再加一页目录
  const wantToc = assets.withToc ?? profile.needsFormula
  if (!bare && !flat && scope === 'book' && wantToc) {
    body.push(renderToc(filtered))
  }

  for (const ch of filtered) {
    body.push(renderChapter(ch, subject, { bare, flat, profile }))
  }

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<title>${esc(title)}</title>
<style>${cardsCss()}${assets.katexCss ?? ''}</style>
</head>
<body>
${body.join('\n')}
${bare ? '' : '<div class="doc-end">— 全文完 —</div>'}
${renderKatexScripts(assets)}
</body>
</html>`
}

/** 单章「正文」视为没有可靠章节。 */
function isFlatData(data) {
  const chapters = data?.chapters ?? []
  if (chapters.length !== 1) return chapters.length === 0
  return /^(正文|全文|未分章|知识点|无章节)$/.test(String(chapters[0].title ?? '').trim())
}

/* ───────────────────── 封面 ───────────────────── */

function renderCover({ title, subtitle, totalCards, scope, subject, chapters, flat, profile = CARD_PROFILES.general }) {
  const levelCount = chapters.reduce((acc, ch) => {
    for (const c of ch.cards) acc[c.level] = (acc[c.level] ?? 0) + 1
    return acc
  }, {})
  return `<section class="cover">
  <div class="cover-kicker">自 学 出 题 · 知 识 点</div>
  <h1 class="cover-title">${esc(title)}</h1>
  <div class="cover-sub">${esc(subtitle)}</div>
  <div class="cover-meta">
    <div>共 ${totalCards} 张知识点卡片</div>
    <div>A 必会 ${levelCount.A ?? 0} · B 理解 ${levelCount.B ?? 0} · C 了解 ${levelCount.C ?? 0}</div>
    ${!flat && scope === 'book' ? `<div>收录 ${chapters.length} 章</div>` : ''}
  </div>
  <div class="cover-note">
    <div class="note-title">使用说明</div>
    <div>每张卡片包含：${templateFor(profile).map(f => labelFor(profile, f)).join(' / ')}。</div>
    <div>先看「${labelFor(profile, 'what')}」把概念说完整，再按「${labelFor(profile, 'howto')}」分条记忆，最后对照「${labelFor(profile, 'pitfall')}」检查。</div>
    <div>等级含义：A 必会（考试直接考）、B 理解（知道条件会解释）、C 了解（拓展内容）。</div>
  </div>
  <div class="cover-stamp">${new Date().toISOString().slice(0, 10)}</div>
</section>`
}

/* ───────────────────── 目录 ───────────────────── */

function renderToc(chapters) {
  const rows = []
  let cardIdx = 0
  for (const ch of chapters) {
    rows.push(`<li class="toc-ch"><span class="toc-name">第 ${ch.no} 章　${esc(ch.title)}</span><span class="toc-count">${ch.cards.length} 张</span></li>`)
    for (const card of ch.cards) {
      cardIdx += 1
      rows.push(`<li class="toc-card"><span class="toc-idx">${cardIdx}</span><span class="toc-name">${esc(card.name)}</span><span class="toc-level lv-${card.level}">${card.level}</span></li>`)
    }
  }
  return `<section class="toc">
  <h1 class="toc-title">目　录</h1>
  <ol class="toc-list">
    ${rows.join('\n')}
  </ol>
</section>`
}

/* ───────────────────── 章 ───────────────────── */

function renderChapter(ch, subject, opts = {}) {
  const profile = opts.profile ?? CARD_PROFILES.general
  const parts = []
  parts.push(`<section class="chapter" data-chapter="${ch.no}">`)
  if (!opts.flat && ch.no) parts.push(`<h2 class="ch-title">第 ${ch.no} 章　${esc(ch.title)}</h2>`)
  if (ch.intro) parts.push(`<div class="ch-intro">${esc(ch.intro)}</div>`)

  let idx = 0
  for (const card of ch.cards) {
    idx += 1
    parts.push(renderCard(card, idx, ch.no, profile))
  }

  // 章末速查表（纯卡片版不要）
  if (!opts.bare && Array.isArray(ch.quickref) && ch.quickref.length) {
    parts.push(`<div class="quickref">`)
    parts.push(`<h3 class="qr-title">本章速查</h3>`)
    parts.push(`<table class="qr-table"><thead><tr><th>内容</th><th>公式</th><th>关键条件</th></tr></thead><tbody>`)
    for (const row of ch.quickref) {
      parts.push(`<tr><td>${esc(row.item)}</td><td class="qr-formula">${renderTex(row.formula, { display: false })}</td><td>${esc(row.condition)}</td></tr>`)
    }
    parts.push(`</tbody></table></div>`)
  }

  parts.push(`</section>`)
  return parts.join('\n')
}

/**
 * 渲染一张卡片。
 *
 * 采用 Anki 的「字段 + 模板 + 条件替换」做法：
 *   - templateFor(profile) 给出本学科要渲染的段落顺序（等价 note type 模板）
 *   - fieldVisible() 判断某字段是否有值，为空整段跳过（等价 {{#Field}}…{{/Field}}）
 * 因此没有公式的学科不会出现「公式 / 符号单位」段，也不会印「无公式」占位。
 */
function renderCard(card, idx, chapterNo, profile = CARD_PROFILES.general) {
  const parts = []
  const kind = card.kind || examKindOf(profile, card)
  parts.push(`<article class="card" data-level="${card.level}">`)
  parts.push(`<div class="card-head">
    <span class="card-idx">${chapterNo ? chapterNo + '.' : ''}${idx}</span>
    <span class="card-name">${esc(card.name)}</span>
    <span class="card-level lv-${card.level}">${LEVEL_LABEL[card.level] ?? card.level}</span>
    ${kind ? `<span class="card-kind">${esc(kind)}</span>` : ''}
  </div>`)

  parts.push(`<div class="card-body">`)

  for (const field of templateFor(profile)) {
    if (!fieldVisible(profile, card, field)) continue
    const label = labelFor(profile, field)
    if (field === 'what') {
      parts.push(`<div class="sec"><span class="sec-tag">${label}</span><div class="sec-body">${renderMixed(card.what)}</div></div>`)
    } else if (field === 'formula') {
      parts.push(`<div class="sec"><span class="sec-tag">${label}</span><div class="sec-body formula-body">`)
      for (const f of card.formula) parts.push(`<div class="formula-line">${renderTex(f, { display: true })}</div>`)
      parts.push(`</div></div>`)
    } else if (field === 'symbols') {
      parts.push(`<div class="sec"><span class="sec-tag">${label}</span><div class="sec-body">${renderMixed(card.symbols)}</div></div>`)
    } else if (field === 'howto') {
      parts.push(`<div class="sec"><span class="sec-tag">${label}</span><div class="sec-body"><ol class="howto">`)
      for (const step of card.howto) parts.push(`<li>${renderMixed(step)}</li>`)
      parts.push(`</ol></div></div>`)
    } else if (field === 'pitfall') {
      parts.push(`<div class="sec sec-pitfall"><span class="sec-tag">${label}</span><div class="sec-body">${renderMixed(card.pitfall)}</div></div>`)
    } else if (field === 'clinical') {
      parts.push(`<div class="sec sec-clinical"><span class="sec-tag">${label}</span><div class="sec-body">`)
      for (const c of card.clinical) parts.push(`<div>${renderMixed(c)}</div>`)
      parts.push(`</div></div>`)
    }
  }

  parts.push(`</div></article>`)
  return parts.join('\n')
}

/* ───────────────────── 公式处理 ───────────────────── */

function renderKatexScripts(assets) {
  if (!assets.katexJs) return ''
  const parts = [`<script>${assets.katexJs}</script>`]
  if (assets.katexAutoRender) parts.push(`<script>${assets.katexAutoRender}</script>`)
  parts.push(`<script>
(function () {
  function renderAll() {
    if (typeof renderMathInElement !== 'function') return false;
    renderMathInElement(document.body, {
      delimiters: [
        { left: '$$', right: '$$', display: true },
        { left: '$', right: '$', display: false }
      ],
      throwOnError: false,
      strict: false
    });
    return true;
  }
  if (!renderAll()) {
    document.addEventListener('DOMContentLoaded', renderAll);
    window.addEventListener('load', renderAll);
  }
})();
</script>`)
  return parts.join('\n')
}

/* ───────────────────── 样式 ───────────────────── */

function cardsCss() {
  return `
@page { size: A4; margin: 16mm 15mm 15mm 15mm; }
* { box-sizing: border-box; }
html, body { margin: 0; padding: 0; }
body {
  font-family: "SimSun", "Songti SC", "Microsoft YaHei", serif;
  font-size: 10.2pt; line-height: 1.7; color: #111;
  -webkit-print-color-adjust: exact; print-color-adjust: exact;
}

/* 封面 */
.cover { min-height: 250mm; display: flex; flex-direction: column; align-items: center; justify-content: center; text-align: center; page-break-after: always; break-after: page; }
.cover-kicker { font-family: "Microsoft YaHei", sans-serif; font-size: 10pt; color: #666; letter-spacing: 3px; margin-bottom: 10mm; }
.cover-title { font-family: "Microsoft YaHei", sans-serif; font-size: 22pt; font-weight: 700; margin: 0 0 5mm; }
.cover-sub { font-size: 13pt; color: #333; margin-bottom: 10mm; }
.cover-meta { font-size: 10.5pt; color: #444; line-height: 2; margin-bottom: 12mm; }
.cover-note { width: 82%; border: 1px solid #999; padding: 5mm 7mm; text-align: left; font-size: 9.4pt; line-height: 1.9; }
.cover-note .note-title { font-family: "Microsoft YaHei", sans-serif; font-weight: 700; margin-bottom: 2mm; }
.cover-stamp { margin-top: 12mm; font-size: 9pt; color: #888; }

/* 目录 */
.toc { page-break-after: always; break-after: page; padding-top: 8mm; }
.toc-title { font-family: "Microsoft YaHei", sans-serif; font-size: 18pt; text-align: center; margin: 0 0 8mm; letter-spacing: 4px; }
.toc-list { list-style: none; margin: 0; padding: 0; }
.toc-ch { display: flex; justify-content: space-between; align-items: baseline; margin-top: 4mm; padding-bottom: 1.2mm; border-bottom: 1px solid #bbb; font-family: "Microsoft YaHei", sans-serif; font-size: 11pt; font-weight: 700; }
.toc-count { font-weight: 400; font-size: 9pt; color: #777; }
.toc-card { display: flex; align-items: baseline; gap: 6px; font-size: 9.6pt; padding: 0.9mm 0 0.9mm 5mm; color: #333; }
.toc-idx { color: #999; min-width: 7mm; font-size: 8.6pt; }
.toc-name { flex: 1 1 auto; }
.toc-level { flex: 0 0 auto; font-size: 8pt; padding: 0 4px; border-radius: 2px; }

/* 章 */
.chapter { page-break-before: auto; }
.ch-title { font-family: "Microsoft YaHei", sans-serif; font-size: 16pt; font-weight: 700; margin: 0 0 3mm; padding-bottom: 2mm; border-bottom: 2px solid #333; page-break-after: avoid; break-after: avoid; }
.ch-intro { font-size: 9.8pt; color: #555; margin-bottom: 5mm; padding-left: 3mm; border-left: 3px solid #ddd; }

/* 卡片 */
.card { border: 1px solid #d8d8d8; border-radius: 3px; margin: 0 0 5mm; page-break-inside: avoid; break-inside: avoid; }
.card-head { display: flex; align-items: center; gap: 6px; padding: 2.4mm 3mm; background: #f2f4f7; border-bottom: 1px solid #d8d8d8; }
.card-idx { font-size: 8.4pt; color: #888; font-family: "Microsoft YaHei", sans-serif; min-width: 9mm; }
.card-name { flex: 1 1 auto; font-family: "Microsoft YaHei", sans-serif; font-size: 11pt; font-weight: 700; }
.card-level { flex: 0 0 auto; font-size: 8pt; padding: 0.5mm 2mm; border-radius: 2px; white-space: nowrap; }

.lv-A { background: #1f6f43; color: #fff; }
.lv-B { background: #2f5f9e; color: #fff; }
.lv-C { background: #8a6d2f; color: #fff; }

.card-body { padding: 2.6mm 3.4mm 3mm; }
.sec { display: flex; gap: 3mm; margin-bottom: 1.6mm; align-items: flex-start; }
.sec-tag { flex: 0 0 16mm; font-family: "Microsoft YaHei", sans-serif; font-size: 8.6pt; font-weight: 700; color: #444; background: #eceff3; padding: 0.6mm 0; text-align: center; border-radius: 2px; }
.sec-body { flex: 1 1 auto; min-width: 0; font-size: 10pt; text-align: justify; }
.sec-pitfall .sec-tag { background: #fbeaea; color: #8a2b2b; }
.sec-pitfall .sec-body { color: #6b2020; }

.formula-body { border-left: 2px solid #ccd; padding-left: 3mm; }
.formula-line { margin: 1mm 0; text-align: center; }
.formula-none { color: #888; font-size: 9.4pt; }

.howto { margin: 0; padding-left: 5mm; }
.howto li { margin: 0.5mm 0; }
.howto .muted { color: #999; list-style: none; }

/* 速查表 */
.quickref { margin: 6mm 0 2mm; page-break-inside: avoid; break-inside: avoid; }
.qr-title { font-family: "Microsoft YaHei", sans-serif; font-size: 12pt; font-weight: 700; margin: 0 0 2.5mm; padding-bottom: 1.4mm; border-bottom: 1.6px solid #444; }
.qr-table { width: 100%; border-collapse: collapse; font-size: 9.2pt; }
.qr-table th { background: #f0f2f5; font-family: "Microsoft YaHei", sans-serif; font-weight: 700; text-align: left; padding: 1.6mm 2mm; border: 1px solid #ccc; }
.qr-table td { padding: 1.6mm 2mm; border: 1px solid #ccc; vertical-align: top; }
.qr-formula { text-align: center; }

.doc-end { text-align: center; font-size: 8.6pt; color: #888; margin-top: 8mm; }

/* 打印 */
@media print {
  .card { break-inside: avoid; }
  .qr-table tr { break-inside: avoid; }
}
`
}
