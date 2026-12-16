/**
 * dsh-quiz-studio — Host 半（1.0.0）。
 * 路由：/api/dsh-quiz-studio/rpc
 * 工具：quiz_subjects / quiz_assemble / quiz_export
 *
 * 职责：状态、组卷、审核、导出、知识点生成、导入（题库 / MinerU 产物）、AI 出题、分享包。
 * 所有重活都在这里完成；浏览器半只负责显示与交互。
 */
import { existsSync, readFileSync, writeFileSync, statSync, readdirSync, mkdirSync, unlinkSync } from 'node:fs'
import { join, basename, extname } from 'node:path'
import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { platform } from 'node:os'

import { auditBank, errorUids, issueHint, crossDuplicates } from './audit.js'
import { auditProfileOf, typeMapOf, typeMeta, sectionHeading } from './quality.js'
import { buildBlueprint } from './blueprint.js'
import { authorQuestions } from './ai-questions.js'
import { reviewQuestions, repairQuestions } from './review.js'
import { swapOne, candidatesFor } from './assemble.js'
import { renderPaper, loadKatex, renderMixed, renderTex } from './render.js'
import { htmlToPdf, findChrome, renderWithXeLaTeX, latexStatus } from './output.js'
import { deleteCard, deleteChapter, deleteAllCards, renameCard, renameChapter, recycle, purgeRecycle } from './recycle.js'
import { readAny, summarize as summarizeIngest, summarizeBlocks, describeKind } from './ingest.js'
import { cardsFromBank, cardsFromBlocks, makeCardsFile, selfCheckCards } from './cards.js'
import { complete as completeAi } from './ai.js'
import { buildSharePackage } from './share.js'
import {
  getSettings, saveSettings, isEnabled, savePaper, loadPaper, listPapers, deletePaper,
  getOverrides, applyOverrides,
  WORKSPACE, TOOLS_DIR, outputDir, importDir, makeImportBatch, listImportBatches,
  ensureWorkspace, outputFileName, uniquePath, commitOutput, safeName, makeWorkDir, dropDir,
  createRun, loadRun, saveRun, dropRun, findResumable, resumableList, listRuns,
  percentOf, pointKey, signatureOf,
} from './storage.js'
import {
  listSubjects, getSubject, getBank, reload as reloadSubjects,
  createSubject, deleteSubject, renameSubject, setSubjectChapters, saveCards, cardsMeta,
  renameSubjectChapter, deleteSubjectChapter, updateCard, replaceChapterCards,
  listTypes, addSubjectType, updateSubjectType, deleteSubjectType,
} from './subjects.js'

export const name = 'dsh-quiz-studio'
export const inject = ['tools']
export const ROUTE = '/api/dsh-quiz-studio/rpc'

/* ───────── 缓存 ───────── */
let katexCache = null
function katex() {
  if (!katexCache) katexCache = loadKatex()
  return katexCache
}

/** 宿主服务（在 apply 里注入，供 RPC / 工具使用）。 */
const services = { llm: null, defaultModel: null, agents: null, sessions: null, complete: null }

function currentSessionId() {
  try { return services.agents?.currentInitiator?.()?.id ?? '' } catch { return '' }
}

/** 最近绑定的会话（GUI 没有 initiator 时用）。 */
function associatedSessionId() {
  const current = currentSessionId()
  if (current && getSettings().sessions?.[current]) return current
  const entries = Object.entries(getSettings().sessions ?? {})
  if (!entries.length) return ''
  entries.sort((a, b) => String(b[1]?.updatedAt ?? '').localeCompare(String(a[1]?.updatedAt ?? '')))
  return entries[0][0]
}

/** 从会话里读当前模型：requestContext 优先，requestHeader 兜底。 */
function sessionModel(sessionId) {
  if (!sessionId) return null
  try {
    const s = services.sessions?.get?.(sessionId)
    const ctx = s?.requestContext?.()
    if (ctx?.provider && ctx?.model) return { provider: ctx.provider, model: ctx.model }
    const header = s?.requestHeader?.()?.config
    if (header?.provider && header?.model) return { provider: header.provider, model: header.model }
  } catch { /* 忽略 */ }
  return null
}

/** 解析出题模型：默认跟随关联会话，其次自定义，最后 DSH 默认模型。 */
function resolveAiModel() {
  const settings = getSettings()
  const cfg = settings.aiModel ?? { mode: 'session' }
  if (cfg.mode === 'custom' && cfg.provider && cfg.model) {
    return { provider: cfg.provider, model: cfg.model, source: 'custom' }
  }
  const sid = associatedSessionId()
  const sm = sessionModel(sid)
  if (sm) return { ...sm, source: 'session', sessionId: sid }
  try {
    const d = services.defaultModel?.currentSelection?.()
    if (d?.provider && d?.model) return { provider: d.provider, model: d.model, source: 'default' }
  } catch { /* 忽略 */ }
  return null
}

/** 给试卷记录关联模型，不参与组卷逻辑，只用于可追溯。 */
function attachModel(paper) {
  const m = resolveAiModel()
  if (m) paper.aiModel = { provider: m.provider, model: m.model, source: m.source }
  return paper
}

/** 当前会话绑定的科目（由会话内导入自动建立）。 */
function sessionSubject() {
  const id = currentSessionId()
  if (!id) return ''
  return String(getSettings().sessions?.[id]?.subjectId ?? '')
}

function bindSession(subjectId) {
  const id = currentSessionId()
  if (!id || !subjectId) return false
  const sessions = { ...(getSettings().sessions ?? {}) }
  sessions[id] = { subjectId, updatedAt: new Date().toISOString() }
  saveSettings({ sessions })
  return true
}

/** 取科目并叠加用户覆盖层。 */
function subjectBank(id) {
  const s = getSubject(id)
  if (!s) throw new Error(`科目不存在：${id}`)
  const overrides = getOverrides()
  return { subject: s, bank: applyOverrides(s.items, overrides) }
}

/* ───────── 动作前置检查 ───────── */

/**
 * 这些检查在每个动作开头都要写一遍，抽成函数省掉几十行。
 * 抛出的错误信息会原样显示给用户，所以措辞要能指导操作。
 */
function requireEnabled() {
  if (!isEnabled()) throw new Error('任务已关闭')
}

/** 取出题模型；没有可用模型时抛出可读错误。 */
function requireModel() {
  if (!services.llm) throw new Error('宿主没有提供 llm 服务')
  const selection = resolveAiModel()
  if (!selection) throw new Error('没有可用的出题模型，请在设置里选择或绑定会话')
  return selection
}

/** 取科目；不存在时抛出可读错误。 */
function requireSubject(subjectId) {
  const subject = getSubject(subjectId)
  if (!subject) throw new Error('科目不存在')
  return subject
}

/** 出题用的完整上下文：模型、科目、题库、题型表。 */
function authoringContext(subjectId) {
  const selection = requireModel()
  const { subject, bank } = subjectBank(subjectId)
  return { selection, subject, bank, typeMap: typeMapOf(subject), complete: services.complete ?? completeAi }
}

/* ───────── 出题流水线辅助 ───────── */

/**
 * 单次模型调用的时限。**不再有整卷总时限。**
 *
 * 以前这里是「全流程 30 分钟」，100 题的卷必然超时被砍，前面全白干。
 * 现在只限制单次调用：某一道卡住就丢这一道，整卷继续。
 * 整卷要不要停由用户决定（界面上有「停止」按钮），不由时钟决定。
 */
const CALL_TIMEOUT_MS = 2 * 60 * 1000

/** 一次出卷最多跑多久（软上限，超了才放弃，正常卷跑不到）。 */
const ASSEMBLE_HARD_LIMIT_MS = 6 * 60 * 60 * 1000

/** 给一卷的总题量算个数（存档记录里要用）。 */
function wantedOf(counts = {}) {
  const out = {}
  for (const [k, v] of Object.entries(counts ?? {})) {
    const n = Math.max(0, Math.floor(Number(v) || 0))
    if (n > 0) out[k] = n
  }
  return out
}

/** 阶段提示语，界面上按这个显示进度。共 6 个阶段（落卷也是第 6 步）。 */
const STAGE_TEXT = {
  blueprint: {
    start: '第 1 步 / 6：规划考点（定章节、定难度、避开已有考点）',
    done: d => `第 1 步完成：规划出 ${d.points} 个考点`,
  },
  author: {
    start: p => `第 2 步 / 6：按考点写题（${p?.points ?? ''} 道）`,
    done: d => `第 2 步完成：写出 ${d.made} 道${d.failed ? `，${d.failed} 道没写成` : ''}`,
  },
  audit: {
    start: d => `第 3 步 / 6：规则审核（${d.items} 道）`,
    done: d => `第 3 步完成：留下 ${d.kept} 道`,
  },
  review: {
    start: d => `第 4 步 / 6：独立审稿（${d.items} 道，逐题自己解一遍再核对答案）`,
    done: d => `第 4 步完成：${d.passed} 道通过${d.failed ? `，${d.failed} 道存疑` : ''}`,
  },
  repair: {
    start: d => `第 5 步 / 6：存疑的 ${d.failed} 道重写后再审一次`,
    done: d => `第 5 步完成：救回 ${d.recovered} 道`,
  },
  save: {
    start: '第 6 步 / 6：算分与落卷',
    done: '第 6 步完成：试卷已保存',
  },
}

/**
 * 造一个到点自动 abort 的 signal。
 * 现在只用在**单次模型调用**上，不再包住整个出卷流程。
 */
function makeDeadline(ms) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new Error('这次模型调用超时（' + Math.round(ms / 1000) + ' 秒），跳过这一道')), ms)
  timer.unref?.()
  return controller.signal
}

/* ───────── 后台出卷任务 ───────── */

/**
 * 出卷是以分钟计的，不能挂在一个 HTTP 请求上等。
 * 这里开一个内存任务：start 立刻返回 jobId，界面轮询 poll 拿进度和结果。
 * 任务不会因为前端刷新而丢失，结果保留 30 分钟。
 */
const jobs = new Map()
const JOB_TTL = 30 * 60 * 1000

function newJob(kind) {
  const id = `job-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`
  const job = { id, kind, status: 'running', text: '准备中…', startedAt: Date.now(), result: null, error: '', sets: [] }
  jobs.set(id, job)
  return job
}

/** 顺手清掉过期任务。 */
function sweepJobs() {
  const now = Date.now()
  for (const [id, job] of jobs) {
    if (job.status !== 'running' && now - (job.finishedAt ?? job.startedAt) > JOB_TTL) jobs.delete(id)
  }
}

/** 独立审稿默认开启，可在设置里关掉（关掉后只剩程序规则检查）。 */
function reviewEnabled() {
  const cfg = getSettings()
  return cfg.aiReview !== false
}

/** 历史卷里的题干，用于出题时明确告诉模型「别再出这些」。 */
function avoidStemsFromHistory(subjectId, limit = 40) {
  const out = []
  for (const p of listPapers(subjectId).slice(0, 5)) {
    const paper = (() => { try { return loadPaper(p.id) } catch { return null } })()
    for (const q of paper?.questions ?? []) {
      out.push(String(q.stem ?? '').slice(0, 60))
      if (out.length >= limit) return out
    }
  }
  return out
}

/** 历史卷 + 题库的题干，用于跨卷查重。 */
function historyStems(subjectId) {
  const out = []
  try {
    const { bank } = subjectBank(subjectId)
    for (const q of bank) out.push({ uid: q.uid, stem: q.stem, type: q.type })
  } catch { /* 忽略 */ }
  for (const p of listPapers(subjectId).slice(0, 12)) {
    let paper = null
    try { paper = loadPaper(p.id) } catch { continue }
    for (const q of paper?.questions ?? []) out.push({ uid: q.uid, stem: q.stem, type: q.type })
  }
  return out
}

/**
 * 试卷自己的题。新题卷把题快照存在 paper.questions 里，
 * 旧卷没有快照时回退到科目题库。 */
function paperBank(paper) {
  const own = Array.isArray(paper.questions) ? paper.questions : []
  let bank = []
  try { bank = subjectBank(paper.subject).bank } catch { bank = [] }
  if (!own.length) return bank
  const seen = new Set(own.map(q => q.uid))
  return [...own, ...bank.filter(q => !seen.has(q.uid))]
}

