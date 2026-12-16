/**
 * 题目质量审核引擎（零依赖，纯 Node）。
 *
 * 这里只做「程序能确定判定」的检查。判不了的语义问题交给 lib/review.js 的独立审稿。
 * 两层的分工是明确的：
 *   audit.js   —— 确定性规则，秒级，不花钱，error 直接拦。
 *   review.js  —— 语义审稿，要调模型，fail 才拦，suggest 只记录。
 *
 * 设计原则：
 *   1. 只做能确定判定的检查；判不了一律 not_checked，绝不假装通过。
 *   2. 每个问题带 code / severity / 定位 / 可执行建议。
 *   3. 三档严重度：error（丢题）/ warn（保留但标注）/ info（提示）。
 *   4. 检查项按科目配置启用，不再写死 gaoshu / wuji。
 *
 * 检查项：
 *   STRUCT      结构完整性：必填字段、题型与选项数、答案格式
 *   ANSWER      答案可判：答案在选项内、判断题用 √/×、多选不重复
 *   FORMULA     公式与化学式：定界符配对、KaTeX 不支持命令、HTML 上下标闭合
 *   DUP         查重：完全重复、归一化重复、骨架近似
 *   SCOPE       范围：章节越界、禁考主题
 *   DATA        数据完整性：指定题型必须本题自带数据
 *   RUBRIC      评分点：指定题型必须有 3—5 条
 *   GARBLE      乱码：U+FFFD、方块、残留标记
 *   LEAK        答案泄漏：题干/提示里出现答案原文
 *   OPTION      选项线索：正确答案明显最长、绝对词只在错项、兜底项、重复项
 *   EXPLAIN     解析质量：解析只是重复答案
 *   SELFCONTAIN 自包含：题干依赖课件/资料/上一题
 *   JUDGEBAL    判断题真假平衡（批次级）
 */

import { auditProfileOf, ELEMENT_CHEM_KEYWORDS, typeMapOf, typeMeta } from './quality.js'

/* ───────────────────────── 常量 ───────────────────────── */

/** 判断题的两种答案写法，供多处复用。 */
const JUDGE_YES = new Set(['√', '✓', 'T', '对', 'true', '正确', '是'])
const JUDGE_NO = new Set(['×', '✗', 'F', '错', 'false', '错误', '否'])

/**
 * KaTeX 真正渲染不了的东西。
 *
 * 这张表是逐条实测出来的（用本机 KaTeX 做 throwOnError 渲染），
 * 早期版本凭印象列了一批其实能用的命令（\begin{aligned}、\begin{array}、
 * \mathscr、\bm、\def），导致好题被误判丢弃。实测结论：
 *   - 能用：aligned / array / pmatrix / vmatrix / cases / matrix / substack /
 *           \mathscr / \bm / \boldsymbol / \def / \boxed / \cancel / \textcolor ...
 *   - 不能用：\ce \pu \SI \qty（mhchem/siunitx 专用）、\label \ref \eqref、
 *           \newcommand \renewcommand
 *   - 只在行内报错、独立公式里正常：align / gather / alignat 环境
 */
const KATEX_UNSUPPORTED = [
  '\\ce{', '\\pu{', '\\SI{', '\\qty{',
  '\\newcommand', '\\renewcommand',
  '\\label{', '\\ref{', '\\eqref{',
]

/** 只在行内公式里会报错的环境（独立公式里合法），单独按 warn 处理。 */
const KATEX_DISPLAY_ONLY = ['\\begin{align}', '\\begin{gather}', '\\begin{alignat}']

const SEVERITY = { ERROR: 'error', WARN: 'warn', INFO: 'info' }

/* ───────────────────────── 工具 ───────────────────────── */

