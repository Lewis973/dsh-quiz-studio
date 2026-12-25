/**
 * 阶段 1：考点蓝图。
 *
 * 这是整套出题策略的地基。旧做法是「一次模型调用直接出题」，
 * 模型边选题边写题，结果是章节乱、重复多、难度漂。
 * 现在先把「出哪些考点、每个考点考什么、属于哪一章、什么难度」定下来，
 * 后面的命题只能绑定这些考点，不能自己另起炉灶。
 *
 * 三件事在这里做：
 *   1. 章节配额：按你选的章节把题量铺开，不让某一章吃掉全部题目。
 *   2. 难度配比：单一难度也要有梯度，不能全落在同一档。
 *   3. 与题库去重：把题库已有的考点标签喂给模型，明确要求避开。
 */

import { DIFFICULTY_NAME, DIFFICULTY_RULE, typeMeta, typeMapOf, subjectRulesText } from './quality.js'
import { runPool } from './util.js'
/** 一张卷最多让模型一次列多少个考点（超过就分批）。 */
const BLUEPRINT_BATCH = 12
/**
 * 同时问几批考点。
 *
 * 实测：模型出题的速度大约 10 token/秒，瓶颈是「输出长度」而不是调用次数。
 * 一次问 7 个考点要 160 秒，拆成每章一批并行问，同样的题量约 60 秒。
 * 所以这里按章节切、并行跑。
 */
const BLUEPRINT_CONCURRENCY = 4


/* ───────────────────── 章节配额 ───────────────────── */

/**
 * 把每个题型的题量分到所选章节。
 *
 * 规则：
 *   - 每个被选中的章节至少要分到 1 道（题量足够时），保证铺开；
 *   - 剩下的按「大章节多一点」的直觉平均分；
 *   - 题型在章节之间轮流分配，而不是「第一章全单选、第二章全判断」；
 *   - 题量少于章节数时，优先给靠前的章节，并如实返回缺口。
 *
 * @param {Array<{chapter:number,title:string}>} chapters 已选章节
 * @param {Record<string,number>} counts 每个题型的题量
 * @returns {{slots:Array<{chapter:number,title:string,type:string,difficulty:number}>, shortfall:Array}}
 */
export function allocateSlots(chapters, counts, difficulty = 0, typeMap = null) {
  const types = Object.keys(counts).filter(t => (Number(counts[t]) || 0) > 0)
  const total = types.reduce((n, t) => n + Number(counts[t]), 0)
  const slots = []
  const shortfall = []
  if (!types.length || !chapters.length) return { slots, shortfall }

  // 每个章节至少 1 道的下限，再轮着把富余加回去
  const perChapter = chapters.map(ch => ({ chapter: Number(ch.chapter) ?? ch.no, title: ch.title, quota: 0 }))
  let budget = total
  for (const row of perChapter) {
    if (budget <= 0) break
    row.quota = 1
    budget -= 1
  }
  let cursor = 0
  while (budget > 0) {
    perChapter[cursor % perChapter.length].quota += 1
    budget -= 1
    cursor += 1
  }

  // 题型按轮转分配：每章依次从「还没发完的题型」里各取一个，
  // 这样任何一章都不会被单一题型占满。
  const left = {}
  for (const t of types) left[t] = Number(counts[t]) || 0
  const order = types.slice()
  let ti = 0
  for (const row of perChapter) {
    for (let i = 0; i < row.quota; i += 1) {
      // 找下一个还有剩余的题型
      let picked = ''
      for (let k = 0; k < order.length; k += 1) {
        const t = order[(ti + k) % order.length]
        if (left[t] > 0) { picked = t; ti = (ti + k + 1) % order.length; break }
      }
      if (!picked) break
      left[picked] -= 1
      slots.push({
        chapter: row.chapter,
        title: row.title,
        type: picked,
        typeLabel: typeMap ? typeMeta(typeMap, picked).label : picked,
        difficulty,
      })
    }
  }

  // 题型池没发完（章节配额被截断）的如实报短缺
  for (const [type, missing] of Object.entries(left)) {
    if (missing > 0) shortfall.push({ type, missing })
  }
  return { slots, shortfall }
}

/**
 * 难度配比：单一难度也要有梯度。
 * 例如选「中等」，实际按 2 成基础 / 6 成中等 / 2 成较难铺开。
 * 选「不限」则完全交给模型按考点自然难度决定。
 */