/* ───────── 响应 ───────── */
function json(status, value) {
  return new Response(JSON.stringify(value), {
    status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  })
}
function fail(status, message, extra = {}) {
  return json(status, { ok: false, message, ...extra })
}

/** 同源校验。 */
function originVerdict(request) {
  const site = request.headers.get('sec-fetch-site')
  if (site && !['same-origin', 'none'].includes(site)) return 'cross-site'
  const origin = request.headers.get('origin')
  if (origin && /^https?:/i.test(origin)) {
    try {
      const host = request.headers.get('host') || new URL(request.url).host
      if (new URL(origin).host !== host) return 'cross-origin'
    } catch { return 'bad-origin' }
  }
  return null
}

/* ───────── 动作 ───────── */

const actions = {
  async status() {
    reloadSubjects()
    const settings = getSettings()
    const ks = katex()
    const ls = latexStatus(settings.xelatexBin)
    return {
      ok: true,
      enabled: settings.enabled !== false,
      settings,
      workspace: WORKSPACE,
      toolsDir: TOOLS_DIR,
      engines: {
        chrome: Boolean(findChrome()),
        xelatex: ls.available,
        katex: ks.available,
      },
      subjects: listSubjects(),
    }
  },

  async setEnabled({ enabled }) {
    const settings = saveSettings({ enabled: Boolean(enabled) })
    return { ok: true, enabled: settings.enabled }
  },

  async saveSettings({ patch }) {
    if (!patch || typeof patch !== 'object') throw new Error('设置内容无效')
    const allowed = ['enabled', 'pdfEngine', 'xelatexBin', 'lastSubject', 'workspace', 'sessions', 'aiModel']
    const clean = {}
    for (const k of Object.keys(patch)) if (allowed.includes(k)) clean[k] = patch[k]
    return { ok: true, settings: saveSettings(clean) }
  },

  /* ── 模型设置 ── */
  async models() {
    const dm = services.defaultModel
    const llm = services.llm
    let current = null
    try { current = dm?.currentSelection?.() ?? null } catch { current = null }
    if (!llm) return { ok: true, available: false, current, providers: [], aiModel: getSettings().aiModel, resolved: resolveAiModel() }

    let providers = []
    try { providers = llm.listProviders() } catch { providers = [] }
    const out = []
    for (const p of providers) {
      try {
        const models = await llm.listModels(p.id)
        if (models?.length) {
          out.push({
            id: p.id, name: p.name ?? p.id,
            models: models.map(m => ({ id: m.id, name: m.name ?? m.id })),
          })
        }
      } catch { /* 跳过不可用 provider */ }
    }
    const sid = associatedSessionId()
    return {
      ok: true, available: out.length > 0, current, providers: out,
      aiModel: getSettings().aiModel ?? { mode: 'session' },
      resolved: resolveAiModel(),
      session: sid ? { id: sid, model: sessionModel(sid) } : null,
    }
  },

  async setAiModel({ mode, provider, model }) {
    const value = mode === 'custom'
      ? { mode: 'custom', provider: String(provider ?? ''), model: String(model ?? '') }
      : { mode: 'session' }
    if (value.mode === 'custom' && (!value.provider || !value.model)) throw new Error('请选择具体模型')
    const settings = saveSettings({ aiModel: value })
    return { ok: true, aiModel: settings.aiModel, resolved: resolveAiModel() }
  },

  async testAiModel() {
        const selection = requireModel()
    const text = await (services.complete ?? completeAi)(services.llm, selection, {
      system: '你是连通性测试助手，只按用户要求回复，不要解释。',
      prompt: '只回复两个字：正常',
      maxTokens: 16,
      temperature: 0,
      reasoningEffort: 'low',
    })
    return { ok: true, model: selection, text }
  },

  /* ── AI 审题（逐题判定，和出卷共用同一套审稿标准） ── */
  /**
   * 对已保存的卷子重跑一遍审稿，逐题给结论。
   * 不自动改题、不自动删题——只把「哪几道题有问题、什么问题」摆出来。
   */
  async aiReview({ paperId }) {
        const selection = requireModel()
    const paper = loadPaper(paperId)
    const { subject } = subjectBank(paper.subject)
    const bank = paperBank(paper)
    const byUid = new Map(bank.map(q => [q.uid, q]))
    const items = []
    for (const section of paper.sections ?? []) {
      for (const uid of section.items ?? []) {
        const q = byUid.get(uid)
        if (q) items.push(q)
      }
    }
    if (!items.length) throw new Error('这张卷没有可审的题目')

    const complete = services.complete ?? completeAi
    const signal = makeDeadline(3 * 60 * 1000)

    // 先跑程序审核（即时、免费）
    const profile = auditProfileOf(subject)
    const audit = auditBank(items, { subject: paper.subject, spec: subject, profile })

    // 再跑独立审稿
    let review = { passed: [], failed: [], suggestions: [] }
    let reviewError = ''
    if (reviewEnabled()) {
      try {
        review = await reviewQuestions({
          complete, llm: services.llm, selection, subject,
          questions: items, formulaFormat: subject.formulaFormat, signal,
        })
      } catch (error) { reviewError = String(error.message ?? error) }
    }

    const noOf = new Map(items.map((q, i) => [q.uid, i + 1]))
    const rows = items.map((q, i) => {
      const no = i + 1
      const failRow = review.failed.find(x => x.question.uid === q.uid)
      const hard = (audit.perItem?.[q.uid] ?? []).filter(x => x.severity === 'error')
      const warn = (audit.perItem?.[q.uid] ?? []).filter(x => x.severity === 'warn')
      const verdict = failRow || hard.length ? 'fail' : warn.length ? 'warn' : 'pass'
      return {
        no,
        uid: q.uid,
        type: q.type,
        kp: q.kp,
        stem: String(q.stem ?? '').slice(0, 160),
        verdict,
        hard: hard.map(x => x.message),
        warn: warn.map(x => x.message),
        review: failRow ? failRow.reasons.map(r => `${r.dimension}：${r.text}`) : [],
        note: failRow?.note ?? '',
      }
    })

    const failCount = rows.filter(r => r.verdict === 'fail').length
    const warnCount = rows.filter(r => r.verdict === 'warn').length

    // 一句话总结，给不点开详情的人看
    const summary = reviewError
      ? `程序审核：${audit.bySeverity.error} 项错误、${audit.bySeverity.warn} 项提醒；独立审稿失败（${reviewError.slice(0, 60)}）`
      : `共 ${items.length} 题：${items.length - failCount - warnCount} 题通过、${warnCount} 题有提醒、${failCount} 题需修改`

    return {
      ok: true,
      model: selection,
      checked: items.length,
      summary,
      rows,
      bySeverity: audit.bySeverity,
      suggestions: review.suggestions.slice(0, 20).map(s => (s.no ? `第 ${s.no} 题：` : '') + s.text),
      reviewError,
      text: [summary, '', ...rows.filter(r => r.verdict !== 'pass').map(r => [
        `第 ${r.no} 题（${r.kp}）`,
        ...r.hard.map(x => '  · 错误：' + x),
        ...r.review.map(x => '  · 审稿：' + x),
        ...r.warn.slice(0, 3).map(x => '  · 提醒：' + x),
      ].join('\n'))].join('\n'),
    }
  },

  async setModel({ provider, model }) {
    if (!services.defaultModel) throw new Error('宿主没有提供模型设置')
    if (!provider || !model) throw new Error('模型信息不完整')
    await services.defaultModel.saveSelection({ provider, model })
    return { ok: true, current: services.defaultModel.currentSelection?.() ?? { provider, model } }
  },

  /* ── 组卷：完整出题流水线 ── */
  /**
   * 出新题卷，六阶段：
   *   1. 蓝图：先定考点（章节/题型/难度/角度），不写题
   *   2. 命题：每个考点写一道题，绑定考点不跑偏
   *   3. 硬审：程序规则，error 直接打回重写
   *   4. 独立审稿：模型自己解一遍再核对答案，fail 才算不过
   *   5. 修一轮：审不过的先重写再审一次，还不过才丢
   *   6. 落卷：跨卷查重、算分、存盘
   *
   * 任何一阶段「少做题」都如实记进 gaps，不硬凑。
   *
   * 注意：GUI 不直接等这个函数返回。整个流程常超过 HTTP 连接能撑的时间
   * （实测 6 题约 4 分钟，20 题十几分钟），所以界面走 assembleStart/assemblePoll
   * 的后台任务 + 轮询，这个函数只负责真正干活。
   */
  async assemble({ subjectId, chapters = [], counts = {}, totalScore, order, difficulty = 0, version = 'teacher', customNote = '', setIndex = 0, totalSets = 1, onProgress = null, resumeRunId = '', shouldStop = null }) {
    requireEnabled()
    const selection = requireModel()

    const { subject, bank } = subjectBank(subjectId)
    const complete = services.complete ?? completeAi
    const say = (text, extra = {}) => { try { onProgress?.({ text, ...extra }) } catch { /* 忽略 */ } }
    // 题型定义（内置 + 本科目自定义）：蓝图、出题、审核、审稿、渲染都读它
    const typeMap = typeMapOf(subject)

    const spec = {
      ...subject,
      sections: subject.sections
        // 取消了单个题型 40 道的上限：题量由用户自己定，只做基本合法性校验
        .filter(sec => (Number(counts?.[sec.type]) || 0) > 0)
        .map(sec => ({
          ...sec,
          count: Math.max(0, Math.floor(Number(counts[sec.type]) || 0)),
          scorePer: Number(sec.scorePer) > 0 ? Number(sec.scorePer) : 1,
        })),
    }
    if (Array.isArray(order) && order.length) {
      const rank = new Map(order.map((t, i) => [t, i]))
      spec.sections.sort((a, b) => (rank.get(a.type) ?? 99) - (rank.get(b.type) ?? 99))
    }
    if (!spec.sections.length) throw new Error('至少要选一个题型')

    const wanted = {}
    for (const sec of spec.sections) wanted[sec.type] = Number(sec.count) || 0
    const wantedTotal = Object.values(wanted).reduce((a, b) => a + b, 0)
    if (Number(totalScore) > 0 && Number(totalScore) < wantedTotal) {
      throw new Error(`总分至少 ${wantedTotal} 分（每题至少 1 分）`)
    }

    const selected = (chapters ?? []).map(Number).filter(Boolean)
    const chapterList = (subject.chapters ?? []).filter(c => !selected.length || selected.includes(Number(c.chapter)))
    if (!chapterList.length) throw new Error('所选章节不存在')

    const report = { steps: [], dropped: [], repaired: 0, reviewed: 0 }

    /* ── 存档：拿现有的或新建一个 ── */
    /*
     * 断点续跑的全部逻辑就是这一段：
     *   1. 有 resumeRunId 就用它（用户点了「继续」）
     *   2. 没有就找同参数的未完成记录（自动续跑）
     *   3. 都没有才新建
     * 后面所有阶段都从 run 里读进度，做完一步写一次盘。
     */
    const params = {
      subjectId, chapters, counts, totalScore, difficulty, version, customNote, setIndex,
      title: totalSets > 1 ? `${subject.title} · 第 ${setIndex + 1} 套` : subject.title,
    }
    let run = null
    if (resumeRunId) run = loadRun(resumeRunId)
    if (!run) run = findResumable(params, subjectId)
    const resuming = Boolean(run && ((run.questions ?? []).length || (run.points ?? []).length))
    if (!run) run = createRun(params)
    run.status = 'running'
    run.error = ''
    run.stage = run.stage && resuming ? run.stage : 'blueprint'
    run.title = params.title
    run.wanted = Object.values(wantedOf(counts)).reduce((a, b) => a + b, 0)
    saveRun(run)

    if (resuming) {
      say(`接着上次跑：已经写好 ${(run.questions ?? []).length} 道题、${(run.points ?? []).length} 个考点`)
    }

    /** 进度上报：百分比只会往前走，不会倒退。 */
    const lastPercent = { v: Number(run.percent) || 0 }
    const emit = (stage, ratio, text) => {
      const p = percentOf(stage, ratio)
      lastPercent.v = Math.max(lastPercent.v, p)
      run.stage = stage
      run.percent = lastPercent.v
      say(text, { percent: lastPercent.v, stage, made: (run.questions ?? []).length, wanted: run.wanted })
    }

    const mark = (stage, detail) => {
      report.steps.push({ stage, at: Date.now(), ...detail })
      // STAGE_TEXT 的文案有的是字符串，有的是 (detail) => string
      const pick = (v) => {
        if (!v) return stage
        if (typeof v === 'function') {
          try { return String(v(detail)) } catch { return stage }
        }
        return String(v)
      }
      if (detail.status === 'start') emit(stage, 0, pick(STAGE_TEXT[stage]?.start))
      else if (detail.status === 'done') emit(stage, 1, pick(STAGE_TEXT[stage]?.done))
    }

    /** 用户按了停止：把已有的题收好，落一个不完整的卷。 */
    const stopRequested = () => Boolean(shouldStop?.())
    const savePartial = (reasonText) => {
      run.status = 'stopped'
      run.stoppedReason = reasonText
      saveRun(run)
    }

    /* ── 1. 蓝图 ── */
    let blueprint = { points: run.points ?? [], problems: run.problems ?? [] }
    if (!blueprint.points.length) {
      mark('blueprint', { status: 'start' })
      blueprint = await buildBlueprint({
        complete, llm: services.llm, selection, subject,
        chapters: chapterList.map(c => ({ chapter: c.chapter, title: c.title })),
        counts: wanted, difficulty, demand: customNote,
        bank, avoidStems: avoidStemsFromHistory(subjectId),
        typeMap,
        signal: makeDeadline(CALL_TIMEOUT_MS * 6),
      })
      if (!blueprint.points.length) {
        run.status = 'failed'
        run.error = '考点规划没有产出任何可用考点' + (blueprint.problems[0]?.reason ? '：' + blueprint.problems[0].reason : '')
        saveRun(run)
        throw new Error(run.error)
      }
      run.points = blueprint.points
      run.problems = blueprint.problems
      saveRun(run)
      mark('blueprint', { status: 'done', points: blueprint.points.length, problems: blueprint.problems.length })
    } else {
      // 续跑：蓝图已经在存档里，不再问模型
      say(`第 1 步沿用上次：${blueprint.points.length} 个考点已在存档里`)
      report.steps.push({ stage: 'blueprint', at: Date.now(), status: 'done', points: blueprint.points.length, resumed: true })
    }

    /* ── 2. 命题（跳过已经写过的考点） ── */
    const doneKeys = new Set((run.questions ?? []).map(q => pointKey({ type: q.type, chapter: q.chapter, kp: q.kp })))
    const todo = blueprint.points.filter(p => !doneKeys.has(pointKey(p)))
    mark('author', { status: 'start', points: todo.length })
    if (todo.length) {
      const authored = await authorQuestions({
        complete, llm: services.llm, selection, subject,
        points: todo,
        formulaFormat: subject.formulaFormat,
        demand: customNote,
        typeMap,
        signal: makeDeadline(ASSEMBLE_HARD_LIMIT_MS),
        shouldStop,
        onProgress: (done, total) => {
          emit('author', total ? done / total : 0, `第 2 步 / 5：按考点写题 ${done} / ${total} 道`)
        },
        // 每写完一小批就落盘 —— 被打断也不会白干
        onBatch: (fresh) => {
          run.questions.push(...fresh)
          saveRun(run)
          emit('author', todo.length ? Math.min(1, run.questions.length / Math.max(1, run.wanted || todo.length)) : 0,
            `第 2 步 / 5：已写好 ${run.questions.length} 道`)
        },
      })
      report.authoredFailed = authored.failed
      run.failedPoints = authored.failed.map(f => f.point)
      saveRun(run)
    }
    let items = run.questions ?? []
    mark('author', { status: 'done', made: items.length, failed: (run.failedPoints ?? []).length })
    if (!items.length) {
      run.status = 'failed'
      run.error = '模型没有写出一份可用的题目'
      saveRun(run)
      throw new Error(run.error + '，请重试')
    }

    if (stopRequested()) {
      savePartial('用户停止')
      throw new Error(`已停止：已保存 ${items.length} 道题，下次可以接着写`)
    }

    // 清掉之前留在 run 里的题，下面各阶段从 items 重新算（避免重复叠加）
    run.questions = items
    saveRun(run)

    /* ── 3. 硬审 + 打回重写 ── */
    mark('audit', { status: 'start', items: items.length })
    const profile = auditProfileOf(subject)
    const firstAudit = auditBank(items, { subject: subjectId, spec: subject, profile, typeMap })
    const badFirst = errorUids(firstAudit)
    if (badFirst.size) {
      const retryPoints = items.filter(q => badFirst.has(q.uid)).map(q => ({
        chapter: q.chapter,
        chapterTitle: q.chapterTitle,
        kp: q.kp,
        angle: q.aiAngle || '',
        type: q.type,
        difficulty: q.difficulty,
        retryHint: issueHint(firstAudit, q.uid),
      }))
      const again = await authorQuestions({
        complete, llm: services.llm, selection, subject,
        points: retryPoints,
        formulaFormat: subject.formulaFormat,
        demand: customNote,
        typeMap,
        signal: makeDeadline(CALL_TIMEOUT_MS * 6),
      })
      const keep = items.filter(q => !badFirst.has(q.uid))
      for (const q of again.questions) {
        const one = auditBank([q], { subject: subjectId, spec: subject, profile, typeMap })
        if (!errorUids(one).size) keep.push(q)
        else report.dropped.push({ stage: 'audit', kp: q.kp, reason: issueHint(one, q.uid) })
      }
      items = keep
    }
    mark('audit', { status: 'done', kept: items.length, dropped: report.dropped.length })
    if (!items.length) {
      run.status = 'failed'
      run.error = '硬性规则审核没有留下可用题目'
      saveRun(run)
      throw new Error(run.error + '，请重试')
    }

    /* ── 4. 独立审稿 ── */
    let reviewResult = { passed: [], failed: [], suggestions: [] }
    if (items.length && reviewEnabled()) {
      mark('review', { status: 'start', items: items.length })
      try {
        reviewResult = await reviewQuestions({
          complete, llm: services.llm, selection, subject,
          questions: items,
          formulaFormat: subject.formulaFormat,
          typeMap,
          signal: makeDeadline(ASSEMBLE_HARD_LIMIT_MS),
          onProgress: (done, total) => {
            emit('review', total ? done / total : 0, `第 4 步 / 5：独立审稿 ${done} / ${total} 道`)
          },
        })
        report.reviewed = reviewResult.passed.length + reviewResult.failed.length
      } catch (error) {
        // 审稿整段失败不影响出卷：题目保留，标记为未审
        report.reviewSkipped = String(error.message ?? error)
      }
      mark('review', { status: 'done', passed: reviewResult.passed.length, failed: reviewResult.failed.length })
    } else {
      reviewResult.passed = items.map(question => ({ question }))
    }

    let survivors = reviewResult.passed.map(x => x.question)

    /* ── 5. 修一轮再审 ── */
    if (reviewResult.failed.length) {
      mark('repair', { status: 'start', failed: reviewResult.failed.length })
      try {
        const repair = await repairQuestions({
          complete, llm: services.llm, selection, subject,
          failed: reviewResult.failed,
          formulaFormat: subject.formulaFormat,
          typeMap,
          signal: makeDeadline(ASSEMBLE_HARD_LIMIT_MS),
        })
        if (repair.recovered.length) {
          const second = await reviewQuestions({
            complete, llm: services.llm, selection, subject,
            questions: repair.recovered,
            formulaFormat: subject.formulaFormat,
            typeMap,
            signal: makeDeadline(ASSEMBLE_HARD_LIMIT_MS),
          })
          for (const row of second.passed) survivors.push(row.question)
          report.repaired = second.passed.length
          for (const row of second.failed) {
            report.dropped.push({ stage: 'review', kp: row.question.kp, reason: row.reasons.map(r => r.text).join('；').slice(0, 120) })
          }
        }
        for (const item of repair.stillFailed) {
          report.dropped.push({ stage: 'repair', kp: item.question.kp, reason: (item.repairError ?? '修复失败').slice(0, 120) })
        }
      } catch (error) {
        for (const item of reviewResult.failed) {
          report.dropped.push({ stage: 'review', kp: item.question.kp, reason: item.reasons.map(r => r.text).join('；').slice(0, 120) })
        }
        report.repairSkipped = String(error.message ?? error)
      }
      mark('repair', { status: 'done', recovered: report.repaired })
    }

    if (!survivors.length) {
      run.status = 'failed'
      run.error = '所有题目都没通过审稿'
      saveRun(run)
      throw new Error(run.error + '，请调整章节或补充说明后重试')
    }

    if (stopRequested()) {
      savePartial('用户停止')
      throw new Error(`已停止：已保存 ${survivors.length} 道题，下次可以接着写`)
    }

    /* ── 6. 跨卷查重 + 落卷 ── */
    const history = historyStems(subjectId)
    for (const issue of crossDuplicates(survivors, history)) {
      // 历史重复只降级提示，不丢题（考点可能本来就该重复考，交给用户判断）
      survivors = survivors.map(q => (q.uid === issue.uid ? { ...q, aiWarnings: [...(q.aiWarnings ?? []), issue.message] } : q))
    }

    // 题号、分值
    for (const [i, q] of survivors.entries()) {
      q.uid = `${subjectId}-ai-${Date.now().toString(36)}-${i}-${Math.random().toString(36).slice(2, 6)}`
      q.source = { paper: 'AI 生成', no: i + 1 }
    }

    const planMap = Number(totalScore) > 0 ? buildScorePlan(spec.sections, Number(totalScore), typeMap) : new Map()
    const sections = []
    for (const sec of spec.sections) {
      const mine = survivors.filter(q => q.type === sec.type)
      const scores = (planMap.get(sec.type) ?? []).slice(0, mine.length)
      const per = Number(sec.scorePer) || 1
      while (scores.length < mine.length) scores.push(per)
      for (const [i, q] of mine.entries()) q.score = scores[i]
      sections.push({
        type: sec.type,
        label: sec.label ?? sec.type,
        instruction: sec.instruction ?? '',
        scorePer: scores[0] ?? per,
        scoreEach: scores,
        scoreTotal: scores.reduce((a, b) => a + b, 0),
        count: mine.length,
        requested: Number(sec.count) || 0,
        items: mine.map(q => q.uid),
      })
    }

    const totalCount = sections.reduce((n, sec) => n + sec.count, 0)
    const computedScore = sections.reduce((n, sec) => n + (sec.scoreTotal ?? 0), 0)
    const gaps = sections
      .filter(sec => sec.count < sec.requested)
      .map(sec => ({ type: sec.type, label: sec.label, requested: sec.requested, made: sec.count, missing: sec.requested - sec.count }))

    mark('save', { status: 'start' })
    emit('save', 0.3, '第 6 步 / 6：算分与落卷')

    const title = totalSets > 1 ? `${subject.title} · 第 ${setIndex + 1} 套` : subject.title
    const paper = {
      id: `${subjectId}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      subject: subjectId,
      title,
      duration: subject.duration,
      calculator: subject.calculator,
      note: subject.note,
      totalScore: computedScore,
      totalCount,
      version,
      seed: `${Date.now()}-${setIndex}`,
      sections,
      questions: survivors,
      gaps,
      rejected: report.dropped,
      reviewNotes: reviewResult.suggestions.slice(0, 30),
      pipeline: report,
      revision: 1,
      createdAt: new Date().toISOString(),
      setIndex,
      totalSets,
      customNote: String(customNote ?? ''),
      aiGenerated: true,
      auditErrors: 0,
      runId: run.runId,
    }
    attachModel(paper)
    savePaper(paper)

    const finalAudit = auditBank(survivors, { subject: subjectId, spec: subject, profile, typeMap })
    paper.auditErrors = finalAudit.bySeverity.error
    savePaper(paper)

    // 落卷成功 → 存档标记为完成，下次不会再问「要不要继续」
    run.status = 'done'
    run.percent = 100
    run.stage = 'save'
    run.paperId = paper.id
    run.questions = survivors
    saveRun(run)
    emit('save', 1, `完成：${totalCount} 题 / ${computedScore} 分`)

    return {
      ok: true, paper,
      audit: { ok: finalAudit.ok, bySeverity: finalAudit.bySeverity, issues: finalAudit.issues.filter(x => x.severity === 'error') },
      blocked: false,
      gaps,
      dropped: report.dropped,
      repaired: report.repaired,
      reviewed: report.reviewed,
      runId: run.runId,
      truncated: gaps.length > 0,
    }
  },

  /* ── 后台出卷：开始 + 轮询 + 停止 + 续跑 ── */
  /**
   * 开始一次出卷。立刻返回 jobId，真正的活挂在后台跑。
   * 界面每秒 poll 一次拿进度，这样长任务不会被 HTTP 超时掐断。
   *
   * 同一个参数如果上次没做完，会自动接着上次的跑（不需要用户点任何东西）。
   */
  async assembleStart(params = {}) {
    requireEnabled()
    const selection = requireModel()
    sweepJobs()

    // 同一个科目同时只允许一个出卷任务，否则两边会互相覆盖存档
    for (const [, j] of jobs) {
      if (j.status === 'running' && j.kind === 'assemble' && j.subjectId === String(params.subjectId ?? '')) {
        return { ok: true, jobId: j.id, sets: j.totalSets, alreadyRunning: true, text: j.text }
      }
    }

    const sets = Math.max(1, Math.min(6, Number(params.sets) || 1))
    const job = newJob('assemble')
    job.sets = []
    job.subjectId = String(params.subjectId ?? '')
    job.totalSets = sets
    job.percent = 0
    job.stage = 'blueprint'
    job.made = 0
    job.wanted = Object.values(wantedOf(params.counts)).reduce((a, b) => a + b, 0)
    job.stopRequested = false
    job.text = `准备出 ${sets} 套…`

    // 后台跑，不 await
    void (async () => {
      const made = []
      try {
        for (let i = 0; i < sets; i += 1) {
          const tag = sets > 1 ? `（第 ${i + 1} / ${sets} 套）` : ''
          const res = await actions.assemble({
            ...params,
            setIndex: i,
            totalSets: sets,
            shouldStop: () => job.stopRequested,
            onProgress: p => {
              job.text = `${tag}${p.text}`
              if (typeof p.percent === 'number') {
                // 多套时整体百分比要摊开：第 i 套占 [i/sets, (i+1)/sets]
                const base = (i / sets) * 100
                job.percent = Math.round(base + (p.percent / sets))
              }
              if (typeof p.stage === 'string') job.stage = p.stage
              if (typeof p.made === 'number') job.made = Number(p.made)
              if (typeof p.wanted === 'number' && p.wanted > 0) job.wanted = Number(p.wanted)
            },
          })
          made.push(res)
          job.sets.push({
            paperId: res.paper.id, title: res.paper.title,
            totalCount: res.paper.totalCount, totalScore: res.paper.totalScore,
            gaps: res.gaps, dropped: res.dropped, repaired: res.repaired, reviewed: res.reviewed,
            pipeline: res.paper.pipeline,
          })
        }
        job.result = {
          papers: made.map(r => r.paper),
          sets: job.sets,
          totalCount: made.reduce((n, r) => n + r.paper.totalCount, 0),
        }
        job.status = 'done'
        job.percent = 100
        job.text = `完成：${made.length} 套，共 ${job.result.totalCount} 题`
      } catch (error) {
        const msg = String(error?.message ?? error)
        // 用户主动停止不算失败，存档还在，下次能接着跑
        if (job.stopRequested || msg.startsWith('已停止')) {
          job.status = 'stopped'
          job.text = msg
        } else {
          job.status = 'failed'
          job.error = msg
          job.text = '失败：' + msg
        }
      } finally {
        job.finishedAt = Date.now()
      }
    })()

    return { ok: true, jobId: job.id, sets }
  },

  /** 查一次进度。running 时只返回阶段文字与百分比，done 时带完整结果。 */
  async assemblePoll({ jobId }) {
    const job = jobs.get(String(jobId ?? ''))
    if (!job) throw new Error('任务不存在或已过期，请重新生成')
    const elapsed = Math.round((Date.now() - job.startedAt) / 1000)
    // 剩余时间用吞吐量外推：已经写了 made 道用了 elapsed 秒
    let eta = null
    if (job.status === 'running' && job.made > 0 && job.wanted > job.made) {
      const perQ = elapsed / job.made
      eta = Math.round(perQ * (job.wanted - job.made))
    }
    return {
      ok: true,
      jobId: job.id,
      status: job.status,
      text: job.text,
      error: job.error,
      percent: Number(job.percent) || 0,
      stage: job.stage ?? '',
      made: Number(job.made) || 0,
      wanted: Number(job.wanted) || 0,
      eta,
      elapsed,
      ...(job.status === 'done' ? job.result : {}),
    }
  },

  /** 请求停止：当前这一批写完后退出，已完成的题保留在存档里。 */
  async assembleStop({ jobId }) {
    const job = jobs.get(String(jobId ?? ''))
    if (!job) throw new Error('任务不存在或已过期')
    if (job.status !== 'running') return { ok: true, status: job.status, text: '任务已经结束了' }
    job.stopRequested = true
    job.text = '正在停止：把已经写好的题存好…'
    return { ok: true, status: 'stopping', text: job.text }
  },

  /** 这个科目有没有没做完的卷（界面用来显示「继续上次」）。 */
  async resumeInfo({ subjectId = '' } = {}) {
    return { ok: true, runs: resumableList(subjectId), all: listRuns().length }
  },

  /** 丢弃一份存档（用户点「重新开始」）。 */
  async dropResume({ runId }) {
    const ok = dropRun(String(runId ?? ''))
    return { ok, message: ok ? '已丢弃这份未完成的记录' : '记录不存在' }
  },

  /* ── 诊断：单独跑一次蓝图，看耗时（界面不暴露，只给排查用） ── */
  async diagBlueprint({ subjectId, chapters = [], counts = {}, difficulty = 2 }) {
        const selection = requireModel()
    const { subject, bank } = subjectBank(subjectId)
    const chapterList = (subject.chapters ?? []).filter(c => !chapters.length || chapters.includes(Number(c.chapter)))
    const t0 = Date.now()
    const bp = await buildBlueprint({
      complete: services.complete ?? completeAi, llm: services.llm, selection, subject,
      chapters: chapterList.map(c => ({ chapter: c.chapter, title: c.title })),
      counts, difficulty, demand: '', bank, avoidStems: [],
    })
    return {
      ok: true, ms: Date.now() - t0, points: bp.points.length,
      problems: bp.problems,
      list: bp.points.map(p => `第${p.chapter}章 ${p.type} ${p.difficulty} | ${p.kp}`),
      model: selection,
    }
  },

  /* ── 试卷列表 ── */
  async papers({ subjectId }) {
    return { ok: true, papers: listPapers(subjectId ?? '').slice(0, 20) }
  },

  async deletePaper({ paperId }) {
    requireEnabled()
    return deletePaper(paperId)
  },

  /* ── 换题 ── */
  async swapCandidates({ paperId, uid }) {
    const paper = loadPaper(paperId)
    const bank = paperBank(paper)
    const pos = findPaperItem(paper, uid)
    if (!pos) throw new Error('这道题不在当前试卷里')
    return {
      ok: true,
      current: bank.find(q => q.uid === uid) ?? null,
      candidates: candidatesFor({ bank, paper, sectionIndex: pos.sectionIndex, itemIndex: pos.itemIndex, limit: 15 }),
    }
  },

  async swapQuestion({ paperId, uid, newUid }) {
    requireEnabled()
    const paper = loadPaper(paperId)
    const bank = paperBank(paper)
    const pos = findPaperItem(paper, uid)
    if (!pos) throw new Error('这道题不在当前试卷里')
    const result = swapOne({ bank, paper, sectionIndex: pos.sectionIndex, itemIndex: pos.itemIndex, pickUid: newUid })
    if (!result.ok) throw new Error(result.reason)
    paper.sections[pos.sectionIndex].items[pos.itemIndex] = newUid
    paper.revision = (paper.revision ?? 1) + 1
    paper.updatedAt = new Date().toISOString()
    savePaper(paper)
    return { ok: true, paperId: paper.id, uid: newUid }
  },

  /* ── 分享包 ── */
  async share({ paperId, withPdf = true }) {
    requireEnabled()
    const paper = loadPaper(paperId)
    const { subject } = subjectBank(paper.subject)
    const bank = paperBank(paper)
    const dir = outputDir(subject.name)
    return buildSharePackage({ paper, bank, subject, withPdf: withPdf !== false, outDir: dir })
  },

  /* ── AI 出题（单题型，入库用） ── */
  /**
   * 走同一条流水线：先规划考点，再按考点命题，硬审 + 独立审稿 + 修一轮。
   * 和出卷共用规则，只是不组卷、直接入库。
   */
  async aiGenerate({ subjectId, chapters = [], type = 'single', count = 4, difficulty = 2, demand = '' }) {
    requireEnabled()
    const selection = requireModel()
    const { subject, bank } = subjectBank(subjectId)
    const complete = services.complete ?? completeAi
    const signal = makeDeadline(CALL_TIMEOUT_MS * 6)

    const selected = (chapters ?? []).map(Number).filter(Boolean)
    const chapterList = (subject.chapters ?? []).filter(c => !selected.length || selected.includes(Number(c.chapter)))
    if (!chapterList.length) throw new Error('所选章节不存在')

    const want = Math.max(1, Math.floor(Number(count) || 4))
    const typeMap = typeMapOf(subject)
    const blueprint = await buildBlueprint({
      complete, llm: services.llm, selection, subject,
      chapters: chapterList.map(c => ({ chapter: c.chapter, title: c.title })),
      counts: { [type]: want },
      difficulty, demand, bank,
      avoidStems: avoidStemsFromHistory(subjectId),
      typeMap,
      signal,
    })
    if (!blueprint.points.length) throw new Error('考点规划没有产出可用考点')

    const authored = await authorQuestions({
      complete, llm: services.llm, selection, subject,
      points: blueprint.points,
      formulaFormat: subject.formulaFormat,
      demand, typeMap, signal,
    })
    if (!authored.questions.length) throw new Error('没有生成有效题目')

    const profile = auditProfileOf(subject)
    const audit = auditBank(authored.questions, { subject: subjectId, spec: subject, profile, typeMap })
    const blocked = errorUids(audit)
    let accepted = authored.questions.filter(x => !blocked.has(x.uid))
    const rejected = authored.questions.filter(x => blocked.has(x.uid))

    // 独立审稿
    let reviewNotes = []
    let reviewDropped = []
    if (accepted.length && reviewEnabled()) {
      try {
        const rv = await reviewQuestions({
          complete, llm: services.llm, selection, subject,
          questions: accepted, formulaFormat: subject.formulaFormat, typeMap, signal,
        })
        const kept = rv.passed.map(x => x.question)
        for (const row of rv.failed) {
          // 修一轮
          try {
            const repair = await repairQuestions({
              complete, llm: services.llm, selection, subject,
              failed: [row], formulaFormat: subject.formulaFormat, typeMap, signal,
            })
            if (repair.recovered.length) {
              const second = await reviewQuestions({
                complete, llm: services.llm, selection, subject,
                questions: repair.recovered, formulaFormat: subject.formulaFormat, typeMap, signal,
              })
              for (const ok of second.passed) kept.push(ok.question)
              for (const bad of second.failed) reviewDropped.push({ kp: bad.question.kp, reason: bad.reasons.map(r => r.text).join('；') })
            } else {
              reviewDropped.push({ kp: row.question.kp, reason: row.reasons.map(r => r.text).join('；') })
            }
          } catch { reviewDropped.push({ kp: row.question.kp, reason: row.reasons.map(r => r.text).join('；') }) }
        }
        reviewNotes = rv.suggestions.map(s => s.text).slice(0, 20)
        accepted = kept
      } catch { /* 审稿失败不影响入库，题目保留 */ }
    }

    const token = `ai-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
    aiPending.set(token, { subjectId, items: accepted, createdAt: Date.now() })

    // 预览用的 HTML：公式在 Host 端渲染好，客户端直接显示，不会露出 LaTeX 源码
    const decorateItem = q => ({
      ...q,
      key: q.uid,
      stemHtml: renderMixed(q.stem),
      optionsHtml: (q.options ?? []).map(o => renderMixed(o)),
      answerHtml: renderMixed(Array.isArray(q.answer) ? q.answer.join('、') : String(q.answer ?? '')),
      analysisHtml: renderMixed(q.analysis ?? ''),
      pitfallHtml: renderMixed(q.pitfall ?? ''),
    })

    return {
      ok: true, token, model: selection,
      generated: authored.questions.length,
      accepted: accepted.length,
      rejected: rejected.length + reviewDropped.length,
      items: accepted.map(decorateItem),
      rejectedItems: rejected.map(decorateItem),
      issues: audit.issues.filter(x => x.severity === 'error').slice(0, 20),
      reviewDropped,
      suggestions: reviewNotes,
      points: blueprint.points.length,
    }
  },

  async aiGenerateCommit({ subjectId, token }) {
    requireEnabled()
    const job = aiPending.get(String(token ?? ''))
    if (!job) throw new Error('生成结果已过期，请重新生成')
    const subject = requireSubject(subjectId)
    const existing = getBank(subjectId) ?? []
    const merged = { version: 1, subject: subjectId, generatedAt: new Date().toISOString(), items: [...existing, ...job.items] }
    writeFileSync(join(subject.baseDir, 'bank.json'), JSON.stringify(merged, null, 2) + '\n', 'utf8')
    reloadSubjects()
    aiPending.delete(token)
    return { ok: true, added: job.items.length, total: merged.items.length }
  },

  /* ── 预览 ── */
  async previewPaper({ paperId, version }) {
    const paper = loadPaper(paperId)
    const { subject } = subjectBank(paper.subject)
    const bank = paperBank(paper)
    const v = version ?? paper.version ?? 'teacher'
    const k = katex()
    const html = renderPaper(paper, bank, subject, {
      version: v,
      showAnswers: v === 'teacher',
      formulaFormat: subject.formulaFormat,
      katexJs: k.js, katexCss: k.css, katexAutoRender: k.autoRender,
      customNote: paper.customNote,
      interactive: true,
      typeMap: typeMapOf(subject),
    })
    return { ok: true, html, version: v, title: paper.title }
  },

  /* ── 导出 ── */
  async export({ paperId, version, engine }) {
    requireEnabled()
    const paper = loadPaper(paperId)
    const { subject } = subjectBank(paper.subject)
    const bank = paperBank(paper)
    const settings = getSettings()
    const v = version ?? paper.version ?? 'teacher'
    const showAnswers = v === 'teacher'

    const dir = outputDir(subject.name)
    // 标题里常已含科目名，去掉前缀避免文件名重复
    const rawTitle = String(paper.title ?? subject.title)
    const content = rawTitle.startsWith(subject.name)
      ? rawTitle.slice(subject.name.length).replace(/^[\s·:：_-]+/, '') || '试卷'
      : rawTitle
    const name = outputFileName({ subject: subject.name, content, version: v === 'teacher' ? '教师版' : '学生版' })
    // 先写临时文件，成功后再覆盖同名旧文件（同一份卷反复导出不累积 _2/_3）
    const tmp = join(dir, name.slice(0, -4) + '.' + Date.now() + '.tmp.pdf')

    let chosen = String(engine ?? settings.pdfEngine ?? 'auto').toLowerCase()
    if (chosen === 'auto') {
      chosen = subject.formulaFormat === 'latex' && latexStatus(settings.xelatexBin).available ? 'xelatex' : 'chrome'
    }

    let result
    if (chosen === 'xelatex') {
      const workDir = makeWorkDir('tex')
      result = await renderWithXeLaTeX(paper, bank, subject, join(workDir, 'out.pdf'), {
        version: v, showAnswers, xelatexBin: settings.xelatexBin, customNote: paper.customNote,
      })
      if (result.ok) {
        const bytes = readFileSync(join(workDir, 'out.pdf'))
        writeFileSync(tmp, bytes)
        result = { ok: true, bytes: bytes.length, engine: 'xelatex' }
      }
      dropDir(workDir)
      if (!result.ok) {
        // 降级 Chrome
        result = await exportChrome(paper, bank, subject, tmp, v, showAnswers)
        if (result.ok) result.warning = 'XeLaTeX 不可用，已用 Chrome 导出'
      }
    } else {
      result = await exportChrome(paper, bank, subject, tmp, v, showAnswers)
    }
    if (!result.ok) {
      try { unlinkSync(tmp) } catch {}
      throw new Error(result.reason)
    }
    const committed = commitOutput(dir, name, tmp)

    return { ok: true, pdfPath: committed.target, bytes: result.bytes, engine: result.engine, warning: result.warning, replaced: committed.removed }
  },

  /* ── 批量导出当前科目全部试卷 ── */
  async exportBatch({ subjectId, version }) {
    requireEnabled()
    const subject = requireSubject(subjectId)
    const v = version ?? 'teacher'
    const papers = listPapers(subjectId).slice().sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)))
    if (!papers.length) throw new Error('这个科目还没有试卷')
    const results = []
    for (const p of papers) {
      try {
        const r = await actions.export({ paperId: p.id, version: v })
        results.push({ paperId: p.id, title: p.title, ok: true, pdfPath: r.pdfPath, bytes: r.bytes })
      } catch (e) {
        results.push({ paperId: p.id, title: p.title, ok: false, error: String(e?.message ?? e) })
      }
    }
    const ok = results.filter(r => r.ok).length
    return { ok: true, dir: outputDir(subject.name), total: results.length, okCount: ok, failed: results.length - ok, results }
  },

  /* ── 打开输出文件夹（本机文件管理器） ── */
  async openFolder({ subjectId }) {
    const subject = subjectId ? requireSubject(subjectId) : null
    const dir = subject ? outputDir(subject.name) : WORKSPACE
    try { mkdirSync(dir, { recursive: true }) } catch {}
    const plat = platform()
    const cmd = plat === 'win32' ? 'explorer.exe' : plat === 'darwin' ? 'open' : 'xdg-open'
    await new Promise((resolve) => {
      try {
        // explorer.exe 即使成功打开也会返回非零退出码，这里忽略退出码，只看是否成功启动
        const child = execFile(cmd, [dir], { windowsHide: false }, () => resolve(true))
        child.on('error', () => resolve(true))
        setTimeout(() => resolve(true), 1500)
      } catch (e) { resolve(true) }
    })
    return { ok: true, dir }
  },
  /* ── 知识点读取（预渲染公式） ── */
  async cards({ subjectId, chapter, level, query }) {
    const subject = requireSubject(subjectId)
    const data = subject.cards
    if (!data) return { ok: true, flat: true, chapters: [], cards: [], totals: { chapters: 0, cards: 0 }, empty: true }

    const meta = cardsMeta(subject)
    const flat = meta.flat
    const q = String(query ?? '').trim().toLowerCase()

    let chapters = data.chapters ?? []
    if (!flat && chapter) chapters = chapters.filter(c => Number(c.no) === Number(chapter))

    const flatCards = []
    for (const ch of chapters) {
      for (const card of ch.cards ?? []) {
        if (level && card.level !== level) continue
        if (q) {
          const hay = `${card.name} ${card.what} ${card.symbols} ${card.pitfall} ${(card.formula ?? []).join(' ')}`.toLowerCase()
          if (!hay.includes(q)) continue
        }
        flatCards.push(decorateCard(card, ch, subject))
      }
    }

    return {
      ok: true,
      flat,
      chapters: flat ? [] : (data.chapters ?? []).map(c => ({
        no: c.no, title: c.title, count: (c.cards ?? []).length,
      })),
      cards: flatCards,
      totals: data.totals ?? { chapters: chapters.length, cards: flatCards.length },
    }
  },

  /* ── 知识点生成 ── */
  async generateCards({ subjectId, demand = '', useImport = true, chapters: onlyChapters, mode = 'all' }) {
    requireEnabled()
    const subject = requireSubject(subjectId)
    const flat = cardsMeta(subject).flat

    const batchName = latestBatchName(subject.name)
    let generated = null
    let source = 'bank'

    // 优先用导入的 MinerU 产物
    if (useImport && batchName) {
      const r = readAny(join(importDir(subject.name), batchName))
      if (r.ok && r.blocks.length) {
        generated = cardsFromBlocks(r.blocks, { title: '正文', maxCards: 300 })
        source = 'import'
      }
    }
    // 没有导入产物就从题库反推
    if (!generated || !generated.length) {
      generated = cardsFromBank(subject.items)
      source = 'bank'
    }
    if (!generated.length) throw new Error('没有可用于生成知识点的材料（题库为空，且导入目录没有 MinerU 产物）')

    alignChapters(generated, subject.chapters ?? [])

    const selected = mode === 'chapters' && !flat && Array.isArray(onlyChapters) && onlyChapters.length
      ? new Set(onlyChapters.map(Number))
      : null

    if (selected) {
      generated = generated.filter(ch => selected.has(Number(ch.no)))
      if (!generated.length) throw new Error('所选章节没有可生成的材料')
    }

    let finalChapters
    if (selected && Array.isArray(subject.cards?.chapters) && subject.cards.chapters.length) {
      // 只替换选中的章节，其他章节原样保留
      const keep = subject.cards.chapters.filter(ch => !selected.has(Number(ch.no)))
      finalChapters = mergeChapters([...keep, ...generated])
    } else {
      finalChapters = mergeChapters(generated)
    }

    const file = makeCardsFile(subject.id, finalChapters)
    file.demand = demand
    file.source = source
    file.issues = selfCheckCards(finalChapters).slice(0, 100)
    const path = saveCards(subject.id, file)
    return {
      ok: true, mode: selected ? 'chapters' : 'all',
      totals: file.totals, source, path, chapterCount: finalChapters.length,
      issues: file.issues.slice(0, 20),
    }
  },

  /* ── 知识点导出 ── */
  async exportCards({ subjectId, chapter, level, query, scope, bare }) {
    requireEnabled()
    const subject = getSubject(subjectId)
    if (!subject?.cards) throw new Error('该科目还没有知识点卡片')
    const { buildCardsHtml } = await import('./cards.js')
    const k = katex()
    const flat = cardsMeta(subject).flat
    const html = buildCardsHtml(subject, { chapter, level, query, scope, bare: Boolean(bare) }, {
      katexJs: k.js, katexCss: k.css, katexAutoRender: k.autoRender,
    })
    const dir = outputDir(subject.name)
    const suffix = !flat && scope === 'chapter' && chapter ? `第${String(chapter).padStart(2, '0')}章` : '整本'
    const prefix = bare ? '知识点_纯卡片' : '知识点'
    const name = outputFileName({ subject: subject.name, content: `${prefix}_${suffix}`, version: '' })
    // 同上：先写临时文件，成功才覆盖同名旧文件
    const tmp = join(dir, name.slice(0, -4) + '.' + Date.now() + '.tmp.pdf')
    const result = await htmlToPdf(html, tmp)
    if (!result.ok) {
      try { unlinkSync(tmp) } catch {}
      throw new Error(result.reason)
    }
    const committed = commitOutput(dir, name, tmp)
    return { ok: true, pdfPath: committed.target, bytes: result.bytes, bare: Boolean(bare), replaced: committed.removed }
  },

  /* ── 知识点删除 → 回收站 ── */
  async deleteCard({ subjectId, cardId }) {
    requireEnabled()
    return deleteCard(subjectId, cardId)
  },

  /* ── 删除整章 → 回收站 ── */
  async deleteChapter({ subjectId, chapterNo }) {
    requireEnabled()
    return deleteChapter(subjectId, chapterNo)
  },

  /* ── 删除当前科目全部知识点 → 回收站 ── */
  async deleteAllCards({ subjectId }) {
    requireEnabled()
    return deleteAllCards(subjectId)
  },

  /* ── 重命名知识点 / 章节 ── */
  async renameCard({ subjectId, cardId, name }) {
    requireEnabled()
    return renameCard(subjectId, cardId, name)
  },

  async updateCard({ subjectId, cardId, patch }) {
    requireEnabled()
    return updateCard(subjectId, cardId, patch)
  },

  async cardDetail({ subjectId, cardId }) {
    const subject = getSubject(subjectId)
    if (!subject?.cards) throw new Error('该科目还没有知识点卡片')
    for (const ch of subject.cards.chapters ?? []) {
      const card = (ch.cards ?? []).find(c => c.id === cardId)
      if (card) return { ok: true, card, chapter: { no: ch.no, title: ch.title } }
    }
    throw new Error('卡片不存在')
  },

  /* ── AI 清洗一章知识点（先预览，不写入） ── */
  async aiCleanCards({ subjectId, chapterNo }) {
        const selection = requireModel()
    const subject = getSubject(subjectId)
    if (!subject?.cards) throw new Error('该科目还没有知识点卡片')
    const ch = (subject.cards.chapters ?? []).find(c => Number(c.no) === Number(chapterNo))
    if (!ch) throw new Error('章节不存在')
    const allCards = ch.cards ?? []
    const cards = allCards.slice(0, 20)
    if (!cards.length) throw new Error('这一章没有卡片')
    const untouched = allCards.slice(20)

    const prompt = [
      `科目：${subject.name}`,
      `章节：第 ${ch.no} 章 ${ch.title}`,
      '下面是这一章的知识点卡片 JSON。',
      '请清洗：合并重复/同义卡片；修正标题（去掉「笔记/关键词/题12/正文」等噪声）；五段内容保持完整；公式保持 LaTeX；不要编造原文没有的知识。',
      '只输出 JSON，格式：{"cards":[{"name":"","level":"A|B|C","what":"","formula":[""],"symbols":"","howto":[""],"pitfall":""}]}',
      '```json',
      JSON.stringify(cards.map(c => ({
        name: c.name, level: c.level, what: c.what,
        formula: c.formula ?? [], symbols: c.symbols ?? '',
        howto: c.howto ?? [], pitfall: c.pitfall ?? '',
      })), null, 1),
      '```',
    ].join('\n')

    const text = await (services.complete ?? completeAi)(services.llm, selection, {
      system: '你是严谨的学科知识点编辑。只依据输入内容整理，不编造。只输出合法 JSON。',
      prompt,
      maxTokens: 8000,
      temperature: 0.1,
      reasoningEffort: 'low',
    })
    let parsed
    try {
      const cleaned = text.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '').trim()
      const start = cleaned.indexOf('{')
      const end = cleaned.lastIndexOf('}')
      parsed = JSON.parse(cleaned.slice(start, end + 1))
    } catch {
      throw new Error('模型返回的不是合法 JSON，请重试或换模型')
    }
    const out = Array.isArray(parsed?.cards) ? parsed.cards : []
    if (!out.length) throw new Error('模型没有返回卡片')
    return {
      ok: true, chapterNo: Number(chapterNo), chapterTitle: ch.title,
      before: allCards.length, after: out.length + untouched.length,
      cards: [...out.slice(0, 40), ...untouched], model: selection,
      cleanedPart: cards.length,
    }
  },

  async aiCleanApply({ subjectId, chapterNo, cards }) {
    requireEnabled()
    if (!Array.isArray(cards) || !cards.length) throw new Error('没有可写入的卡片')
    return replaceChapterCards(subjectId, chapterNo, cards)
  },

  async renameChapter({ subjectId, chapterNo, title }) {
    requireEnabled()
    return renameChapter(subjectId, chapterNo, title)
  },

  /* ── 出卷章节重命名 / 移除 ── */
  async renameSubjectChapter({ subjectId, chapterNo, title }) {
    requireEnabled()
    return renameSubjectChapter(subjectId, chapterNo, title)
  },

  async deleteSubjectChapter({ subjectId, chapterNo }) {
    requireEnabled()
    return deleteSubjectChapter(subjectId, chapterNo)
  },

  /* ── 题型：新增 / 改名改分 / 删除 / 排序 ── */
  async types({ subjectId }) {
    return listTypes(subjectId)
  },

  async addType({ subjectId, input }) {
    requireEnabled()
    return addSubjectType(subjectId, input ?? {})
  },

  async updateType({ subjectId, typeId, patch }) {
    requireEnabled()
    return updateSubjectType(subjectId, typeId, patch ?? {})
  },

  async deleteType({ subjectId, typeId }) {
    requireEnabled()
    return deleteSubjectType(subjectId, typeId)
  },

  /* ── 重命名科目 ── */
  async renameSubject({ subjectId, name }) {
    requireEnabled()
    return renameSubject(subjectId, name)
  },

  /* ── 回收站 ── */
  async recycle({ action, file }) {
    return recycle(action, file)
  },

  /* ── 科目 ── */
  async createSubject({ input }) {
    const res = createSubject(input ?? {})
    return { ok: true, ...res, subjects: listSubjects() }
  },

  async deleteSubject({ subjectId }) {
    return { ok: true, ...deleteSubject(subjectId), subjects: listSubjects() }
  },

  /* ── 导入 ── */

  /**
   * 检查导入：题库 JSON 或 MinerU 产物目录。
   * 只读，不写盘。
   */
  async importInspect({ subjectId, importType, path }) {
    const subject = requireSubject(subjectId)
    const p = String(path ?? '').trim()
    if (!p) throw new Error('请填写路径')
    if (!existsSync(p)) throw new Error('路径不存在')

    const kind = detectImportKind(p, importType)
    const token = `imp-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`

    if (kind === 'bank') {
      let json
      try {
        const text = readFileSync(p, 'utf8')
        json = JSON.parse(text)
      } catch (e) { throw new Error('文件不是合法 JSON：' + e.message) }
      const items = Array.isArray(json) ? json : Array.isArray(json.items) ? json.items : null
      if (!items) throw new Error('缺少 items 数组')

      const accepted = []
      const issues = []
      const seen = new Set()
      const existing = new Set(subject.items.map(q => q.uid))
      for (let i = 0; i < items.length; i += 1) {
        const raw = items[i]
        if (!raw || typeof raw !== 'object') { issues.push({ uid: `#${i + 1}`, code: 'IMPORT_NOT_OBJECT', severity: 'error', message: '不是对象' }); continue }
        const uid = String(raw.uid ?? '').trim()
        if (!uid) { issues.push({ uid: `#${i + 1}`, code: 'IMPORT_NO_UID', severity: 'error', message: '缺 uid' }); continue }
        if (seen.has(uid)) { issues.push({ uid, code: 'IMPORT_DUP_UID', severity: 'error', message: '文件内 uid 重复' }); continue }
        if (existing.has(uid)) { issues.push({ uid, code: 'IMPORT_EXISTS', severity: 'warn', message: '题库已有，跳过' }); continue }
        seen.add(uid)
        const one = auditBank([{ ...raw, uid, subject: subjectId }], { subject: subjectId, spec: subject, typeMap: typeMapOf(subject) })
        const errs = one.issues.filter(x => x.severity === 'error')
        for (const e of one.issues) issues.push({ uid, code: e.code, severity: e.severity, message: e.message })
        if (errs.length) continue
        accepted.push({ ...raw, uid, subject: subjectId })
      }
      pending.set(token, { kind: 'bank', subjectId, items: accepted, createdAt: Date.now() })
      return {
        ok: true, token, batch: '题库', itemCount: accepted.length,
        summary: `接受 ${accepted.length} / ${items.length} 题`,
        accepted: accepted.length, issues: issues.slice(0, 100),
      }
    }

    // 任意格式的文件/目录：不认识的也归档，绝不因为格式拒绝导入
    const r = readAny(p)
    const stats = summarizeIngest(r)
    if (!r.ok && !(r.files ?? []).length) {
      return { ok: false, message: r.reason ?? '这个路径里没有可导入的内容', token: null, kind: r.kind }
    }
    pending.set(token, {
      kind: 'doc', subjectId, path: p, blocks: r.blocks, sourceKind: r.kind,
      files: r.files, pendingFiles: r.pending, createdAt: Date.now(),
    })
    const parts = []
    if (stats.title || stats.text) parts.push(`${stats.title} 个标题、${stats.text} 段正文`)
    if (stats.equation) parts.push(`${stats.equation} 个公式`)
    if (stats.table) parts.push(`${stats.table} 个表格`)
    if (stats.pendingCount) parts.push(`${stats.pendingCount} 个文件已归档待解析`)
    return {
      ok: true, token, batch: safeName(basename(p), 30),
      blockCount: r.blocks.length, stats,
      kind: r.kind, kindLabel: describeKind(r.kind),
      files: (r.files ?? []).map(f => ({ name: f.name, kind: f.kind, blocks: f.blocks })),
      pendingFiles: r.pending ?? [],
      summary: parts.length ? `读到 ${parts.join('，')}` : '已归档，但没有可直接读取的文本',
      accepted: r.blocks.length,
      issues: (r.dropped ?? []).map(d => ({ uid: d.name, code: 'IMPORT_STORED', severity: 'warn', message: d.reason })),
    }
  },

  /** 确认导入：题库并入 bank.json；文档产物复制到导入目录。 */
  async importCommit({ subjectId, token }) {
    requireEnabled()
    const job = pending.get(String(token ?? ''))
    if (!job) throw new Error('导入会话已过期，请重新检查')
    const subject = requireSubject(subjectId)

    if (job.kind === 'bank') {
      if (!job.items.length) throw new Error('没有可写入的题目')
      const existing = getBank(subjectId) ?? []
      const merged = { version: 1, subject: subjectId, generatedAt: new Date().toISOString(), items: [...existing, ...job.items] }
      const target = join(subject.baseDir, 'bank.json')
      writeFileSync(target, JSON.stringify(merged, null, 2) + '\n', 'utf8')
      reloadSubjects()
      pending.delete(token)
      return { ok: true, message: `已导入 ${job.items.length} 题，现有 ${merged.items.length} 题` }
    }

    // 文档：复制到 <科目>_导入/<批次>/。**全部文件都复制**，不只 md/json，
    // 因为用户可能丢进来 docx、pdf、图片甚至压缩包，归档完整才谈得上追溯。
    const src = job.path
    const hash = importHash(src)
    const dup = findDuplicateBatch(subject.name, hash)
    if (dup) {
      pending.delete(token)
      return { ok: true, duplicate: true, batch: dup.batch, message: `这份资料已经导入过（批次 ${dup.batch}），已跳过` }
    }
    const batchName = `doc-${new Date().toISOString().slice(0, 10)}-${Math.random().toString(36).slice(2, 5)}`
    const dir = makeImportBatch(subject.name, batchName)
    let copied = 0
    let skipped = 0
    // 单文件上限，太大的跳过而不是把磁盘写满
    const MAX_COPY = 200 * 1024 * 1024
    const copyOne = (from, toName) => {
      try {
        const st = statSync(from)
        if (!st.isFile() || st.size > MAX_COPY) { skipped += 1; return }
        writeFileSync(join(dir, toName), readFileSync(from))
        copied += 1
      } catch { skipped += 1 }
    }
    if (existsSync(src) && statSync(src).isFile()) {
      copyOne(src, basename(src))
    } else if (existsSync(src)) {
      // 目录：递归复制，但跳过本插件自己写的 _blocks/_import，避免嵌套累加
      const walkCopy = (d, rel) => {
        let entries = []
        try { entries = readdirSync(d, { withFileTypes: true }) } catch { return }
        for (const e of entries) {
          if (e.name.startsWith('.')) continue
          if (e.name === '_blocks.json' || e.name === '_import.json') continue
          const from = join(d, e.name)
          const relName = rel ? `${rel}/${e.name}` : e.name
          if (e.isDirectory()) {
            try { mkdirSync(join(dir, relName), { recursive: true }) } catch {}
            walkCopy(from, relName)
          } else {
            copyOne(from, relName)
          }
        }
      }
      walkCopy(src, '')
    }
    // 记录一份归一化块，生成知识点时直接用（避免二次解析）
    writeFileSync(join(dir, '_blocks.json'), JSON.stringify({ source: job.sourceKind, blocks: job.blocks }, null, 2) + '\n', 'utf8')
    writeFileSync(join(dir, '_import.json'), JSON.stringify({
      hash, source: src, createdAt: new Date().toISOString(),
      kind: job.sourceKind, pendingFiles: job.pendingFiles ?? [],
    }, null, 2) + '\n', 'utf8')
    pending.delete(token)
    const extra = skipped ? `，${skipped} 个跳过（过大或读不到）` : ''
    const waitParse = (job.pendingFiles ?? []).length
      ? `；其中 ${job.pendingFiles.length} 个文件要等 MinerU 解析后才能生成知识点`
      : ''
    return {
      ok: true,
      message: `已保存导入批次 ${batchName}（${copied} 个文件${extra}）${waitParse}`,
      copied, skipped, pendingFiles: job.pendingFiles ?? [],
    }
  },
}

