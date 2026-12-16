/**
 * 输出：把 HTML 变成 PDF，或让 XeLaTeX 编译成 PDF。
 *
 * 两条路：
 *   1. Chrome 无头打印（通用，HTML 上下标卷走这条）
 *   2. XeLaTeX 编译（LaTeX 公式卷走这条，排版最好；不可用时自动降级 Chrome）
 *
 * 合在一个文件里，因为它们是同一个问题的两种解法，外部只关心「给一份 HTML 或 tex，拿回一个 PDF」。
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, writeFileSync, readFileSync, statSync, unlinkSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { homedir } from 'node:os'

/* ═════════════════════ XeLaTeX ═════════════════════ */

/* ───────────────────── 查找 xelatex ───────────────────── */

/**
 * 查找 xelatex。
 * 优先级：显式配置 > 插件托管 TinyTeX > 常见系统安装 > PATH。
 */
function findXeLaTeX(configured = '') {
  const explicit = String(configured ?? '').trim()
  if (explicit && existsSync(explicit)) return explicit

  const home = homedir()
  const localAppData = process.env.LOCALAPPDATA ?? join(home, 'AppData', 'Local')
  const appData = process.env.APPDATA ?? join(home, 'AppData', 'Roaming')
  const candidates = []

  if (process.platform === 'win32') {
    // 插件托管（新名字目录；旧名字目录也认，兼容改名前的本机安装）
    candidates.push(join(localAppData, 'dsh-quiz-studio', 'TinyTeX', 'bin', 'windows', 'xelatex.exe'))
    candidates.push(join(localAppData, 'dsh-self-quiz', 'TinyTeX', 'bin', 'windows', 'xelatex.exe'))
    // 标准 TinyTeX 安装
    candidates.push(join(appData, 'TinyTeX', 'bin', 'windows', 'xelatex.exe'))
    candidates.push(join(appData, 'TinyTeX', 'bin', 'win32', 'xelatex.exe'))
    // TeX Live
    for (const drive of ['C:', 'D:', 'E:', 'F:']) {
      const root = join(drive, 'texlive')
      try {
        const years = ['2026', '2025', '2024']
        for (const y of years) {
          candidates.push(join(root, y, 'bin', 'windows', 'xelatex.exe'))
        }
      } catch {}
    }
    // MiKTeX
    candidates.push(join(localAppData, 'Programs', 'MiKTeX', 'miktex', 'bin', 'x64', 'xelatex.exe'))
    candidates.push(join('C:', 'Program Files', 'MiKTeX', 'miktex', 'bin', 'x64', 'xelatex.exe'))
  } else if (process.platform === 'darwin') {
    candidates.push(join(home, 'Library', 'TinyTeX', 'bin', 'universal-darwin', 'xelatex'))
    candidates.push('/Library/TeX/texbin/xelatex')
    candidates.push('/usr/local/bin/xelatex')
    candidates.push('/opt/homebrew/bin/xelatex')
  } else {
    candidates.push(join(home, '.TinyTeX', 'bin', 'x86_64-linux', 'xelatex'))
    candidates.push(join(home, '.TinyTeX', 'bin', 'aarch64-linux', 'xelatex'))
    candidates.push('/usr/bin/xelatex')
    candidates.push('/usr/local/bin/xelatex')
  }

  for (const c of candidates) {
    if (c && existsSync(c)) return c
  }

  // 最后看 PATH
  const pathDirs = (process.env.PATH ?? '').split(process.platform === 'win32' ? ';' : ':')
  const exeName = process.platform === 'win32' ? 'xelatex.exe' : 'xelatex'
  for (const dir of pathDirs) {
    if (!dir) continue
    const full = join(dir, exeName)
    if (existsSync(full)) return full
  }
  return null
}

/** 返回环境状态，供 UI 展示。 */
export function latexStatus(configured = '') {
  const bin = findXeLaTeX(configured)
  return {
    available: Boolean(bin),
    executable: bin,
    source: bin ? (bin.includes('dsh-quiz-studio') || bin.includes('dsh-self-quiz') ? 'bundled' : 'system') : null,
  }
}

/* ───────────────────── LaTeX 转义 ───────────────────── */

