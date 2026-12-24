/**
 * 独立审稿。
 *
 * 这是和程序审核并行的第二条线：
 *   audit.js  查「能确定判定」的机械问题（格式、答案范围、选项线索、公式）。
 *   review.js 查「要读得懂才判得了」的语义问题（答案对不对、题意自不自洽、解析是不是在糊弄）。
 *
 * 关键设计（这一条是从大量审稿实践里总结出来的，不做的话审稿很容易把好题判死）：
 *   1. 审稿人必须先自己解题，把结论写进 solved，再和给定答案比。不能先看答案再倒着找理由。
 *   2. 两档严重度：fail 才丢题，suggest 只记录。措辞问题永远不许判 fail。
 *   3. 审稿人自己说「其实能用，只是…」「这不算真正的泄漏」，程序自动把它的 fail 降级成 suggest。
 *   4. 回包坏了（JSON 断、少检查项）不算题目有问题，重新问一遍；重问还不行算协议错误，题目保留。
 *   5. 判 fail 的题先试着重写一次，重写完单独再审一遍，还不过才丢。
 */

import { runPool } from './util.js'
import { stripInlineOptions } from './ai-questions.js'
import {
  REVIEW_CRITERIA, REVIEW_DIMENSION_KEYS, REVIEWER_SYSTEM, SEVERITY_RULE, reviewShape,
  typeMapOf, typeMeta, subjectRulesText,
} from './quality.js'

/** 回包不可用时最多重问几次。 */
const MAX_REASKS = 1

/**
 * 一批最多审几道题。
 *
 * 试过提到 12：prompt 固定开销能省 13%，但审稿质量会掉（题目越多，
 * 模型对每道题的注意力越分散，漏判率上升）。本插件的取舍是质量优先，
 * 所以保持 8。真要提速请改别的地方（命题切块、重写并行）。
 */
const REVIEW_BATCH = 8
/** 同时跑几批审稿。 */
const REVIEW_CONCURRENCY = 3


/* ───────────────────── 提示词 ───────────────────── */

function renderQuestion(q, no, typeMap) {
  const def = typeMeta(typeMap, q.type)
  const lines = []
  lines.push(`第 ${no} 题`)
  lines.push(`题型：${def.label}`)
  lines.push(`考点：${q.kp}`)
  lines.push(`题干：${q.stem}`)
  if (def.options) {
    const letters = 'ABCDEFGH'
    for (const [i, opt] of (q.options ?? []).entries()) lines.push(`${letters[i]}. ${opt}`)
    lines.push(`答案：${Array.isArray(q.answer) ? q.answer.join('、') : q.answer}`)
  } else if (def.format === 'judge') {
    lines.push(`答案：${q.answer}`)
    if (q.whyFalse) lines.push(`（出题者说若为错，正确说法是：${q.whyFalse}）`)
  } else {
    lines.push(`答案：${Array.isArray(q.answer) ? q.answer.join('；') : q.answer}`)
    if (Array.isArray(q.steps) && q.steps.length) lines.push(`出题者给出的步骤：${q.steps.join(' / ')}`)
  }
  lines.push(`解析：${q.analysis}`)
  // 不发 pitfall：那是出题者自己的判断，送给审稿人等于让它顺着出题者的思路走，
  // 和下面「不告诉审稿人是谁出的题」的原则一致。六维标准也不依赖这个字段。
  return lines.join('\n')
}

/**
 * 审稿提示词。
 * 注意：这里不告诉审稿人「这道题是谁出的」，也不给它看程序审核的结论，
 * 避免它顺着已有结论走。
 */