/* ───────── 辅助 ───────── */

function findPaperItem(paper, uid) {
  for (let s = 0; s < (paper.sections ?? []).length; s += 1) {
    const i = (paper.sections[s].items ?? []).indexOf(uid)
    if (i >= 0) return { sectionIndex: s, itemIndex: i }
  }
  return null
}

function decorateCard(card, chapter, subject) {
  // 知识点卡片的公式一律是 LaTeX（与科目的题面公式载体无关），统一走 KaTeX
  const fmt = renderMixed
  const formulaHtml = (card.formula ?? []).map(f => renderTex(f, { display: true }))
  return {
    id: card.id,
    name: card.name,
    level: card.level,
    whatHtml: fmt(card.what ?? ''),
    formulaHtml,
    symbolsHtml: fmt(card.symbols ?? ''),
    howtoHtml: (card.howto ?? []).map(s => fmt(s)),
    pitfallHtml: fmt(card.pitfall ?? ''),
  }
}

/* ───────── 分值自动分配 ───────── */

/** 内置题型的默认分值权重；自定义题型用「要不要评分点」类推。 */
const TYPE_WEIGHT = {
  single: 1, multiple: 1.2, judge: 0.8, fill: 1.1,
  calc: 3, essay: 2.4, comp: 5,
}