export function difficultyMix(slots, difficulty) {
  const d = Number(difficulty) || 0
  if (!d) return slots.map(s => ({ ...s, difficulty: 0 }))
  const ratio = d === 1 ? [0.7, 0.3, 0] : d === 2 ? [0.2, 0.6, 0.2] : [0, 0.4, 0.6]
  const n = slots.length
  const base = [1, 2, 3]
  const counts = ratio.map((r, i) => {
    const want = i === ratio.length - 1 ? n - ratio.slice(0, -1).reduce((a, x) => a + Math.round(x * n), 0) : Math.round(r * n)
    return Math.max(0, want)
  })
  // 至少保证出现两档（有梯度）
  if (n >= 3 && counts.filter(c => c > 0).length < 2) {
    counts[base.indexOf(d)] = Math.max(1, counts[base.indexOf(d)] - 1)
    const other = base.indexOf(d) === 1 ? 0 : 1
    counts[other] += 1
  }
  const list = []
  counts.forEach((c, i) => { for (let k = 0; k < c; k += 1) list.push(base[i]) })
  while (list.length < n) list.push(d)
  // 打散，而不是前面全是基础题
  for (let i = list.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1))
    ;[list[i], list[j]] = [list[j], list[i]]
  }
  return slots.map((s, i) => ({ ...s, difficulty: list[i] ?? d }))
}

/* ───────────────────── 提示词 ───────────────────── */

/** 从题库里抽已有的考点标签，喂给模型避免重复。 */
function existingPoints(bank, limit = 120) {
  const seen = new Set()
  const out = []
  for (const q of bank ?? []) {
    const kp = String(q.kp ?? '').trim()
    if (!kp || seen.has(kp)) continue
    seen.add(kp)
    out.push(kp)
    if (out.length >= limit) break
  }
  return out
}

function slotLine(slot, typeMap) {
  return `- 第 ${slot.chapter} 章 ${slot.title}｜${typeMeta(typeMap, slot.type).label}｜${DIFFICULTY_NAME[slot.difficulty] ?? '不限'}`
}

/**
 * 阶段 1 的提示词。
 * @param {Object} req
 *   subjectName, chapters, slots, counts, difficulty, demand, existing, avoidStems
 */
function blueprintPrompt(req) {
  const system = [
    '你是一名有多年命题经验的学科老师。你的任务是列出一份「考点清单」，不是出题。',
    '考点必须是这个科目这门课真实存在的知识点，不能编造不存在的定理、人名或数据。',
    '只输出 JSON，不要任何解释。',
  ].join('\n')

  const byChapter = new Map()
  for (const slot of req.slots) {
    if (!byChapter.has(slot.chapter)) byChapter.set(slot.chapter, [])
    byChapter.get(slot.chapter).push(slot)
  }

  const planLines = []
  for (const [chapter, list] of byChapter) {
    const title = list[0].title
    planLines.push(`第 ${chapter} 章 ${title}（${list.length} 个考点）`)
    for (const slot of list) planLines.push('  ' + slotLine(slot, req.typeMap))
  }

  const demand = String(req.demand ?? '').trim()
  const rules = subjectRulesText(req.subject)
  const existing = req.existing ?? []
  const avoid = req.avoidStems ?? []

  const prompt = [
    `科目：${req.subjectName}`,
    `任务：为下面这张卷子列出 ${req.slots.length} 个考点，每个考点正好对应一道题。`,
    '',
    '【章节与题型分配】',
    ...planLines,
    '',
    '【难度总要求】' + (DIFFICULTY_RULE[Number(req.difficulty) || 0] ?? DIFFICULTY_RULE[0]),
    '',
    rules,
    '【出考点时必须满足】',
    '1. 考点必须落在指定的章节内，不能跨章。必须写清具体是这一章里的哪个知识内容（例如「第二换元法处理含根式的不定积分」），不能只写「不定积分」这种大标题。',
    '2. 每个考点只覆盖一个可独立判断的知识点，不能让一道题同时考好几件事。',
    '3. 全部考点不能重复，同一个知识点不能换个说法出现两次。',
    '4. 考点要配有「可考的角度」：说明这道题打算从哪个方向问——是正向计算、反向判断、条件辨析、还是比较两个相近概念。',
    '5. 题型和难度必须和分配的一一对应，不能自作主张调整。',
    existing.length
      ? `6. 下面是题库里已经存在的考点，不能和它们重复：\n${existing.map(x => '   · ' + x).join('\n')}`
      : '6. 这是本科目的第一批题目，没有历史考点需要避开。',
    avoid.length
      ? `7. 下面这些题干已经在卷子里了，新考点不能和它们撞：\n${avoid.map(x => '   · ' + String(x).slice(0, 80)).join('\n')}`
      : '',
    demand ? `8. 用户的额外要求（优先满足）：${demand}` : '',
    String(req.materialText ?? '').trim() ? `【出题依据·已勾选资料节选】下面的内容来自用户勾选的资料。规划考点和出题时必须优先覆盖这些资料里的知识点，不能编造资料之外的数据或结论：\n${String(req.materialText).trim()}` : '',
    '',
    '【输出格式】只输出这个 JSON，不要代码块标记：',
    '{"points":[{"chapter":1,"kp":"考点全称","angle":"这道题从哪个角度问","type":"single","difficulty":2}]}',
    '',
    `points 必须正好 ${req.slots.length} 个，每个都在 chapter 和 type 上与上面的分配对得上。`,
    '如果某个分配确实找不到合适的考点，宁可不写，也不要编一个凑数。',
  ].filter(Boolean).join('\n')

  return { system, prompt }
}

