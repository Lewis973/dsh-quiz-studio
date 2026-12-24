/**
 * 题型定义 + 出题与审稿规则：全插件唯一来源。
 *
 * 这个文件回答三个问题：
 *   1. 这个科目有哪些题型、每个题型怎么判分、卷面留多少空（typesOf / typeMeta）
 *   2. 出题时给模型什么要求（STEM_RULE / DISTRACTOR_RULE / EXPLANATION_RULE）
 *   3. 审稿时按什么标准判（REVIEW_DIMENSIONS / SEVERITY_RULE）
 *
 * 设计原则：一条规则只写一次。出题提示词、审稿提示词、程序检查读同一段文字，
 * 不会出现「出题要求 A、审稿却按 B 判」的漂移。
 */

import { clamp } from './util.js'

/* ───────────────────────── 内置题型 ───────────────────────── */

/** 内置题型。rule 会原样进模型提示词。 */
export const BUILTIN_TYPES = [
  {
    id: 'single', label: '单选题', options: true, letters: 4, rubric: false,
    answerSpace: 8, format: 'letter', scorePer: 2, builtin: true,
    rule: '单选题。4 个选项，只有一个正确；每个错误选项必须对应一个真实的常见误解，并在 why 里说清是哪种误解。',
  },
  {
    id: 'multiple', label: '多选题', options: true, letters: 5, rubric: false,
    answerSpace: 8, format: 'letters', scorePer: 2, builtin: true,
    rule: '多选题。4—5 个选项，2—4 个正确；每个错误选项对应一个真实误解；正确答案不能等于全部选项。',
  },
  {
    id: 'judge', label: '判断题', options: false, letters: 0, rubric: false,
    answerSpace: 8, format: 'judge', scorePer: 1, builtin: true,
    rule: '判断题。题干是陈述句，不是问句；answer 只填「对」或「错」；若为「错」，whyFalse 必须写出正确的说法。',
  },
  {
    id: 'fill', label: '填空题', options: false, letters: 0, rubric: false,
    answerSpace: 14, format: 'array', scorePer: 2, builtin: true,
    rule: '填空题。用 ____ 标出空位，answer 是按空位顺序组成的数组；同一空位的等价写法放在 accept 里。',
  },
  {
    id: 'calc', label: '计算题', options: false, letters: 0, rubric: true,
    answerSpace: 52, format: 'text', scorePer: 5, builtin: true,
    rule: '计算题。必须给出可核对的中间步骤、数值和单位；answer 是最终结果；rubric 是 3—5 条按步骤给分的评分点。',
  },
  {
    id: 'essay', label: '论述/简答题', options: false, letters: 0, rubric: true,
    answerSpace: 46, format: 'text', scorePer: 6, builtin: true,
    rule: '论述/简答题。题干问一个可以分点作答的问题；answer 是要点集合；rubric 是 3—5 条评分点。',
  },
  {
    id: 'comp', label: '综合题', options: false, letters: 0, rubric: true,
    answerSpace: 58, format: 'text', scorePer: 10, builtin: true,
    rule: '综合题。多步推理，需要综合两个以上知识点；answer 是完整结果；rubric 是 4—6 条按步骤给分的评分点。',
  },
]

const BUILTIN_BY_ID = new Map(BUILTIN_TYPES.map(t => [t.id, t]))

/** 兜底题型规则（按 id 查内置）。自定义题型用 ruleFor()。 */
export const TYPE_RULE = Object.fromEntries(BUILTIN_TYPES.map(t => [t.id, t.rule]))

/* ───────────────────────── 题型工具 ───────────────────────── */