/**
 * 题型权重：内置按表，自定义按「有评分点 → 2.4，纯答案 → 1」。
 * 只有总分没有逐题分值时用。
 */
function weightOf(type, typeMap) {
  if (TYPE_WEIGHT[type]) return TYPE_WEIGHT[type]
  const def = typeMeta(typeMap, type)
  return def?.rubric ? 2.4 : 1
}

/**
 * 只给总分，按题型权重把分数摊到每道题。
 * 先保证每题至少 1 分，剩余分数按「题量 × 题型权重」分配。
 * @returns Map<type, number[]>
 */
function buildScorePlan(sections, totalScore, typeMap) {
  const active = sections.filter(s => Number(s.count) > 0)
  const totalCount = active.reduce((n, s) => n + Number(s.count), 0)
  const total = Math.round(Number(totalScore) || 0)
  if (!active.length) return new Map()
  if (total < totalCount) throw new Error(`总分至少 ${totalCount} 分（每题至少 1 分）`)

  let remaining = total - totalCount
  const weights = active.map(s => Number(s.count) * weightOf(s.type, typeMap))
  const sumW = weights.reduce((a, b) => a + b, 0) || 1
  const raw = weights.map(w => remaining * w / sumW)
  const extra = raw.map(Math.floor)
  let assigned = extra.reduce((a, b) => a + b, 0)
  const remainders = raw
    .map((v, i) => ({ i, frac: v - extra[i] }))
    .sort((a, b) => b.frac - a.frac)
  let k = 0
  while (assigned < remaining) {
    extra[remainders[k % remainders.length].i] += 1
    assigned += 1
    k += 1
  }

  const plan = new Map()
  active.forEach((s, i) => {
    const n = Number(s.count)
    const bonus = extra[i]
    const base = Math.floor(bonus / n)
    const plus = bonus - base * n
    plan.set(s.type, Array.from({ length: n }, (_, j) => 1 + base + (j < plus ? 1 : 0)))
  })
  return plan
}

