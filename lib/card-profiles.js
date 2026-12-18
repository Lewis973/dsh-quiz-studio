/**
 * 学科考察体例：按学科自身「怎么考」决定知识点卡片的字段与措辞。
 *
 * 背景：知识点卡片原先是按理科（尤其高数/化学）设计的五段式
 * 「是什么 / 公式 / 符号单位 / 怎么用 / 易错」。但很多学科根本没有公式
 * （解剖学、法学、文学、思政、语言类），强行套用会印出
 * 「公式：无公式，记住判断依据」这种空话，且「怎么用」被写成
 * 「代入并检查单位与数量级」——对该学科毫无意义。
 *
 * 这里把「学科考察方式」抽象成可配置的 profile：
 *   - kind        学科大类
 *   - dims        该学科真正考察的维度（用于组织要点）
 *   - needsFormula  是否保留公式段
 *   - needsSymbols  是否保留符号单位段
 *   - stepVerbs   该学科「要点」的动词（替代「代入、计算」）
 *   - examTypes   该学科常见题型
 *
 * 识别顺序：科目 spec 显式声明 → 科目名关键词 → 公式密度推断 → 默认理科。
 */

/** 内置体例。key 即 profile id。 */
export const CARD_PROFILES = {
  stem: {
    id: 'stem',
    label: '理科 / 工科',
    needsFormula: true,
    needsSymbols: true,
    examTypes: ['选择', '填空', '计算', '证明'],
    dims: ['定义与适用条件', '公式与推导', '符号与单位', '解题步骤', '易错点'],
    stepVerbs: ['写出适用公式', '代入已知量', '检查单位与数量级'],
  },
  medical: {
    id: 'medical',
    label: '医学 / 形态学',
    needsFormula: false,
    needsSymbols: false,
    needsClinical: true,
    examTypes: ['名词解释', '问答 / 简答', '填空', '选择', '病例分析'],
    dims: ['位置与毗邻', '形态与构成', '走行与分部', '分界与标志', '临床意义'],
    stepVerbs: ['说清位置与毗邻', '按构成分条列举', '指出临床意义或标志作用'],
  },
  law: {
    id: 'law',
    label: '法学 / 人文社科',
    needsFormula: false,
    needsSymbols: false,
    needsClinical: true,
    examTypes: ['名词解释', '简答', '论述', '案例分析'],
    dims: ['概念与要件', '构成条件', '适用情形', '例外与限制', '案例对应'],
    stepVerbs: ['给出概念与构成要件', '区分适用与例外', '结合案例说明'],
  },
  language: {
    id: 'language',
    label: '语言 / 文学',
    needsFormula: false,
    needsSymbols: false,
    examTypes: ['名词解释', '简答', '赏析', '翻译'],
    dims: ['定义与来源', '用法与搭配', '典型例句', '辨析与易混', '文化背景'],
    stepVerbs: ['给出定义与来源', '举典型例句', '辨析近义或易混'],
  },
  general: {
    id: 'general',
    label: '通用',
    needsFormula: false,
    needsSymbols: false,
    examTypes: ['名词解释', '简答', '选择'],
    dims: ['核心概念', '要点分条', '易混辨析'],
    stepVerbs: ['给出核心概念', '按要点分条列举', '指出易混之处'],
  },
}

/** 关键词 → profile id。用于从科目名/标题推断。 */
/**
 * 关键词 → profile id。
 * 顺序即优先级：先判理科（数学、化学、物理等），再判医学形态学。
 * 原因：「无机化学」「生物化学」这类名字同时含化学与生物字样，
 * 但它们考的是公式与计算，必须落在 stem，不能被 medical 抢走。
 */
