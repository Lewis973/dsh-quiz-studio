/**
 * 渲染层：把题目、试卷、知识点变成 HTML。
 *
 * 三块内容合在一起，因为它们服务同一件事：
 *   1. KaTeX 资源加载（公式引擎的 js/css/字体）
 *   2. 公式渲染（LaTeX 与 HTML 上下标两种写法）
 *   3. 卷面排版（A4 版式、教师版/学生版、分栏、留白）
 */

import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { homedir } from 'node:os'

import { esc } from './util.js'
import { typeMeta, typeMapOf } from './quality.js'

const HERE = dirname(fileURLToPath(import.meta.url))

/* ═════════════════════ KaTeX 资源 ═════════════════════ */

/** 插件根 → assets/katex（随包分发，别人装上即可用） */
const BUNDLED_DIST = resolve(HERE, '..', 'assets', 'katex')

let katexCache = null

/** 查找顺序：插件自带 → 环境变量 → 用户目录。 */
const DIST_CANDIDATES = () => [
  BUNDLED_DIST,
  process.env.DSH_SELF_QUIZ_KATEX?.trim(),
  join(homedir(), '.dsh', 'self-quiz', 'assets', 'katex'),
].filter(Boolean)

function findDist() {
  for (const dir of DIST_CANDIDATES()) {
    try {
      if (dir && existsSync(join(dir, 'katex.min.js'))) return resolve(dir)
    } catch {}
  }
  return null
}

/** auto-render 在 dist 下有两种布局，逐个试。 */
function findAutoRender(dist) {
  for (const p of [
    join(dist, 'contrib', 'auto-render.min.js'),
    join(dist, 'contrib', 'auto-render', 'auto-render.min.js'),
  ]) {
    try { if (existsSync(p)) return p } catch {}
  }
  return null
}

/**
 * 载入 KaTeX 资源。
 * CSS 里的 url(fonts/...) 会换成 data: 内嵌，否则内联进 HTML 后字体路径失效。
 */
export function loadKatex() {
  if (katexCache) return katexCache

  const dist = findDist()
  if (!dist) {
    katexCache = { available: false, dist: null, js: '', css: '', autoRender: '', reason: '未找到 katex.min.js' }
    return katexCache
  }

  const autoPath = findAutoRender(dist)
  const fontsDir = join(dist, 'fonts')
  let js = ''
  let css = ''
  let autoRender = ''
  try { js = readFileSync(join(dist, 'katex.min.js'), 'utf8') } catch {}
  try { css = readFileSync(join(dist, 'katex.min.css'), 'utf8') } catch {}
  try { if (autoPath) autoRender = readFileSync(autoPath, 'utf8') } catch {}

  let inlinedCss = css
  if (css && existsSync(fontsDir)) {
    try {
      for (const file of readdirSync(fontsDir).filter(f => /\.woff2$/.test(f))) {
        const dataUrl = `data:font/woff2;base64,${readFileSync(join(fontsDir, file)).toString('base64')}`
        for (const q of ['', '"', "'"]) {
          inlinedCss = inlinedCss.split(`url(${q}fonts/${file}${q})`).join(`url(${dataUrl})`)
        }
      }
    } catch {}
  }

  katexCache = {
    available: Boolean(js), dist, js, css: inlinedCss, autoRender,
    reason: js ? null : '读取 katex.min.js 失败',
  }
  return katexCache
}

/* ═════════════════════ 公式渲染 ═════════════════════ */

/** 插件内置 KaTeX（发布包自带），与上面的 katex 资源用同一份目录。 */
const BUNDLED_KATEX = resolve(HERE, '..', 'assets', 'katex', 'katex.min.js')

let engineCache = null
let katexError = null

/**
 * 载入 KaTeX（UMD 包，用 Function 包装后在 Node 里跑）。
 * 优先用插件内置的发行版；环境变量可指定别的副本。
 */
function katexEngine(katexPath) {
  if (engineCache) return engineCache
  if (katexError) return null

  const candidates = [
    katexPath,
    process.env.DSH_SELF_QUIZ_KATEX?.trim()
      ? join(process.env.DSH_SELF_QUIZ_KATEX.trim(), 'katex.min.js')
      : '',
    BUNDLED_KATEX,
  ].filter(Boolean)

  for (const path of candidates) {
    try {
      if (!existsSync(path)) continue
      const code = readFileSync(path, 'utf8')
      const module_ = { exports: {} }
      // UMD 分支会走 `exports.katex = …`，传一个 exports 对象即可
      const fn = new Function('module', 'exports', 'self', code)
      fn(module_, module_.exports, {})
      const k = module_.exports?.katex ?? module_.exports
      if (typeof k?.renderToString === 'function') {
        engineCache = k
        return k
      }
    } catch { /* 换下一个候选 */ }
  }
  katexError = '未找到可用的 katex.min.js'
  return null
}