/* ───────── 章节对齐 / 合并 ───────── */

function normChapterTitle(title) {
  return String(title ?? '')
    .replace(/^第[一二三四五六七八九十百\d]+[章节]\s*/, '')
    .replace(/[\s：:、]+/g, '')
    .trim()
}

/** 把生成出来的章节序号对齐到科目定义的章节（按标题匹配）。 */
function alignChapters(generated, subjectChapters) {
  if (!Array.isArray(subjectChapters) || subjectChapters.length < 2) return
  const used = new Set()
  for (const ch of generated) {
    const key = normChapterTitle(ch.title)
    const hit = key
      ? subjectChapters.find(c => {
          const other = normChapterTitle(c.title)
          return other && (other === key || key.includes(other) || other.includes(key))
        })
      : null
    if (hit && !used.has(Number(hit.chapter))) {
      ch.no = Number(hit.chapter)
      used.add(ch.no)
      if (!ch.title) ch.title = hit.title
    }
  }
  generated.sort((a, b) => Number(a.no) - Number(b.no))
}

/** 同序号章节合并；只有发生合并时才重排卡片编号。 */
function mergeChapters(list) {
  const map = new Map()
  const multi = new Set()
  for (const ch of list) {
    const no = Number(ch.no) || 0
    if (!map.has(no)) {
      map.set(no, { ...ch, cards: [...(ch.cards ?? [])], quickref: [...(ch.quickref ?? [])] })
    } else {
      const base = map.get(no)
      base.cards.push(...(ch.cards ?? []))
      base.quickref.push(...(ch.quickref ?? []))
      if (!base.title && ch.title) base.title = ch.title
      multi.add(no)
    }
  }
  const out = [...map.values()].sort((a, b) => Number(a.no) - Number(b.no))
  for (const ch of out) {
    if (multi.has(Number(ch.no))) {
      ch.cards = ch.cards.map((card, i) => ({ ...card, id: `ch${ch.no}-${String(i + 1).padStart(2, '0')}` }))
    }
    ch.quickref = ch.quickref.slice(0, 30)
  }
  return out
}