const NAME_HINTS = [
  { re: /数学|高数|线代|线性代数|概率|统计|计量|物理|力学|工程|电路|信号|编程|算法|数据结构|化学|化工|材料|热力学|电磁|光学|经济|金融|会计|财务|运筹/, id: 'stem' },
  { re: /解剖|生理|病理|药理|内科|外科|妇产|儿科|护理|医学|中医|临床|组织|胚胎|免疫|微生物|寄生虫|诊断|影像|口腔|药学|生药/, id: 'medical' },
  { re: /宪法|民法|刑法|行政法|诉讼|商法|知识产权|法理|法制|法律/, id: 'law' },
  { re: /语文|英语|日语|文学|写作|翻译|语言|汉语|古文|修辞|词汇|语法/, id: 'language' },
]

/** 公式密度：含 LaTeX 或大量运算符的正文占比高，才算理科。 */
function formulaDensity(text) {
  const s = String(text ?? '')
  if (!s) return 0
  const total = s.length || 1
  const hits = (s.match(/\$[^$]+\$|\\[a-zA-Z]+|[=＋+\-*/^∑∫√]/g) ?? []).length
  return hits / (total / 100)
}

/**
 * 解析一个科目应使用的体例。
 * @param {Object} subject 科目包（可含 spec）
 * @param {Object} opts    { text } 用于密度推断的样本文本
 * @returns {Object} profile
 */
export function resolveCardProfile(subject, opts = {}) {
  // subject 可能是 {spec:{...}}，也可能本身就是扁平科目对象（status() 返回的那种），
  // 所以把两者合并后再取字段，避免漏掉 subjectName / subject / name。
  const raw = subject?.spec ?? {}
  const flat = subject ?? {}
  const spec = { ...flat, ...raw }
  // 1) 显式声明
  const declared = String(spec.cardProfile ?? spec.profile ?? '').trim()
  if (declared && CARD_PROFILES[declared]) return CARD_PROFILES[declared]
  // 2) 名称推断：优先科目显示名（「高等数学」），再退到 id（「gaoshu」）
  // 注意科目 id 常是拼音缩写（gaoshu/wuji/jiepou），直接匹配中文关键词会失效，
  // 所以把显示名与 id 拼在一起判断，并给 id 常见拼音留一组别名。
  const displayName = String(spec.subjectName ?? spec.title ?? spec.name ?? '')
  const subjectId = String(spec.subject ?? '')
  const PINYIN_HINTS = [
    { re: /gaoshu|xianxing|gailv|shuxue/, id: 'stem' },
    { re: /wuji|youji|huaxue|wulihua/, id: 'stem' },
    { re: /wuli|gongcheng/, id: 'stem' },
    { re: /jiepou|shengli|bingli|yaoli|neike|waike|yixue|huli/, id: 'medical' },
    { re: /anquan|jiaoyu|sizheng/, id: 'general' },
  ]
  for (const hint of NAME_HINTS) {
    if (hint.re.test(displayName)) return CARD_PROFILES[hint.id]
  }
  if (subjectId) {
    for (const hint of PINYIN_HINTS) {
      if (hint.re.test(subjectId)) return CARD_PROFILES[hint.id]
    }
  }
  // 3) 公式密度推断
  const density = formulaDensity(opts.text)
  if (density >= 1.2) return CARD_PROFILES.stem
  if (density === 0) return CARD_PROFILES.general
  return CARD_PROFILES.stem
}

/**
 * 判断一张卡片是否需要公式段。
 * 只有 profile 需要公式，且卡片确实抽到了公式，才输出公式段。
 */
export function needsFormulaSection(profile, card) {
  if (!profile?.needsFormula) return false
  return Array.isArray(card?.formula) && card.formula.length > 0
}

/** 判断一张卡片是否需要符号单位段。 */
export function needsSymbolsSection(profile, card) {
  if (!profile?.needsSymbols) return false
  return Boolean(String(card?.symbols ?? '').trim())
}


/* ───────────────────── 借鉴 Anki 的字段与模板机制 ───────────────────── */