/** 题型 id 必须是安全的 slug，避免和内置撞名、避免写坏文件。 */
function safeTypeId(label) {
  const base = String(label ?? '')
    .toLowerCase()
    .replace(/[\s\\/:*?"<>|]+/g, '-')
    .replace(/[^a-z0-9\u4e00-\u9fa5-]/g, '')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '')
  return base ? `t-${base}` : ''
}

/** 从「一、单项选择题」里剥掉序号，得到题型短名。 */
function shortLabel(text) {
  return String(text ?? '')
    .replace(/^\s*[（(]?[一二三四五六七八九十百千\d]+[)）]?\s*[、.．:：]\s*/, '')
    .trim()
}

/** 中文序号（卷面大标题用）。 */
function numeral(n) {
  const CN = ['零', '一', '二', '三', '四', '五', '六', '七', '八', '九', '十']
  const i = Number(n) || 0
  if (i <= 10) return CN[i]
  if (i < 20) return `十${CN[i - 10]}`
  const tens = Math.floor(i / 10)
  const rest = i % 10
  return `${CN[tens]}十${rest ? CN[rest] : ''}`
}

/** 自定义题型的出题规则：用题型名本身承载语义，再补上形式约束。 */
function ruleFor(def) {
  const name = String(def?.label ?? '题目').trim() || '题目'
  const parts = [`「${name}」题。`]
  if (def?.options) parts.push('给出 4 个选项，只有一个正确；每个错误选项必须对应一个真实的常见误解。')
  else parts.push('直接给出可以判定的答案，不要写成问答题式的套话。')
  if (def?.rubric) parts.push('必须给出 3—5 条按点给分的评分点。')
  parts.push('题干自包含、答案唯一。')
  return parts.join('')
}

function normalizeDef(raw, fallback = {}) {
  const label = shortLabel(raw?.label ?? fallback.label ?? '')
  const options = raw?.options !== undefined ? raw.options === true : fallback.options === true
  const rubric = raw?.rubric !== undefined ? raw.rubric === true : fallback.rubric === true
  const base = {
    id: String(raw?.id ?? fallback.id ?? ''),
    label,
    options,
    letters: options ? clamp(raw?.letters ?? fallback.letters ?? 4, 2, 8) : 0,
    rubric,
    answerSpace: clamp(raw?.answerSpace ?? fallback.answerSpace ?? (options ? 8 : 40), 6, 200),
    format: options
      ? (raw?.format === 'letters' || fallback.format === 'letters' ? 'letters' : 'letter')
      : (['judge', 'array', 'text'].includes(raw?.format) ? raw.format
        : ['judge', 'array', 'text'].includes(fallback.format) ? fallback.format : 'text'),
    scorePer: clamp(raw?.scorePer ?? fallback.scorePer ?? 2, 1, 100),
    builtin: Boolean(raw?.builtin ?? fallback.builtin),
    rule: String(raw?.rule ?? fallback.rule ?? '').trim(),
  }
  if (!base.rule) base.rule = ruleFor(base)
  return base
}

/**
 * 解析出「这个科目实际可用的题型列表」。
 *
 * 入参可以是科目对象（带 .spec），也可以直接是 spec.json 的内容。
 * spec.questionTypes 为权威列表；没有时按 spec.sections 反推（老科目兼容）。
 *
 * 注意：这里**不自动补齐内置题型**。旧做法会把 7 种全塞进去，
 * 结果「删掉的题型下次打开又回来了」，而且高数只考选择题也会冒出填空题。
 * 现在卷面上有什么就是什么，想加题型走「＋ 新题型」。
 */
export function typesOf(subject) {
  const spec = subject?.spec ?? subject ?? {}
  const declared = Array.isArray(spec.questionTypes) ? spec.questionTypes : null
  const out = []
  const seen = new Set()

  if (declared) {
    for (const raw of declared) {
      const def = normalizeDef(raw, BUILTIN_BY_ID.get(raw?.id) ?? {})
      if (!def.id || seen.has(def.id) || !def.label) continue
      seen.add(def.id)
      out.push(def)
    }
    return out
  }

  for (const sec of spec.sections ?? []) {
    const id = String(sec?.type ?? '').trim()
    if (!id || seen.has(id)) continue
    const base = BUILTIN_BY_ID.get(id) ?? {}
    seen.add(id)
    out.push(normalizeDef({ id, label: shortLabel(sec.label) || base.label || id, scorePer: sec.scorePer }, { ...base, id }))
  }
  return out
}

/** id → 定义 的 Map，供审核 / 出题 / 渲染查询。 */
export function typeMapOf(subject) {
  return new Map(typesOf(subject).map(t => [t.id, t]))
}

/** 查一个题型；查不到给安全的兜底，避免老卷子崩溃。 */
export function typeMeta(map, id) {
  const found = map?.get?.(String(id ?? ''))
  if (found) return found
  const base = BUILTIN_BY_ID.get(String(id ?? ''))
  if (base) return base
  return {
    id: String(id ?? 'unknown'), label: String(id ?? '题目'), options: false, letters: 0,
    rubric: false, answerSpace: 30, format: 'text', scorePer: 2, builtin: false, rule: '',
  }
}

/** 卷面大标题：序号按当前题型顺序生成，删了题型会自动重排。 */
export function sectionHeading(index, def) {
  return `${numeral(index + 1)}、${def?.label ?? '题目'}`
}

/** 把题型列表写回 spec.json（只写声明部分，不带内置默认值）。 */
export function serializeTypes(list) {
  return (list ?? []).map(t => ({
    id: t.id, label: t.label, options: t.options === true,
    letters: Number(t.letters) || (t.options ? 4 : 0),
    rubric: t.rubric === true,
    answerSpace: Number(t.answerSpace) || (t.options ? 8 : 40),
    format: t.format ?? (t.options ? 'letter' : 'text'),
    scorePer: Number(t.scorePer) || 2,
    ...(t.builtin ? { builtin: true } : {}),
    rule: String(t.rule ?? ''),
  }))
}

/** 校验待新增/修改的题型，返回干净的 def 或抛出可读错误。 */
export function validateType(input, existing, { selfId = null } = {}) {
  const label = shortLabel(input?.label ?? '')
  if (!label) throw new Error('题型名称不能为空')
  if (label.length > 20) throw new Error('题型名称最多 20 个字')
  if ((existing ?? []).find(t => t.id !== selfId && t.label === label)) throw new Error(`已经有「${label}」这个题型了`)

  const options = input?.options === true
  return normalizeDef({
    id: selfId ?? '', label, options, rubric: input?.rubric === true,
    scorePer: input?.scorePer,
    answerSpace: input?.answerSpace ?? (options ? 8 : 40),
    format: options ? 'letter' : 'text',
  })
}

/** 追加一个题型：生成不与现有冲突的 id。 */
export function newTypeFrom(input, existing) {
  const def = validateType(input, existing)
  const used = new Set((existing ?? []).map(t => t.id))
  const base = safeTypeId(def.label) || 't-custom'
  let id = base
  let n = 2
  while (used.has(id) || BUILTIN_BY_ID.has(id)) { id = `${base}-${n}`; n += 1 }
  return { ...def, id, builtin: false }
}

/* ───────────────────────── 出题规则 ───────────────────────── */

/** 题干规则：自包含、不泄漏、条件充分。 */
export const STEM_RULE = `题干规则：
1. 自包含：考生只看得到这道题本身。不能出现「根据资料」「文中提到」「由课本可知」「见课件」「上述」「前文」「这道例题」这类依赖外部材料的说法。
2. 不泄漏：题干、选项、提示里都不能出现答案本身，或答案的同义改写。若考点名称本身就是答案，题干不能直接点出该名称。
3. 条件充分：解题需要的所有数值、条件、限定（区间、初值、温度、浓度等）都必须写在题干里，不能靠考生猜。
4. 唯一解读：题干不能有两种合理解读；若有歧义，补条件而不是靠答案兜底。
5. 不写成「下列说法正确的是」这种没有具体指向的套话；必须先给出被判断的对象。`

/** 干扰项规则：让不会的人猜不出来。 */
export const DISTRACTOR_RULE = `选项规则：
1. 先把正确答案定下来，再倒推每个错误选项。
2. 每个错误选项必须是考生真会犯的错，例如：符号写反、漏掉常数 C、把充分条件当必要条件、混淆两个相近概念、公式套错、单位换算错、多算或少算一步。不能用明显荒谬、开玩笑或与题目无关的选项凑数。
3. 所有选项必须在同一个比较轴上，同一层级、同一语法结构、长度量级相当。
4. 不能靠选项本身猜出答案：
   - 正确答案不能明显比所有错误选项长（判据：正确答案长度 ≥ 最长错误项长度的 1.5 倍，且多出 10 个字以上）；
   - 「一定/总是/从不/绝对/所有」这类绝对词不能只出现在错误选项里；
   - 不能出现「以上都对」「以上都错」「A 和 B 都正确」这类兜底选项；
   - 不能有两个选项说的是同一件事。
5. 错误选项之间不能互相暗示。每个选项都要能被单独判断真假。`

/** 解析规则：教人，不是复述答案。 */
export const EXPLANATION_RULE = `解析规则：
1. 解析写给做错的人看，不是写给已经会的人看。
2. 先说结论，再说决定性条件：本题哪个条件决定了这个答案，对应哪条规则或公式，代入后得到什么。
3. 计算类必须有可核对的中间结果、单位和关键变形；不能只写「由公式可得」。
4. 必须指出最诱人的错误路径：为什么会有人选那个错误选项，错在哪一步。
5. 结尾给一句可复用的判断规则或边界条件，不要写「要记住」这种空话。
6. 不能只重复一遍答案；解析与答案文字相同（归一化后）视为缺陷。`

/* ───────────────────────── 审稿规则 ───────────────────────── */

/**
 * 独立审稿的六个维度。
 * 我们没有原文可比对，所以用「审稿人自己先解一遍，再核对答案」代替 sourceSupport，
 * 这是纯生成场景下唯一能查事实正确性的办法。
 */
export const REVIEW_DIMENSIONS = [
  { key: 'selfContained', name: '自包含', rule: '考生只看得到这道题本身。题干缺少必要数值、条件或上下文，或依赖课件/资料/上一题，判 fail。' },
  { key: 'answerLeak', name: '答案泄漏', rule: '题干或提示把答案说出来、或把答案换一种说法写出来，判 fail。只给解题方向、不给结论，不算泄漏。' },
  { key: 'optionQuality', name: '选项质量', rule: '选项必须在同一比较轴、同一层级、长度量级相当；每个错误选项都要对应一个真实误解；不能靠长度、绝对词、兜底选项排除。没有选项的题型填 na。' },
  { key: 'learningValue', name: '考点价值', rule: '这道题考的是有用的知识、判断或推理。纯记忆性内容、与本卷其他题重复、或只是换个数字的同类题，判 fail。' },
  { key: 'answerCorrectness', name: '答案正确', rule: '你必须先自己独立解一遍这道题，把结论写进 solved 字段，再和给定的 answer 比对。解法或结果不一致、答案不唯一、题意导致答案不成立，判 fail。这一项不通过也算 fail。' },
  { key: 'explanationQuality', name: '解析质量', rule: '解析要讲清决定性条件→规则→结果的推理链，并指出最诱人的错误路径。只重复答案、跳过关键步骤、循环论证（「因为这样所以对」），判 fail。' },
]

export const REVIEW_DIMENSION_KEYS = REVIEW_DIMENSIONS.map(d => d.key)

/** 六维标准全文，写进审稿提示词。 */
export const REVIEW_CRITERIA = REVIEW_DIMENSIONS
  .map((d, i) => `${i + 1}. ${d.name}（${d.key}）：${d.rule}`)
  .join('\n')

/** 严重度规则：防止审稿模型把「措辞可以更好」当否决。 */
export const SEVERITY_RULE = `严重度只有两档，判错会直接毁掉一道好题：
- fail：只有「必须改才能用」才算 fail。具体是：答案不正确、答案不唯一、缺少解题必需条件、题干真的把答案说了出来、有多个选项正确、靠线索（长度/绝对词/兜底项）就能排除错误选项、解析只是重复答案。
- suggest：措辞、简洁度、表达风格、可选的改写建议，一律算 suggest，绝不判 fail。
- pass：没问题。
- na：该维度不适用（例如没有选项的题型判 optionQuality）。
判断口径：如果你自己觉得「这题其实能用，只是…」，那就是 suggest，不是 fail。`

/** 审稿返回的 JSON 形状（提示词里原样给出）。 */
export function reviewShape(dimensions = REVIEW_DIMENSION_KEYS) {
  const check = { no: '题号（整数）', solved: '你独立解出的结论（一句话）' }
  for (const key of dimensions) check[key] = 'pass|fail|suggest|na'
  check.why = '一句话说明判断依据，必须具体，不能写「可以」'
  return { issues: ['必须改的问题，每条对应一道题，格式：第 N 题：…'], suggestions: ['可选的改进建议'], checks: [check] }
}

/** 审稿系统的固定人设。 */
export const REVIEWER_SYSTEM = `你是一名严格的命题审校老师。你的任务是独立检验这些题，不能直接相信出题者的自述。
你必须对每道题自己先解一遍（把结论写进 solved 字段），再核对给定答案。
遇到没把握的判断，按「能用」处理（pass 或 suggest），只有确定有问题才判 fail。
只输出 JSON，不要任何解释性文字。`

/* ───────────────────────── 本科目出题守则 ─────────────────────────
 * 借鉴 StudyHub「本课出题守则」：一门课最多 12 条，写题、蓝图、审稿、修复都收到。
 * 守则不能压过答案正确性、审稿标准和输出格式。
 */
export const SUBJECT_RULES_MAX = 12
export const SUBJECT_RULE_MAX_CHARS = 200
export function subjectRulesOf(subject) {
  const raw = Array.isArray(subject?.rules) ? subject.rules : []
  const out = []
  for (const r of raw) {
    const s = String(r ?? '').trim()
    if (!s) continue
    out.push(s.slice(0, SUBJECT_RULE_MAX_CHARS))
    if (out.length >= SUBJECT_RULES_MAX) break
  }
  return out
}
export function subjectRulesText(subject) {
  const rules = subjectRulesOf(subject)
  if (!rules.length) return ''
  return ['【本科目出题守则】（学科约定；不能压过答案正确性、审稿标准和输出格式）', ...rules.map((r, i) => `${i + 1}. ${r}`)].join('\n')
}

/* ───────────────────────── 难度 ───────────────────────── */

export const DIFFICULTY_NAME = { 0: '不限', 1: '基础', 2: '中等', 3: '较难' }

export const DIFFICULTY_RULE = {
  0: '难度不限，按考点本身的自然难度出，基础题与较难题都要有。',
  1: '以基础为主：直接套用定义或基本公式就能做出来，一步到两步。',
  2: '以中等为主：需要选择正确的方法，两到三步，或有容易混淆的边界条件。',
  3: '以较难为主：多步推理、需要先变形或先判断适用条件，容易在某一步出错。',
}

/* ───────────────────────── 科目检查配置 ───────────────────────── */

/** 元素化学关键词（无机化学第 12—18 章），默认不进卷。 */
export const ELEMENT_CHEM_KEYWORDS = [
  '卤素', '氯气', '溴单质', '碘单质', '硫化物', '硫酸工业', '硝酸工业', '磷化学', '硅化学',
  '铝热', '铬酸', '高锰酸', '铁配合物', '铜氨', '银氨', '锌氨', '汞', '锡', '铅',
]

/**
 * 科目的检查配置。以前检查项写死了 gaoshu / wuji，新建科目会静默跳过，
 * 现在统一从这里取，新科目按 formulaFormat 自动推断，也可以在 spec.json 里覆盖。
 */
export function auditProfileOf(subject) {
  const spec = subject ?? {}
  const fmt = spec.formulaFormat ?? (String(spec.id) === 'gaoshu' ? 'latex' : 'html')
  const explicit = spec.auditProfile ?? {}
  const chapterMax = Array.isArray(spec.chapters) && spec.chapters.length
    ? Math.max(...spec.chapters.map(c => Number(c.chapter ?? c.no) || 0))
    : 0
  return {
    formulaFormat: fmt,
    dataRequired: explicit.dataRequired ?? (fmt === 'html' ? ['calc'] : []),
    rubricRequired: explicit.rubricRequired ?? (fmt === 'latex' ? ['calc', 'comp'] : ['essay']),
    rubricSoft: explicit.rubricSoft ?? (fmt === 'html' ? ['calc'] : []),
    chapterMin: explicit.chapterMin ?? 1,
    chapterMax: explicit.chapterMax ?? chapterMax,
    forbiddenTopics: Array.isArray(explicit.forbiddenTopics)
      ? explicit.forbiddenTopics
      : (String(spec.id) === 'wuji' ? ELEMENT_CHEM_KEYWORDS : []),
  }
}
