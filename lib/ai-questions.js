/**
 * 阶段 2/3：按考点命题。
 *
 * 和旧实现的根本区别：
 *   旧：给模型一句「出 8 道单选题」，章节、考点、难度全靠它自己分配 → 章节乱、重复多。
 *   新：每个考点已经在蓝图里定死了章节/题型/难度，这里只负责把「这一个考点」
 *       写成一个题干+答案+解析，并就地自检一遍再交。
 *
 * 一次调用处理 3—4 个同题型的考点（控制输出长度，避免被截断），
 * 每个考点必须回填自己的 kp，对不上就丢掉——防止模型串题。
 */

import { runPool } from './util.js'
import {
  TYPE_RULE, STEM_RULE, DISTRACTOR_RULE, EXPLANATION_RULE,
  DIFFICULTY_NAME, DIFFICULTY_RULE,
  typeMapOf, typeMeta, subjectRulesText,
} from './quality.js'

/** 一次调用最多处理几个考点。 */
const POINTS_PER_CALL = 4
/** 单个考点最多重试几次。 */
const MAX_RETRY = 1
/**
 * 同时跑几个命题调用。
 * 实测单次调用约 40–60 秒，串行出一张 45 题的卷子要二十多分钟；
 * 并行到 3 路能把写题这一段压到原来的三分之一左右，又不至于被限流。
 */
export const AUTHOR_CONCURRENCY = 3
const CONCURRENCY = AUTHOR_CONCURRENCY


/* ───────────────────── 提示词 ───────────────────── */

/**
 * 输出 JSON 的形状。
 * 按题型定义推导，所以自定义题型也能拿到正确的字段要求——
 * 有选项就给 options/why，要评分点就给 rubric，其他按文本答案。
 */
function shapeOf(def) {
  const base = {
    kp: '必须原样回填上面给你的考点全称',
    stem: '题干',
    answer: '',
    analysis: '解析',
    pitfall: '最诱人的错误路径，一句话',
  }
  if (def?.options) {
    const letters = 'ABCDEFGH'.slice(0, Math.max(2, Number(def.letters) || 4))
    return {
      ...base,
      options: [...letters].map(l => `选项 ${l} 文本`),
      answer: def.format === 'letters' ? ['A', 'C'] : 'B',
      why: Object.fromEntries([...letters].map((l, i) => [l, i === 0 ? '这个选项为什么对/错' : '...'])),
    }
  }
  if (def?.format === 'judge') {
    return { ...base, answer: '对', whyFalse: '若答案为「错」，这里写出正确的说法；答案为「对」则留空' }
  }
  if (def?.format === 'array') {
    return { ...base, answer: ['第一个空的答案', '第二个空的答案'], accept: [['等价写法1'], ['等价写法2']] }
  }
  if (def?.rubric) {
    return { ...base, answer: '最终结果或要点', steps: ['关键步骤1', '关键步骤2'], rubric: ['评分点1', '评分点2', '评分点3'] }
  }
  return base
}

function systemPrompt(subjectName) {
  return [
    `你是一名${subjectName}的命题老师，正在为一份正式试卷写题。`,
    '你只写指定的那几道题，不增不减，不改变题目类型、章节和难度。',
    '所有内容必须是真实存在、经得起推敲的学科知识。拿不准的内容不要写，宁可把题写得朴素一点。',
    '只输出 JSON，不要任何解释性文字，不要代码块标记。',
  ].join('\n')
}

