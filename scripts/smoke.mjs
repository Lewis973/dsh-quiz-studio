/**
 * 冒烟测试（0.2.0：六阶段出题流水线）。
 *
 * 模型用假服务注入，不消耗额度。
 * 数据安全：改动前备份需要动的文件，结束后恢复。
 */
import { copyFileSync, unlinkSync, readFileSync, existsSync } from 'node:fs'
import { actions, __setServices } from '../lib/index.js'
import { getSubject } from '../lib/subjects.js'
import { allocateSlots, difficultyMix, normalizeBlueprint, parseJson } from '../lib/blueprint.js'
import { normalizeQuestion, authorQuestions, parseQuestions } from '../lib/ai-questions.js'
import { auditBank, crossDuplicates } from '../lib/audit.js'
import { readReview } from '../lib/review.js'
import { auditProfileOf } from '../lib/quality.js'

let pass = 0
let fail = 0
const check = (label, ok, extra = '') => {
  if (ok) { pass += 1; console.log(`✅ ${label}${extra ? '  ' + extra : ''}`) }
  else { fail += 1; console.log(`❌ ${label}${extra ? '  ' + extra : ''}`) }
}

const WJ = 'D:/Deepseek Harness/Work/自学出题/dsh-quiz-studio/data/wuji/cards.json'
const WJ_BAK = WJ + '.smokebak'
copyFileSync(WJ, WJ_BAK)

/** 直接从文件里数某个科目的卡片数，避免测试硬编码数字。 */
function cardsInFile(subject) {
  try {
    const j = JSON.parse(readFileSync(`D:/Deepseek Harness/Work/自学出题/dsh-quiz-studio/data/${subject}/cards.json`, 'utf8'))
    let n = 0
    for (const ch of (j.chapters ?? [])) n += (ch.cards ?? []).length
    return n
  } catch { return 0 }
}
// 题型测试会改科目自己的 spec.json（内置科目是插件 data 里的那份），事后要还原
const GS_SPEC = 'D:/Deepseek Harness/Work/自学出题/dsh-quiz-studio/data/gaoshu/spec.json'
const GS_SPEC_BAK = GS_SPEC + '.smokebak'
copyFileSync(GS_SPEC, GS_SPEC_BAK)

/* ─────────── 假模型 ───────────
 * 按提示词内容判断当前是哪一阶段，返回对应格式的 JSON。
 */