/** 把纯文本转义成 LaTeX（不处理数学）。 */
function texEscape(text) {
  return String(text ?? '')
    .replace(/\\/g, '\\textbackslash{}')
    .replace(/([&%$#_{}])/g, '\\$1')
    .replace(/~/g, '\\textasciitilde{}')
    .replace(/\^/g, '\\textasciicircum{}')
}

/**
 * 把题库里的混合文本转成 LaTeX：
 *   - 已有 $...$ / $$...$$ 原样保留（题库里写的就是 LaTeX）
 *   - 其余文本转义
 *   - HTML 上下标 <sub>x</sub> → $_{x}$，<sup>x</sup> → $^{x}$（无机卷若误用 LaTeX 引擎时兜底）
 */
function mixedToTex(text) {
  const src = String(text ?? '')
  if (!src) return ''

  // 先把 HTML 上下标转成数学
  const withHtmlSub = src
    .replace(/<sub>(.*?)<\/sub>/gi, (_m, inner) => `$_{\\mathrm{${inner.replace(/\$/g, '')}}}$`)
    .replace(/<sup>(.*?)<\/sup>/gi, (_m, inner) => `$^{\\mathrm{${inner.replace(/\$/g, '')}}}$`)

  // 按数学片段切分
  const parts = withHtmlSub.split(/(\$\$[\s\S]*?\$\$|\$[^$\n]*?\$)/g)
  return parts.map(part => {
    if (!part) return ''
    if (part.startsWith('$$') && part.endsWith('$$') && part.length >= 4) {
      return `\\[\n${part.slice(2, -2).trim()}\n\\]`
    }
    if (part.startsWith('$') && part.endsWith('$') && part.length >= 2) {
      return part   // 行内数学原样
    }
    return texEscape(part)
  }).join('')
}

/* ───────────────────── 生成 .tex ───────────────────── */

const TYPE_NAME_TEX = {
  single: '单选题',
  multiple: '多选题',
  judge: '判断题',
  essay: '论述题',
  calc: '计算题',
  comp: '综合题',
}

/** 答题留白（cm） */
const ANSWER_HEIGHT = {
  single: 0.6,
  multiple: 0.6,
  judge: 0.6,
  essay: 4.6,
  calc: 5.2,
  comp: 5.8,
}

function buildTex(paper, bank, spec, opts) {
  const { version = 'teacher', showAnswers = version === 'teacher' } = opts
  const byUid = new Map(bank.map(q => [q.uid, q]))
  const versionLabel = version === 'teacher' ? '教师版（含答案解析）' : '学生版（不含答案）'

  const lines = []
  lines.push('\\documentclass[UTF8,zihao=-4]{ctexart}')
  lines.push('\\usepackage[a4paper,top=2.0cm,bottom=1.8cm,left=2.0cm,right=2.0cm]{geometry}')
  lines.push('\\usepackage{amsmath,amssymb,amsfonts}')
  lines.push('\\usepackage{enumitem}')
  lines.push('\\usepackage{titlesec}')
  lines.push('\\usepackage{fancyhdr}')
  lines.push('\\usepackage{lastpage}')
  lines.push('\\usepackage{xcolor}')
  lines.push('\\usepackage{tcolorbox}')
  lines.push('\\usepackage{booktabs}')
  lines.push('\\usepackage{array}')
  lines.push('\\usepackage{needspace}')
  lines.push('')
  lines.push('\\setlength{\\parindent}{0pt}')
  lines.push('\\setlength{\\parskip}{2pt}')
  lines.push('\\linespread{1.28}')
  lines.push('')
  lines.push('\\definecolor{metaGray}{HTML}{888888}')
  lines.push('\\definecolor{ansBg}{HTML}{F7F7F7}')
  lines.push('\\definecolor{ansRule}{HTML}{444444}')
  lines.push('\\definecolor{dataBg}{HTML}{F4F4F4}')
  lines.push('')
  lines.push('\\pagestyle{fancy}')
  lines.push('\\fancyhf{}')
  lines.push('\\renewcommand{\\headrulewidth}{0pt}')
  lines.push(`\\fancyfoot[C]{\\small\\color{metaGray}第 \\thepage{} 页 / 共 \\pageref{LastPage} 页}`)
  lines.push('')
  lines.push('\\titleformat{\\section}{\\large\\bfseries\\sffamily}{}{0pt}{}')
  lines.push('\\titlespacing*{\\section}{0pt}{12pt}{6pt}')
  lines.push('')
  lines.push('\\newtcolorbox{solbox}{')
  lines.push('  colback=ansBg, colframe=ansRule, boxrule=0pt, toprule=1.2pt,')
  lines.push('  left=5pt, right=5pt, top=4pt, bottom=4pt, arc=0pt,')
  lines.push('  before skip=4pt, after skip=8pt')
  lines.push('}')
  lines.push('')
  lines.push('\\newcommand{\\taglabel}[1]{\\textbf{#1}}')
  lines.push('')
  lines.push('\\begin{document}')
  lines.push('')

  // 封面
  lines.push('\\begin{titlepage}')
  lines.push('\\centering')
  lines.push('\\vspace*{4cm}')
  lines.push('{\\sffamily\\small\\color{metaGray} 自 学 出 题 \\par}')
  lines.push('\\vspace{1.2cm}')
  lines.push(`{\\sffamily\\Huge\\bfseries ${texEscape(paper.title)}\\par}`)
  lines.push('\\vspace{1.0cm}')
  lines.push(`{\\large 满分 ${paper.totalScore} 分 \\quad 考试时间 ${paper.duration} 分钟 \\quad 共 ${paper.totalCount} 题\\par}`)
  lines.push(`{\\large ${texEscape(versionLabel)}\\par}`)
  lines.push('\\vspace{1.6cm}')
  lines.push('\\begin{minipage}{0.82\\textwidth}')
  lines.push('\\begin{tcolorbox}[colback=white, colframe=gray, boxrule=0.6pt, arc=0pt, left=10pt, right=10pt, top=8pt, bottom=8pt]')
  lines.push('\\textbf{注意事项}\\\\[3pt]')
  const notes = String(paper.note ?? '').split(/(?<=。)/).filter(Boolean)
  for (const n of notes) lines.push(`${texEscape(n.trim())}\\\\`)
  lines.push('\\end{tcolorbox}')
  lines.push('\\end{minipage}')
  lines.push('\\vfill')
  lines.push('\\begin{minipage}{0.82\\textwidth}')
  lines.push('姓名 \\underline{\\hspace{3cm}} \\hfill 学号 \\underline{\\hspace{3cm}} \\hfill 班级 \\underline{\\hspace{2.6cm}} \\hfill 得分 \\underline{\\hspace{2cm}}')
  lines.push('\\end{minipage}')
  lines.push('\\vspace{2cm}')
  lines.push('\\end{titlepage}')
  lines.push('')

  // 正文
  let idx = 0
  for (const section of paper.sections) {
    if (!section.items.length) continue
    lines.push(`\\section*{${texEscape(section.label)}}`)
    if (section.instruction) {
      lines.push(`{\\small\\color{metaGray} ${texEscape(section.instruction)}\\par}`)
    }
    lines.push('\\vspace{2pt}')
    lines.push('')

    let sectionItemIndex = -1
    for (const uid of section.items) {
      const q = byUid.get(uid)
      sectionItemIndex += 1
      idx += 1
      if (!q) {
        lines.push(`\\needspace{2\\baselineskip}\\textbf{${idx}.} 题目 ${texEscape(uid)} 不在题库中\\par\\vspace{6pt}`)
        continue
      }

      const meta = []
      if (q.chapter) meta.push(`第 ${q.chapter} 章`)
      if (q.kp) meta.push(q.kp)
      if (q.difficultyLabel) meta.push(q.difficultyLabel)

      lines.push('\\needspace{4\\baselineskip}')
      if (meta.length) lines.push(`{\\footnotesize\\sffamily\\color{metaGray} ${texEscape(meta.join(' · '))}\\par}`)
      lines.push(`\\textbf{${idx}.}（${section.scoreEach?.[sectionItemIndex] ?? section.scorePer} 分）${mixedToTex(q.stem)}\\par`)

      if (q.data && String(q.data).trim()) {
        lines.push('\\begin{tcolorbox}[colback=dataBg, colframe=gray!60, boxrule=0pt, leftrule=2pt, arc=0pt, left=6pt, right=6pt, top=3pt, bottom=3pt, before skip=3pt, after skip=3pt]')
        lines.push(`{\\small \\textbf{本题数据}\\quad ${mixedToTex(q.data)}}`)
        lines.push('\\end{tcolorbox}')
      }

      if (Array.isArray(q.options) && q.options.length) {
        lines.push('\\begin{enumerate}[label=\\Alph*., leftmargin=1.8em, itemsep=1pt, topsep=3pt, parsep=0pt]')
        for (const opt of q.options) lines.push(`\\item ${mixedToTex(opt)}`)
        lines.push('\\end{enumerate}')
      } else if (q.type === 'judge') {
        lines.push('\\hfill （\\hspace{1.2cm}）\\par')
      }

      // 答题区
      const h = ANSWER_HEIGHT[q.type] ?? 1.2
      lines.push(`\\vspace{3pt}\\noindent\\rule{\\linewidth}{0.3pt}\\vspace{${h}cm}\\par`)

      // 答案区
      if (showAnswers) {
        lines.push('\\begin{solbox}')
        const ans = Array.isArray(q.answer) ? q.answer.join('、') : String(q.answer ?? '')
        lines.push(`\\textbf{【答案】}${mixedToTex(ans)}\\par`)
        if (Array.isArray(q.rubric) && q.rubric.length) {
          lines.push('\\textbf{【评分点】}')
          lines.push('\\begin{enumerate}[label=\\arabic*., leftmargin=1.6em, itemsep=0pt, topsep=1pt, parsep=0pt]')
          for (const r of q.rubric) lines.push(`\\item ${mixedToTex(r)}`)
          lines.push('\\end{enumerate}')
        }
        if (q.analysis) lines.push(`\\textbf{【解析】}${mixedToTex(q.analysis)}\\par`)
        if (q.pitfall) lines.push(`\\textbf{【易错点】}${mixedToTex(q.pitfall)}\\par`)
        lines.push('\\end{solbox}')
      }

      lines.push('\\vspace{4pt}')
    }
    lines.push('')
  }

  lines.push('\\vfill')
  lines.push('\\begin{center}\\small\\color{metaGray}— 全卷完 —\\end{center}')
  lines.push('')
  lines.push('\\end{document}')
  return lines.join('\n')
}

/* ───────────────────── 编译 ───────────────────── */

/**
 * 用 XeLaTeX 生成 PDF。
 * @returns {Promise<{ok, pdfPath?, bytes?, log?, reason?}>}
 */
export async function renderWithXeLaTeX(paper, bank, spec, outputPath, opts = {}) {
  const bin = findXeLaTeX(opts.xelatexBin)
  if (!bin) return { ok: false, reason: '未找到 xelatex（可在设置里配置路径，或安装 TinyTeX）' }

  const tex = buildTex(paper, bank, spec, opts)
  const workDir = dirname(outputPath)
  mkdirSync(workDir, { recursive: true })

  const baseName = 'paper'
  const texPath = join(workDir, `${baseName}.tex`)
  writeFileSync(texPath, tex, 'utf8')

  const binDir = dirname(bin)
  const env = { ...process.env, PATH: `${binDir}${process.platform === 'win32' ? ';' : ':'}${process.env.PATH ?? ''}` }

  // 编译三遍：
  //   第 1 遍产出 .aux（此时 LastPage 还不存在）
  //   第 2 遍把 LastPage 写进 .aux，但本遍渲染用的仍是第 1 遍的空值 → 页脚显示 31 而实际 32
  //   第 3 遍读第 2 遍的 .aux，页脚才和真实页数一致
  // 少跑一遍就会出现「共 N 页」比实际少一页的经典问题。
  const compileOnce = () => run(bin, [
    '-interaction=nonstopmode',
    '-halt-on-error',
    '-output-directory', workDir,
    texPath,
  ], { cwd: workDir, timeoutMs: opts.timeoutMs ?? 240_000, env })

  await compileOnce()
  if (!existsSync(join(workDir, `${baseName}.pdf`))) {
    const log = readLog(join(workDir, `${baseName}.log`))
    return { ok: false, reason: `XeLaTeX 编译失败：${extractError(log) || '没有生成 PDF'}`, log: log.slice(-3000) }
  }
  await compileOnce()
  await compileOnce()

  const produced = join(workDir, `${baseName}.pdf`)
  if (!existsSync(produced)) {
    const log = readLog(join(workDir, `${baseName}.log`))
    return {
      ok: false,
      reason: `XeLaTeX 编译失败：${extractError(log) || '没有生成 PDF'}`,
      log: log.slice(-3000),
    }
  }

  // 移到目标文件名
  if (resolve(produced) !== resolve(outputPath)) {
    try {
      const { renameSync } = await import('node:fs')
      renameSync(produced, outputPath)
    } catch {
      const bytesBuf = readFileSync(produced)
      writeFileSync(outputPath, bytesBuf)
    }
  }

  // 清掉中间文件（.aux/.log/.tex/.out/.toc），别把导出目录弄脏
  try {
    const { unlinkSync } = await import('node:fs')
    for (const ext of ['aux', 'log', 'out', 'toc']) {
      try { unlinkSync(join(workDir, `${baseName}.${ext}`)) } catch {}
    }
    // .tex 保留一份便于排查排版问题，但改名成带 PDF 前缀的副本
    try { unlinkSync(join(workDir, `${baseName}.tex`)) } catch {}
  } catch {}

  const size = statSync(outputPath).size
  return { ok: true, pdfPath: outputPath, bytes: size, engine: 'xelatex' }
}

function readLog(path) {
  try { return readFileSync(path, 'utf8') } catch { return '' }
}

function extractError(log) {
  if (!log) return ''
  const m = log.match(/^! (.+)$/m)
  if (m) return m[1].trim()
  const m2 = log.match(/^l\.\d+ (.+)$/m)
  return m2 ? m2[1].trim() : ''
}

/** 跑一个子进程，收集输出，超时杀进程。Chrome 与 XeLaTeX 共用。 */
function run(bin, args, { cwd, timeoutMs = 240_000, env } = {}) {
  return new Promise(done => {
    const child = spawn(bin, args, { cwd, windowsHide: true, env: env ?? process.env })
    let stdout = ''
    let stderr = ''
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL') } catch {}
      done({ code: -1, stdout, stderr: stderr + '\n[timeout]' })
    }, timeoutMs)
    child.stdout.on('data', d => { stdout += d.toString() })
    child.stderr.on('data', d => { stderr += d.toString() })
    child.on('error', error => {
      clearTimeout(timer)
      done({ code: -1, stdout, stderr: stderr + '\n' + String(error?.message ?? error) })
    })
    child.on('close', code => {
      clearTimeout(timer)
      done({ code, stdout, stderr })
    })
  })
}

/** 导出给外部测试用。 */
export { buildTex, mixedToTex, texEscape }

/* ═════════════════════ Chrome 打印 ═════════════════════ */

/** 找 Chrome/Edge 可执行文件。 */
export function findChrome() {
  const env = process.env
  const candidates = process.platform === 'win32'
    ? [
        join(env['ProgramFiles'] ?? 'C:\\Program Files', 'Google', 'Chrome', 'Application', 'chrome.exe'),
        join(env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)', 'Google', 'Chrome', 'Application', 'chrome.exe'),
        join(env['LOCALAPPDATA'] ?? '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
        join(env['ProgramFiles'] ?? 'C:\\Program Files', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
        join(env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      ]
    : process.platform === 'darwin'
      ? ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge']
      : ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/microsoft-edge']

  for (const path of candidates) {
    if (path && existsSync(path)) return path
  }
  return null
}

/**
 * 用 Chrome 把 HTML 字符串打印成 PDF。
 * @returns {Promise<{ok, pdfPath?, bytes?, reason?}>}
 */
export async function htmlToPdf(html, outputPath, options = {}) {
  const chrome = options.chromePath ?? findChrome()
  if (!chrome) {
    return { ok: false, reason: '未找到 Chrome / Edge，无法生成 PDF' }
  }

  const timeoutMs = options.timeoutMs ?? 180_000
  mkdirSync(dirname(outputPath), { recursive: true })

  // Chrome 只认 file:// 或 http，先把 HTML 落到临时文件
  const tmpHtml = outputPath.replace(/\.pdf$/i, '.html')
  writeFileSync(tmpHtml, html, 'utf8')
  const fileUrl = 'file:///' + tmpHtml.replace(/\\/g, '/').replace(/^\/+/, '').replace(/ /g, '%20')

  const args = [
    '--headless=new',
    '--disable-gpu',
    '--no-sandbox',
    '--no-first-run',
    '--disable-extensions',
    '--run-all-compositor-stages-before-draw',
    `--virtual-time-budget=${options.virtualTimeBudget ?? 25000}`,
    '--no-pdf-header-footer',
    `--print-to-pdf=${outputPath.replace(/\\/g, '/')}`,
    fileUrl,
  ]

  const result = await run(chrome, args, timeoutMs)

  // 清理临时 HTML
  try { unlinkSync(tmpHtml) } catch {}

  if (!existsSync(outputPath)) {
    return { ok: false, reason: `PDF 生成失败：${(result.stderr || result.stdout || '').slice(-500)}` }
  }
  const size = statSize(outputPath)
  if (!size) return { ok: false, reason: 'PDF 生成后为空文件' }
  return { ok: true, pdfPath: outputPath, bytes: size }
}

function statSize(p) {
  try {
    return statSync(p).size
  } catch {
    return 0
  }
}