/** 计算一次导入的内容指纹（路径 + 关键文件内容）。 */
function importHash(src) {
  const h = createHash('sha256')
  try {
    if (statSync(src).isFile()) {
      h.update(readFileSync(src))
    } else {
      const names = readdirSync(src).filter(n => n.toLowerCase().endsWith('.md') || (n.toLowerCase().endsWith('.json') && n.toLowerCase().includes('content_list'))).sort()
      for (const name of names) {
        h.update(name)
        h.update(readFileSync(join(src, name)))
      }
    }
  } catch { /* 读不到就用路径指纹 */ }
  return h.digest('hex')
}

function findDuplicateBatch(subjectName, hash) {
  for (const item of listImportBatches(subjectName)) {
    try {
      const meta = JSON.parse(readFileSync(join(item.path, '_import.json'), 'utf8'))
      if (meta.hash === hash) return item
    } catch {
      // 旧批次没有 _import.json：按目录内容现算一次
      try { if (importHash(item.path) === hash) return item } catch { /* 跳过 */ }
    }
  }
  return null
}

/** 自动判断导入的是题库 JSON 还是 MinerU 解析产物。 */
function detectImportKind(p, hint) {
  if (hint === 'bank') return 'bank'
  if (hint && hint !== 'auto') return 'doc'
  try {
    const st = statSync(p)
    if (st.isDirectory()) return 'doc'
    const ext = extname(p).toLowerCase()
    if (ext === '.md') return 'doc'
    if (ext === '.json') {
      if (/content_list/i.test(basename(p))) return 'doc'
      try {
        const json = JSON.parse(readFileSync(p, 'utf8'))
        if (Array.isArray(json?.items)) return 'bank'
        if (Array.isArray(json) || Array.isArray(json?.blocks)) return 'doc'
      } catch { return 'bank' }
      return 'bank'
    }
  } catch { /* 落到 doc */ }
  return 'doc'
}