/** HTML 标签白名单：化学上下标与少量排版标签。 */
const SAFE_TAG = /^<\/?(?:sub|sup|br|b|i|strong|em)\s*\/?>$/i

/**
 * 把无法渲染的 LaTeX 转成人类可读的 Unicode 近似。
 * 目的是：宁可显示 a/b、∫、∞，也不要显示 \frac、\int 这种源码。
 */
function readableLatex(input) {
  let t = String(input ?? '')

  const SUP = { 0: '⁰', 1: '¹', 2: '²', 3: '³', 4: '⁴', 5: '⁵', 6: '⁶', 7: '⁷', 8: '⁸', 9: '⁹', '+': '⁺', '-': '⁻', n: 'ⁿ', i: 'ⁱ' }
  const SUB = { 0: '₀', 1: '₁', 2: '₂', 3: '₃', 4: '₄', 5: '₅', 6: '₆', 7: '₇', 8: '₈', 9: '₉', '+': '₊', '-': '₋', '=': '₌', n: 'ₙ', i: 'ᵢ', x: 'ₓ' }

  // 先处理 \frac{a}{b} \sqrt{a} 这类带花括号的命令（支持一层嵌套）
  const brace = (text, start) => {
    if (text[start] !== '{') return null
    let depth = 0
    for (let i = start; i < text.length; i += 1) {
      if (text[i] === '{') depth += 1
      else if (text[i] === '}') {
        depth -= 1
        if (depth === 0) return { body: text.slice(start + 1, i), end: i + 1 }
      }
    }
    return null
  }

  const replaceCommands = text => {
    let out = ''
    let i = 0
    while (i < text.length) {
      if (text[i] !== '\\') { out += text[i]; i += 1; continue }
      const m = /^\\([a-zA-Z]+)\s*/.exec(text.slice(i))
      if (!m) { i += 1; continue }
      const name = m[1]
      let cursor = i + m[0].length
      if (name === 'frac') {
        const a = brace(text, cursor); if (!a) { out += '/'; i = cursor; continue }
        const b = brace(text, a.end); if (!b) { out += '(' + a.body + ')/'; i = a.end; continue }
        out += '(' + replaceCommands(a.body) + ')/(' + replaceCommands(b.body) + ')'
        i = b.end
        continue
      }
      if (name === 'sqrt') {
        const a = brace(text, cursor)
        if (a) { out += '√(' + replaceCommands(a.body) + ')'; i = a.end; continue }
        out += '√'; i = cursor; continue
      }
      if (name === 'text' || name === 'mathrm' || name === 'operatorname' || name === 'mathbf') {
        const a = brace(text, cursor)
        if (a) { out += replaceCommands(a.body); i = a.end; continue }
        i = cursor; continue
      }
      const MAP = {
        int: '∫', iint: '∬', oint: '∮', sum: 'Σ', prod: '∏', lim: 'lim',
        infty: '∞', pi: 'π', alpha: 'α', beta: 'β', gamma: 'γ', delta: 'δ', Delta: 'Δ',
        epsilon: 'ε', theta: 'θ', lambda: 'λ', mu: 'μ', nu: 'ν', xi: 'ξ', rho: 'ρ',
        sigma: 'σ', Sigma: 'Σ', tau: 'τ', phi: 'φ', varphi: 'φ', chi: 'χ', psi: 'ψ', omega: 'ω', Omega: 'Ω',
        cdot: '·', times: '×', div: '÷', pm: '±', mp: '∓', le: '≤', leq: '≤', ge: '≥', geq: '≥',
        ne: '≠', neq: '≠', approx: '≈', equiv: '≡', propto: '∝', Rightarrow: '⇒', Leftrightarrow: '⇔',
        rightarrow: '→', leftarrow: '←', to: '→', mapsto: '↦', in: '∈', notin: '∉', subset: '⊂', cup: '∪', cap: '∩',
        emptyset: '∅', varnothing: '∅', forall: '∀', exists: '∃', partial: '∂', nabla: '∇', angle: '∠',
        perp: '⊥', parallel: '∥', triangle: '△', circ: '°', degree: '°', log: 'log', ln: 'ln', sin: 'sin',
        cos: 'cos', tan: 'tan', exp: 'exp', max: 'max', min: 'min', quad: ' ', qquad: ' ',
        left: '', right: '', big: '', Big: '', bigg: '', Bigg: '', displaystyle: '', textstyle: '',
      }
      if (name in MAP) { out += MAP[name]; i = cursor; continue }
      // 未知命令：丢掉反斜杠与名字，只留后面的内容
      i = cursor
      continue
    }
    return out
  }

  t = replaceCommands(t)
  // ^ {..} → 上标
  t = t.replace(/\^\s*\{([^{}]*)\}/g, (_m, body) => [...body].map(c => SUP[c] ?? ('^' + c)).join(''))
  t = t.replace(/\^\s*([0-9a-zA-Z+\-])/g, (_m, c) => SUB[c] ?? SUP[c] ?? '^' + c)
  // _ {..} → 下标
  t = t.replace(/_\s*\{([^{}]*)\}/g, (_m, body) => [...body].map(c => SUB[c] ?? ('_' + c)).join(''))
  t = t.replace(/_\s*([0-9a-zA-Z+\-])/g, (_m, c) => SUB[c] ?? '_' + c)
  // 清掉剩余花括号与反斜杠
  t = t.replace(/[{}]/g, '').replace(/\\/g, '')
  return t.replace(/\s{2,}/g, ' ').trim()
}