function buildPrompt({ points, subject, formulaFormat, demand, materialText, typeMap }) {
  const lines = []
  const rules = subjectRulesText(subject)
  lines.push(`科目：${subject.name}`)
  lines.push('')
  lines.push('【你的任务】下面每个考点写一道题，一道不多一道不少，顺序保持原样。')
  lines.push('')
  for (const p of points) {
    const def = typeMeta(typeMap, p.type)
    lines.push(`── 第 ${p.no} 题 ──`)
    lines.push(`考点：${p.kp}`)
    lines.push(`章节：第 ${p.chapter} 章 ${p.chapterTitle}`)
    lines.push(`题型：${def.label}`)
    lines.push(`难度：${DIFFICULTY_NAME[p.difficulty] ?? '不限'}`)
    lines.push(`出题角度：${p.angle || '由你决定，但要贴合这个考点'}`)
    lines.push(`题型要求：${def.rule || TYPE_RULE[p.type] || ''}`)
    if (p.retryHint) lines.push(`上一版的问题（必须改掉）：${p.retryHint}`)
    lines.push('')
  }

  lines.push('【必须遵守】')
  if (rules) { lines.push(rules); lines.push('') }
  lines.push(STEM_RULE)
  lines.push('')
  const hasChoice = points.some(p => typeMeta(typeMap, p.type).options)
  if (hasChoice) { lines.push(DISTRACTOR_RULE); lines.push('') }
  lines.push(EXPLANATION_RULE)
  lines.push('')
  lines.push(`难度口径：${DIFFICULTY_RULE[Number(points[0]?.difficulty) || 0] ?? DIFFICULTY_RULE[0]}`)
  lines.push('')
  lines.push(formulaFormat === 'latex'
    ? '公式：用 LaTeX。行内用 $...$，行间用 $$...$$。每个反斜杠在 JSON 字符串里要写两遍。'
    : '公式与化学式：用 HTML 上下标，例如 H<sub>2</sub>O、SO<sub>4</sub><sup>2-</sup>。不要用 LaTeX 的 $。')
  lines.push('')
  if (demand) { lines.push(`【额外要求】${demand}`); lines.push('') }
  if (materialText) { lines.push(`【出题依据·已勾选资料节选】下面的内容来自用户勾选的资料，考点和题目要优先依据它，不能编造资料之外的数据或结论：`); lines.push(String(materialText).trim()); lines.push('') }
  lines.push('【输出格式】只输出这个 JSON：')
  lines.push(JSON.stringify({
    questions: points.map(p => ({ no: p.no, ...shapeOf(typeMeta(typeMap, p.type)) })),
  }))
  lines.push('')
  lines.push('注意：points 里每个对象都必须带 no 字段，no 就是上面「第 N 题」的 N。')

  return { system: systemPrompt(subject.name), prompt: lines.join('\n') }
}

/* ───────────────────── 解析 ───────────────────── */

