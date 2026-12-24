/**
 * 磁盘读写的统一入口：设置、试卷、工作区目录、出卷存档。
 *
 * 以前拆在 store.js / workspace.js / checkpoint.js 三个文件里，都是「路径 + 读写」，
 * 合成一个，改路径规则只改这里。
 *
 * 落点：
 *   $DSH_HOME/self-quiz/settings.json      设置
 *   $DSH_HOME/self-quiz/papers/*.json      试卷
 *   $DSH_HOME/self-quiz/runs/*.json        没做完的卷的存档
 *   $DSH_HOME/self-quiz/overrides.json     用户改题覆盖层
 *   <工作区>/_工具/                        编译中间文件
 *   <工作区>/<科目>_输出/                  导出的 PDF
 *   <工作区>/<科目>_导入/<批次>/           导入的原始资料
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync, unlinkSync, readdirSync, statSync, rmSync } from 'node:fs'
import { join, dirname, resolve, basename, extname } from 'node:path'
import { homedir } from 'node:os'
import { createHash } from 'node:crypto'
import { readJson } from './util.js'

const DSH_HOME = process.env.DSH_HOME || join(homedir(), '.dsh')
const STATE_DIR = join(DSH_HOME, 'self-quiz')
const PAPERS_DIR = join(STATE_DIR, 'papers')
const RUNS_DIR = join(STATE_DIR, 'runs')
const BATCHES_DIR = join(STATE_DIR, 'batches')
const SETTINGS_PATH = join(STATE_DIR, 'settings.json')
const OVERRIDES_PATH = join(STATE_DIR, 'overrides.json')

/* ───────────────────────── 基础读写 ───────────────────────── */

/**
 * 工作区：环境变量 → 设置里的 outputDir → <用户文档>/自学出题。
 * 直接读 settings.json 而不 import 别处，避免循环依赖。
 */
const WORKSPACE = (() => {
  const env = process.env.DSH_SELF_QUIZ_WORKSPACE?.trim()
  if (env) return resolve(env)
  try {
    if (existsSync(SETTINGS_PATH)) {
      const dir = String(JSON.parse(readFileSync(SETTINGS_PATH, 'utf8'))?.outputDir ?? '').trim()
      if (dir) return resolve(dir)
    }
  } catch { /* 读不到走默认 */ }
  return join(homedir(), 'Documents', '自学出题')
})()

export const TOOLS_DIR = join(WORKSPACE, '_工具')