/** 从 MinerU 块里识别章目录：只认一级标题或「第 X 章」，且至少 2 章。 */
function deriveChapters(blocks) {
  const out = []
  const seen = new Set()
  for (const b of blocks ?? []) {
    if (b.type !== 'title') continue
    const raw = String(b.text ?? '').trim()
    if (!raw) continue
    const chapterLike = /^第[一二三四五六七八九十百\d]+章/.test(raw) || Number(b.level) === 1
    if (!chapterLike) continue
    const title = raw.replace(/^第[一二三四五六七八九十百\d]+章\s*/, '').trim() || raw
    const key = title.replace(/\s+/g, '')
    if (!key || seen.has(key)) continue
    seen.add(key)
    out.push({ no: out.length + 1, title })
  }
  return out.length >= 2 ? out : []
}

/** 从题库反推章节（导入题库后用）。 */
function deriveChaptersFromItems(items) {
  const map = new Map()
  for (const q of items ?? []) {
    const no = Number(q.chapter) || 0
    if (no <= 0 || map.has(no)) continue
    map.set(no, String(q.chapterTitle ?? '').trim() || `第 ${no} 章`)
  }
  return [...map.entries()].sort((a, b) => a[0] - b[0]).map(([no, title]) => ({ no, title }))
}

/* ───────── 会话内导入：自动分类科目 ───────── */

const SUBJECT_HINTS = {
  gaoshu: ['高等数学', '高数', '微积分', '极限', '导数', '微分', '不定积分', '定积分', '级数', '洛必达', '中值定理', '原函数', '函数'],
  wuji: ['无机化学', '化学', '摩尔', '焓', '熵', '吉布斯', '电极', '氧化还原', '原子结构', '分子结构', '晶体', '配合物', '沉淀', '酸碱', '平衡常数', '反应速率', '气体'],
}

function classifySubject(text, subjects) {
  const t = String(text ?? '').replace(/\s+/g, '')
  let best = null
  for (const s of subjects) {
    let score = 0
    if (t.includes(String(s.name ?? '').replace(/\s+/g, ''))) score += 30
    for (const kw of SUBJECT_HINTS[s.id] ?? []) {
      let at = 0
      while (true) {
        const idx = t.indexOf(kw, at)
        if (idx < 0) break
        score += 1
        at = idx + kw.length
        if (score > 400) break
      }
    }
    for (const ch of s.chapters ?? []) {
      const title = String(ch.title ?? '').replace(/\s+/g, '')
      if (title && t.includes(title)) score += 3
    }
    if (!best || score > best.score) best = { id: s.id, name: s.name, score, tie: false }
    else if (score === best.score) best.tie = true
  }
  return best
}

function latestBatchName(subjectName) {
  const list = listImportBatches(subjectName)
  if (!list.length) return null
  return list.sort((a, b) => String(b.batch).localeCompare(String(a.batch)))[0].batch
}

/** Chrome 导出。 */
async function exportChrome(paper, bank, subject, target, version, showAnswers) {
  const k = katex()
  const html = renderPaper(paper, bank, subject, {
    version, showAnswers,
    formulaFormat: subject.formulaFormat,
    katexJs: k.js, katexCss: k.css, katexAutoRender: k.autoRender,
    customNote: paper.customNote,
    typeMap: typeMapOf(subject),
  })
  return htmlToPdf(html, target)
}

/* ───────── 路由 ───────── */
const pending = new Map()
const aiPending = new Map()

async function handleRpc(request) {
  if (request.method !== 'POST') return fail(405, '请使用 POST')
  const denied = originVerdict(request)
  if (denied) return fail(403, '拒绝跨站操作')
  const ct = (request.headers.get('content-type') || '').split(';')[0].trim().toLowerCase()
  if (ct !== 'application/json') return fail(403, '请求必须是 JSON')

  let body
  try { body = await request.json() } catch { return fail(400, '请求体不是合法 JSON') }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return fail(400, '请求必须是对象')

  const action = String(body.action ?? '')
  const handler = actions[action]
  if (!handler) return fail(404, `不支持的操作：${action}`)

  const always = ['status', 'setEnabled', 'saveSettings', 'models', 'setModel', 'setAiModel', 'testAiModel', 'aiReview', 'previewPaper', 'papers', 'swapCandidates', 'cardDetail', 'aiGenerate', 'assembleStart', 'assemblePoll', 'assembleStop', 'resumeInfo', 'dropResume', 'importInspect']
  if (!isEnabled() && !always.includes(action)) {
    return fail(423, '任务已关闭', { disabled: true })
  }
  try {
    return json(200, await handler(body.payload ?? {}))
  } catch (e) {
    return fail(400, e instanceof Error ? e.message : String(e))
  }
}

/* ───────── 注册 ───────── */
export function apply(ctx, config = {}) {
  // 首次运行写入默认设置
  const current = getSettings()
  if (current.__initialized !== true) {
    saveSettings({
      enabled: typeof config.enabled === 'boolean' ? config.enabled : current.enabled,
      pdfEngine: config.pdfEngine || current.pdfEngine,
      __initialized: true,
    })
  }
  ensureWorkspace()
  purgeRecycle()
  reloadSubjects()
  try { services.llm = ctx.get?.('llm') ?? null } catch { services.llm = null }
  try { services.defaultModel = ctx.get?.('agentDefaultModel') ?? null } catch { services.defaultModel = null }
  try { services.agents = ctx.get?.('agents') ?? null } catch { services.agents = null }
  try { services.sessions = ctx.get?.('sessions') ?? null } catch { services.sessions = null }

  ctx.inject(['connection'], host => {
    const fetchFace = host.connection?.fetch
    if (!fetchFace?.register) {
      ctx.logger?.warn?.('[dsh-quiz-studio] 宿主没有 connection.fetch，浏览器界面不可用')
      return
    }
    host.effect?.(() => () => {}, 'dsh-quiz-studio.routes')
    fetchFace.register({
      path: ROUTE,
      methods: ['POST', 'OPTIONS'],
      requestBody: 'buffered',
      fetch: request => handleRpc(request),
    })
  })

  if (ctx.tools?.register) registerTools(ctx)
  ctx.logger?.info?.('[dsh-quiz-studio] 已加载')
}