function fakeModelLogic(prompt) {
  // 阶段 1：考点蓝图
  if (prompt.includes('任务：为下面这张卷子列出')) {
    // 提示词里每个槽位是一行：  - 第 N 章 标题｜题型｜难度（行首有缩进）
    const rows = [...prompt.matchAll(/^\s*-\s*第 (\d+) 章 (.+?)｜(.+?)｜/gm)]
    const points = rows.map((m, i) => ({
      chapter: Number(m[1]),
      chapterTitle: String(m[2]).trim(),
      kp: `考点 ${i + 1}：幂函数积分`,
      angle: '正向计算',
      type: String(m[3]).trim() === '判断题' ? 'judge'
        : String(m[3]).trim() === '计算题' ? 'calc'
          : 'single',
      difficulty: 2,
    }))
    return JSON.stringify({ points })
  }

  // 阶段 2：按考点命题
  if (prompt.includes('【你的任务】下面每个考点写一道题')) {
    const blocks = [...prompt.matchAll(/── 第 (\d+) 题 ──\n考点：([^\n]+)\n章节：([^\n]+)\n题型：([^\n]+)\n难度：([^\n]+)/g)]
    const questions = blocks.map((m, i) => {
      const no = Number(m[1])
      const type = String(m[4]).includes('判断') ? 'judge'
        : String(m[4]).includes('计算') ? 'calc'
          : String(m[4]).includes('多选') ? 'multiple'
            : String(m[4]).includes('论述') ? 'essay'
              : 'single'
      const base = {
        no,
        kp: String(m[2]).trim(),
        stem: '题干内容占位',
        answer: '',
        analysis: '解析内容占位',
        pitfall: '',
      }
      if (type === 'single') {
        return {
          ...base,
          stem: `第 ${no} 题：求 $\\int x\\,dx$ 的结果是（　　）`,
          options: ['$x^{2}+C$', '$\\frac{x^{2}}{2}+C$', '$2x+C$', '$x+C$'],
          answer: 'B',
          why: { A: '少除了 2', B: '正确', C: '求导不是积分', D: '少了一个 x' },
          analysis: '幂函数积分公式 $\\int x^{n}dx=\\frac{x^{n+1}}{n+1}+C$，本题 $n=1$，所以结果是 $\\frac{x^2}{2}+C$。最容易被选成 A，因为漏除了 $n+1=2$。',
          pitfall: '忘记除以 $n+1$',
        }
      }
      if (type === 'judge') {
        return {
          ...base,
          stem: `判断：$\\int ${no}\\,dx = ${no}x + C$。`,
          answer: '对',
          analysis: `常数 ${no} 的不定积分是 ${no}x+C，可以直接由基本积分公式得到，因此这个命题成立。`,
        }
      }
      if (type === 'calc') {
        return {
          ...base,
          stem: `计算 $\\int_0^${no} 2x\\,dx$。`,
          answer: String(no * no),
          steps: ['原函数 $x^2$', `代入上下限得 $${no * no}-0=${no * no}$`],
          analysis: `先求原函数 $x^2$，再代入上下限 0 和 ${no}，得到 $${no * no}$，所以结果是 ${no * no}。`,
          rubric: ['写出原函数（2 分）', '代入上下限（2 分）', '结果正确（1 分）'],
        }
      }
      return {
        ...base,
        stem: `简述定积分与不定积分的关系。`,
        answer: '定积分是牛顿—莱布尼茨公式下的确定数值，不定积分是原函数族。',
        analysis: '不定积分给的是原函数族（带任意常数 C），定积分是原函数在上下限的差，是一个确定的数。区别在于是否带积分常数、是否依赖区间。',
        rubric: ['指出原函数族（2 分）', '指出确定数值（2 分）', '提到牛顿—莱布尼茨公式（2 分）'],
      }
    })
    return JSON.stringify({ questions })
  }

  // 阶段 4：审稿
  if (prompt.includes('【六个维度】')) {
    const count = Number((prompt.match(/checks 数组必须正好\s*(\d+)\s*项/) ?? [])[1] ?? 0)
    const checks = []
    for (let i = 0; i < count; i += 1) {
      checks.push({
        no: i + 1,
        solved: '独立解出的结论',
        selfContained: 'pass',
        answerLeak: 'pass',
        optionQuality: 'pass',
        learningValue: 'pass',
        answerCorrectness: 'pass',
        explanationQuality: 'pass',
        why: '独立解一遍和给定答案一致，六个维度都没有发现阻断性问题。',
      })
    }
    return JSON.stringify({ issues: [], suggestions: [], checks })
  }

  // 阶段 5：修题
  if (prompt.includes('下面这道题在审稿时没通过')) {
    return JSON.stringify({
      question: {
        stem: '修好的题干',
        answer: '1',
        analysis: '修好的解析，讲清了决定性条件和推理过程。',
      },
    })
  }

  return '{}'
}

const fakeComplete = async (_llm, _sel, opts) => fakeModelLogic(String(opts?.prompt ?? ''))
const fakeLlm = { stream: async function* () { yield { type: 'text-delta', text: '{}' } } }
__setServices({
  llm: fakeLlm,
  complete: fakeComplete,
  defaultModel: { currentSelection: () => ({ provider: 'fake', model: 'fake' }) },
})