/**
 * Anki 的做法（docs.ankiweb.net/templates/fields）：
 *   1. 每个 note type 先声明一组字段（Fields）；
 *   2. 模板里用 {{Field}} 取字段，用 {{#Field}}…{{/Field}} 表示
 *      「该字段非空才渲染这一段」——即条件替换（Conditional Replacement）。
 *
 * 我们照此实现：profile 里声明 fields（字段清单）与 template（段落顺序），
 * 渲染时逐段判断该字段是否有值，为空就整段跳过。
 * 这样解剖学这类没有公式的学科，公式段根本不会被输出，
 * 而不是输出一行「无公式，记住判断依据」占位。
 */
export const CARD_FIELDS = {
  what: { key: 'what', label: '核心内容', labelStem: '是什么' },
  formula: { key: 'formula', label: '公式', requires: 'needsFormula' },
  symbols: { key: 'symbols', label: '符号/单位', requires: 'needsSymbols' },
  howto: { key: 'howto', label: '要点', labelStem: '怎么用' },
  pitfall: { key: 'pitfall', label: '易错辨析', labelStem: '易错' },
  clinical: { key: 'clinical', label: '临床联系', requires: 'needsClinical' },
}

/** 卡片模板：段落顺序 + 每个段落对应的字段。等价于 Anki 的 front/back 模板。 */
export const CARD_TEMPLATES = {
  stem: ['what', 'formula', 'symbols', 'howto', 'pitfall'],
  medical: ['what', 'howto', 'pitfall', 'clinical'],
  law: ['what', 'howto', 'pitfall', 'clinical'],
  language: ['what', 'howto', 'pitfall'],
  general: ['what', 'howto', 'pitfall'],
}

/**
 * 条件替换：判断某字段在本卡片中是否应渲染。
 * 对应 Anki 的 {{#Field}} 语义 —— 字段为空则不渲染。
 */
export function fieldVisible(profile, card, fieldKey) {
  const def = CARD_FIELDS[fieldKey]
  if (!def) return false
  // 体例层面是否需要这个字段
  if (def.requires && !profile?.[def.requires]) {
    // 公式/符号：体例不需要就整段不出现
    if (fieldKey === 'formula' || fieldKey === 'symbols') return false
  }
  const v = card?.[fieldKey]
  if (Array.isArray(v)) return v.length > 0
  return Boolean(String(v ?? '').trim())
}

/** 取该学科实际要渲染的段落序列（等价于 Anki 的模板）。 */
export function templateFor(profile) {
  const id = profile?.id ?? 'general'
  const seq = CARD_TEMPLATES[id] ?? CARD_TEMPLATES.general
  return seq.filter(key => {
    const def = CARD_FIELDS[key]
    if (!def?.requires) return true
    return Boolean(profile?.[def.requires])
  })
}

/** 取某段落的标题（理科沿用「是什么/公式」，其他学科用「核心内容/要点」）。 */
export function labelFor(profile, fieldKey) {
  const def = CARD_FIELDS[fieldKey]
  if (!def) return ''
  return profile?.needsFormula ? (def.labelStem ?? def.label) : def.label
}

/** 按体例给卡片打题型标签（名词解释 / 问答 / 计算 …）。 */
export function examKindOf(profile, card) {
  const name = String(card?.name ?? '')
  const types = profile?.examTypes ?? []
  if (/[？?]/.test(name)) {
    return types.find(t => /问答|简答|论述/.test(t)) ?? '问答 / 简答'
  }
  if (name.length <= 12) {
    return types.find(t => /名词解释/.test(t)) ?? '名词解释'
  }
  return types.find(t => /问答|简答|论述/.test(t)) ?? '问答 / 简答'
}

/** 该学科「要点」缺失时的兜底措辞（不再用「代入并检查单位」）。 */
export function fallbackSteps(profile) {
  return profile?.stepVerbs?.length ? [...profile.stepVerbs] : ['给出核心概念', '按要点分条列举', '指出易混之处']
}