/* ───────── 工具 ───────── */
function registerTools(ctx) {
  const textOut = (schema, render) => ({ schema, render: (_a, v) => [{ type: 'text', text: render(v) }] })

  ctx.tools.register({
    name: 'quiz_subjects',
    description: 'List subjects available to the 自学出题 plugin with chapter list and question counts. 中文：列出自学出题里的科目、章节与题量。',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: textOut({
      type: 'object',
      properties: { subjects: { type: 'array', items: { type: 'object', additionalProperties: true } } },
      additionalProperties: true,
    }, v => (v.subjects ?? []).map(s => `- ${s.id}（${s.name}）${s.total} 题 · ${s.chapters.length} 章`).join('\n') || '没有科目'),
    async execute() {
      return { subjects: listSubjects() }
    },
  })

  ctx.tools.register({
    name: 'quiz_assemble',
    description: 'Assemble a paper from the reviewed bank and save it. 中文：按科目与题量从已审题库组卷并保存。',
    parameters: {
      type: 'object',
      properties: {
        subjectId: { type: 'string' },
        chapters: { type: 'array', items: { type: 'integer' } },
        counts: { type: 'object', additionalProperties: true },
        scores: { type: 'object', additionalProperties: true },
        totalScore: { type: 'integer', description: '只给总分，按题型自动分配每题分值' },
        version: { type: 'string', enum: ['teacher', 'student'] },
      },
      required: ['subjectId'],
      additionalProperties: false,
    },
    output: textOut({
      type: 'object',
      properties: { paperId: { type: 'string' }, title: { type: 'string' }, totalScore: { type: 'number' }, totalCount: { type: 'integer' }, blocked: { type: 'boolean' } },
      required: ['paperId'],
      additionalProperties: true,
    }, v => `已组卷「${v.title}」：${v.totalCount} 题 / ${v.totalScore} 分，编号 ${v.paperId}`),
    async execute(args) {
      const r = await actions.assemble({
        subjectId: args.subjectId, chapters: args.chapters ?? [],
        counts: args.counts, scores: args.scores, totalScore: args.totalScore,
        version: args.version ?? 'teacher',
      })
      return {
        paperId: r.paper.id, title: r.paper.title,
        totalScore: r.paper.totalScore, totalCount: r.paper.totalCount, blocked: r.blocked,
      }
    },
  })

  ctx.tools.register({
    name: 'quiz_import',
    description: 'Import a MinerU output (folder / full.md / content_list.json) or a question-bank JSON in chat, auto-detecting the subject. 中文：在会话里导入资料或题库，自动归类到科目，并自动识别章节。',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '文件或目录的绝对路径' },
        subjectId: { type: 'string', description: '可选。不填则按内容自动判断科目' },
        dryRun: { type: 'boolean', description: '只检测科目与格式，不写入' },
      },
      required: ['path'],
      additionalProperties: false,
    },
    output: textOut({
      type: 'object',
      properties: {
        ok: { type: 'boolean' }, subjectId: { type: 'string' }, subjectName: { type: 'string' },
        kind: { type: 'string' }, chapters: { type: 'integer' }, message: { type: 'string' },
        needSubject: { type: 'boolean' }, candidates: { type: 'array', items: { type: 'object', additionalProperties: true } },
      },
      required: ['ok'],
      additionalProperties: true,
    }, v => v.needSubject
      ? '无法自动判断科目：' + (v.candidates ?? []).map(s => s.name).join(' / ') + '。请指定 subjectId 后重试。'
      : v.ok
        ? `已导入「${v.subjectName}」（${v.kind}）：${v.message}${v.chapters ? '；自动识别 ' + v.chapters + ' 章' : ''}${v.note ? '；' + v.note : ''}`
        : v.message || '导入失败'),
    async execute(args) {
      const p = String(args.path ?? '').trim()
      if (!p) throw new Error('请填写路径')
      if (!existsSync(p)) throw new Error('路径不存在')

      const kind = detectImportKind(p)
      let classifyText = p
      let blocks = null

      if (kind === 'doc') {
        const r = readAny(p)
        if (!r.ok) throw new Error(r.reason)
        blocks = r.blocks
        classifyText += '\n' + blocks.slice(0, 300).map(b => b.text ?? '').join('\n').slice(0, 30000)
      } else {
        try {
          const json = JSON.parse(readFileSync(p, 'utf8'))
          const items = Array.isArray(json) ? json : (json.items ?? [])
          classifyText += '\n' + items.slice(0, 100).map(q => `${q.stem ?? ''} ${q.kp ?? ''} ${q.chapterTitle ?? ''}`).join('\n')
        } catch { /* 交给后面的导入检查报错 */ }
      }

      const subjects = listSubjects()
      let subjectId = String(args.subjectId ?? '').trim()
      let via = subjectId ? 'explicit' : ''
      if (!subjectId) {
        const bound = sessionSubject()
        if (bound && getSubject(bound)) { subjectId = bound; via = 'session' }
      }
      if (!subjectId) {
        const hit = classifySubject(classifyText, subjects)
        if (hit && hit.score >= 3 && !hit.tie) { subjectId = hit.id; via = 'auto' }
      }
      if (!subjectId) {
        return {
          ok: false, needSubject: true, kind,
          candidates: subjects.map(s => ({ id: s.id, name: s.name })),
          message: '无法自动判断科目，请指定 subjectId',
        }
      }
      const subject = requireSubject(subjectId)

      if (args.dryRun) {
        return {
          ok: true, subjectId, subjectName: subject.name, kind, dryRun: true, via,
          message: '仅检测，未写入',
        }
      }

      const insp = await actions.importInspect({ subjectId, path: p })
      if (!insp.ok) throw new Error(insp.message)
      const cm = await actions.importCommit({ subjectId, token: insp.token })
      const sessionBound = bindSession(subjectId)

      // 章节自动识别：科目还没有章节时写入
      let chapters = 0
      const fresh = getSubject(subjectId)
      if (fresh && !(fresh.chapters ?? []).length) {
        const derived = kind === 'doc' ? deriveChapters(blocks ?? []) : deriveChaptersFromItems(fresh.items ?? [])
        if (derived.length) {
          setSubjectChapters(subjectId, derived, true)
          chapters = derived.length
        }
      }

      return {
        ok: true, subjectId, subjectName: fresh?.name ?? subject.name,
        kind, chapters, message: cm.message, summary: insp.summary ?? '',
        chapterConfidence: chapters >= 2 ? 'high' : 'none',
        note: chapters >= 2 ? '' : '未识别到可靠章节目录，按不分章处理',
        via, sessionBound,
      }
    },
  })

  ctx.tools.register({
    name: 'quiz_bind',
    description: 'Bind the current chat session to one 自学出题 subject, so later imports in this session default to it. 中文：把当前会话绑定到某个科目，之后导入默认进这个科目。',
    parameters: {
      type: 'object',
      properties: {
        subjectId: { type: 'string', description: '科目 id；留空并传 clear 可解绑' },
        clear: { type: 'boolean', description: '清除当前会话绑定' },
      },
      additionalProperties: false,
    },
    output: textOut({
      type: 'object',
      properties: {
        ok: { type: 'boolean' }, cleared: { type: 'boolean' },
        subjectId: { type: 'string' }, subjectName: { type: 'string' },
      },
      required: ['ok'],
      additionalProperties: true,
    }, v => v.ok
      ? (v.cleared ? '已解除当前会话的科目绑定' : `当前会话已绑定「${v.subjectName}」`)
      : '绑定失败'),
    async execute(args) {
      const sid = currentSessionId()
      if (!sid) throw new Error('当前没有可绑定的会话')
      const sessions = { ...(getSettings().sessions ?? {}) }
      if (args.clear) {
        delete sessions[sid]
        saveSettings({ sessions })
        return { ok: true, cleared: true }
      }
      const id = String(args.subjectId ?? '').trim()
      if (!id) throw new Error('请提供 subjectId')
      const s = getSubject(id)
      if (!s) throw new Error('科目不存在')
      sessions[sid] = { subjectId: id, updatedAt: new Date().toISOString() }
      saveSettings({ sessions, lastSubject: id })
      return { ok: true, subjectId: id, subjectName: s.name }
    },
  })

  ctx.tools.register({
    name: 'quiz_export',
    description: 'Export a saved paper to PDF on disk. 中文：把已保存的试卷导出为教师版或学生版 PDF。',
    parameters: {
      type: 'object',
      properties: { paperId: { type: 'string' }, version: { type: 'string', enum: ['teacher', 'student'] } },
      required: ['paperId'],
      additionalProperties: false,
    },
    output: textOut({
      type: 'object',
      properties: { pdfPath: { type: 'string' }, engine: { type: 'string' }, bytes: { type: 'integer' } },
      required: ['pdfPath'],
      additionalProperties: true,
    }, v => `PDF 已生成（${v.engine}，${Math.round((v.bytes ?? 0) / 1024)} KB）：${v.pdfPath}`),
    async execute(args) {
      return actions.export({ paperId: args.paperId, version: args.version })
    },
  })
  ctx.tools.register({
    name: 'quiz_share',
    description: 'Export a saved paper as a share package (zip containing self-contained HTML + PDF). 中文：把一张试卷打成分享包（含可直接打开的 HTML 与 PDF）。',
    parameters: {
      type: 'object',
      properties: {
        paperId: { type: 'string' },
        withPdf: { type: 'boolean', description: '是否附带 PDF，默认 true' },
      },
      required: ['paperId'],
      additionalProperties: false,
    },
    output: textOut({
      type: 'object',
      properties: { zipPath: { type: 'string' }, bytes: { type: 'integer' } },
      required: ['zipPath'],
      additionalProperties: true,
    }, v => `分享包已生成（${Math.round((v.bytes ?? 0) / 1024)} KB）：${v.zipPath}`),
    async execute(args) {
      return actions.share({ paperId: args.paperId, withPdf: args.withPdf !== false })
    },
  })

  ctx.tools.register({
    name: 'quiz_ai_generate',
    description: 'Generate brand-new exam questions with the AI model (not sampled from the bank), audit them, and add the accepted ones to the subject bank. 中文：让模型出新题并过审后加入题库。',
    parameters: {
      type: 'object',
      properties: {
        subjectId: { type: 'string' },
        chapters: { type: 'array', items: { type: 'integer' } },
        type: { type: 'string', description: '题型 id（内置 single/multiple/judge/fill/calc/essay/comp，或科目自定义题型）' },
        count: { type: 'integer', description: '题量，默认 4，不设上限' },
        difficulty: { type: 'integer', description: '1 基础 / 2 中等 / 3 较难' },
        demand: { type: 'string' },
        commit: { type: 'boolean', description: '默认 true：通过审核的题直接入库' },
      },
      required: ['subjectId'],
      additionalProperties: false,
    },
    output: textOut({
      type: 'object',
      properties: {
        ok: { type: 'boolean' }, generated: { type: 'integer' },
        accepted: { type: 'integer' }, rejected: { type: 'integer' }, added: { type: 'integer' },
      },
      required: ['generated'],
      additionalProperties: true,
    }, v => `AI 出题：生成 ${v.generated} 道，过审 ${v.accepted} 道${v.rejected ? `，拦下 ${v.rejected} 道` : ''}${v.added ? `，已入库 ${v.added} 道` : ''}`),
    async execute(args) {
      const res = await actions.aiGenerate({
        subjectId: args.subjectId, chapters: args.chapters ?? [],
        type: args.type ?? 'single', count: args.count ?? 4,
        difficulty: args.difficulty ?? 2, demand: args.demand ?? '',
      })
      if (args.commit !== false && res.token) {
        const cm = await actions.aiGenerateCommit({ subjectId: args.subjectId, token: res.token })
        return { ...res, added: cm.added, total: cm.total }
      }
      return res
    },
  })
}

/** 测试专用：注入假服务，避免真实调用模型。 */
export function __setServices(patch = {}) {
  Object.assign(services, patch)
}

export { actions, handleRpc, paperBank }