/* ───────────────────── 解析与校验 ───────────────────── */

function normKp(text) {
  return String(text ?? '')
    .toLowerCase()
    .replace(/[\s，。；：、？！,.;:?!()（）【】\[\]“”"'']/g, '')
}

/**
 * 把模型返回的考点清单对齐到配额。
 *
 * 不按位置硬配：模型经常少给、多给或换顺序，按位置配会把「第 3 个考点的
 * 题型」配到第 1 个考点上，导致整卷题型错位。这里按「章 + 题型」去认领槽位，
 * 认不上的如实报问题。
 *
 * 也不接受「多返回」：没有空槽位的考点直接丢掉。
 * 少了就如实报缺口，交给上层决定是补还是少出题——绝不硬凑。
 */
export function normalizeBlueprint(raw, slots) {
  const items = Array.isArray(raw?.points) ? raw.points : Array.isArray(raw) ? raw : []
  const used = new Set()
  const taken = new Set()
  const problems = []
  const picked = []
  // 认领槽位时要核对模型回填的题型；合法 id 就从槽位本身来
  const knownTypeIds = new Set(slots.map(s => s.type))

  for (const candidate of items) {
    if (!candidate || typeof candidate !== 'object') continue
    const kp = String(candidate.kp ?? '').trim()
    if (kp.length < 2) {
      problems.push({ reason: `考点为空或太短：${String(candidate.kp ?? '').slice(0, 20) || '（空）'}` })
      continue
    }
    const key = normKp(kp)
    if (used.has(key)) {
      problems.push({ reason: `考点重复：${kp}` })
      continue
    }
    const free = slots.map((_, i) => i).filter(i => !taken.has(i))
    if (!free.length) {
      problems.push({ reason: `多出的考点未采纳：${kp}` })
      continue
    }
    const type = knownTypeIds.has(candidate.type) ? candidate.type : ''
    const chapter = Number(candidate.chapter) || 0
    // 认领顺序：同章同题型 → 同题型 → 同章 → 任意剩余槽位
    let idx = free.find(i => slots[i].type === type && slots[i].chapter === chapter)
    if (idx === undefined) idx = free.find(i => slots[i].type === type)
    if (idx === undefined) idx = free.find(i => slots[i].chapter === chapter)
    if (idx === undefined) idx = free[0]
    taken.add(idx)
    used.add(key)
    picked.push({ idx, kp, raw: candidate })
  }

  const points = picked
    .sort((a, b) => a.idx - b.idx)
    .map(({ idx, kp, raw }) => {
      const slot = slots[idx]
      return {
        index: idx,
        chapter: Number(slot.chapter) || 1,
        chapterTitle: String(slot.title ?? raw.chapterTitle ?? ''),
        kp,
        angle: String(raw.angle ?? '').trim(),
        type: slot.type,
        difficulty: Number(slot.difficulty) || 0,
        order: idx,
      }
    })

  // 还空着的槽位逐个报出来
  slots.forEach((slot, i) => {
    if (taken.has(i)) return
    problems.push({
      index: i,
      chapter: slot.chapter,
      reason: `第 ${slot.chapter} 章还差一个${slot.typeLabel ?? slot.type}的考点`,
    })
  })

  return { points, problems }
}

/* ───────────────────── 主入口 ───────────────────── */

/**
 * 跑一次蓝图。
 *
 * 按章节切批、并行问——瓶颈是输出长度，不是调用次数，
 * 一次问 7 个考点要 160 秒，按章并行约 60 秒。
 * 任何一批失败都如实记录；一批都不成才有问题，直接抛。
 */
export async function buildBlueprint({ complete, llm, selection, subject, chapters, counts, difficulty = 0, demand = '', materialText = '', bank = [], avoidStems = [], typeMap = null, signal }) {
  const resolvedMap = typeMap ?? typeMapOf(subject)
  const { slots, shortfall } = allocateSlots(chapters, counts, difficulty, resolvedMap)
  if (!slots.length) {
    return { points: [], slots: [], shortfall, problems: [{ reason: '没有可分配的题量' }] }
  }
  const mixed = difficultyMix(slots, difficulty)
  const existing = existingPoints(bank)

  // 按章节切，再按 BLUEPRINT_BATCH 上限细分
  const byChapter = new Map()
  for (const slot of mixed) {
    if (!byChapter.has(slot.chapter)) byChapter.set(slot.chapter, [])
    byChapter.get(slot.chapter).push(slot)
  }
  const groups = []
  for (const list of byChapter.values()) {
    for (let i = 0; i < list.length; i += BLUEPRINT_BATCH) groups.push(list.slice(i, i + BLUEPRINT_BATCH))
  }

  const problems = []
  const results = await runPool(groups.map((group, gi) => async () => {
    // 每批的题号从 1 开始，解析完再按组内偏移还原
    const numbered = group.map((s, i) => ({ ...s, __no: i + 1 }))
    const { system, prompt } = blueprintPrompt({
      subject,
      subjectName: subject.name,
      slots: numbered,
      difficulty,
      demand,
      materialText,
      existing,
      // 历史题干只发给第一批：每批都重发一遍等于浪费 4 倍 token，
      // 而「别和已有题重复」这条约束在第一批给出就足以影响全局基调。
      // 真正的兜底是落卷前的 crossDuplicates（用完整题库 + 12 张历史卷再查）。
      avoidStems: gi === 0 ? avoidStems : [],
      typeMap: resolvedMap,
    })
    try {
      const text = await complete(llm, selection, {
        system,
        prompt,
        // 只给「本批题量」所需的额度，别一次性买一大片空白 token
        maxTokens: Math.min(6000, 400 + group.length * 170),
        temperature: 0.5,
        signal,
      })
      return { ok: true, group, raw: parseJson(text), gi }
    } catch (error) {
      return { ok: false, group, reason: error.message, gi }
    }
  }), BLUEPRINT_CONCURRENCY)

  const points = []
  for (const res of results) {
    if (!res) continue
    if (!res.ok) {
      problems.push({ reason: `第 ${res.group[0]?.chapter ?? '?'} 章有 ${res.group.length} 个考点规划失败：${res.reason}` })
      continue
    }
    const { points: got, problems: bad } = normalizeBlueprint(res.raw, res.group)
    for (const p of got) points.push({ ...p, order: points.length })
    for (const b of bad) problems.push({ chapter: res.group[0]?.chapter, reason: b.reason })
  }

  // 按章节顺序还原，让卷面题目按章节排列
  points.sort((a, b) => (a.chapter - b.chapter) || (a.order - b.order))

  return { points, slots: mixed, shortfall, problems }
}

/** 从模型输出里抠出 JSON。 */
export function parseJson(text) {
  const cleaned = String(text ?? '').replace(/^\s*```(?:json)?\s*/i, '').replace(/```\s*$/, '').trim()
  const start = cleaned.indexOf('{')
  const end = cleaned.lastIndexOf('}')
  if (start < 0 || end < start) throw new Error('模型返回的不是 JSON')
  try {
    return JSON.parse(cleaned.slice(start, end + 1))
  } catch (error) {
    throw new Error('JSON 解析失败：' + error.message)
  }
}