/**
 * 转义纯文本，但保留安全标签与 KaTeX 生成的 span。
 * KaTeX 的输出里含 <span class="katex"> 等，必须放行。
 */
function escapeKeepTags(text) {
  const source = String(text ?? '')
  const kept = []
  // 先把「安全标签」和「KaTeX 整块」替换成占位符
  let work = source.replace(
    /<span class="katex[\s\S]*?<\/span><\/span>/g,
    match => { const t = `\u0000K${kept.length}\u0000`; kept.push(match); return t },
  )
  work = work.replace(/<\/?(?:sub|sup|br|b|i|strong|em)\s*\/?>/gi, match => {
    if (!SAFE_TAG.test(match)) return match
    const t = `\u0000K${kept.length}\u0000`; kept.push(match); return t
  })
  // 其余尖括号全部转义
  work = work
    .replace(/&(?!(?:amp|lt|gt|quot|#\d+);)/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
  return work.replace(/\u0000K(\d+)\u0000/g, (_m, i) => kept[Number(i)] ?? '')
}

/**
 * 渲染一段混合文本：里面的 $...$ 变成 KaTeX，其余原样。
 * @param {string} text
 * @param {Object} opts { display, katexPath }
 * @returns {string} 可直接塞进 dangerouslySetInnerHTML 的 HTML
 */
function tryRenderInline(text, katex) {
  try {
    const cleaned = cleanTex(String(text ?? '').trim())
    if (!cleaned) return null
    const html = katex.renderToString(cleaned, {
      displayMode: false, throwOnError: true, strict: false, trust: false,
    })
    return html.includes('katex-error') ? null : html
  } catch { return null }
}

export function renderMixed(text, opts = {}) {
  const source = String(text ?? '')
  if (!source) return ''
  const katex = katexEngine(opts.katexPath)

  // 没有 KaTeX 时退化为「去掉定界符 + 原样文本」，至少不显示 $ 号
  if (!katex) {
    return escapeKeepTags(source.replace(/\$\$?/g, '').replace(/\\\(|\\\)/g, '').replace(/\\\[|\\\]/g, ''))
  }

  const parts = source.split(/(\$\$[\s\S]*?\$\$|\\\[[\s\S]*?\\\]|\$[^$\n]*?\$|\\\([\s\S]*?\\\))/g)
  const out = []
  for (const part of parts) {
    if (!part) continue
    let tex = null
    let display = false
    if (part.startsWith('$$') && part.endsWith('$$') && part.length >= 4) {
      tex = part.slice(2, -2); display = true
    } else if (part.startsWith('\\[') && part.endsWith('\\]')) {
      tex = part.slice(2, -2); display = true
    } else if (part.startsWith('$') && part.endsWith('$') && part.length >= 2) {
      tex = part.slice(1, -1)
    } else if (part.startsWith('\\(') && part.endsWith('\\)')) {
      tex = part.slice(2, -2)
    }

    if (tex !== null) {
      try {
        out.push(katex.renderToString(tex.trim(), {
          displayMode: display || opts.display === true,
          throwOnError: false,
          strict: false,
          trust: false,
        }))
      } catch {
        out.push(escapeKeepTags(`$${tex}$`))
      }
    } else if (/\\[a-zA-Z]{2,}/.test(part) || /[_^]\{/.test(part)) {
      // 这一段里有没被 $...$ 包住的 LaTeX（OCR 常见），先当作公式试渲染
      const whole = tryRenderInline(part, katex)
      if (whole) out.push(whole)
      else out.push(escapeKeepTags(readableLatex(part)))
    } else {
      out.push(escapeKeepTags(part))
    }
  }
  // 兜底：仍有配不上对的 $（OCR 噪声常见），清掉，不让用户看到源码符号
  return out.join('').replace(/\$/g, '')
}

/**
 * 清洗 MinerU / OCR 常见的 LaTeX 噪声。
 * 这些不是真公式错误，而是解析器把排版还原成了 KaTeX 不认的写法。
 */
function cleanTex(tex) {
  let t = String(tex ?? '').trim()
  if (!t) return t

  t = t
    // 星号版算子
    .replace(/\\operatorname\s*\*/g, '\\operatorname')
    .replace(/\\rm\b/g, '\\mathrm')
    .replace(/\\bf\s*/g, '\\mathbf ')
    // MinerU 常把 \textcircled{1} 当编号
    .replace(/\\textcircled\s*\{\s*([^{}]*?)\s*\}/g, '($1)')
    // \limits 在部分上下文中非法，去掉不影响含义
    .replace(/\s*\\limits\s*/g, ' ')
    // 多余嵌套花括号：{{\ x }} → {x}
    .replace(/\{\s*\{([^{}]*)\}\s*\}/g, '{$1}')
    // \varnothing 之外的空集合写法统一
    .replace(/\\varnothing/g, '\\varnothing')
    // 修掉 OCR 造成的连续空白
    .replace(/\s{2,}/g, ' ')
    // 未转义的中文放进 \text{}
    .replace(/[\u4e00-\u9fa5]+/g, m => `\\text{${m}}`)
    // 常见坏组合
    .replace(/\\left\s*$/g, '')
    .replace(/\\right\s*$/g, '')

  return t.trim()
}

/**
 * 渲染一段 TeX。
 * 先按原样渲染；出现 katex-error 就用清洗后的版本重试；
 * 再失败则退回可读文本（不显示红色报错源码）。
 */
export function renderTex(tex, opts = {}) {
  const katex = katexEngine(opts.katexPath)
  // 剥掉可能残留的外层定界符，否则 KaTeX 会把 $ 当成两个数学模式
  const clean = String(tex ?? '')
    .trim()
    .replace(/^\$\$/, '').replace(/\$\$/, '')
    .replace(/^\\\[/, '').replace(/\\\]$/, '')
    .replace(/^\$/, '').replace(/\$/, '')
    .trim()
  if (!clean) return ''
  if (!katex) return escapeKeepTags(clean)

  const tryRender = input => {
    try {
      const html = katex.renderToString(input, {
        displayMode: opts.display !== false,
        throwOnError: true,
        strict: false,
        trust: false,
      })
      return html.includes('katex-error') ? null : html
    } catch {
      return null
    }
  }

  // 1) 原样
  const direct = tryRender(clean)
  if (direct) return direct

  // 2) 清洗后
  const cleaned = cleanTex(clean)
  const fixed = tryRender(cleaned)
  if (fixed) return fixed

  // 3) 退化为可读文本：去掉 LaTeX 命令但保留可辨认内容
  return `<span class="sq-textext">${escapeKeepTags(readableLatex(clean))}</span>`
}

export { escapeKeepTags }

/* ═════════════════════ 卷面排版 ═════════════════════ */

/* ───────────────────────── 工具 ───────────────────────── */

/**
 * 无机：原文已含 <sub>/<sup>，只转义裸文本、保留标签。
 *
 * 做法：先保护已知的上下标标签为占位符，整体转义，再把占位符换回真标签。
 * 这样 < 和 > 不会被误转义，也不给其它标签留口子（占位符之外的尖括号一律转义）。
 */
function rawHtml(text) {
  const source = String(text ?? '')
  const kept = []
  // 只保留 <sub>…</sub> / <sup>…</sup>，以及 <br> / <b> / <i> / <strong> / <em>
  const withPlaceholders = source.replace(
    /<\/?(?:sub|sup|br|b|i|strong|em)\s*\/?>/gi,
    match => {
      const token = `\u0000TAG${kept.length}\u0000`
      kept.push(match)
      return token
    },
  )
  const escaped = withPlaceholders
    .replace(/&(?!(?:amp|lt|gt|quot|#\d+);)/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
  return escaped.replace(/\u0000TAG(\d+)\u0000/g, (_m, idx) => kept[Number(idx)] ?? '')
}

/** 选择题选项字母。 */
const LETTERS = 'ABCDEFGH'

/** 答题区高度（mm）按题型。 */
const ANSWER_SPACE = {
  single: 8,
  multiple: 8,
  judge: 8,
  essay: 46,
  calc: 52,
  comp: 58,
}

/** 题型中文名。 */
const TYPE_NAME = {
  single: '单选题',
  multiple: '多选题',
  judge: '判断题',
  essay: '论述题',
  calc: '计算题',
  comp: '综合题',
}

/* ───────────────────────── 单题渲染 ───────────────────────── */

/**
 * 渲染一道题。
 * @param {Object} q      统一 schema 的题
 * @param {Object} opts
 *   index       全局题号（从 1 开始）
 *   score       本题分值
 *   version     'teacher' | 'student'
 *   formulaFormat 'latex' | 'html'
 *   showAnswer  是否输出答案区（受版本与「收起答案」共同控制）
 */
function renderQuestion(q, opts) {
  const {
    index, score, version, formulaFormat,
    showAnswer = version === 'teacher',
    // 题型定义由调用方从科目带下来；没带就按内置兜底
    def = null,
  } = opts
  const isHtml = formulaFormat === 'html'
  const fmt = isHtml ? rawHtml : esc
  const parts = []
  const format = def?.format ?? 'text'

  parts.push(`<article class="q" data-uid="${esc(q.uid)}">`)

  // 题号 + 分值 + 元信息（章节—考点—难度）
  const meta = []
  if (q.chapter) meta.push(`第 ${q.chapter} 章`)
  if (q.kp) meta.push(q.kp)
  if (q.difficultyLabel) meta.push(q.difficultyLabel)
  parts.push(`<div class="q-head">`)
  parts.push(`<div class="q-meta">${esc(meta.join(' · '))}</div>`)
  parts.push(`<div class="q-title"><span class="q-no">${index}.</span><span class="q-score">（${score} 分）</span><span class="q-stem">${fmt(q.stem)}</span></div>`)
  parts.push(`</div>`)

  // 条件/数据（无机专有）
  if (q.data && String(q.data).trim()) {
    parts.push(`<div class="q-data"><span class="data-label">本题数据</span>${fmt(q.data)}</div>`)
  }

  // 选项
  if (Array.isArray(q.options) && q.options.length) {
    parts.push(`<div class="q-options">`)
    for (let i = 0; i < q.options.length; i += 1) {
      parts.push(`<div class="q-option"><span class="opt-letter">${LETTERS[i]}.</span><span class="opt-text">${fmt(q.options[i])}</span></div>`)
    }
    parts.push(`</div>`)
  } else if (format === 'judge') {
    parts.push(`<div class="q-options q-judge"><div class="q-option">（　　）</div></div>`)
  }

  // 答题区（学生版与教师版都留，后者靠 CSS 折半）
  // 留白高度来自题型定义，自定义题型自己定
  const h = Number(def?.answerSpace) || ANSWER_SPACE[q.type] || 20
  parts.push(`<div class="q-answer" style="min-height:${h}mm"></div>`)

  // 答案区
  if (showAnswer) {
    parts.push(`<div class="q-solution">`)
    const ansText = Array.isArray(q.answer)
      ? q.answer.join('、')
      : format === 'judge'
        // 判断题卷首要求填 √ / ×，答案区也按这个写，跟答题栏一致
        ? (/^(对|正确|是|√|✓|true|t|yes)$/i.test(String(q.answer ?? '').trim()) ? '√' : '×')
        : String(q.answer ?? '')
    parts.push(`<div class="q-ans"><span class="tag">【答案】</span>${fmt(ansText)}</div>`)

    // 判断题答案是「错」时，把正确说法一并给出，教师版才有复习价值
    if (format === 'judge' && q.whyFalse && String(q.whyFalse).trim()) {
      parts.push(`<div class="q-whyfalse"><span class="tag">【正确说法】</span>${fmt(q.whyFalse)}</div>`)
    }

    if (Array.isArray(q.rubric) && q.rubric.length) {
      parts.push(`<div class="q-rubric"><span class="tag">【评分点】</span><ul>`)
      for (const r of q.rubric) parts.push(`<li>${fmt(r)}</li>`)
      parts.push(`</ul></div>`)
    }

    if (q.analysis) {
      parts.push(`<div class="q-analysis"><span class="tag">【解析】</span>${fmt(q.analysis)}</div>`)
    }
    if (q.pitfall) {
      parts.push(`<div class="q-pitfall"><span class="tag">【易错点】</span>${fmt(q.pitfall)}</div>`)
    }
    parts.push(`</div>`)
  }

  parts.push(`</article>`)
  return parts.join('\n')
}

/* ───────────────────────── 整卷渲染 ───────────────────────── */

/**
 * 渲染完整试卷 HTML。
 * @param {Object} paper   试卷对象
 * @param {Array}  bank    题库（用于按 uid 取题）
 * @param {Object} spec    卷面规格
 * @param {Object} opts
 *   version       'teacher' | 'student'
 *   showAnswers   预览时是否展开答案（教师版默认 true）
 *   subject       科目 id
 *   formulaFormat 'latex' | 'html'
 *   katexJs       可选，KaTeX 的 JS 源码（高数内联）
 *   katexAutoRender 可选，auto-render 源码
 *   katexCss      可选，KaTeX CSS（内联）
 */
/**
 * 选项排版自检（防止回归）：
 *   - .q-option 的 CSS 绝不能是 CSS grid（文本节点与 <sup>/<sub> 会各成一个 grid item，被拆成多行）
 *   - 每个带字母的 .q-option 必须用 .opt-text 包住整段选项文本，保证上下标与文本同行
 */
export function checkOptionLayout(html) {
  const problems = []
  const s = String(html ?? '')
  if (/\.q-option\s*\{[^}]*display\s*:\s*grid/i.test(s)) problems.push('q-option CSS 又用回了 display:grid')
  const re = /<div class="q-option">([\s\S]*?)<\/div>/g
  let m
  let n = 0
  while ((m = re.exec(s))) {
    const body = m[1]
    if (!body.includes('class="opt-letter"')) continue
    n += 1
    if (!body.includes('class="opt-text"')) problems.push('第 ' + n + ' 个选项缺少 opt-text 包裹：' + body.slice(0, 80))
  }
  return { ok: problems.length === 0, problems, optionsChecked: n }
}
/** KaTeX 自动渲染脚本：知识点卡片与试卷共用。 */
export function katexAutoRenderScript(delimiters) {
  return `<script>
(function () {
  function renderAll() {
    if (typeof renderMathInElement !== 'function') return false;
    renderMathInElement(document.body, {
      delimiters: [
${delimiters}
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
</script>`
}

export function renderPaper(paper, bank, spec, opts = {}) {
  const version = opts.version ?? paper.version ?? 'teacher'
  const subject = opts.subject ?? paper.subject
  const formulaFormat = opts.formulaFormat ?? (subject === 'gaoshu' ? 'latex' : 'html')
  const showAnswers = opts.showAnswers ?? (version === 'teacher')
  const byUid = new Map(bank.map(q => [q.uid, q]))
  const isHtml = formulaFormat === 'html'
  const fmt = isHtml ? rawHtml : esc

  // 题型定义：自定义题型的卷面大标题、答题留白都从这里来
  const typeMap = opts.typeMap ?? typeMapOf(spec ?? { id: subject })

  let globalIndex = 0
  const sectionsHtml = []

  for (const section of paper.sections) {
    if (!section.items.length) continue
    sectionsHtml.push(`<section class="exam-section">`)
    sectionsHtml.push(`<h2 class="sec-title">${fmt(section.label)}</h2>`)
    if (section.instruction) {
      sectionsHtml.push(`<div class="sec-instruction">${fmt(section.instruction)}</div>`)
    }
    for (const [itemIndex, uid] of section.items.entries()) {
      const q = byUid.get(uid)
      if (!q) {
        // 题被删了也要明确暴露，不能静默吞掉
        globalIndex += 1
        sectionsHtml.push(`<article class="q q-missing"><div class="q-title"><span class="q-no">${globalIndex}.</span>题目 ${esc(uid)} 不在题库中</div></article>`)
        continue
      }
      globalIndex += 1
      sectionsHtml.push(renderQuestion(q, {
        index: globalIndex,
        score: section.scoreEach?.[itemIndex] ?? section.scorePer,
        version,
        formulaFormat,
        showAnswer: showAnswers,
        def: typeMeta(typeMap, q.type ?? section.type),
      }))
    }
    sectionsHtml.push(`</section>`)
  }

  const css = paperCss()
  const cover = renderCover(paper, spec, version, fmt, opts.customNote ?? paper.customNote ?? '')

  const scripts = []
  // 交互脚本：预览时点某道题，向父窗口报告 uid，由面板弹出「换题 / 改题」。
  // 只在预览里启用；导出 PDF 时不加，避免打印产物里带脚本。
  if (opts.interactive) {
    scripts.push(`<script>
(function () {
  document.addEventListener('click', function (event) {
    var article = event.target && event.target.closest ? event.target.closest('.q[data-uid]') : null;
    if (!article) return;
    try {
      parent.postMessage({ source: 'dsh-quiz-studio', type: 'select-question', uid: article.getAttribute('data-uid') }, '*');
    } catch (e) { /* 父窗口不可达时静默 */ }
  });
  document.addEventListener('mouseover', function (event) {
    var article = event.target && event.target.closest ? event.target.closest('.q[data-uid]') : null;
    if (!article) return;
    article.classList.add('q-hover');
  });
  document.addEventListener('mouseout', function (event) {
    var article = event.target && event.target.closest ? event.target.closest('.q[data-uid]') : null;
    if (!article) return;
    article.classList.remove('q-hover');
  });
})();
</script>`)
  }

  if (formulaFormat === 'latex' && opts.katexJs) {
    scripts.push(`<script>${opts.katexJs}</script>`)
    if (opts.katexAutoRender) scripts.push(`<script>${opts.katexAutoRender}</script>`)
    // 直接执行，不要等 DOMContentLoaded —— Chrome --print-to-pdf 在这种模式下
    // 可能已经触发过该事件，监听器永远不会跑，公式会保持 $...$ 源码原样输出。
    scripts.push(katexAutoRenderScript("        { left: '$$', right: '$$', display: true },\n        { left: '\\\\[', right: '\\\\]', display: true },\n        { left: '$', right: '$', display: false },\n        // 模型经常混用 \\(...\\)，不认的话会原样输出反斜杠括号\n        { left: '\\\\(', right: '\\\\)', display: false }"))
  }

  const finalHtml = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<title>${esc(paper.title)}</title>
<style>${css}${formulaFormat === 'latex' && opts.katexCss ? `\n${opts.katexCss}` : ''}</style>
</head>
<body${opts.interactive ? ' data-interactive="true"' : ''}>
${cover}
${sectionsHtml.join('\n')}
<div class="footer-note">— 全卷完 —</div>
${scripts.join('\n')}
</body>
</html>`
  const layoutCheck = checkOptionLayout(finalHtml)
  if (!layoutCheck.ok) throw new Error('选项排版自检失败：' + layoutCheck.problems.join('；'))
  return finalHtml
}

function renderCover(paper, spec, version, fmt, customNote = '') {
  const versionLabel = version === 'teacher' ? '教师版（含答案解析）' : '学生版（不含答案）'
  return `<div class="cover">
  <div class="cover-kicker">${fmt(spec?.coverKicker ?? '')}</div>
  <h1 class="cover-title">${fmt(paper.title)}</h1>
  <div class="cover-meta">
    <div>满分：${paper.totalScore} 分　　考试时间：${paper.duration} 分钟　　共 ${paper.totalCount} 题</div>
    <div>${versionLabel}</div>
  </div>
  <div class="cover-note">
    <div class="note-title">注意事项</div>
    ${String(paper.note ?? '').split(/(?<=。)/).filter(Boolean).map(line => `<div>${fmt(line.trim())}</div>`).join('')}
  </div>
  ${customNote ? `<div class="cover-custom"><div class="note-title">补充说明</div><div>${fmt(customNote)}</div></div>` : ''}
  <div class="cover-idline">
    <span>姓名 <span class="u"></span></span>
    <span>学号 <span class="u"></span></span>
    <span>班级 <span class="u"></span></span>
    <span>得分 <span class="u"></span></span>
  </div>
</div>`
}

/* ───────────────────────── 样式 ───────────────────────── */

function paperCss() {
  return `
@page { size: A4; margin: 16mm 15mm 14mm 15mm; }
* { box-sizing: border-box; }
html, body { margin: 0; padding: 0; }
body {
  font-family: "SimSun", "Songti SC", "Microsoft YaHei", "Noto Serif CJK SC", serif;
  font-size: 10.4pt;
  line-height: 1.7;
  color: #111;
  -webkit-print-color-adjust: exact;
  print-color-adjust: exact;
}

/* 封面 */
.cover { min-height: 250mm; display: flex; flex-direction: column; align-items: center; justify-content: center; text-align: center; page-break-after: always; break-after: page; }
.cover-kicker { font-family: "Microsoft YaHei", sans-serif; font-size: 10pt; color: #666; letter-spacing: 2px; margin-bottom: 10mm; }
.cover-title { font-family: "Microsoft YaHei", sans-serif; font-size: 22pt; font-weight: 700; margin: 0 0 8mm; }
.cover-meta { font-size: 11pt; color: #333; line-height: 1.9; margin-bottom: 12mm; }
.cover-note { width: 80%; border: 1px solid #999; padding: 5mm 7mm; text-align: left; font-size: 9.6pt; line-height: 1.85; }
.cover-note .note-title { font-family: "Microsoft YaHei", sans-serif; font-weight: 700; margin-bottom: 2mm; }
.cover-idline { margin-top: 14mm; display: flex; gap: 10mm; font-size: 10pt; }
.cover-idline .u { display: inline-block; width: 32mm; border-bottom: 1px solid #333; }

/* 大题 */
.exam-section { margin-top: 2mm; }
.sec-title { font-family: "Microsoft YaHei", sans-serif; font-size: 13.5pt; font-weight: 700; margin: 7mm 0 2mm; padding-bottom: 1.4mm; border-bottom: 1.4px solid #333; }
.sec-instruction { font-size: 9.4pt; color: #555; margin-bottom: 3mm; }

/* 单题 */
.q { margin: 0 0 7mm; }
.q-head { page-break-inside: avoid; break-inside: avoid; }
.q-meta { font-family: "Microsoft YaHei", sans-serif; font-size: 7.8pt; color: #888; margin-bottom: 1mm; }
.q-title { font-size: 10.6pt; text-align: justify; }
.q-no { font-weight: 700; margin-right: 2px; }
.q-score { color: #666; font-size: 9.4pt; margin-right: 4px; }
.q-stem { }
.q-data { margin: 2mm 0 1.6mm; padding: 2.2mm 3mm; border-left: 2.5px solid #777; background: #f4f4f4; font-size: 9.4pt; line-height: 1.65; }
.q-data .data-label { font-family: "Microsoft YaHei", sans-serif; font-weight: 700; margin-right: 2mm; }

.q-options { margin: 2mm 0 0; }
/* 选项用「悬挂缩进 + 行内流式」布局（不能用 grid！）：
 * 选项内容是「文本 + <sup>/<sub>」混排；grid 会把每个文本节点与
 * sup/sub 元素各自当独立的 grid item，导致 1.8×10 / −8 / mol/L
 * 被拆成多行。这里改用 padding-left + 负 text-indent 悬挂缩进，
 * 字母与文本处在同一个行内格式化上下文中，<sup>/<sub> 与文本同行。 */
.q-option {
  margin: 1.2mm 0;
  padding-left: 1.9em;
  text-indent: -1.9em;
  line-height: 1.85;
  text-align: justify;
  overflow-wrap: anywhere;
  word-break: normal;
}
.q-option .opt-letter { display: inline; font-weight: 700; white-space: nowrap; margin-right: 0.25em; }
.q-option .opt-text { display: inline; }
.q-option sup, .q-option sub { line-height: 0; font-size: 75%; }
.q-option .katex { line-height: 1.1; }
.q-option .katex-display { margin: 0.4mm 0; }
.q-judge .q-option { display: block; font-size: 11pt; text-indent: 0; padding-left: 0; }
.opt-letter { font-weight: 700; margin-right: 2px; }

.q-answer { border-bottom: 1px dashed #c8c8c8; margin: 3mm 0 0; }

/* 答案区 */
.q-solution { margin-top: 3mm; padding: 2.6mm 3.2mm 2.8mm; border-top: 2px solid #444; background: #f7f7f7; font-size: 9.5pt; line-height: 1.65; page-break-inside: auto; }
.q-ans, .q-rubric, .q-analysis, .q-pitfall, .q-whyfalse { margin: 0 0 1.4mm; text-align: justify; }
.q-solution .tag { font-family: "Microsoft YaHei", sans-serif; font-weight: 700; }
.q-rubric ul { margin: 0.6mm 0 0 5mm; padding: 0; }
.q-rubric li { margin: 0.4mm 0; }
.q-pitfall { color: #333; }

.q-missing { color: #b00; font-weight: 600; }

.footer-note { margin-top: 8mm; font-size: 8pt; color: #888; text-align: center; }

/* 打印 */
@media print {
  .q { break-inside: auto; }
  .q-head { break-inside: avoid; break-after: avoid; }
  .q-solution { break-inside: auto; }
  .exam-section + .exam-section .sec-title { break-before: auto; }
  .cover { break-after: page; }
}

/* 预览交互（仅在 interactive 模式生效：.q 悬停高亮，提示可点） */
body[data-interactive="true"] .q { cursor: pointer; border-radius: 3px; transition: background-color .12s ease; }
body[data-interactive="true"] .q:hover,
body[data-interactive="true"] .q.q-hover { background: rgba(79, 107, 219, .06); outline: 1px dashed rgba(79, 107, 219, .45); outline-offset: 3px; }
body[data-interactive="true"] .q:hover::after,
body[data-interactive="true"] .q.q-hover::after {
  content: '点击换题或改题';
  display: block;
  margin-top: 2mm;
  font-family: "Microsoft YaHei", sans-serif;
  font-size: 8pt;
  color: rgba(79, 107, 219, .9);
  text-align: right;
}
@media print {
  body[data-interactive="true"] .q::after { content: none !important; }
  body[data-interactive="true"] .q { cursor: auto; }
}

/* 屏幕预览（模拟纸张） */
@media screen {
  body { background: #eef0f3; padding: 0; }
  .cover, .exam-section, .footer-note { background: #fff; }
  body > .cover { box-shadow: 0 2px 12px rgba(0,0,0,.08); margin: 0 auto; }
  body { max-width: 210mm; margin: 0 auto; }
  body > .exam-section { padding: 0 15mm; }
  .footer-note { padding-bottom: 6mm; }
}
`
}

export { ANSWER_SPACE, TYPE_NAME, LETTERS }