/** 原子写：先写 .tmp 再改名，进程被杀也不会留下半截 JSON。 */
function atomicWriteJson(path, value) {
  mkdirSync(dirname(path), { recursive: true })
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`
  try {
    writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', 'utf8')
    renameSync(tmp, path)
  } catch (error) {
    try { unlinkSync(tmp) } catch {}
    throw error
  }
}

function ensureDir(path) {
  mkdirSync(path, { recursive: true })
  return path
}

/** 清洗文件名/目录名，避免 Windows 非法字符。 */
export function safeName(name, maxLen = 60) {
  const cleaned = String(name ?? '')
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '-')
    .replace(/\s+/g, ' ')
    .trim()
  return cleaned.slice(0, maxLen) || '未命名'
}

/** 在目标目录里找一个不冲突的文件名（同名追加 _2、_3，绝不覆盖）。 */
export function uniquePath(dir, fileName) {
  ensureDir(dir)
  const ext = extname(fileName)
  const base = basename(fileName, ext)
  let candidate = join(dir, fileName)
  let n = 2
  while (existsSync(candidate) && n <= 999) { candidate = join(dir, `${base}_${n}${ext}`); n += 1 }
  return candidate
}

/**
 * 导出落地：同名旧文件（以及历史遗留的 _2、_3 变体）先删掉，再把临时文件改名成正式名。
 *
 * 调用方必须先把内容写进 tmpPath，成功后才调用这里：这样「同一份卷改了又导」
 * 不会累积一堆 _2/_3，导出失败时旧文件也原样保留。
 */
export function commitOutput(dir, fileName, tmpPath, opts = {}) {
  ensureDir(dir)
  const ext = extname(fileName)
  const base = basename(fileName, ext)
  const target = join(dir, fileName)
  const lowerExt = ext.toLowerCase()

  // 文件名形如「科目_内容_版本_2026-12-17.pdf」：末尾日期是「哪天导的」，
  // 不是「这是哪一份东西」。判断等价旧文件必须忽略日期，
  // 否则「考点梳理_2026-12-17」和「考点梳理_2026-12-16」会被当成两个不同的东西。
  const DATE_RE = /_\d{4}-\d{2}-\d{2}$/
  const stripDate = (s) => s.replace(DATE_RE, '')
  const baseStem = stripDate(base)

  /** 本次文件的 _N / _vN / _N版 变体（忽略日期）。 */
  const isOldVariant = (name) => {
    if (extname(name).toLowerCase() !== lowerExt) return false
    const stem = stripDate(basename(name, ext))
    if (stem === baseStem) return true
    if (!stem.startsWith(baseStem)) return false
    return /^(_\d{1,3}|_[vV]\d{1,3}|_\d{1,3}版)$/.test(stem.slice(baseStem.length))
  }

  /**
   * alsoClean 支持两种写法：
   *   - 完整文件名：精确匹配（忽略日期）
   *   - 内容前缀（如 '考点梳理'）：凡是「科目_考点梳理_日期[_版本].pdf」都算旧文件
   * 第二种是给「标题改过名」的历史文件用的，光靠当前文件名永远清不到它们。
   */
  const alsoExact = new Set()
  const alsoPrefixes = []
  for (const item of Array.isArray(opts.alsoClean) ? opts.alsoClean : []) {
    if (typeof item !== 'string' || !item) continue
    if (item.toLowerCase().endsWith(lowerExt)) alsoExact.add(item)
    else alsoPrefixes.push(item)
  }

  const removedNames = []
  const tmpName = basename(tmpPath)
  try {
    for (const name of readdirSync(dir)) {
      // 绝不能碰正在写的临时文件：删了它，后面的改名就没有源文件了
      if (name === tmpName) continue
      if (extname(name).toLowerCase() !== lowerExt) continue
      const stem = stripDate(basename(name, ext))
      const segs = stem.split('_')
      const sameAsNew = name === fileName || isOldVariant(name)
      const namedByCaller = alsoExact.has(name) || alsoExact.has(stem + ext)
      const legacyPrefix = alsoPrefixes.some(p => segs.includes(p) || segs.some(seg => seg.startsWith(p)))
      if (!(sameAsNew || namedByCaller || legacyPrefix)) continue
      try {
        unlinkSync(join(dir, name))
        removedNames.push(name)
      } catch { /* 被占用就跳过，不阻断导出 */ }
    }
  } catch { /* 目录读不到就跳过清理，照样写文件 */ }

  try {
    renameSync(tmpPath, target)
  } catch {
    writeFileSync(target, readFileSync(tmpPath))
    try { unlinkSync(tmpPath) } catch {}
  }
  return { target, removed: removedNames.length, removedNames }
}
/* ───────────────────────── 设置 ───────────────────────── */

const DEFAULT_SETTINGS = {
  version: 1,
  enabled: true,
  aiReview: true,
  pdfEngine: 'auto',
  defaultVersion: 'teacher',
  outputDir: '',
  lastSubject: '',
  lastTab: 'paper',
  aiModel: { mode: 'session' },
}

export function getSettings() {
  return { ...DEFAULT_SETTINGS, ...(readJson(SETTINGS_PATH, {}) ?? {}) }
}

export function saveSettings(patch) {
  const next = { ...getSettings(), ...patch }
  atomicWriteJson(SETTINGS_PATH, next)
  return next
}

export function isEnabled() {
  return getSettings().enabled !== false
}

/* ───────────────────────── 试卷 ───────────────────────── */

function paperPath(id) {
  if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,80}$/.test(id)) throw new Error('试卷编号无效')
  return join(PAPERS_DIR, `${id}.json`)
}

export function savePaper(paper) {
  if (!paper?.id) throw new Error('试卷缺少编号')
  atomicWriteJson(paperPath(paper.id), paper)
  return paper
}

export function loadPaper(id) {
  const p = readJson(paperPath(id), null)
  if (!p) throw new Error('试卷不存在或已被删除')
  return p
}

/** 试卷列表（可按科目过滤），只返回界面需要的摘要。 */
export function listPapers(subjectId = '') {
  try {
    if (!existsSync(PAPERS_DIR)) return []
    return readdirSync(PAPERS_DIR)
      .filter(f => f.endsWith('.json'))
      .map(f => readJson(join(PAPERS_DIR, f), null))
      .filter(p => p && (!subjectId || p.subject === subjectId))
      .map(p => ({
        id: p.id, subject: p.subject, title: p.title, version: p.version,
        totalScore: p.totalScore, totalCount: p.totalCount,
        gaps: p.gaps ?? [], auditErrors: p.auditErrors ?? 0,
        aiModel: p.aiModel ?? null, createdAt: p.createdAt, updatedAt: p.updatedAt ?? p.createdAt,
        // 套号与套数：界面要据此认出「这组三套还差第 3 套」
        setIndex: Number(p.setIndex) || 0, totalSets: Number(p.totalSets) || 1,
        runId: p.runId ?? '', customNote: p.customNote ?? '',
      }))
      .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
  } catch { return [] }
}

export function deletePaper(id) {
  const path = paperPath(id)
  if (existsSync(path)) unlinkSync(path)
  return { ok: true, id }
}

/* ───────────────────────── 改题覆盖层 ───────────────────────── */

export function getOverrides() {
  return readJson(OVERRIDES_PATH, { version: 1, items: {} })
}

/** 把覆盖层叠加到题库上（不修改原始 bank.json）。 */
export function applyOverrides(items, overrides) {
  if (!overrides?.items) return items
  return items.map(q => {
    const o = overrides.items[q.uid]
    return o ? { ...q, ...o, __overridden: true } : q
  })
}

/* ───────────────────────── 工作区目录 ───────────────────────── */

export function outputDir(subjectName) {
  return join(WORKSPACE, safeName(subjectName) + '_输出')
}

export function importDir(subjectName) {
  return join(WORKSPACE, safeName(subjectName) + '_导入')
}

export function ensureWorkspace() {
  ensureDir(TOOLS_DIR)
  return WORKSPACE
}

/** 每次导出给一个独立的工作目录，用完删。 */
export function makeWorkDir(tag = 'run') {
  return ensureDir(join(TOOLS_DIR, `${safeName(tag, 24)}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`))
}

export function dropDir(dir) {
  try { rmSync(dir, { recursive: true, force: true }) } catch {}
}

/**
 * 输出文件名：<科目>_<内容>_<版本>_<YYYY-MM-DD>.pdf
 */
export function outputFileName({ subject, content, version, date = new Date() }) {
  const ymd = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
  const parts = [safeName(subject, 20), safeName(content, 50)]
  if (version) parts.push(safeName(version, 10))
  parts.push(ymd)
  return parts.join('_') + '.pdf'
}

/** 导入批次目录：<科目>_导入/<批次名>/ */
export function makeImportBatch(subjectName, batchName) {
  return ensureDir(join(importDir(subjectName), safeName(batchName, 40)))
}

/** 列出某科目所有导入批次。 */
export function listImportBatches(subjectName) {
  const root = importDir(subjectName)
  if (!existsSync(root)) return []
  try {
    return readdirSync(root).map(name => {
      const full = join(root, name)
      try {
        if (!statSync(full).isDirectory()) return null
        return { batch: name, path: full, fileCount: readdirSync(full).length }
      } catch { return null }
    }).filter(Boolean)
  } catch { return [] }
}

/* ───────────────────────── 出卷存档（断点续跑） ───────────────────────── */

/** 存档保留 7 天，太久没动的自动清掉。 */
const RUN_TTL_MS = 7 * 24 * 60 * 60 * 1000

/** 各阶段在进度条上占的区间 [起, 止]。 */
const STAGE_RANGE = {
  blueprint: [0, 10], author: [10, 60], audit: [60, 70],
  review: [70, 95], repair: [95, 99], save: [99, 100],
}

/** 把「阶段 + 阶段内完成比例」换成整体百分比。调用方保证 r 只增不减。 */
export function percentOf(stage, ratio = 0) {
  const [from, to] = STAGE_RANGE[stage] ?? [0, 100]
  const r = Math.max(0, Math.min(1, Number(ratio) || 0))
  return Math.round(from + (to - from) * r)
}

/** 考点唯一键：题型 + 章节 + 考点名。用它判断「这个考点已经写过了」。 */
export function pointKey(p) {
  return `${p?.type ?? ''}|${Number(p?.chapter) || 0}|${String(p?.kp ?? '').trim()}`
}

/** 参数指纹：同样的一套出卷参数永远算出同一个签名。 */
export function signatureOf(params = {}) {
  const key = JSON.stringify({
    subjectId: String(params.subjectId ?? ''),
    chapters: [...(params.chapters ?? [])].map(Number).sort((a, b) => a - b),
    counts: Object.fromEntries(Object.entries(params.counts ?? {}).sort()),
    totalScore: Number(params.totalScore) || 0,
    difficulty: Number(params.difficulty) || 0,
    version: String(params.version ?? 'teacher'),
    customNote: String(params.customNote ?? ''),
    setIndex: Number(params.setIndex) || 0,
  })
  return createHash('sha1').update(key).digest('hex').slice(0, 16)
}

function runPath(runId) {
  if (!/^run-[a-z0-9-]{4,60}$/.test(String(runId))) throw new Error('出卷记录编号无效')
  return join(RUNS_DIR, `${runId}.json`)
}

export function loadRun(runId) {
  try {
    const p = runPath(runId)
    return existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) : null
  } catch { return null }
}

export function saveRun(run) {
  if (!run?.runId) throw new Error('出卷记录缺少编号')
  run.updatedAt = new Date().toISOString()
  atomicWriteJson(runPath(run.runId), run)
  return run
}

export function dropRun(runId) {
  try {
    const p = runPath(runId)
    if (existsSync(p)) unlinkSync(p)
    return true
  } catch { return false }
}

/** 列出所有存档（顺带清理过期与坏文件）。 */
export function listRuns() {
  try {
    if (!existsSync(RUNS_DIR)) return []
    const now = Date.now()
    const out = []
    for (const f of readdirSync(RUNS_DIR)) {
      if (!f.endsWith('.json')) continue
      const full = join(RUNS_DIR, f)
      const run = readJson(full, null)
      if (!run?.runId) { try { unlinkSync(full) } catch {}; continue }
      const age = now - Date.parse(run.updatedAt ?? run.createdAt ?? '')
      if (Number.isFinite(age) && age > RUN_TTL_MS) { try { unlinkSync(full) } catch {}; continue }
      out.push(run)
    }
    return out.sort((a, b) => String(b.updatedAt ?? '').localeCompare(String(a.updatedAt ?? '')))
  } catch { return [] }
}

/** 找可续跑的记录：同科目 + 同参数指纹 + 没完成 + 确实做出了东西。 */
export function findResumable(params, subjectId) {
  const sig = signatureOf(params)
  for (const run of listRuns()) {
    if (run.signature !== sig || run.subjectId !== subjectId) continue
    // 失败的也允许续跑：已有考点/题目是有效进度，不该因为上一次模型报错就从头来
    if (run.status === 'done') continue
    if ((run.points ?? []).length || (run.questions ?? []).length) return run
  }
  return null
}

/** 某科目的可续跑记录，给界面提示用。 */
export function resumableList(subjectId = '') {
  return listRuns()
    // 失败的记录也留着：它可能已经规划好考点、只差把题写出来（比如模型上游 502 全灭）。
    // 以前这里把 failed 一律滤掉，界面上就没有「继续」的入口了。
    .filter(r => r.status !== 'done')
    .filter(r => !subjectId || r.subjectId === subjectId)
    .filter(r => (r.points ?? []).length || (r.questions ?? []).length)
    .map(r => ({
      runId: r.runId, subjectId: r.subjectId, title: r.title ?? '',
      stage: r.stage ?? 'blueprint', percent: Number(r.percent) || 0,
      made: (r.questions ?? []).length, wanted: Number(r.wanted) || 0,
      // 失败过的记录带出原因与已规划考点数，界面据此显示「为什么断了 / 继续什么」
      status: r.status ?? 'stopped',
      error: String(r.error ?? ''),
      points: (r.points ?? []).length,
      updatedAt: r.updatedAt ?? r.createdAt, params: r.params ?? {},
    }))
}

/** 建一个全新的 run 记录。 */
export function createRun(params) {
  const run = {
    version: 1,
    runId: `run-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    signature: signatureOf(params),
    subjectId: String(params.subjectId ?? ''),
    title: String(params.title ?? ''),
    params: { ...params },
    status: 'running', stage: 'blueprint', percent: 0, wanted: 0,
    points: [], problems: [], questions: [], failedPoints: [],
    paperId: '', error: '',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  }
  saveRun(run)
  return run
}