const norm = text => String(text ?? '').replace(/[\s，。；：、？！,.;:?!()（）【】\[\]“”"'']/g, '').toLowerCase()

/**
 * 修掉模型偶尔给出的双重转义。
 * 真实出现过：JSON 里写的是 `"\\n\\n第一步"`，解析出来是字面量 `\n\n`，
 * 卷面上就会打印出反斜杠 n。这里把这类残留还原成真正的换行。
 */
function tidy(text) {
  return String(text ?? '')
    .replace(/\\r\\n|\\n/g, '\n')
    .replace(/\\t/g, '  ')
    // 转义过的美元符（\$）还原成普通 $，否则公式定界符会失灵
    .replace(/\\\$/g, '$')
}

function toOptions(raw) {
  const list = Array.isArray(raw) ? raw : []
  return list
    .map(x => (typeof x === 'string' ? x.trim() : String(x?.text ?? '').trim()))
    // 选项里不能出现行间公式 $$...$$：KaTeX 会把它渲染成独立公式块，
    // 把选项行的排版冲垮。统一降成行内公式。
    .map(x => x.replace(/\$\$([\s\S]*?)\$\$/g, (_, tex) => `$${tex.trim()}$`))
    .filter(Boolean)
}

function toAnswerForChoice(raw, type, options) {
  if (type === 'single') {
    const a = String(raw ?? '').trim().toUpperCase()
    return /^[A-H]$/.test(a) ? a : ''
  }
  // 兼容数组、"A、B"、"A,B"、"A B"、"AB" 等多种写法；顿号此前会被当成分隔符外字符导致全丢
  const list = Array.isArray(raw) ? raw : String(raw ?? '').toUpperCase().split(/[\s,，、;；]+/).flatMap(x => (/^[A-H]{2,}$/.test(x) ? x.split('') : [x]))
  const letters = list.map(x => String(x).trim().toUpperCase()).filter(x => /^[A-H]$/.test(x))
  return letters.length >= 2 ? [...new Set(letters)] : []
}

/**
 * 从题干里剥离模型偶尔塞进去的选项（如 "<br>A. …<br>B. …"）。
 * 选项已被单独放进 options；题干再带一份会让卷面选项重复出现、顺序错乱。
 */
export function stripInlineOptions(stem, options = []) {
  let s = String(stem ?? '')
  if (!s) return ''
  const optLen = Array.isArray(options) ? options.length : 0
  const re = /(?:<br\s*\/?>|\n|\r|\\n)*\s*(?:[（(]?A[）).、．:：])\s*(.*?)(?:<br\s*\/?>|\n|\r|\\n)\s*(?:[（(]?B[）).、．:：])\s*(.*?)(?:<br\s*\/?>|\n|\r|\\n)\s*(?:[（(]?C[）).、．:：])\s*(.*?)(?:(?:<br\s*\/?>|\n|\r|\\n)\s*(?:[（(]?D[）).、．:：])\s*(.*?))?(?:(?:<br\s*\/?>|\n|\r|\\n)\s*(?:[（(]?E[）).、．:：])\s*(.*?))?\s*$/i
  const m = s.match(re)
  if (!m) return s
  const pieces = m.slice(1).filter(x => x !== undefined)
  const norm = x => String(x ?? '').replace(/<[^>]+>/g, '').replace(/\s+/g, '').replace(/[，。；：、？！,.;:?!()（）【】\[\]“”"'']/g, '').toLowerCase()
  const optNorms = (Array.isArray(options) ? options : []).map(norm).filter(Boolean)
  if (optLen >= 2 && optNorms.length === optLen) {
    const hit = pieces.filter(p => { const n = norm(p); return n && optNorms.some(o => o === n || o.includes(n) || n.includes(o)) }).length
    if (hit < 2) return s
  }
  return s.slice(0, m.index).replace(/\s+$/, '')
}
/**
 * 把模型返回的单题校成统一 schema。
 * 返回 null 表示这道题不可用，reason 说明原因。
 */
export function normalizeQuestion(raw, point, ctx = {}) {
  const { subjectId, uidPrefix = 'ai', typeMap } = ctx
  const type = point.type
  if (!raw || typeof raw !== 'object') return { ok: false, reason: '返回内容不是对象' }

  const stem = tidy(raw.stem).trim()
  if (stem.length < 6) return { ok: false, reason: '题干太短或为空' }

  const analysis = tidy(raw.analysis).trim()
  if (!analysis) return { ok: false, reason: '缺少解析' }

  const base = {
    // 审核和查重都按 uid 定位，所以这里必须当场给一个，不能留空
    uid: `${uidPrefix}-${subjectId}-${point.no ?? 0}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
    subject: subjectId,
    type,
    chapter: Number(point.chapter) || 1,
    chapterTitle: String(point.chapterTitle ?? ''),
    section: '',
    kp: String(point.kp ?? '').trim(),
    difficulty: Number(point.difficulty) || 2,
    difficultyLabel: DIFFICULTY_NAME[Number(point.difficulty)] ?? '中等',
    score: 2,
    stem,
    data: tidy(raw.data).trim(),
    options: [],
    answer: '',
    analysis,
    pitfall: tidy(raw.pitfall).trim(),
    rubric: [],
    source: { paper: 'AI 生成', no: 0 },
    aiGenerated: true,
    aiCreatedAt: new Date().toISOString(),
    aiPoint: String(point.kp ?? ''),
    aiAngle: String(point.angle ?? ''),
  }

  // 题型定义：有选项 / 要评分点 / 答案格式全由它决定
  const def = typeMeta(ctx.typeMap, type)
  const label = def.label

  if (def.options) {
    const options = toOptions(raw.options)
    if (options.length < 3) return { ok: false, reason: `选项只有 ${options.length} 个` }
    // 通用清洗：题干不能再带一份选项（否则卷面选项重复、顺序错乱）
    base.stem = stripInlineOptions(base.stem, options) || base.stem
    const multi = def.format === 'letters'
    if (def.format === 'letter' && options.length !== 4) {
      return { ok: false, reason: `${label}应 4 个选项，实际 ${options.length} 个` }
    }
    const answer = toAnswerForChoice(raw.answer, multi ? 'multiple' : 'single', options)
    if (!answer.length) return { ok: false, reason: '答案格式不对' }
    if (!multi) {
      if (answer.charCodeAt(0) - 65 >= options.length) return { ok: false, reason: '答案超出选项范围' }
    } else {
      if (answer.length < 2) return { ok: false, reason: `${label}只有一个正确答案` }
      if (answer.length === options.length) return { ok: false, reason: `${label}答案是全部选项` }
      for (const l of answer) {
        if (l.charCodeAt(0) - 65 >= options.length) return { ok: false, reason: '答案超出选项范围' }
      }
    }
    base.options = options
    base.answer = answer
    // 每个选项为什么对/错的说明，交给解析渲染时使用
    const why = raw.why && typeof raw.why === 'object' ? raw.why : null
    if (why) {
      const letters = 'ABCDEFGH'
      base.optionWhy = options.map((_, i) => tidy(why[letters[i]] ?? why[letters[i].toLowerCase()] ?? '').trim())
    }
  } else if (def.format === 'judge') {
    const a = String(raw.answer ?? '').trim()
    const yes = /^(对|正确|是|√|✓|true|t|yes)$/i.test(a)
    const no = /^(错|错误|否|×|✗|false|f|no)$/i.test(a)
    if (!yes && !no) return { ok: false, reason: `${label}答案「${a}」不规范` }
    base.answer = yes ? '对' : '错'
    base.whyFalse = tidy(raw.whyFalse).trim()
    if (base.answer === '错' && !base.whyFalse) return { ok: false, reason: '错题没有写出正确说法（whyFalse）' }
  } else if (def.format === 'array') {
    const answer = Array.isArray(raw.answer) ? raw.answer.map(x => String(x).trim()).filter(Boolean) : [String(raw.answer ?? '').trim()].filter(Boolean)
    if (!answer.length) return { ok: false, reason: `${label}没有答案` }
    base.answer = answer
    if (Array.isArray(raw.accept)) base.accept = raw.accept.map(list => (Array.isArray(list) ? list.map(x => String(x)) : [String(list)]))
  } else {
    const answer = Array.isArray(raw.answer) ? raw.answer.map(x => String(x)).filter(Boolean) : String(raw.answer ?? '').trim()
    if (!String(answer ?? '').trim() && !(Array.isArray(answer) && answer.length)) return { ok: false, reason: '答案为空' }
    base.answer = answer
    if (Array.isArray(raw.steps)) base.steps = raw.steps.map(x => String(x)).filter(Boolean)
  }

  // 评分点：题型声明需要就必须有，无论内置还是自定义
  if (def.rubric) {
    const rubric = Array.isArray(raw.rubric) ? raw.rubric.map(x => String(x).trim()).filter(Boolean) : []
    if (!rubric.length) return { ok: false, reason: `${label}缺少评分点` }
    base.rubric = rubric
  }

  return { ok: true, question: base }
}

/* ───────────────────── 主入口 ───────────────────── */

/**
 * 按考点批量命题。
 *
 * @param {Object} opts
 *   complete, llm, selection, subject, points, formulaFormat, demand, signal
 *   onProgress(done, total)          整批进度（已处理的考点数 / 总考点数）
 *   onBatch(questions, failed)       每写完一小批回调一次，供调用方落盘存档。
 *                                    这是断点续跑的关键：写完 3—4 道就先存下来，
 *                                    之后被打断也不会白干。
 * @returns {Promise<{questions:Array, failed:Array}>}
 */
export async function authorQuestions(opts) {
  const { complete, llm, selection, subject, formulaFormat = 'latex', demand = '', materialText = '', signal, onProgress, onBatch, shouldStop } = opts
  // 题型定义来自科目：自定义题型和内置题型走完全同一条路
  const typeMap = opts.typeMap ?? typeMapOf(subject)
  const points = (opts.points ?? []).map((p, i) => ({ ...p, no: i + 1 }))
  const questions = []
  const failed = []
  if (!points.length) return { questions, failed }
  // 用户按了停止：还没开始的批次直接不跑，已写完的照样交出去
  const stopped = () => { try { return Boolean(shouldStop?.()) } catch { return false } }

  /*
   * 切块：按**题型分桶**，桶内每 POINTS_PER_CALL 个考点一刀。
   *
   * 旧写法是顺序扫描、遇到题型变化就换新块。但蓝图产出的考点是按章节排序的，
   * 章内题型交替（单选、判断、计算、单选…），结果每个块只有 1 个考点，
   * POINTS_PER_CALL=4 完全失效 —— 实测 20 道题要 20 次调用，45 道题要 38 次。
   *
   * 改成先按题型分组后，同样 20 道题只需 5 次调用，45 道题只需 12 次。
   * 安全性：每个考点的章节/题型/难度/角度都是蓝图锁死的，合并同题型的考点
   * 不会串题；normalizeQuestion 里还有 kp 回填校验兜底。
   */
  const byType = new Map()
  for (const p of points) {
    if (!byType.has(p.type)) byType.set(p.type, [])
    byType.get(p.type).push(p)
  }
  // 分桶后每批的题号重新从 1 开始 —— 模型看到「第 1 题、第 2 题」比
  // 看到「第 1 题、第 7 题、第 13 题」更容易原样回填，串题率更低。
  //
  // 桶内切分不能留残余小块：5 个考点按 4 切会变成 [4,1]，最后那个 1
  // 也要占一次完整的模型调用。改成平均分，[3,2] 只调 2 次。
  const chunks = []
  for (const same of byType.values()) {
    const n = same.length
    const parts = Math.ceil(n / POINTS_PER_CALL) || 1
    const size = Math.ceil(n / parts)
    for (let i = 0; i < n; i += size) {
      chunks.push(same.slice(i, i + size).map((p, k) => ({ ...p, no: k + 1 })))
    }
  }

  let done = 0
  // 已经交给过调用方的题（onBatch 已回调）。它们也要出现在最终返回值里，
  // 否则调用方拿到的是空数组。分开存，是为了 onBatch 只上报「这一批新增的」。
  const handed = []
  const tasks = chunks.map(chunk => async () => {
    // 每次开跑前先看有没有被叫停：停了就不再发起新的模型调用
    if (stopped()) return
    // 每个并行任务用自己的小数组，避免几个任务同时往同一个数组里塞，
    // 导致「这一批」里混进别人的题（之前分批不准就是这么来的）
    const local = []
    const localFailed = []
    await runChunk({ chunk, complete, llm, selection, subject, formulaFormat, demand, materialText, signal, questions: local, failed: localFailed, typeMap })
    done += chunk.length
    onProgress?.(done, points.length)
    if (local.length) {
      handed.push(...local)
      try { onBatch?.(local, []) } catch { /* 存档失败不影响出题 */ }
    }
    // 失败的考点汇总到总表，交给下面的重试轮
    failed.push(...localFailed)
  })
  // 并行跑，出错不炸整批
  await runPool(tasks, CONCURRENCY)

  // 失败的考点单独重试，最多 MAX_RETRY 轮（同样并行）。被叫停就不重试了。
  let retry = stopped() ? [] : failed.splice(0)
  for (let round = 0; round < MAX_RETRY && retry.length; round += 1) {
    const again = []
    const retryTasks = retry.map(item => async () => {
      if (stopped()) return
      const { system, prompt } = buildPrompt({
        points: [item.point],
        subject,
        formulaFormat,
        demand,
        typeMap,
      })
      try {
        const text = await complete(llm, selection, {
          system, prompt,
          maxTokens: 2200,
          temperature: 0.6,
          signal,
        })
        const parsed = parseQuestions(text, [item.point])
        const one = parsed[0]
        if (one) {
          const got = normalizeQuestion(one, item.point, { subjectId: subject.id, typeMap })
          if (got.ok) {
            handed.push(got.question)
            // 重试成功的也立刻交给调用方
            try { onBatch?.([got.question], []) } catch {}
            return
          }
          again.push({ point: { ...item.point, retryHint: got.reason }, reason: got.reason })
          return
        }
        again.push({ point: { ...item.point, retryHint: '上一次没有返回可用的题目' }, reason: '没有返回可用题目' })
      } catch (error) {
        again.push({ point: { ...item.point, retryHint: '上一次生成失败：' + error.message }, reason: error.message })
      }
    })
    await runPool(retryTasks, CONCURRENCY)
    retry = again
    if (onProgress) onProgress(points.length, points.length)
  }
  for (const item of retry) failed.push(item)

  return { questions: handed, failed }
}

async function runChunk({ chunk, complete, llm, selection, subject, formulaFormat, demand, materialText, signal, questions, failed, typeMap }) {
  const { system, prompt } = buildPrompt({ points: chunk, subject, formulaFormat, demand, materialText, typeMap })
  let text = ''
  try {
    text = await complete(llm, selection, {
      system, prompt,
      maxTokens: Math.min(8000, 1600 + chunk.length * 1200),
      temperature: 0.65,
      signal,
    })
  } catch (error) {
    for (const p of chunk) failed.push({ point: p, reason: '生成失败：' + error.message })
    return
  }

  let parsed
  try { parsed = parseQuestions(text, chunk) } catch (error) {
    for (const p of chunk) failed.push({ point: p, reason: '返回格式不对：' + error.message })
    return
  }

  for (const p of chunk) {
    const raw = parsed.find(x => Number(x?.no) === p.no) ?? (chunk.length === 1 ? parsed[0] : null)
    if (!raw) { failed.push({ point: { ...p, retryHint: '没有返回这道题' }, reason: '没有返回这道题' }); continue }
    // 防止模型串题：回填的 kp 必须和分配的考点对得上
    const echoed = String(raw.kp ?? '').trim()
    if (echoed && norm(echoed) !== norm(p.kp) && norm(echoed).length > 2) {
      failed.push({ point: { ...p, retryHint: `上一版写成了别的考点（${echoed}），这次只写：${p.kp}` }, reason: '考点串题' })
      continue
    }
    const got = normalizeQuestion(raw, p, { subjectId: subject.id, typeMap })
    if (!got.ok) {
      failed.push({ point: { ...p, retryHint: got.reason }, reason: got.reason })
      continue
    }
    questions.push(got.question)
  }
}

/** 从模型输出里取出 questions 数组。 */
export function parseQuestions(text, points) {
  const cleaned = String(text ?? '').replace(/^\s*```(?:json)?\s*/i, '').replace(/```\s*$/, '').trim()
  const start = cleaned.indexOf('{')
  const end = cleaned.lastIndexOf('}')
  if (start < 0 || end < start) throw new Error('模型返回的不是 JSON')
  const obj = JSON.parse(cleaned.slice(start, end + 1))
  const list = Array.isArray(obj?.questions) ? obj.questions : Array.isArray(obj) ? obj : []
  if (!list.length) throw new Error('模型没有返回题目')
  // 补 no：模型偶尔漏写
  return list.map((item, i) => ({ ...item, no: Number(item?.no) || points[i]?.no || i + 1 }))
}