function reviewPrompt(questions, subject, formulaFormat, typeMap) {
  const subjectName = subject?.name ?? String(subject ?? '')
  const rules = subjectRulesText(subject)
  const shape = reviewShape()
  const prompt = [
    `科目：${subjectName}`,
    `下面 ${questions.length} 道题，是准备放进正式试卷的。请逐道审。`,
    '',
    '【审稿顺序，必须照做】',
    '1. 先自己把题目解一遍，把结论写进 solved 字段。注意：此时先不要看「答案」那一行。',
    '2. 再和给定答案比对。不一致就是答案正确性（answerCorrectness）fail。',
    '3. 然后逐维检查其余五项。',
    '4. 最后写 why：一句话，写你据以判断的具体事实，不要写「可以」「还行」这种空话。',
    '',
    '【六个维度】',
    REVIEW_CRITERIA,
    '',
    '【严重度】',
    SEVERITY_RULE,
    '',
    rules,
    '',
    '【几条容易判错的地方】',
    '- 选择题的正确答案比错误项长一点点，不算缺陷，不要判 fail。要明显长（1.5 倍且多 10 个字以上）才算。',
    '- 解析写得短，但讲清了关键一步，算 pass。只有「解析只是重复答案」或「跳过决定性步骤」才 fail。',
    '- 题目难度偏简单不是缺陷；考点是否有价值看 learningValue，不要因为「太简单」判 fail。',
    '- 判断题的「错」是可信误解就不算缺陷；只要题干不是明显的玩笑或绝对的荒谬，算 pass。',
    '- 题型是按科目自定义的，题名可能就是某个特殊问法；按题名和题干判断它该做什么，不要把「这不是标准题型」当作缺陷。',
    '- 你没把握的时候一律 pass 或 suggest，不要判 fail。',
    '',
    formulaFormat === 'latex'
      ? '公式用 LaTeX（$...$）。公式写法本身的问题由程序另外检查，你只需要判断数学内容对不对。'
      : '化学式用 HTML 上下标。上下标写法由程序另外检查，你只需要判断化学内容对不对。',
    '',
    '【待审题目】',
    '',
    ...questions.map((q, i) => renderQuestion(q, i + 1, typeMap)),
    '',
    '【输出格式】只输出这个 JSON，不要代码块标记：',
    JSON.stringify(shape),
    '',
    `checks 数组必须正好 ${questions.length} 项，每项对应一道题，no 是题号。`,
  ].join('\n')
  return { system: REVIEWER_SYSTEM, prompt }
}

/* ───────────────────── 降级判断 ───────────────────── */

/** 审稿人自己说「这只是建议/可以更好」的信号。 */
const SUGGESTION_CUE = /建议|可以考虑|不妨|可改|可以改|最好|更好|略显|稍显|稍微|略|suggest|consider|recommend|could be (?:shorter|simplified|tightened|reworded)|optional|nice to have/i

/** 审稿人自己承认「这不构成缺陷」的信号。 */
const CONCESSION_CUE = /不算|不构成|尚未构成|未泄漏|不算泄漏|不是真正的|不影响|可以接受|问题不大|does not (?:fully )?(?:reveal|leak|constitute)|not (?:a )?(?:full|direct|real) (?:leak|giveaway)/i

/** 只有这几项允许被降级；答案错了、缺条件，不许降级。 */
const DEMOTABLE = new Set(['answerLeak', 'optionQuality', 'explanationQuality', 'learningValue'])

/* ───────────────────── 回包解析 ───────────────────── */

function parseReview(text, count) {
  const cleaned = String(text ?? '').replace(/^\s*```(?:json)?\s*/i, '').replace(/```\s*$/, '').trim()
  const start = cleaned.indexOf('{')
  const end = cleaned.lastIndexOf('}')
  if (start < 0 || end < start) throw new Error('返回的不是 JSON')
  let obj
  try { obj = JSON.parse(cleaned.slice(start, end + 1)) } catch (e) { throw new Error('JSON 解析失败：' + e.message) }
  if (!Array.isArray(obj?.checks)) throw new Error('缺少 checks 数组')
    // 数量不足不整批作废：模型偶尔漏写几项，把完好那部分用上，漏掉的题按未审保留。
    if (obj.checks.length < count) obj.partial = true
  return obj
}

/**
 * 把一次审稿回包读成「哪几道题不过」。
 *
 * 规则：
 *   - 六项里有 fail 就是不过，除非被降级。
 *   - issues 里点名某道题的那条，也是不过（同样允许降级）。
 *   - suggestions 永远不是不过。
 */