export { WORKSPACE, STATE_DIR, SETTINGS_PATH, PAPERS_DIR, RUNS_DIR, DEFAULT_SETTINGS }

/* ───────────────────────── 出卷批次（多套出卷的账本） ─────────────────────────
 * 「一次要出 3 套」这件事以前只活在内存里的 job 上：某一套失败，整个循环直接抛错，
 * 剩下几套既没跑、也没留下任何记录 —— 界面自然无处可续。
 * 这里把批次落盘：总共几套、哪些套已经出了（paperId）、哪套断了、为什么断。
 */
export function createBatch({ subjectId, params = {}, totalSets = 1, title = '' }) {
  const batchId = `batch-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
  const batch = {
    version: 1,
    batchId,
    subjectId: String(subjectId ?? ''),
    title: String(title ?? ''),
    params: { ...params },
    totalSets: Math.max(1, Number(totalSets) || 1),
    done: [],            // [{ setIndex, paperId, title, totalCount }]
    status: 'running',   // running | partial | done
    error: '',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  }
  saveBatch(batch)
  return batch
}

function batchPath(batchId) {
  if (!/^batch-[a-z0-9-]{4,60}$/.test(String(batchId))) throw new Error('出卷批次编号无效')
  return join(BATCHES_DIR, `${batchId}.json`)
}

export function saveBatch(batch) {
  if (!batch?.batchId) throw new Error('出卷批次缺少编号')
  batch.updatedAt = new Date().toISOString()
  atomicWriteJson(batchPath(batch.batchId), batch)
  return batch
}

export function loadBatch(batchId) {
  try {
    const p = batchPath(batchId)
    return existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) : null
  } catch { return null }
}

export function listBatches(subjectId = '') {
  try {
    if (!existsSync(BATCHES_DIR)) return []
    return readdirSync(BATCHES_DIR).filter(f => f.endsWith('.json'))
      .map(f => readJson(join(BATCHES_DIR, f), null))
      .filter(b => b && b.batchId && (!subjectId || b.subjectId === subjectId))
      .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
  } catch { return [] }
}

export function dropBatch(batchId) {
  try {
    const p = batchPath(batchId)
    if (existsSync(p)) unlinkSync(p)
    return true
  } catch { return false }
}

/** 这个批次还差哪些套（按 setIndex）。 */
export function missingSetsOf(batch) {
  const done = new Set((batch.done ?? []).map(x => Number(x.setIndex)))
  // 用户删掉的卷＝不要了：dismissed 的套号不再算缺，也不再提示
  const dismissed = new Set((batch.dismissed ?? []).map(Number))
  const out = []
  for (let i = 0; i < Number(batch.totalSets) || 0; i += 1) if (!done.has(i) && !dismissed.has(i)) out.push(i)
  return out
}

/**
 * 批次对账：还缺的套如果已有「题量结构 + 总分都对得上」的完整卷，就补进 done。
 * 只做匹配、不改 batch；调用方把返回的条目并进 batch.done。
 */
export function claimMissingSets(batch, candidates = []) {
  const missing = missingSetsOf(batch)
  if (!missing.length) return []
  const counts = batch.params?.counts ?? {}
  const wantScore = Number(batch.params?.totalScore) || 0
  const used = new Set((batch.done ?? []).map(d => d.paperId))
  const fits = p => {
    if (!p?.id || used.has(p.id)) return false
    if ((p.gaps ?? []).length) return false
    if (Number(p.totalScore) !== wantScore) return false
    const got = {}
    for (const s of p.sections ?? []) got[s.type] = Number(s.count) || 0
    for (const [t, n] of Object.entries(counts)) if ((Number(n) || 0) !== (got[t] || 0)) return false
    for (const [t, n] of Object.entries(got)) if (!(t in counts) && n > 0) return false
    return true
  }
  const out = []
  for (const setIndex of missing) {
    const p = candidates.find(fits)
    if (!p) break
    used.add(p.id)
    out.push({ setIndex, paperId: p.id, title: p.title, totalCount: p.totalCount })
  }
  return out
}