/** 归一化题干用于查重：去空白、去标点、去选项字母、去 LaTeX 定界符。 */
function normalizeStem(text) {
  return String(text ?? '')
    .replace(/\$/g, '')
    .replace(/\s+/g, '')
    .replace(/[，。；：、？！,.;:?!()（）【】\[\]“”"'']/g, '')
    .replace(/[A-D][.、]/g, '')
    .toLowerCase()
}

/** 提取「骨架」用于近似查重：只留中文字符与数字。 */
function skeleton(text) {
  return normalizeStem(text).replace(/[^\u4e00-\u9fa5\d]/g, '')
}

/** 归一化到只留字母数字与汉字，用于「答案是否出现在题干里」的判断。 */
function canonical(text) {
  return String(text ?? '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '')
}

/** 编辑距离（用于近似查重，题量小可承受）。 */
function levenshtein(a, b) {
  if (a === b) return 0
  if (!a.length) return b.length
  if (!b.length) return a.length
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i)
  for (let i = 1; i <= a.length; i += 1) {
    const cur = [i]
    for (let j = 1; j <= b.length; j += 1) {
      cur[j] = Math.min(
        prev[j] + 1,
        cur[j - 1] + 1,
        prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1),
      )
    }
    prev = cur
  }
  return prev[b.length]
}

/** 相似度 0..1。 */
function similarity(a, b) {
  const max = Math.max(a.length, b.length)
  if (!max) return 1
  return 1 - levenshtein(a, b) / max
}

/* ───────────────────────── 选项线索 ───────────────────────── */

/** 正确答案比所有错误项长这么多的倍数和字数，才算「明显最长」。 */
const LENGTH_RATIO = 1.5
const LENGTH_GAP = 10
/** 几个错误项带绝对词才算出问题。 */
const ABSOLUTE_WRONG = 2

const OPTION_LABEL = /^(?:选项\s*)?[(（]?[a-h][)）.、:：]\s*/i
const EDGE_PUNCT = /^[\s.,;:!?。，；：！？、"'“”‘’()（）《》「」『』]+|[\s.,;:!?。，；：！？、"'“”‘’()（）《》「」『』]+$/g

function cleanOption(text) {
  return String(text ?? '').normalize('NFKC').toLowerCase().trim().replace(OPTION_LABEL, '').replace(EDGE_PUNCT, '').replace(/\s+/g, '')
}

/**
 * 选项的「视觉长度」。
 *
 * 关键：不能直接数字符数。LaTeX 源码里 $\frac{x^{2}}{2}+C$ 有 22 个字符，
 * 但印出来只有「x²/2 + C」这么短。按源码长度判断「正确答案最长」会大面积误判，
 * 把好题全判死。这里把公式还原成大致等于印刷后的字符数。
 */
function optionSize(text) {
  let s = String(text ?? '').normalize('NFKC')
  s = s.replace(/\$/g, '')
  // 上下标先降级，避免和 \frac 的嵌套花括号打架
  s = s.replace(/\^\{([^{}]*)\}/g, '$1').replace(/_\{([^{}]*)\}/g, '$1')
  s = s.replace(/\^(\S)/g, '$1').replace(/_(\S)/g, '$1')
  // 分式：分子分母并排印出来，长度大致相加
  for (let i = 0; i < 4; i += 1) {
    s = s.replace(/\\(?:d|t)?frac\s*\{([^{}]*)\}\s*\{([^{}]*)\}/g, (_, a, b) => a + b)
  }
  s = s.replace(/\\sqrt\s*\{([^{}]*)\}/g, '$1')
  // 其余命令按一个可见符号算
  s = s.replace(/\\[a-zA-Z]+/g, 'x')
  s = s.replace(/[{}]/g, '').replace(/\s+/g, '')
  return s.length
}

const CATCHALL = [
  /(?:以上|上述|前述)(?:各项|各选项|选项|所有|全部|说法|答案|几项|两项|三项)?(?:都|皆|均|全|全部|全都)/u,
  /(?:都|均|皆|全)不(?:正确|对|是|成立)|均不(?:正确|对)/u,
  /[a-h]\s*(?:和|与|及|、|,|，)\s*[a-h]\s*(?:都|均|皆|同时)\s*(?:对|正确|成立|是)/iu,
  /\b(?:all|none|neither|both)\s+of\s+(?:the\s+)?(?:above|these|those|them|the\s+options)\b|\b(?:all|none)\s+(?:of\s+)?the\s+above\b/iu,
  /\bnone\s+of\s+these\b|\bboth\s+[a-h]\s+(?:and|&)\s+[a-h]\b/iu,
]

const ABSOLUTE_WORDS = [
  /一定(?!的|程度|范围|条件|数量|比例|时间|规模|量|数)|必定|总是|永远|始终|从不|绝不|无一例外|毫无例外|任何情况下|百分之百/u,
  /绝对(?!值|路径|地址|误差|零度|温度|引用|时间|定位)/u,
  /\b(?:always|never|invariably|absolutely|impossible|without exception|in all cases|under any circumstances|every single)\b|\b100\s?%/iu,
]

const hasAbsolute = text => ABSOLUTE_WORDS.some(p => p.test(String(text ?? '')))

function correctIndexes(q) {
  if (q.type === 'single') {
    const a = String(q.answer ?? '').trim().toUpperCase()
    return /^[A-H]$/.test(a) ? [a.charCodeAt(0) - 65] : []
  }
  if (q.type === 'multiple') {
    const list = Array.isArray(q.answer) ? q.answer : []
    return list.map(x => String(x).trim().toUpperCase()).filter(x => /^[A-H]$/.test(x)).map(x => x.charCodeAt(0) - 65)
  }
  return []
}

/**
 * 检查选项线索：靠线索就能排除错误选项，等于白送分。
 * 规则来源见 quality.js 的 DISTRACTOR_RULE，这里只做机械可判的那几条。
 */
function checkOptionCues(q, def) {
  const issues = []
  const add = (code, severity, message, suggestion) =>
    issues.push({ code, severity, field: 'options', message, suggestion })
  if (!def?.options) return issues
  const options = Array.isArray(q.options) ? q.options.filter(o => String(o ?? '').trim()) : []
  if (options.length < 3) return issues
  const right = correctIndexes(q)
  if (!right.length) return issues

  // 1) 正确答案明显最长
  const lens = options.map(optionSize)
  const wrongLens = lens.filter((_, i) => !right.includes(i))
  if (wrongLens.length) {
    const maxWrong = Math.max(...wrongLens)
    for (const i of right) {
      if (maxWrong > 0 && lens[i] >= maxWrong * LENGTH_RATIO && lens[i] - maxWrong >= LENGTH_GAP) {
        add('OPTION_LONGEST', SEVERITY.ERROR,
          `正确选项比最长的错误选项多 ${lens[i] - maxWrong} 个字，靠长度就能猜出来`,
          '把正确选项压短，或把错误选项写到同等详细')
      }
    }
  }

  // 2) 绝对词只出现在错误选项里
  const wrongAbsolute = wrongLens.length
    ? options.filter((o, i) => !right.includes(i) && hasAbsolute(o)).length
    : 0
  const rightAbsolute = options.filter((o, i) => right.includes(i) && hasAbsolute(o)).length
  if (wrongAbsolute >= ABSOLUTE_WRONG && rightAbsolute === 0) {
    add('OPTION_ABSOLUTE', SEVERITY.ERROR,
      `${wrongAbsolute} 个错误选项带绝对词而正确项没有，靠绝对词就能排除`,
      '去掉错误选项里的「一定/总是/从不/所有」这类词')
  }

  // 3) 兜底选项
  for (const [i, opt] of options.entries()) {
    if (CATCHALL.some(p => p.test(String(opt)))) {
      add('OPTION_CATCHALL', SEVERITY.ERROR,
        `选项「${String(opt).slice(0, 20)}」是「以上都对/都不对」式兜底项`,
        '换成具体内容的选项')
      break
    }
  }

  // 4) 选项重复
  const keys = options.map(cleanOption)
  const dupe = new Set()
  let dupReported = false
  for (let i = 0; i < keys.length; i += 1) {
    for (let j = i + 1; j < keys.length; j += 1) {
      if (keys[i] && keys[i] === keys[j] && !dupe.has(keys[i])) {
        dupe.add(keys[i])
        if (!dupReported) {
          add('OPTION_DUPLICATE', SEVERITY.ERROR, `有重复选项：${String(options[i]).slice(0, 24)}`, '删除或改写重复项')
          dupReported = true
        }
      }
    }
  }

  return issues
}

/* ───────────────────────── 单项检查 ───────────────────────── */

function checkStructure(q, ctx) {
  const issues = []
  const add = (code, severity, field, message, suggestion) =>
    issues.push({ code, severity, field, message, suggestion })
  const def = ctx.def

  if (!q.uid) add('STRUCT_NO_UID', SEVERITY.ERROR, 'uid', '缺少唯一编号 uid', '重新生成该题')
  if (!q.stem || !String(q.stem).trim()) add('STRUCT_NO_STEM', SEVERITY.ERROR, 'stem', '题干为空', '补写题干')
  if (!q.kp) add('STRUCT_NO_KP', SEVERITY.WARN, 'kp', '缺少考点标签', '补上考点，便于按考点组卷')
  if (!q.type) add('STRUCT_NO_TYPE', SEVERITY.ERROR, 'type', '缺少题型', '指定题型')

  const needsOptions = def?.options === true
  const label = def?.label ?? q.type
  const options = Array.isArray(q.options) ? q.options.filter(o => String(o ?? '').trim()) : []

  if (needsOptions) {
    if (options.length < 3) add('STRUCT_FEW_OPTIONS', SEVERITY.ERROR, 'options', `${label}只有 ${options.length} 个选项`, '至少 3 个选项')
    if (def?.format === 'letter' && options.length !== 4) {
      add('STRUCT_OPTION_COUNT', SEVERITY.WARN, 'options', `${label}有 ${options.length} 个选项`, '单选题常规为 4 选 1，确认是否符合预期')
    }
    if (def?.format === 'letters' && options.length < 4) {
      add('STRUCT_OPTION_COUNT', SEVERITY.WARN, 'options', `${label}只有 ${options.length} 个选项`, '多选题常规为 4 个选项')
    }
  } else if (options.length > 0) {
    add('STRUCT_UNEXPECTED_OPTIONS', SEVERITY.WARN, 'options', `${label}不应有选项`, '确认题型是否标错')
  }

  if (!q.analysis || !String(q.analysis).trim()) add('STRUCT_NO_ANALYSIS', SEVERITY.ERROR, 'analysis', '缺少解析', '补写解析')
  if (!q.pitfall || !String(q.pitfall).trim()) add('STRUCT_NO_PITFALL', SEVERITY.INFO, 'pitfall', '缺少易错点', '补上易错点，教师版会展示')

  return issues
}

/**
 * 答案可判性。
 * 判断方式跟着题型定义的 format 走，自定义题型也一样——
 * 这就是「新加一个题型自动有正确的答案校验」的关键。
 */
function checkAnswer(q, ctx) {
  const issues = []
  const add = (code, severity, message, suggestion) =>
    issues.push({ code, severity, field: 'answer', message, suggestion })

  const options = Array.isArray(q.options) ? q.options : []
  const raw = q.answer
  const def = ctx.def
  const format = def?.format ?? 'text'
  const label = def?.label ?? q.type

  if (raw === undefined || raw === null || raw === '') {
    add('ANSWER_EMPTY', SEVERITY.ERROR, '答案为空', '补填答案')
    return issues
  }

  if (format === 'letter' || format === 'letters') {
    const multi = format === 'letters'
    const letters = multi
      ? (Array.isArray(raw) ? raw : []).map(a => String(a).trim().toUpperCase())
      : (() => {
          const a = String(raw).trim().toUpperCase()
          return /^[A-Z]$/.test(a) ? [a] : []
        })()

    if (!multi) {
      if (!letters.length) add('ANSWER_NOT_LETTER', SEVERITY.ERROR, `${label}答案「${raw}」不是单个字母`, '改为 A/B/C/D')
      else if (letters[0].charCodeAt(0) - 65 >= options.length) {
        add('ANSWER_OUT_OF_RANGE', SEVERITY.ERROR,
          `答案 ${letters[0]} 超出选项数量（共 ${options.length} 项）`,
          `改为 A—${String.fromCharCode(64 + options.length)} 之一`)
      }
    } else {
      if (letters.length < 2) add('ANSWER_MULTI_FEW', SEVERITY.ERROR, `${label}答案只有 ${letters.length} 项`, '多选题至少 2 个正确项')
      const dedup = new Set(letters)
      if (dedup.size !== letters.length) add('ANSWER_MULTI_DUP', SEVERITY.ERROR, '多选答案有重复项', '去掉重复字母')
      for (const l of letters) {
        if (!/^[A-Z]$/.test(l)) add('ANSWER_NOT_LETTER', SEVERITY.ERROR, `答案「${l}」不是字母`, '改为 A/B/C/D')
        else if (l.charCodeAt(0) - 65 >= options.length) {
          add('ANSWER_OUT_OF_RANGE', SEVERITY.ERROR, `答案 ${l} 超出选项数量（共 ${options.length} 项）`, '检查选项与答案')
        }
      }
      if (letters.length === options.length && options.length > 0) {
        add('ANSWER_MULTI_ALL', SEVERITY.ERROR, `${label}答案等于全部选项（全选型）`, '重写干扰项')
      }
    }
  } else if (format === 'judge') {
    const a = String(raw).trim()
    if (!JUDGE_YES.has(a) && !JUDGE_NO.has(a)) {
      add('ANSWER_JUDGE_FORMAT', SEVERITY.ERROR, `判断题答案「${a}」不规范`, '统一用 √ / ×')
    }
  } else if (format === 'array') {
    if (!Array.isArray(raw) && !String(raw).trim()) add('ANSWER_EMPTY', SEVERITY.ERROR, '答案为空', '补填答案')
  } else {
    if (!String(raw).trim() && !(Array.isArray(raw) && raw.length)) add('ANSWER_EMPTY', SEVERITY.ERROR, '答案为空', '补填答案')
  }

  return issues
}

function checkFormula(q, ctx) {
  const issues = []
  const add = (code, severity, field, message, suggestion) =>
    issues.push({ code, severity, field, message, suggestion })
  const format = ctx.formulaFormat

  const fields = { stem: q.stem, analysis: q.analysis, answer: typeof q.answer === 'string' ? q.answer : '' }
  for (const opt of q.options ?? []) fields[`options.${(q.options ?? []).indexOf(opt)}`] = opt
  for (const [field, value] of Object.entries(fields)) {
    const text = String(value ?? '')
    if (!text) continue

    // 1) KaTeX 未支持命令
    for (const cmd of KATEX_UNSUPPORTED) {
      if (text.includes(cmd)) {
        add('FORMULA_UNSUPPORTED_CMD', SEVERITY.ERROR, field, `包含 KaTeX 不支持的写法 ${cmd}`, '改用 KaTeX 支持的等价写法')
      }
    }

    // 1b) 只允许出现在独立公式里的环境，写成行内会渲染报错
    for (const cmd of KATEX_DISPLAY_ONLY) {
      const inlineUse = new RegExp(`(?<!\\$\\$)[^$]*${cmd.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`)
      if (text.includes(cmd) && inlineUse.test(text) && !text.includes(`$$${cmd}`)) {
        add('FORMULA_DISPLAY_ONLY', SEVERITY.WARN, field,
          `${cmd.replace(/^\\begin\{|\}$/g, '')} 环境只能用在 $$...$$ 里`, '改成独立公式，或换用 cases/aligned')
      }
    }

    // 2) LaTeX 定界符配对
    const inline = (text.match(/(?<!\$)\$(?!\$)/g) ?? []).length
    if (inline % 2 !== 0) {
      add('FORMULA_UNBALANCED_INLINE', SEVERITY.ERROR, field, `行内公式 $ 数量为奇数（${inline}）`, '补齐 $')
    }
    const display = (text.match(/\$\$/g) ?? []).length
    if (display % 2 !== 0) {
      add('FORMULA_UNBALANCED_DISPLAY', SEVERITY.ERROR, field, `行间公式 $$ 数量为奇数（${display}）`, '补齐 $$')
    }

    // 3) 科目对公式载体的偏好
    if (format === 'latex' && /<su[bp]>/.test(text)) {
      add('FORMULA_WRONG_CARRIER', SEVERITY.WARN, field, '本科目应使用 LaTeX，不应出现 HTML 上下标', '改为 $x^{2}$ 形式')
    }
    if (format === 'html') {
      if (/(?<!\$)\$(?!\$)/.test(text)) {
        add('FORMULA_WRONG_CARRIER', SEVERITY.WARN, field, '本科目使用 HTML 上下标，题面出现了 LaTeX 定界符 $', '确认是否为残留')
      }
      const opens = (text.match(/<(sub|sup)>/g) ?? []).length
      const closes = (text.match(/<\/(sub|sup)>/g) ?? []).length
      if (opens !== closes) {
        add('FORMULA_HTML_UNBALANCED', SEVERITY.ERROR, field, `<sub>/<sup> 标签不闭合（开 ${opens} 闭 ${closes}）`, '补齐标签')
      }
    }

    // 4) 化学式缺少上下标
    if (format === 'html') {
      const chemPattern = /\b(H2O|CO2|NH3|H2SO4|NaOH|NaCl|CaCl2|CH4|O2|N2|H2)\b/
      if (chemPattern.test(text) && !/<su[bp]>/.test(text)) {
        add('FORMULA_CHEM_NO_SUB', SEVERITY.INFO, field, '化学式可能缺少下标（如 H2O）', '改为 H<sub>2</sub>O')
      }
    }
  }
  return issues
}

function checkData(q, ctx) {
  const issues = []
  if (!ctx.profile.dataRequired?.includes(q.type)) return issues
  if (String(q.data ?? '').trim()) return issues
  issues.push({
    code: 'DATA_MISSING', severity: SEVERITY.ERROR, field: 'data',
    message: `${ctx.def?.label ?? q.type}缺少「本题数据」`,
    suggestion: '本题所需常数/摩尔质量/热力学数据必须写在题干后',
  })
  return issues
}

/**
 * 评分点检查。
 * 题型自己声明了 rubric: true 就必须有；科目的 rubricRequired / rubricSoft 只是补充口径。
 */
function checkRubric(q, ctx) {
  const issues = []
  const label = ctx.def?.label ?? q.type
  const softFor = ctx.profile.rubricSoft?.includes(q.type)
  const needs = ctx.def?.rubric === true || ctx.profile.rubricRequired?.includes(q.type)
  if (!needs && !softFor) return issues
  const rubric = Array.isArray(q.rubric) ? q.rubric.filter(r => String(r ?? '').trim()) : []
  const fatal = needs && !softFor

  if (rubric.length === 0) {
    issues.push({
      code: fatal ? 'RUBRIC_MISSING' : 'RUBRIC_MISSING_SOFT',
      severity: fatal ? SEVERITY.ERROR : SEVERITY.WARN, field: 'rubric',
      message: `${label}缺少评分点`,
      suggestion: fatal ? '补 3—5 条评分点，按步骤给分' : '建议补 3—5 条步骤分',
    })
  } else if (rubric.length < 3) {
    issues.push({ code: 'RUBRIC_FEW', severity: SEVERITY.WARN, field: 'rubric', message: `评分点只有 ${rubric.length} 条`, suggestion: '建议 3—5 条' })
  } else if (rubric.length > 6) {
    issues.push({ code: 'RUBRIC_MANY', severity: SEVERITY.INFO, field: 'rubric', message: `评分点有 ${rubric.length} 条`, suggestion: '建议合并到 3—6 条' })
  }
  return issues
}

function checkScope(q, ctx) {
  const issues = []
  const { chapterMin, chapterMax, forbiddenTopics } = ctx.profile
  const text = `${q.stem} ${q.analysis} ${q.pitfall}`
  for (const kw of forbiddenTopics ?? []) {
    if (text.includes(kw)) {
      issues.push({
        code: 'SCOPE_FORBIDDEN', severity: SEVERITY.WARN, field: 'stem',
        message: `出现本科目不考的主题词「${kw}」`,
        suggestion: '确认该词是否只是作为试剂/配体出现；若确属超纲，换题',
      })
      break
    }
  }
  if (q.chapter && chapterMax && (q.chapter < chapterMin || q.chapter > chapterMax)) {
    issues.push({
      code: 'SCOPE_CHAPTER', severity: SEVERITY.ERROR, field: 'chapter',
      message: `章节 ${q.chapter} 超出 ${chapterMin}—${chapterMax} 章范围`,
      suggestion: '检查章节归属',
    })
  }
  return issues
}

function checkGarble(q) {
  const issues = []
  const fields = { stem: q.stem, analysis: q.analysis, answer: typeof q.answer === 'string' ? q.answer : '', pitfall: q.pitfall, data: q.data }
  for (const [field, value] of Object.entries(fields)) {
    const text = String(value ?? '')
    if (!text) continue
    if (text.includes('\uFFFD')) {
      issues.push({ code: 'GARBLE_REPLACEMENT', severity: SEVERITY.ERROR, field, message: '含替换字符 U+FFFD（乱码）', suggestion: '重新生成或手工修正' })
    }
    // 方块、私有区字符也算乱码；用转义写，源码里不留乱码字符本身
    if (/[\u25A1\u25AF\uFFFD]/.test(text)) {
      issues.push({ code: 'GARBLE_BOX', severity: SEVERITY.ERROR, field, message: '含方块/无法显示的字符', suggestion: '检查字体与编码' })
    }
    if (/\*\*|__|#{1,6}\s/.test(text) && !/^\s*#/.test(text)) {
      issues.push({ code: 'GARBLE_MARKDOWN', severity: SEVERITY.WARN, field, message: '残留 Markdown 标记', suggestion: '改为纯文本或对应的公式写法' })
    }
  }
  return issues
}

/* ───────────────────── 答案泄漏 ───────────────────── */

/** 答案里至少这么长的片段出现在题干里，才算泄漏（避免把通用词当泄漏）。 */
const LEAK_MIN_LATIN = 8
const LEAK_MIN_CJK = 4

function answerTexts(q, def) {
  if (def?.options) {
    const options = Array.isArray(q.options) ? q.options : []
    return correctIndexes(q).map(i => String(options[i] ?? ''))
  }
  if (def?.format === 'judge') return []
  if (def?.format === 'array') return Array.isArray(q.answer) ? q.answer.map(x => String(x)) : [String(q.answer ?? '')]
  return [typeof q.answer === 'string' ? q.answer : Array.isArray(q.answer) ? q.answer.join('；') : '']
}

function checkAnswerLeak(q, ctx) {
  const issues = []
  const visible = { stem: String(q.stem ?? ''), pitfall: String(q.pitfall ?? '') }
  const values = answerTexts(q, ctx.def)
    .map(canonical)
    .filter(v => v.length >= LEAK_MIN_LATIN || (/[\u3400-\u9fff]/.test(v) && v.length >= LEAK_MIN_CJK))
  if (!values.length) return issues
  // 题干里本来就出现的名词（比如考点名）不算泄漏
  const distinctive = values.filter(v => !canonical(q.kp).includes(v))
  for (const [field, text] of Object.entries(visible)) {
    if (!text) continue
    const hay = canonical(text)
    if (distinctive.some(v => hay.includes(v))) {
      issues.push({
        code: 'LEAK_ANSWER', severity: field === 'stem' ? SEVERITY.ERROR : SEVERITY.WARN, field,
        message: `${field === 'stem' ? '题干' : '易错点'}里出现了答案原文`,
        suggestion: '把答案从题干移除，只保留解题所需的条件',
      })
    }
  }
  return issues
}

/* ───────────────────── 解析质量 ───────────────────── */

function checkExplanation(q, ctx) {
  const issues = []
  const analysis = canonical(q.analysis)
  if (!analysis) return issues
  const answers = answerTexts(q, ctx.def).map(canonical).filter(Boolean)
  // 解析和答案完全一致（归一化后），等于没写解析
  if (answers.some(a => a === analysis)) {
    issues.push({
      code: 'EXPLAIN_REPEAT_ANSWER', severity: SEVERITY.ERROR, field: 'analysis',
      message: '解析只是把答案重复了一遍',
      suggestion: '补上「决定性条件 → 规则 → 结果」的推理链',
    })
    return issues
  }
  // 解析可比答案还短，基本没有解释
  if (answers.length && ctx.def?.format !== 'judge') {
    const longest = Math.max(...answers.map(a => a.length))
    if (analysis.length <= longest * 1.2) {
      issues.push({
        code: 'EXPLAIN_TOO_SHORT', severity: SEVERITY.WARN, field: 'analysis',
        message: '解析几乎和答案一样短，没有讲清过程',
        suggestion: '补充关键步骤和易错原因',
      })
    }
  }
  return issues
}

/* ───────────────────── 自包含 ───────────────────── */

const SOURCE_VOICE = [
  /(?:根据|按照|依据|参照|据)(?:资料|材料|文中|原文|本文|课件|讲义|教材|课本|笔记|逐字稿|幻灯片|PPT)/,
  /(?:这份|这段|该份|本份|上述|这篇|这本)(?:资料|材料|课件|讲义|笔记|幻灯片|PPT)(?:里|中)?(?:说|写|讲|提到|指出|给出|认为|强调|区分|定义|描述|列出|列举|归为|把|用)/,
  /(?:资料|材料|文中|原文|课件|讲义|笔记)(?:里|中|上)?(?:是怎么|是如何|怎么|如何|都|一共|主要|又)?(?:说|写|讲|提到|提出|指出|给出|认为|强调|区分|定义|描述|列出|列举|归为|把|用什么|用哪|用了)/,
  /\b(?:the|this|these|our)\s+(?:material|text|source|lecture(?:\s+notes?|\s+transcript)?|slides?|notes|reading|document|handout)\s+(?:says?|states?|describes?|uses?|mentions?|defines?|lists?|claims?|calls?)\b/i,
  /\baccording to (?:the|this|these|our) (?:material|text|source|lecture|slides?|notes|reading|document|handout)\b/i,
  /(?:见|看)(?:课件|讲义|教材|课本|上一题|前文|上述)/,
  /(?:上一题|前一题|前面那道|同上一题)/,
]

function checkSelfContained(q) {
  const issues = []
  const stem = String(q.stem ?? '')
  if (!stem) return issues
  for (const pattern of SOURCE_VOICE) {
    if (pattern.test(stem)) {
      issues.push({
        code: 'SELFCONTAIN_SOURCE_VOICE', severity: SEVERITY.ERROR, field: 'stem',
        message: '题干在问「资料/课件怎么说」或依赖其他题目，考生看不到那些材料',
        suggestion: '改成考概念本身或一个具体情景，把必要条件写进题干',
      })
      break
    }
  }
  // 题干靠图、表、附件
  if (/(如图|见图|下图|上图|图所示|表格所示|附表|见附件)/.test(stem) && !/(图[：:]|下图为|如下图所示)/.test(stem)) {
    issues.push({
      code: 'SELFCONTAIN_FIGURE', severity: SEVERITY.WARN, field: 'stem',
      message: '题干引用了没有随题给出的图或表',
      suggestion: '把图中数据写成文字，或去掉该引用',
    })
  }
  return issues
}

/* ───────────────── 跨题检查：查重 ───────────────── */

function checkDuplicates(items, opts = {}) {
  const threshold = opts.threshold ?? 0.92
  const issues = []
  const exact = new Map()
  const norm = new Map()

  for (const q of items) {
    const key = String(q.stem ?? '').trim()
    if (!key) continue
    if (!exact.has(key)) exact.set(key, [])
    exact.get(key).push(q)

    const n = normalizeStem(q.stem)
    if (!norm.has(n)) norm.set(n, [])
    norm.get(n).push(q)
  }

  for (const [, group] of exact) {
    if (group.length > 1) {
      for (const q of group.slice(1)) {
        issues.push({
          uid: q.uid, code: 'DUP_EXACT', severity: SEVERITY.ERROR, field: 'stem',
          message: `与 ${group[0].uid} 题干完全相同`,
          suggestion: '替换其中一道',
        })
      }
    }
  }

  for (const [, group] of norm) {
    if (group.length > 1 && new Set(group.map(q => String(q.stem).trim())).size > 1) {
      for (const q of group.slice(1)) {
        issues.push({
          uid: q.uid, code: 'DUP_NORMALIZED', severity: SEVERITY.WARN, field: 'stem',
          message: `与 ${group[0].uid} 归一化后相同（仅标点/空白差异）`,
          suggestion: '确认是否为同一题',
        })
      }
    }
  }

  if (items.length <= 800) {
    const byType = new Map()
    for (const q of items) {
      const t = String(q.type ?? '')
      if (!byType.has(t)) byType.set(t, [])
      byType.get(t).push(q)
    }
    for (const [, group] of byType) {
      const bones = group.map(q => skeleton(q.stem))
      for (let i = 0; i < group.length; i += 1) {
        if ((bones[i] ?? '').length < 12) continue
        for (let j = i + 1; j < group.length; j += 1) {
          if ((bones[j] ?? '').length < 12) continue
          if (Math.abs(bones[i].length - bones[j].length) > bones[i].length * 0.4) continue
          const sim = similarity(bones[i], bones[j])
          if (sim >= threshold) {
            issues.push({
              uid: group[j].uid, code: 'DUP_SIMILAR', severity: SEVERITY.WARN, field: 'stem',
              message: `与 ${group[i].uid} 高度相似（${(sim * 100).toFixed(0)}%）`,
              suggestion: '同一模板建议只保留一道',
            })
          }
        }
      }
    }
  }

  return issues
}

/* ───────────────── 批次检查：判断题真假平衡 ───────────────── */

function checkJudgeBalance(items, typeMap) {
  const judges = items.filter(q => typeMeta(typeMap, q.type).format === 'judge')
  if (judges.length < 4) return []
  const yes = judges.filter(q => JUDGE_YES.has(String(q.answer ?? '').trim())).length
  if (yes === judges.length || yes === 0) {
    return [{
      uid: judges[judges.length - 1].uid,
      code: 'JUDGE_UNBALANCED', severity: SEVERITY.WARN, field: 'answer',
      message: `本卷 ${judges.length} 道判断题答案全是「${yes ? '对' : '错'}」，学生可以直接蒙`,
      suggestion: '把其中一半改成另一个答案',
    }]
  }
  return []
}

/* ───────────────────────── 主入口 ───────────────────────── */

/**
 * 审核一批题目。
 * @param {Array} items 统一 schema 的题目数组
 * @param {Object} options
 *   subject        科目 id
 *   spec           科目 spec（提供 auditProfile 与 chapters）
 *   formulaFormat  'latex' | 'html'
 *   checks         启用的检查项 {struct, answer, formula, data, rubric, scope, garble,
 *                                leak, option, explain, selfContained, dup, judgeBalance}
 * @returns {{ok, total, bySeverity, issues, perItem, durationMs}}
 */
export function auditBank(items, options = {}) {
  const started = Date.now()
  const subject = options.subject ?? ''
  const spec = options.spec ?? { id: subject, formulaFormat: options.formulaFormat }
  const profile = options.profile ?? auditProfileOf(spec)
  if (options.formulaFormat) profile.formulaFormat = options.formulaFormat
  // 题型定义：调用方可以传上来省一次解析，否则按 spec 自己推
  const typeMap = options.typeMap ?? typeMapOf(spec)
  const enabled = {
    struct: true, answer: true, formula: true, data: true,
    rubric: true, scope: true, garble: true, leak: true, option: true,
    explain: true, selfContained: true, dup: true, judgeBalance: true,
    ...(options.checks ?? {}),
  }
  const issues = []
  const perItem = new Map()

  for (const q of items) {
    // 每道题都带上自己的题型定义，下面所有检查都按它判断
    const ctx = { subject, profile, formulaFormat: profile.formulaFormat, def: typeMeta(typeMap, q.type) }
    const local = []
    if (enabled.struct) local.push(...checkStructure(q, ctx))
    if (enabled.answer) local.push(...checkAnswer(q, ctx))
    if (enabled.formula) local.push(...checkFormula(q, ctx))
    if (enabled.data) local.push(...checkData(q, ctx))
    if (enabled.rubric) local.push(...checkRubric(q, ctx))
    if (enabled.scope) local.push(...checkScope(q, ctx))
    if (enabled.garble) local.push(...checkGarble(q, ctx))
    if (enabled.leak) local.push(...checkAnswerLeak(q, ctx))
    if (enabled.option) local.push(...checkOptionCues(q, ctx.def))
    if (enabled.explain) local.push(...checkExplanation(q, ctx))
    if (enabled.selfContained) local.push(...checkSelfContained(q, ctx))

    for (const issue of local) {
      const row = { uid: q.uid, ...issue }
      issues.push(row)
      if (!perItem.has(q.uid)) perItem.set(q.uid, [])
      perItem.get(q.uid).push(row)
    }
  }

  if (enabled.dup) {
    const dupIssues = checkDuplicates(items, { threshold: options.dupThreshold })
    for (const issue of dupIssues) {
      issues.push(issue)
      if (!perItem.has(issue.uid)) perItem.set(issue.uid, [])
      perItem.get(issue.uid).push(issue)
    }
  }

  if (enabled.judgeBalance) {
    for (const issue of checkJudgeBalance(items, typeMap)) {
      issues.push(issue)
      if (!perItem.has(issue.uid)) perItem.set(issue.uid, [])
      perItem.get(issue.uid).push(issue)
    }
  }

  const bySeverity = { error: 0, warn: 0, info: 0 }
  const byCode = {}
  for (const issue of issues) {
    bySeverity[issue.severity] = (bySeverity[issue.severity] ?? 0) + 1
    byCode[issue.code] = (byCode[issue.code] ?? 0) + 1
  }

  return {
    ok: bySeverity.error === 0,
    subject,
    total: items.length,
    checked: perItem.size,
    clean: items.length - perItem.size,
    bySeverity,
    byCode,
    issues,
    perItem: Object.fromEntries(perItem),
    durationMs: Date.now() - started,
  }
}

/** 一道题的 error 集合（上层用来决定丢不丢）。 */
export function errorUids(audit) {
  return new Set((audit?.issues ?? []).filter(x => x.severity === 'error').map(x => x.uid))
}

/** 把一道题的审核问题转成一句人话，用于重试提示。 */
export function issueHint(audit, uid) {
  const list = (audit?.perItem?.[uid] ?? []).filter(x => x.severity === 'error')
  if (!list.length) return ''
  return list.slice(0, 2).map(x => x.message).join('；')
}

/**
 * 跨卷查重：把新题和历史卷/题库的题干骨架比一遍。
 * 这是旧版最大的漏洞——只在同批 8 题内查重。
 *
 * 注意：中文题干去掉公式和数字后「骨架」可能很短（「求的结果是」只有 5 个字），
 * 所以短题干退回用完整归一化文本比较，不能因为骨架短就跳过。
 */
export function crossDuplicates(items, others, threshold = 0.95) {
  const out = []
  const keyOf = text => {
    const bone = skeleton(text)
    return bone.length >= 8 ? bone : normalizeStem(text)
  }
  const pool = (others ?? [])
    .map(q => ({ uid: q.uid, key: keyOf(q.stem), type: q.type }))
    .filter(x => x.key.length >= 4)
  if (!pool.length) return out
  for (const q of items ?? []) {
    const key = keyOf(q.stem)
    if (key.length < 4) continue
    let best = null
    for (const other of pool) {
      if (other.type && q.type && other.type !== q.type) continue
      const maxLen = Math.max(other.key.length, key.length)
      if (Math.abs(other.key.length - key.length) > maxLen * 0.5) continue
      const sim = similarity(key, other.key)
      if (!best || sim > best.sim) best = { sim, uid: other.uid }
    }
    if (best && best.sim >= threshold) {
      out.push({
        uid: q.uid, code: 'DUP_HISTORY', severity: SEVERITY.WARN, field: 'stem',
        message: `与已有题目 ${best.uid} 高度相似（${(best.sim * 100).toFixed(0)}%）`,
        suggestion: '换一个出题角度',
      })
    }
  }
  return out
}

export {
  normalizeStem, skeleton, similarity, canonical,
  SEVERITY, KATEX_UNSUPPORTED, ELEMENT_CHEM_KEYWORDS,
  checkOptionCues, checkAnswerLeak, checkExplanation, checkSelfContained,
}