export function readReview(review, questions) {
  const blockers = new Map()
  const suggestions = []
  const notes = new Map()

  const addBlocker = (no, dimension, text) => {
    if (!blockers.has(no)) blockers.set(no, [])
    blockers.get(no).push({ dimension, text })
  }

  const checks = Array.isArray(review?.checks) ? review.checks : []
  for (const [i, check] of checks.entries()) {
    const no = Number(check?.no) || i + 1
    const why = String(check?.why ?? '').trim()
    if (why) notes.set(no, why)
    const failed = []
    for (const key of REVIEW_DIMENSION_KEYS) {
      const value = String(check?.[key] ?? '').toLowerCase()
      if (value === 'fail') failed.push(key)
      else if (value === 'suggest') suggestions.push({ no, dimension: key, text: why || `${key} 建议改进` })
    }
    for (const key of failed) {
      // 审稿人自己的话表明这只是一条建议，就降级
      const soft = SUGGESTION_CUE.test(why) || CONCESSION_CUE.test(why)
      if (DEMOTABLE.has(key) && soft) {
        suggestions.push({ no, dimension: key, text: why, demoted: true })
        continue
      }
      addBlocker(no, key, why || `${key} 未通过`)
    }
    // 没有写判断依据，按「未检查」处理——这是它偷懒，不是题目有问题，
    // 但也不能当通过。交给上层决定是否重问。
    if (!why && !failed.length) {
      addBlocker(no, 'protocol', '审稿缺少判断依据')
    }
  }

  // issues 里点名题号的，也算失败
  const issues = Array.isArray(review?.issues) ? review.issues : []
  for (const line of issues) {
    if (typeof line !== 'string' || !line.trim()) continue
    const hit = /第\s*(\d+)\s*题/.exec(line) || /(?:^|\s)(?:no\.?|#)\s*(\d+)/i.exec(line)
    const no = hit ? Number(hit[1]) : 0
    if (!no) continue
    if (SUGGESTION_CUE.test(line) && CONCESSION_CUE.test(line)) {
      suggestions.push({ no, dimension: 'issue', text: line, demoted: true })
      continue
    }
    addBlocker(no, 'issue', line)
  }

  for (const line of Array.isArray(review?.suggestions) ? review.suggestions : []) {
    if (typeof line !== 'string' || !line.trim()) continue
    const hit = /第\s*(\d+)\s*题/.exec(line)
    suggestions.push({ no: hit ? Number(hit[1]) : 0, dimension: 'suggestion', text: line })
  }

  return { blockers, suggestions, notes }
}

/* ───────────────────── 主入口 ───────────────────── */

/**
 * 审一批题。
 *
 * @returns {Promise<{passed:Array, failed:Array<{question, reasons}>, suggestions:Array, model, rounds, attempts}>}
 */
export async function reviewQuestions(opts) {
  const { complete, llm, selection, subject, formulaFormat = 'latex', signal, onProgress } = opts
  const typeMap = opts.typeMap ?? typeMapOf(subject)
  const questions = opts.questions ?? []
  const passed = []
  const failed = []
  const suggestions = []
  let attempts = 0
  // 逐题验收记录（借鉴 StudyHub）：通过/未审的题都带上，方便事后追查审过什么。
  const withRecord = (question, note, unverified) => ({
    ...question,
    reviewRecord: {
      version: 1,
      at: new Date().toISOString(),
      note: String(note ?? '').slice(0, 300),
      unverified: Boolean(unverified),
    },
  })

  const batches = []
  for (let offset = 0; offset < questions.length; offset += REVIEW_BATCH) {
    batches.push({ offset, batch: questions.slice(offset, offset + REVIEW_BATCH) })
  }

  let done = 0
  const tasks = batches.map(({ offset, batch }) => async () => {
    const { system, prompt } = reviewPrompt(batch, subject, formulaFormat, typeMap)
    let review = null
    let lastError = null

    for (let attempt = 0; attempt <= MAX_REASKS; attempt += 1) {
      attempts += 1
      try {
        const correction = attempt === 0 ? ''
          : `\n\n上一次的回复无法使用（${lastError}）。请重新审一遍，只输出 JSON，checks 必须正好 ${batch.length} 项，每项都要有 no 和 why。`
        const text = await complete(llm, selection, {
          system,
          prompt: prompt + correction,
          maxTokens: Math.min(8000, 900 + batch.length * 420),
          temperature: 0.1,
          signal,
        })
        review = parseReview(text, batch.length)
        break
      } catch (error) {
        lastError = error.message
      }
    }

    if (!review) {
      // 协议失败不等于题目有问题：整批保留，但标记为未审
      for (const q of batch) passed.push({ question: withRecord(q, '审稿未完成（返回格式异常），已保留', true), note: '审稿未完成（返回格式异常），已保留', unverified: true })
      done += batch.length
      onProgress?.(done, questions.length)
      return
    }

    const { blockers, suggestions: sug, notes } = readReview(review, batch)
    for (let i = 0; i < batch.length; i += 1) {
      const no = i + 1
      const q = batch[i]
      const bad = blockers.get(no)
      if (bad?.length) failed.push({ question: q, reasons: bad, note: notes.get(no) ?? '' })
      else {
        const unverified = Boolean(review?.partial && !notes.has(no))
        const note = notes.get(no) ?? ''
        passed.push({ question: withRecord(q, note, unverified), note, ...(unverified ? { unverified: true } : {}) })
      }
    }
    suggestions.push(...sug.map(s => ({ ...s, no: s.no + offset })))
    done += batch.length
    onProgress?.(done, questions.length)
  })

  await runPool(tasks, REVIEW_CONCURRENCY)

  return { passed, failed, suggestions, rounds: attempts }
}

/**
 * 修一轮：把审不过的题带着它的问题重写一遍，再单独审一次。
 *
 * 这是「丢之前先救一次」的环节。旧实现是审不过直接丢，
 * 结果经常一套卷掉题掉得很难看。
 */
export async function repairQuestions(opts) {
  const { complete, llm, selection, subject, formulaFormat = 'latex', signal } = opts
  const typeMap = opts.typeMap ?? typeMapOf(subject)
  const failed = opts.failed ?? []
  if (!failed.length) return { recovered: [], stillFailed: [], attempts: 0 }

  const recovered = []
  const stillFailed = []
  let attempts = 0

  // 每道题的修复互相独立，并行跑。旧写法是一道一道串行 await，
  // 10 道 fail 就要白等 10 次调用（约 8 分钟），完全没必要。
  const tasks = failed.map(item => async () => {
    const q = item.question
    const def = typeMeta(typeMap, q.type)
    const reasons = item.reasons.map(r => `- ${r.dimension}：${r.text}`).join('\n')
    const shape = { question: { stem: '题干', answer: '答案或选项字母', analysis: '解析' } }
    const rules = subjectRulesText(subject)
    const prompt = [
      `科目：${subject.name}`,
      '下面这道题在审稿时没通过。请只改掉被指出的问题，其他内容尽量保持原样。',
      '',
      '【原题】',
      `题型：${def.label}`,
      `考点：${q.kp}`,
      `题干：${q.stem}`,
      def.options ? (q.options ?? []).map((o, i) => `${'ABCDEFGH'[i]}. ${o}`).join('\n') : '',
      `答案：${Array.isArray(q.answer) ? q.answer.join('、') : q.answer}`,
      `解析：${q.analysis}`,
      '',
      '【审稿指出的问题】',
      reasons,
      '',
      '【要求】',
      rules,
      '1. 只改被指出的问题，不要整题重写，不要把题目改简单。',
      '2. 如果是答案正确性问题，请重新算一遍，给出正确的答案和对应的解析。',
      '3. 如果是题干缺条件，把条件补进题干，不要靠答案兜底。',
      formulaFormat === 'latex' ? '4. 公式用 LaTeX（$...$），反斜杠在 JSON 里写两遍。' : '4. 化学式用 HTML 上下标。',
      '5. 只输出 JSON，不要解释。格式：',
      JSON.stringify(shape),
    ].filter(Boolean).join('\n')

    try {
      attempts += 1
      const text = await complete(llm, selection, {
        system: '你是一名严谨的学科编辑，只做有针对性的修改，不改变题目的考查意图。只输出 JSON。',
        prompt,
        maxTokens: 3000,
        temperature: 0.3,
        signal,
      })
      const cleaned = String(text ?? '').replace(/^\s*```(?:json)?\s*/i, '').replace(/```\s*$/, '').trim()
      const s = cleaned.indexOf('{')
      const e = cleaned.lastIndexOf('}')
      if (s < 0) throw new Error('没有返回 JSON')
      const obj = JSON.parse(cleaned.slice(s, e + 1))
      const fixed = obj?.question ?? obj
      // 通用规范化：修复后的字段不能直接覆盖原题而跳过校验，否则会出现
      // answer 变字符串（"A、B"）、选项被塞进题干等排版/审核问题。
      const merged = { ...q, ...fixed }
      delete merged.reviewRecord
      if (def.options) {
        const normAnswer = Array.isArray(merged.answer)
          ? merged.answer
          : String(merged.answer ?? '').toUpperCase().split(/[\s,，、;；]+/).flatMap(x => (/^[A-H]{2,}$/.test(x) ? x.split('') : [x]))
        const letters = normAnswer.map(x => String(x).trim().toUpperCase()).filter(x => /^[A-H]$/.test(x))
        if (letters.length) merged.answer = [...new Set(letters)]
        if (Array.isArray(merged.options)) merged.stem = stripInlineOptions(merged.stem, merged.options) || merged.stem
      }
      recovered.push({ ...merged, repaired: true, repairReasons: item.reasons.map(r => r.text) })
    } catch (error) {
      stillFailed.push({ ...item, repairError: error.message })
    }
    })
  await runPool(tasks, REVIEW_CONCURRENCY)

  return { recovered, stillFailed, attempts }
}

export { REVIEW_DIMENSION_KEYS, REVIEW_CRITERIA }