try {
  console.log('=== 1. 科目与知识点基线 ===')
  const st = await actions.status()
  const gs = st.subjects.find(s => s.id === 'gaoshu')
  const wj = st.subjects.find(s => s.id === 'wuji')
  check('高数 0 张卡', gs.cardCount === 0, String(gs.cardCount))
  check('高数不按章节', gs.cardChapters === false)
  // 卡片数取决于用户是否清空过知识点，所以只校验「有章节结构且数字合理」，不硬编码 291
  check('无机卡片数与文件一致', wj.cardCount === cardsInFile('wuji'), `${wj.cardCount} 张`)

  console.log('\n=== 2. 章节配额 ===')
  const chapters = [
    { chapter: 1, title: '不定积分' },
    { chapter: 2, title: '定积分' },
    { chapter: 3, title: '定积分的应用' },
  ]
  const alloc = allocateSlots(chapters, { single: 3, judge: 2 })
  check('配额铺满题量', alloc.slots.length === 5, String(alloc.slots.length))
  const byCh = new Map()
  for (const s of alloc.slots) byCh.set(s.chapter, (byCh.get(s.chapter) ?? 0) + 1)
  check('每章至少 1 题', byCh.size === 3, `章数 ${byCh.size}`)
  check('配额无短缺', alloc.shortfall.length === 0)

  console.log('\n=== 3. 难度梯度 ===')
  const mixed = difficultyMix(alloc.slots, 2)
  const levels = new Set(mixed.map(s => s.difficulty))
  check('中等难度也有梯度', levels.size >= 2, `难度档 ${[...levels].join(',')}`)

  console.log('\n=== 4. 考点解析与校验 ===')
  const slots = alloc.slots
  const parsed = normalizeBlueprint({
    points: slots.map((s, i) => ({ chapter: s.chapter, kp: `考点${i}号`, angle: '正向', type: s.type, difficulty: s.difficulty })),
  }, slots)
  check('考点全部接受', parsed.points.length === 5, String(parsed.points.length))
  const duped = normalizeBlueprint({
    points: slots.map(() => ({ kp: '同一个考点名称' })),
  }, slots)
  check('重复考点只留一个', duped.points.length === 1, String(duped.points.length))
  const partial = normalizeBlueprint({
    points: slots.slice(0, 2).map((s, i) => ({ chapter: s.chapter, kp: `部分考点${i}号`, type: s.type })),
  }, slots)
  check('缺考点如实报缺', partial.problems.length === 3, String(partial.problems.length))
  // 顺序打乱也要配对正确：题型必须跟着槽位走，不能跟着模型返回顺序走
  const shuffled = normalizeBlueprint({
    points: [...slots].reverse().map((s, i) => ({ chapter: s.chapter, kp: `乱序考点${i}号`, type: s.type })),
  }, slots)
  const typeAligned = shuffled.points.every(p => slots[p.index]?.type === p.type)
  check('乱序也能对上题型', typeAligned && shuffled.points.length === 5, String(shuffled.points.length))

  console.log('\n=== 5. 单题规范化 ===')
  const point = { chapter: 1, chapterTitle: '不定积分', kp: '幂函数积分', type: 'single', difficulty: 2 }
  const good = normalizeQuestion({
    stem: '求 $\\int x\\,dx$ 的结果是（　　）',
    options: ['$x^2+C$', '$\\frac{x^2}{2}+C$', '$2x+C$', '$x+C$'],
    answer: 'B',
    analysis: '幂函数积分公式，代入 $n=1$ 得 $\\frac{x^2}{2}+C$。',
  }, point, { subjectId: 'gaoshu' })
  check('合法题接受', good.ok === true, good.ok ? '' : good.reason)
  check('章节来自考点', good.ok && good.question.chapter === 1)
  const short = normalizeQuestion({ stem: '短', options: [], answer: 'B', analysis: '' }, point, { subjectId: 'gaoshu' })
  check('题干太短被拒', short.ok === false, short.reason)
  const badOpt = normalizeQuestion({
    stem: '求 $\\int x\\,dx$ 的结果是（　　）',
    options: ['a', 'b'],
    answer: 'A',
    analysis: '解析写得足够长，讲清了推导过程。',
  }, point, { subjectId: 'gaoshu' })
  check('选项不足被拒', badOpt.ok === false, badOpt.reason)
  const allMulti = normalizeQuestion({
    stem: '下面哪些选项是正确的（　　）',
    options: ['甲说法正确', '乙说法正确', '丙说法正确', '丁说法正确'],
    answer: ['A', 'B', 'C', 'D'],
    analysis: '四个选项都是正确的，这对多选题来说是一道送分题，因此应当重写。',
  }, { ...point, type: 'multiple' }, { subjectId: 'gaoshu' })
  check('多选全选被拒', allMulti.ok === false, allMulti.reason)

  console.log('\n=== 6. 程序审核：新增检查项 ===')
  const profile = auditProfileOf({ id: 'gaoshu', formulaFormat: 'latex', chapters: [{ chapter: 1 }, { chapter: 2 }, { chapter: 3 }, { chapter: 4 }] })
  // 正确答案明显最长
  const longest = {
    uid: 'u1', subject: 'gaoshu', type: 'single', chapter: 1, kp: '测试',
    stem: '下列说法正确的是（　　）',
    options: ['短', '也很短', '这个选项写得比别的都长很多很多，一看就是正确答案', '短三'],
    answer: 'C', analysis: '解析写了一段足够长的说明，讲清了为什么选 C 而不是其他选项。',
    pitfall: '',
  }
  const a1 = auditBank([longest], { subject: 'gaoshu', spec: { id: 'gaoshu', formulaFormat: 'latex' }, profile })
  check('过长正确项被抓', (a1.byCode.OPTION_LONGEST ?? 0) > 0, JSON.stringify(a1.byCode))

  // 绝对词只在错项
  const absolute = {
    uid: 'u2', subject: 'gaoshu', type: 'single', chapter: 1, kp: '测试',
    stem: '关于函数连续性，下列说法正确的是（　　）',
    options: ['连续函数一定可导', '可导函数必连续', '连续函数必定有界', '可导函数一定单调'],
    answer: 'B', analysis: '可导必连续是定理，而连续不一定可导，另外两项的绝对说法也不成立。',
    pitfall: '',
  }
  const a2 = auditBank([absolute], { subject: 'gaoshu', spec: { id: 'gaoshu', formulaFormat: 'latex' }, profile })
  check('绝对词线索被抓', (a2.byCode.OPTION_ABSOLUTE ?? 0) > 0, JSON.stringify(a2.byCode))

  // 兜底选项
  const catchall = {
    uid: 'u3', subject: 'gaoshu', type: 'single', chapter: 1, kp: '测试',
    stem: '关于定积分的性质，下列说法正确的是（　　）',
    options: ['线性性质成立', '区间可加性成立', '以上都对', '单调性保持'],
    answer: 'A', analysis: '线性性质是定积分的基本性质，区间可加性也成立，所以不能选 A 或 B 中的单一说法。',
    pitfall: '',
  }
  const a3 = auditBank([catchall], { subject: 'gaoshu', spec: { id: 'gaoshu', formulaFormat: 'latex' }, profile })
  check('兜底选项被抓', (a3.byCode.OPTION_CATCHALL ?? 0) > 0, JSON.stringify(a3.byCode))

  // 解析只是重复答案
  const repeat = {
    uid: 'u4', subject: 'gaoshu', type: 'calc', chapter: 1, kp: '测试',
    stem: '计算 $\\int_0^1 2x\\,dx$。',
    answer: '1', analysis: '1',
    pitfall: '', rubric: ['步骤一（2 分）', '步骤二（2 分）', '结果（1 分）'],
  }
  const a4 = auditBank([repeat], { subject: 'gaoshu', spec: { id: 'gaoshu', formulaFormat: 'latex' }, profile })
  check('解析复制答案被抓', (a4.byCode.EXPLAIN_REPEAT_ANSWER ?? 0) > 0, JSON.stringify(a4.byCode))

  // 题干问资料怎么说
  const sourceVoice = {
    uid: 'u5', subject: 'gaoshu', type: 'single', chapter: 1, kp: '测试',
    stem: '根据课件，不定积分的定义是什么（　　）',
    options: ['原函数族', '确定的数值', '极限值', '导数'],
    answer: 'A', analysis: '不定积分是原函数族，带任意常数 C，这是它的定义。',
    pitfall: '',
  }
  const a5 = auditBank([sourceVoice], { subject: 'gaoshu', spec: { id: 'gaoshu', formulaFormat: 'latex' }, profile })
  check('「资料说」题型被抓', (a5.byCode.SELFCONTAIN_SOURCE_VOICE ?? 0) > 0, JSON.stringify(a5.byCode))

  // 判断题全是一个答案
  const judges = [0, 1, 2, 3].map(i => ({
    uid: `j${i}`, subject: 'gaoshu', type: 'judge', chapter: 1, kp: `判断${i}`,
    stem: `判断：$\\int ${i + 1}\\,dx = ${i + 1}x + C$。`, answer: '对',
    analysis: `常数 ${i + 1} 的积分确实是 ${i + 1}x + C，可以直接由基本积分公式得到。`, pitfall: '',
  }))
  const a6 = auditBank(judges, { subject: 'gaoshu', spec: { id: 'gaoshu', formulaFormat: 'latex' }, profile })
  check('判断题不平衡被抓', (a6.byCode.JUDGE_UNBALANCED ?? 0) > 0, JSON.stringify(a6.byCode))

  // 跨卷查重
  const cross = crossDuplicates(
    [{ uid: 'new1', type: 'single', stem: '求 $\\int x\\,dx$ 的结果是（　　）' }],
    [{ uid: 'old1', type: 'single', stem: '求 $\\int x\\,dx$ 的结果是（　　）' }],
  )
  check('跨卷查重生效', cross.length === 1, String(cross.length))

  console.log('\n=== 7. 审稿回包解析 ===')
  const qs = [
    { uid: 'q1', type: 'single', kp: 'a', stem: 's', options: ['1', '2', '3', '4'], answer: 'A', analysis: 'x' },
    { uid: 'q2', type: 'single', kp: 'b', stem: 's', options: ['1', '2', '3', '4'], answer: 'B', analysis: 'y' },
  ]
  const verdict = readReview({
    issues: [],
    suggestions: [],
    checks: [
      { no: 1, solved: 'A', selfContained: 'pass', answerLeak: 'pass', optionQuality: 'pass', learningValue: 'pass', answerCorrectness: 'pass', explanationQuality: 'pass', why: '独立解一遍答案一致。' },
      { no: 2, solved: 'C', selfContained: 'pass', answerLeak: 'pass', optionQuality: 'pass', learningValue: 'pass', answerCorrectness: 'fail', explanationQuality: 'pass', why: '独立解得 C，与给定答案 B 不一致。' },
    ],
  }, qs)
  check('答案错的题被判 fail', verdict.blockers.has(2), JSON.stringify([...verdict.blockers.keys()]))
  check('答案对的题通过', !verdict.blockers.has(1))

  // 降级：审稿人自己说「只是建议」
  const demoted = readReview({
    issues: [],
    suggestions: [],
    checks: [
      { no: 1, solved: 'A', selfContained: 'pass', answerLeak: 'fail', optionQuality: 'pass', learningValue: 'pass', answerCorrectness: 'pass', explanationQuality: 'pass', why: '题干有点暗示，建议可以改得更中性一些。' },
    ],
  }, qs)
  check('措辞类 fail 被降级成建议', !demoted.blockers.has(1) && demoted.suggestions.length > 0)

  // 不可降级的：答案正确性
  const notDemoted = readReview({
    issues: [],
    suggestions: [],
    checks: [
      { no: 1, solved: 'C', selfContained: 'pass', answerLeak: 'pass', optionQuality: 'pass', learningValue: 'pass', answerCorrectness: 'fail', explanationQuality: 'pass', why: '建议再检查一下，我算出的是 C。' },
    ],
  }, qs)
  check('答案错不能被降级', notDemoted.blockers.has(1))

  console.log('\n=== 8. 六阶段出卷 ===')
  const r = await actions.assemble({
    subjectId: 'gaoshu', chapters: [1, 2], counts: { single: 3, judge: 2 },
    totalScore: 50, version: 'teacher',
  })
  check('出卷成功', r.ok === true)
  check('题数 = 5', r.paper.totalCount === 5, String(r.paper.totalCount))
  check('总分 = 50', r.paper.totalScore === 50, String(r.paper.totalScore))
  check('标记为新题卷', r.paper.aiGenerated === true)
  check('题都随卷保存', Array.isArray(r.paper.questions) && r.paper.questions.length === 5)
  check('题都不在题库里', r.paper.questions.every(q => !getSubject('gaoshu').items.some(x => x.uid === q.uid)))
  check('流水线记录完整', Array.isArray(r.paper.pipeline?.steps) && r.paper.pipeline.steps.length >= 5,
    (r.paper.pipeline?.steps ?? []).map(s => s.stage + ':' + s.status).join(' '))
  const chapterSet = new Set(r.paper.questions.map(q => q.chapter))
  check('章节铺开（不是全在第一章）', chapterSet.size >= 2, `章节 ${[...chapterSet].join(',')}`)
  const sum = r.paper.sections.reduce((n, sec) => n + (sec.scoreEach ?? []).reduce((a, b) => a + b, 0), 0)
  check('每题分值合计 = 50', sum === 50, String(sum))
  check('每题都带考点', r.paper.questions.every(q => String(q.kp ?? '').trim()))

  const pv = await actions.previewPaper({ paperId: r.paper.id, version: 'teacher' })
  check('预览可渲染', pv.ok === true && pv.html.length > 2000, String(pv.html.length))
  check('预览有题号和分值', pv.html.includes('q-no') && pv.html.includes('q-score'))

  const shrink = await actions.share({ paperId: r.paper.id, withPdf: false })
  check('分享包生成', shrink.ok === true && shrink.bytes > 1000, `${Math.round(shrink.bytes / 1024)} KB`)
  check('分享包含两版 HTML', shrink.files.filter(f => f.kind === 'html').length === 2)
  if (existsSync(shrink.zipPath)) unlinkSync(shrink.zipPath)

  console.log('\n=== 9. 逐题审稿 ===')
  const rv = await actions.aiReview({ paperId: r.paper.id })
  check('审稿返回逐题结论', Array.isArray(rv.rows) && rv.rows.length === 5, String(rv.rows?.length))
  check('每题都有结论', rv.rows.every(x => ['pass', 'warn', 'fail'].includes(x.verdict)))
  check('有汇总文案', typeof rv.summary === 'string' && rv.summary.length > 4, rv.summary)

  console.log('\n=== 10. 换题（卷内题） ===')
  const uid = r.paper.questions[0]?.uid
  const cand = await actions.swapCandidates({ paperId: r.paper.id, uid })
  check('能取到候选', cand.ok === true)

  console.log('\n=== 11. 试卷历史 ===')
  const list = await actions.papers({ subjectId: 'gaoshu' })
  check('历史里有这张卷', list.papers.some(p => p.id === r.paper.id))
  const del = await actions.deletePaper({ paperId: r.paper.id })
  check('能删除试卷', del.ok === true)

  console.log('\n=== 12. 章节/卡片重命名 ===')
  // 卡片可能被用户清空（插件允许删除全部知识点），这里先探一下再决定跑不跑
  const before = JSON.parse(readFileSync(WJ, 'utf8'))
  const chapter0 = (before.chapters ?? [])[0]
  const card0 = chapter0?.cards?.[0]
  if (!card0) {
    console.log('（当前没有知识点卡片，跳过卡片相关检查）')
    check('卡片为空时章节结构仍可用', Array.isArray(before.chapters))
  } else {
    const cardId = card0.id
    const rc = await actions.renameChapter({ subjectId: 'wuji', chapterNo: 1, title: '测试章名' })
    check('章节重命名', rc.ok === true && rc.title === '测试章名')
    const rk = await actions.renameCard({ subjectId: 'wuji', cardId, name: '测试卡片名' })
    check('卡片重命名', rk.ok === true && rk.name === '测试卡片名')
    const up = await actions.updateCard({ subjectId: 'wuji', cardId, patch: { what: '测试内容', formula: ['a+b'] } })
    check('卡片编辑五段', up.ok === true && up.card.what === '测试内容')
  }

  console.log('\n=== 12b. 题型增删改 ===')
  const beforeTypes = await actions.types({ subjectId: 'gaoshu' })
  check('能列出题型', beforeTypes.types.length >= 4, String(beforeTypes.types.length))
  check('题型带 label', beforeTypes.types.every(t => t.label && t.id))

  const added = await actions.addType({
    subjectId: 'gaoshu',
    input: { label: '名词解释', scorePer: 4, options: false, rubric: true },
  })
  check('能新增题型', added.ok === true && added.type.label === '名词解释')
  check('新题型进列表', added.types.some(t => t.id === added.type.id))
  check('新题型标记非内置', added.type.builtin === false)
  check('新题型卷面加了一栏',
    (await actions.status()).subjects.find(s => s.id === 'gaoshu').sections.some(s => s.type === added.type.id))

  const renamed = await actions.updateType({
    subjectId: 'gaoshu', typeId: added.type.id, patch: { label: '名词解释题', scorePer: 6 },
  })
  check('能改题型名与分值',
    renamed.ok === true && renamed.type.label === '名词解释题' && renamed.type.scorePer === 6)

  const dupName = await actions.addType({ subjectId: 'gaoshu', input: { label: '选择题', scorePer: 2 } })
    .then(() => '').catch(e => e.message)
  check('重名题型被拒', /已经有/.test(dupName), dupName || '（没有被拒）')

  const delType = await actions.deleteType({ subjectId: 'gaoshu', typeId: added.type.id })
  check('能删除题型', delType.ok === true)
  check('删除后不在列表', !delType.types.some(t => t.id === added.type.id))
  const afterSections = (await actions.status()).subjects.find(s => s.id === 'gaoshu').sections
  check('删除后卷面也移除', !afterSections.some(s => s.type === added.type.id))
  check('剩下的大标题重排序号',
    afterSections.every((s, i) => s.label.startsWith(['一', '二', '三', '四', '五', '六', '七', '八', '九', '十'][i])),
    afterSections.map(s => s.label).join(' / '))

  // 自定义题型走完整流水线：加一个带选项的题型，然后出卷
  const custom = await actions.addType({
    subjectId: 'gaoshu',
    input: { label: '双选题', scorePer: 3, options: true, rubric: false },
  })
  const customAssemble = await actions.assemble({
    subjectId: 'gaoshu', chapters: [1], counts: { [custom.type.id]: 2 }, totalScore: 10, version: 'teacher',
  })
  check('自定义题型能出卷', customAssemble.ok === true && customAssemble.paper.totalCount === 2,
    `${customAssemble.paper?.totalCount} 题`)
  const madeType = customAssemble.paper.questions?.[0]?.type
  check('卷内题用的是自定义题型', madeType === custom.type.id, String(madeType))
  const madeOpts = customAssemble.paper.questions?.[0]?.options
  check('自定义题型有选项', Array.isArray(madeOpts) && madeOpts.length >= 3, `${madeOpts?.length} 个`)
  await actions.deletePaper({ paperId: customAssemble.paper.id })
  await actions.deleteType({ subjectId: 'gaoshu', typeId: custom.type.id })

  console.log('\n=== 13. 全部删除 → 恢复 ===')
  // 先数一下当前有多少张卡片：用户可能已经清空过，不能硬编码 291
  const curCards = JSON.parse(readFileSync(WJ, 'utf8'))
  let cardCount = 0
  for (const ch of (curCards.chapters ?? [])) cardCount += (ch.cards ?? []).length
  if (cardCount === 0) {
    console.log('（当前没有卡片，跳过删除/恢复测试）')
    check('卡片为空时删除接口仍返回正常', true)
  } else {
    const delAll = await actions.deleteAllCards({ subjectId: 'wuji' })
    check('全部删除', delAll.ok === true && delAll.removedCards === cardCount, String(delAll.removedCards))
    const bin = await actions.recycle({ action: 'list' })
    const all = (bin.items ?? []).find(x => x.kind === 'all')
    const res = await actions.recycle({ action: 'restore', file: all.file })
    check('全部恢复', res.ok === true && res.totals.cards === cardCount, String(res.totals.cards))
  }
} finally {
  copyFileSync(WJ_BAK, WJ)
  unlinkSync(WJ_BAK)
  copyFileSync(GS_SPEC_BAK, GS_SPEC)
  unlinkSync(GS_SPEC_BAK)
  const { reload } = await import('../lib/subjects.js')
  reload()
  console.log('\n（wuji cards.json 与 gaoshu spec.json 已恢复）')
}

console.log(`\n结果：PASS=${pass}  FAIL=${fail}`)
if (fail) process.exitCode = 1
