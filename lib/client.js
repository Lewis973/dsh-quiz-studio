// dsh-quiz-studio 浏览器半（1.0.9）。
// 布局：左上角只有科目按钮 → 点击弹出横向选择条 → 选中自动收回；
//       左侧竖排 出卷 / 知识点 / 导入；右侧全部是内容区。
window.__ModuleLoader__.load({
  id: 'dsh-quiz-studio',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useState, useEffect, useRef, useMemo, useCallback } = React

    const RPC = '/api/dsh-quiz-studio/rpc'
    const PANEL_KEY = 'dsh-quiz-studio.workbench'

    const TYPE_LABEL = {
      single: '单选题', multiple: '多选题', judge: '判断题',
      fill: '填空题', calc: '计算题', essay: '论述题', comp: '综合题',
    }
    const TYPE_ORDER = ['single', 'multiple', 'judge', 'fill', 'calc', 'essay', 'comp']
    const DIFF_LABEL = { 0: '不限', 1: '基础', 2: '中等', 3: '较难' }

    /** 出题流水线的六个阶段，显示在结果区顶部。 */
    const STAGE_LABEL = [
      ['blueprint', '规划考点', '1'],
      ['author', '按考点写题', '2'],
      ['audit', '规则审核', '3'],
      ['review', '独立审稿', '4'],
      ['repair', '存疑重写', '5'],
      ['save', '落卷', '6'],
    ]

    /**
     * 六个阶段在总进度里各占的区间，必须与后端 storage.js 的 STAGE_RANGE 一致。
     * 分段进度条按这些边界画：段宽固定，填充只在该段内增长。
     */
    const STAGE_RANGE = {
      blueprint: [0, 10], author: [10, 60], audit: [60, 70],
      review: [70, 95], repair: [95, 99], save: [99, 100],
    }

    /* ───────── 图标 ───────── */
    function Icon({ name, size = 18 }) {
      const P = {
        quiz: ['M4 4h9l4 4v12H4z', 'M13 4v4h4', 'M8 12h6M8 16h4'],
        book: ['M3 5h7l2 2h9v12H3z', 'M3 5v14'],
        paper: ['M5 3h9l5 5v13H5z', 'M14 3v5h5', 'M8 13h8M8 17h5'],
        import: ['M12 3v10m-4-4 4 4 4-4', 'M4 15v4h16v-4'],
        plus: ['M12 5v14M5 12h14'],
        down: ['m6 9 6 6 6-6'],
        chev: ['m9 6 6 6-6 6'],
        check: ['m5 12 4 4L19 6'],
        warn: ['M12 4 2 20h20z', 'M12 10v4M12 17h.01'],
        info: ['M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20Z', 'M12 11v6M12 7h.01'],
        close: ['m6 6 12 12M18 6 6 18'],
        drag: ['M9 5h.01M15 5h.01M9 12h.01M15 12h.01M9 19h.01M15 19h.01'],
        refresh: ['M20 7a9 9 0 1 0 1 8', 'M20 2v5h-5'],
        folder: ['M3 5h7l2 3h9v12H3z'],
        left: ['m14 6-6 6 6 6'],
        right: ['m10 6 6 6-6 6'],
        trash: ['M3 6h18M9 6V3h6v3M5 6l1 15h12l1-15'],
      }
      const d = P[name] || P.info
      return h('svg', {
        width: size, height: size, viewBox: '0 0 24 24', fill: 'none',
        stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round',
        'aria-hidden': true, focusable: false,
      }, d.map((p, i) => h('path', { key: i, d: p })))
    }

    /* ───────── 基础控件 ───────── */
    function Btn({ children, icon, variant, className, ...p }) {
      return h('button', { type: 'button', ...p, className: ['sq-btn', variant && `sq-btn-${variant}`, className].filter(Boolean).join(' ') },
        icon ? h(Icon, { name: icon, size: 15 }) : null, children)
    }
    function Note({ tone = 'info', children }) {
      if (!children) return null
      return h('div', { className: `sq-note sq-note-${tone}`, role: tone === 'error' ? 'alert' : 'status', 'aria-live': tone === 'error' ? 'assertive' : 'polite' },
        h(Icon, { name: tone === 'error' ? 'warn' : tone === 'success' ? 'check' : 'info', size: 14 }),
        h('span', null, children))
    }
    function Spin({ text }) {
      return h('span', { className: 'sq-spin', role: 'status', 'aria-live': 'polite' }, h('span', { className: 'sq-spin-dot' }), text)
    }

    /* ───────── 轻量右键菜单 ───────── */
    function CtxMenu({ x, y, title, initial = '', mode = 'menu', renameLabel = '重命名', editLabel = '', deleteLabel = '删除', extra = [], onRename, onEdit, onDelete, onClose, onError }) {
      const ref = useRef(null)
      const [view, setView] = useState(mode)
      const [value, setValue] = useState(initial)
      const [busy, setBusy] = useState(false)

      useEffect(() => {
        const onDown = e => { if (ref.current && !ref.current.contains(e.target)) onClose() }
        const onKey = e => { if (e.key === 'Escape') onClose() }
        document.addEventListener('mousedown', onDown)
        document.addEventListener('keydown', onKey)
        return () => {
          document.removeEventListener('mousedown', onDown)
          document.removeEventListener('keydown', onKey)
        }
      }, [onClose])

      const left = Math.max(8, Math.min(x, window.innerWidth - 228))
      const top = Math.max(8, Math.min(y, window.innerHeight - (view === 'menu' ? 210 : 120)))
      const run = async fn => {
        setBusy(true)
        try { await fn(); onClose() } catch (e) { onError?.(e.message) } finally { setBusy(false) }
      }
      const submitRename = () => {
        const clean = value.trim()
        if (!clean) return
        void run(() => onRename(clean))
      }

      const box = children => h('div', {
        ref, className: 'sq-ctx', style: { left, top }, role: 'menu',
        onContextMenu: e => e.preventDefault(),
      }, children)

      if (view === 'rename') {
        return box([
          h('div', { key: 't', className: 'sq-ctx-title' }, title),
          h('input', {
            key: 'i', className: 'sq-ctx-input', value, autoFocus: true,
            onChange: e => setValue(e.target.value),
            onKeyDown: e => { if (e.key === 'Enter') submitRename() },
          }),
          h('div', { key: 'a', className: 'sq-ctx-row' },
            h('button', { type: 'button', className: 'sq-ctx-btn', onClick: onClose, disabled: busy }, '取消'),
            h('button', { type: 'button', className: 'sq-ctx-btn on', onClick: submitRename, disabled: busy }, '保存')),
        ])
      }

      if (view === 'delete') {
        return box([
          h('div', { key: 't', className: 'sq-ctx-title' }, title),
          h('div', { key: 'm', className: 'sq-ctx-note' }, '确认' + deleteLabel + '？'),
          h('div', { key: 'a', className: 'sq-ctx-row' },
            h('button', { type: 'button', className: 'sq-ctx-btn', onClick: onClose, disabled: busy }, '取消'),
            h('button', { type: 'button', className: 'sq-ctx-btn danger', onClick: () => run(onDelete), disabled: busy }, '确认')),
        ])
      }

      return box([
        h('div', { key: 't', className: 'sq-ctx-title' }, title),
        onEdit ? h('button', { key: 'e', type: 'button', className: 'sq-ctx-btn', onClick: () => { onEdit(); onClose() } }, editLabel || '编辑') : null,
        ...extra.map(it => h('button', { key: it.key, type: 'button', className: 'sq-ctx-btn' + (it.danger ? ' danger' : ''), onClick: () => { onClose(); it.onClick?.() } }, it.label)),
        h('button', { key: 'r', type: 'button', className: 'sq-ctx-btn', onClick: () => setView('rename') }, renameLabel),
        h('button', { key: 'd', type: 'button', className: 'sq-ctx-btn danger', onClick: () => setView('delete') }, deleteLabel),
        h('button', { key: 'c', type: 'button', className: 'sq-ctx-btn muted', onClick: onClose }, '取消'),
      ])
    }

    /* ───────── RPC ───────── */
    async function rpc(action, payload = {}) {
      const res = await fetch(RPC, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action, payload }),
      })
      let data
      try { data = await res.json() } catch { throw new Error(`服务无响应（HTTP ${res.status}）`) }
      if (!res.ok || data?.ok === false) {
        const e = new Error(data?.message || `操作失败（HTTP ${res.status}）`)
        e.disabled = data?.disabled === true
        throw e
      }
      return data
    }

    /* ───────── 文本 ───────── */
    const CHAPTER_CN = ['零', '一', '二', '三', '四', '五', '六', '七', '八', '九', '十']
    function chapterLabel(no, title) {
      const n = Number(no) || 0
      let cn
      if (n <= 10) cn = CHAPTER_CN[n]
      else if (n < 20) cn = '十' + CHAPTER_CN[n - 10]
      else if (n < 100) cn = CHAPTER_CN[Math.floor(n / 10)] + '十' + (n % 10 ? CHAPTER_CN[n % 10] : '')
      else cn = String(n)
      return `第${cn}章${title ? '　' + title : ''}`
    }

    /* ───────── 主体 ───────── */
    function App() {
      const [status, setStatus] = useState(null)
      const [error, setError] = useState('')
      const [loading, setLoading] = useState(true)
      const [subjectId, setSubjectId] = useState('')
      const [navOpen, setNavOpen] = useState(true)
      const [newSubjectOpen, setNewSubjectOpen] = useState(false)
      const [subjectCtx, setSubjectCtx] = useState(null)
      const [nav, setNav] = useState('paper')

      const refresh = useCallback(async () => {
        setLoading(true)
        try {
          const s = await rpc('status')
          setStatus(s)
          setSubjectId(prev => {
            const ids = new Set((s.subjects ?? []).map(x => x.id))
            if (prev && ids.has(prev)) return prev
            const last = s.settings?.lastSubject
            if (last && ids.has(last)) return last
            return s.subjects?.[0]?.id || ''
          })
          setError('')
        } catch (e) { setError(e.message) } finally { setLoading(false) }
      }, [])
      useEffect(() => { void refresh() }, [refresh])

      const subject = status?.subjects?.find(s => s.id === subjectId)
      const enabled = status?.enabled !== false

      const pickSubject = useCallback(async id => {
        setSubjectId(id)
        try { await rpc('saveSettings', { patch: { lastSubject: id } }) } catch {}
      }, [])

      if (loading && !status) return h(Shell, null, h('div', { className: 'sq-center' }, h(Spin, { text: '正在载入…' })))
      if (error && !status) return h(Shell, null,
        h('div', { className: 'sq-center' },
          h(Note, { tone: 'error' }, error),
          h(Btn, { icon: 'refresh', onClick: refresh }, '重试')))

      if (!enabled) {
        return h(Shell, null,
          h('div', { className: 'sq-center' },
            h('div', { className: 'sq-offline' },
              h(Icon, { name: 'quiz', size: 32 }),
              h('h2', null, '已关闭'),
              h('p', null, '开启后可组卷、生成知识点、导出 PDF。数据保留。'),
              h(Btn, { variant: 'primary', onClick: async () => { await rpc('setEnabled', { enabled: true }); void refresh() } }, '开启'))))
      }

      return h(Shell, null,
        h('div', { className: 'sq-body' + (navOpen ? '' : ' sq-nav-min') },
          // 左侧项目栏：科目 + 功能
          h('aside', { className: 'sq-nav' },
            h('div', { className: 'sq-nav-title' }, '科目'),
            h('div', { className: 'sq-subj-list' },
              (status.subjects ?? []).map(s => h('button', {
                key: s.id, type: 'button', title: s.name + '（右键：重命名 / 删除）',
                className: 'sq-subj-item' + (s.id === subjectId ? ' on' : ''),
                onClick: () => pickSubject(s.id),
                onContextMenu: e => { e.preventDefault(); setSubjectCtx({ subject: s, x: e.clientX, y: e.clientY }) },
              },
                h('span', { className: 'sq-subj-badge' }, String(s.name ?? '?').slice(0, 1)),
                h('span', { className: 'sq-subj-name' }, s.name),
                h('span', { className: 'sq-subj-count' }, s.cardCount ? `${s.cardCount} 卡` : `${s.total} 题`))),
              h('button', {
                type: 'button', className: 'sq-subj-add', title: '新建科目',
                onClick: () => setNewSubjectOpen(true),
              }, h(Icon, { name: 'plus', size: 13 }), h('span', null, '新建科目'))),

            h('div', { className: 'sq-nav-sep' }),

            h('nav', { className: 'sq-nav-main', role: 'tablist' },
              [
                { id: 'paper', label: '出卷', icon: 'paper' },
                { id: 'cards', label: '知识点', icon: 'book' },
                { id: 'materials', label: '资料', icon: 'folder' },
              ].map(t => h('button', {
                key: t.id, type: 'button', role: 'tab', 'aria-selected': nav === t.id, 'aria-controls': 'sq-main-panel',
                className: 'sq-nav-item' + (nav === t.id ? ' sq-nav-on' : ''),
                onClick: () => setNav(t.id),
              }, h(Icon, { name: t.icon, size: 17 }), h('span', null, t.label)))),

            h('button', {
              type: 'button', className: 'sq-nav-toggle', onClick: () => setNavOpen(v => !v),
              title: navOpen ? '收起侧栏' : '展开侧栏',
            }, h(Icon, { name: navOpen ? 'left' : 'right', size: 15 }), h('span', null, navOpen ? '收起' : ''))),

          // 右侧内容
          h('main', { className: 'sq-main', id: 'sq-main-panel', role: 'tabpanel' },
            error ? h(Note, { tone: 'error' }, error) : null,
            !subject
              ? h('div', { className: 'sq-center' },
                h('p', null, (status?.subjects ?? []).length
                  ? '请先选择科目'
                  : '还没有科目。点左侧「＋ 新建科目」建一个，再把题库路径发到会话里导入。'))
              : nav === 'cards' ? h(CardsTab, { subject, onError: setError, onRefresh: refresh })
                : nav === 'materials' ? h(MaterialsTab, { subject, onError: setError })
                : h(PaperTab, { subject, onError: setError, onRefresh: refresh }))),

        newSubjectOpen
          ? h(NewSubjectDialog, {
              onClose: () => setNewSubjectOpen(false),
              onCreated: async id => {
                setNewSubjectOpen(false)
                await refresh()
                if (id) { setSubjectId(id); setNav('cards') }
              },
              onError: setError,
            })
          : null,

        subjectCtx ? h(CtxMenu, {
          x: subjectCtx.x, y: subjectCtx.y, title: subjectCtx.subject.name, initial: subjectCtx.subject.name,
          renameLabel: '重命名科目', deleteLabel: '删除科目',
          onRename: async name => {
            await rpc('renameSubject', { subjectId: subjectCtx.subject.id, name })
            await refresh()
          },
          onDelete: async () => {
            await rpc('deleteSubject', { subjectId: subjectCtx.subject.id })
            setSubjectId('')
            await refresh()
          },
          onError: setError,
          onClose: () => setSubjectCtx(null),
        }) : null)
    }

    /* ───────── 新建科目弹窗 ───────── */
    function NewSubjectDialog({ onClose, onCreated, onError }) {
      const [name, setName] = useState('')
      const [desc, setDesc] = useState('')
      const [format, setFormat] = useState('latex')
      const [busy, setBusy] = useState(false)

      const submit = async () => {
        if (!name.trim()) { onError('请填写科目名称'); return }
        setBusy(true)
        try {
          const created = await rpc('createSubject', {
            input: {
              name: name.trim(),
              demand: desc,
              formulaFormat: format,
              cardChapters: false,
              chapters: [],
              sections: [
                { type: 'single', label: '一、单选题', count: 0, scorePer: 2 },
                { type: 'calc', label: '三、计算题', count: 0, scorePer: 5 },
              ],
            },
          })
          await onCreated(created.id)
        } catch (e) { onError(e.message) } finally { setBusy(false) }
      }

      return h(Overlay, { title: '新建科目', onClose, wide: true },
        h('div', { className: 'sq-form' },
          h('label', { className: 'sq-form-field' }, '科目名称',
            h('input', { className: 'sq-input', value: name, onChange: e => setName(e.target.value), placeholder: '例如：线性代数' })),
          h('label', { className: 'sq-form-field' }, '科目描述 / 出题口径',
            h('textarea', { className: 'sq-textarea', rows: 3, value: desc, onChange: e => setDesc(e.target.value), placeholder: '例如：只考前 5 章；证明题占 20%；允许使用计算器' })),
          h('div', { className: 'sq-form-field' }, '公式载体',
            h('div', { className: 'sq-seg' },
              h('button', { type: 'button', className: format === 'latex' ? 'on' : '', onClick: () => setFormat('latex') }, 'LaTeX（数学）'),
              h('button', { type: 'button', className: format === 'html' ? 'on' : '', onClick: () => setFormat('html') }, 'HTML 上下标（化学）'))),
          h('p', { className: 'sq-hint' }, '章节和题库不用手填：直接在会话里让我导入资料，会自动识别章节并归类到这个科目。'),
          h('div', { className: 'sq-dialog-actions' },
            h(Btn, { onClick: onClose, disabled: busy }, '取消'),
            h(Btn, { variant: 'primary', onClick: submit, disabled: busy }, busy ? '创建中…' : '创建科目'))))
    }

    /* ───────── 出卷 ───────── */
    function PaperTab({ subject, onError, onRefresh }) {
      const [chapters, setChapters] = useState([])
      const [counts, setCounts] = useState({})
      const [totalScore, setTotalScore] = useState(150)
      const [order, setOrder] = useState([])
      const [difficultyMode, setDifficultyMode] = useState('single')
      const [difficulty, setDifficulty] = useState(0)
      const [sets, setSets] = useState(1)
      const [version, setVersion] = useState('teacher')
      const [customNote, setCustomNote] = useState('')
      const [chapterCtx, setChapterCtx] = useState(null)
      const [gaps, setGaps] = useState([])
      const [dropped, setDropped] = useState([])
      const [pipeline, setPipeline] = useState([])
      const [papers, setPapers] = useState([])
      // 出卷批次：一共几套、还差哪套（界面据此给「继续出」入口）
      const [batches, setBatches] = useState([])
      const [historyAll, setHistoryAll] = useState(false)
      const [aiText, setAiText] = useState('')
      const [aiPaper, setAiPaper] = useState('')
      const [preview, setPreview] = useState(null)
      const [previewBusy, setPreviewBusy] = useState(false)
      const [swap, setSwap] = useState(null)
      const [swapBusy, setSwapBusy] = useState(false)
      const [phase, setPhase] = useState('')
      const [busy, setBusy] = useState(false)
      const [dragIdx, setDragIdx] = useState(-1)
      const [typeCtx, setTypeCtx] = useState(null)
      const [typeDialog, setTypeDialog] = useState(null)
      // 进度：percent 0-100，made/wanted 已写/目标，paused 是否已暂停
      const [prog, setProg] = useState({ percent: 0, made: 0, wanted: 0, stage: '', paused: false, concurrency: 0 })
      // 出题是否在进行（任务条在跑时，旧的那行纯文字就不再重复显示）
      const [assembleRunning, setAssembleRunning] = useState(false)
      // 没做完的记录（可以接着跑）
      const [resume, setResume] = useState(null)
      const jobRef = useRef(null)

      const loadPapers = useCallback(async () => {
        try {
          const res = await rpc('papers', { subjectId: subject.id })
          setPapers(res.papers ?? [])
          setBatches(res.batches ?? [])
        } catch { /* 忽略 */ }
      }, [subject.id])
      useEffect(() => { void loadPapers() }, [loadPapers])

      useEffect(() => {
        setChapters(subject.chapters.map(c => c.chapter))
        const c = {}
        for (const sec of subject.sections) c[sec.type] = sec.count
        setCounts(c)
        setTotalScore(subject.sections.reduce((sum, sec) => sum + (Number(sec.count) || 0) * (Number(sec.scorePer) || 0), 0) || 150)
        setOrder(subject.sections.map(x => x.type))
        setGaps([]); setPhase(''); setPreview(null); setAiText('')
      }, [subject.id])

      // 题型定义：内置 + 本科目自定义，全部来自后端
      const typeDefs = useMemo(() => {
        const list = subject.questionTypes ?? []
        if (list.length) return list
        return subject.sections.map(sec => ({ id: sec.type, label: TYPE_LABEL[sec.type] ?? sec.type, options: false, rubric: false, builtin: true }))
      }, [subject.questionTypes, subject.sections])
      const typeLabel = useCallback(
        id => typeDefs.find(t => t.id === id)?.label ?? TYPE_LABEL[id] ?? id,
        [typeDefs],
      )

      const usableOrder = useMemo(
        () => order.filter(t => typeDefs.some(d => d.id === t)),
        [order, typeDefs],
      )
      const totalCount = useMemo(
        () => usableOrder.reduce((sum, t) => sum + (Number(counts[t]) || 0), 0),
        [usableOrder, counts],
      )

      const toggleChapter = ch => setChapters(p => p.includes(ch) ? p.filter(x => x !== ch) : [...p, ch])

      const renamePaperChapter = async (no, title) => {
        await rpc('renameSubjectChapter', { subjectId: subject.id, chapterNo: no, title })
        onRefresh?.()
      }

      const deletePaperChapter = async no => {
        await rpc('deleteSubjectChapter', { subjectId: subject.id, chapterNo: no })
        setChapters(p => p.filter(x => Number(x) !== Number(no)))
        onRefresh?.()
      }

      const moveType = (from, to) => {
        if (to < 0 || to >= order.length || from === to) return
        setOrder(prev => {
          const next = [...prev]
          const [item] = next.splice(from, 1)
          next.splice(to, 0, item)
          return next
        })
      }

      /* ── 题型：右键菜单里的增删改 ── */
      const renameType = async (typeId, label) => {
        await rpc('updateType', { subjectId: subject.id, typeId, patch: { label } })
        onRefresh?.()
      }

      const changeTypeScore = async (typeId, scorePer) => {
        await rpc('updateType', { subjectId: subject.id, typeId, patch: { scorePer } })
        onRefresh?.()
      }

      const deleteType = async typeId => {
        const res = await rpc('deleteType', { subjectId: subject.id, typeId })
        setCounts(c => {
          const next = { ...c }
          delete next[typeId]
          return next
        })
        setOrder(o => o.filter(t => t !== typeId))
        if (res.usedCount > 0) onError?.(`已删除「${res.removed}」。题库里还有 ${res.usedCount} 道这个题型的题，它们仍保留，只是不再出现在出卷选项里。`)
        onRefresh?.()
      }

      const addType = async input => {
        const res = await rpc('addType', { subjectId: subject.id, input })
        setCounts(c => ({ ...c, [res.type.id]: 0 }))
        setOrder(o => [...o, res.type.id])
        onRefresh?.()
      }

      const openTypeMenu = (e, typeId) => {
        e.preventDefault()
        const def = typeDefs.find(t => t.id === typeId)
        if (!def) return
        setTypeCtx({ x: e.clientX, y: e.clientY, typeId, label: def.label, scorePer: def.scorePer ?? 2 })
      }

      // 查一下这个科目有没有没做完的卷，有就在按钮旁边提示「接着上次」
      /** 把秒数说成人话：75 → 1 分 15 秒 */
      const fmtDuration = sec => {
        const s = Math.max(0, Math.round(Number(sec) || 0))
        if (s < 60) return `${s} 秒`
        const m = Math.floor(s / 60)
        if (m < 60) return `${m} 分 ${s % 60} 秒`
        return `${Math.floor(m / 60)} 小时 ${m % 60} 分`
      }

      /** 阶段的完整叫法，进度条上方显示。 */
      const progLabel = stage => ({
        blueprint: '第 1 步 / 6 · 规划考点',
        author: '第 2 步 / 6 · 按考点写题',
        audit: '第 3 步 / 6 · 规则审核',
        review: '第 4 步 / 6 · 独立审稿',
        repair: '第 5 步 / 6 · 存疑重写',
        save: '第 6 步 / 6 · 落卷',
      }[stage] ?? '准备中')

      const loadResume = useCallback(async () => {
        try {
          const r = await rpc('resumeInfo', { subjectId: subject.id })
          const mine = (r.runs ?? []).filter(x => x.subjectId === subject.id)
          setResume(mine[0] ?? null)
        } catch { setResume(null) }
      }, [subject.id])
      useEffect(() => { void loadResume() }, [loadResume])

      const stopRun = useCallback(async () => {
        const jobId = jobRef.current
        if (!jobId) return
        try {
          await rpc('assembleStop', { jobId })
          setPhase('正在停止：把已经写好的题存好…')
        } catch (e) { onError(e.message) }
      }, [onError])

      /** 暂停：停在下一批模型调用之前，已写的题不丢；再点一次恢复。 */
      const togglePause = useCallback(async () => {
        const jobId = jobRef.current
        if (!jobId) return
        try {
          if (prog.paused) {
            await rpc('assembleResume', { jobId })
            setProg(p => ({ ...p, paused: false }))
          } else {
            await rpc('assemblePause', { jobId })
            setProg(p => ({ ...p, paused: true }))
          }
        } catch (e) { onError(e.message) }
      }, [prog.paused, onError])

      /** 轮询一个出题任务直到结束（run 与「刷新后重连」共用这一份）。 */
      const followJob = useCallback(async (jobId, t0) => {
        jobRef.current = jobId
        let payload = null
        for (;;) {
          await new Promise(r => setTimeout(r, 1200))
          let res
          try {
            res = await rpc('assemblePoll', { jobId })
          } catch (e) {
            // 单次轮询失败不算任务失败，继续等
            if (String(e.message).includes('过期') || String(e.message).includes('不存在')) throw e
            continue
          }
          setProg({
            percent: Number(res.percent) || 0,
            made: Number(res.made) || 0,
            wanted: Number(res.wanted) || 0,
            stage: res.stage ?? '',
            paused: Boolean(res.paused || res.pauseRequested),
            concurrency: Number(res.concurrency) || 0,
          })
          if (res.status === 'done') { payload = res; break }
          if (res.status === 'stopped') {
            throw Object.assign(new Error(res.text || '已停止'), { stopped: true })
          }
          if (res.status === 'failed') throw new Error(res.error || '出卷失败')
        }
        return payload
      }, [])

      /**
       * 刷新后重连：页面一打开就问后端「这个科目有没有正在跑的出题任务」，
       * 有的话把任务条接上继续轮询 —— 进度不因为刷新而消失。
       */
      useEffect(() => {
        let alive = true
        ;(async () => {
          try {
            const cur = await rpc('assembleCurrent', { subjectId: subject.id })
            if (!alive || !cur?.job) return
            const j = cur.job
            setBusy(true); setAssembleRunning(true)
            setProg({
              percent: Number(j.percent) || 0, made: Number(j.made) || 0, wanted: Number(j.wanted) || 0,
              stage: j.stage ?? '',
              paused: Boolean(j.paused || j.pauseRequested), concurrency: Number(j.concurrency) || 0,
            })
            const t0 = Date.now() - (Number(j.elapsed) || 0) * 1000
            try {
              const payload = await followJob(j.jobId, t0)
              const made = payload.papers ?? []
              setPapers(prev => { const ids = new Set(made.map(x => x.id)); return [...made, ...prev.filter(x => !ids.has(x.id))] })
              const allSteps = [], allDropped = [], allGaps = []
              for (const s of payload.sets ?? []) { allSteps.push(...(s.pipeline?.steps ?? [])); allDropped.push(...(s.dropped ?? [])); allGaps.push(...(s.gaps ?? [])) }
              setPipeline(allSteps); setDropped(allDropped); setGaps(allGaps)
              setProg({ percent: 100, made: payload.totalCount ?? 0, wanted: payload.totalCount ?? 0, stage: 'save', paused: false })
              setPhase(`完成：${made.length} 套，共 ${payload.totalCount} 题`)
              await loadPapers(); await loadResume()
            } catch (e) {
              if (e.stopped) setPhase(e.message)
              else { onError(e.message); setPhase('失败：' + e.message) }
              await loadResume()
            } finally { setBusy(false); setAssembleRunning(false); jobRef.current = null }
          } catch { /* 没有正在跑的任务（或后端不支持）—— 正常情况，什么都不做 */ }
        })()
        return () => { alive = false }
      }, [subject.id, followJob, loadPapers, loadResume, onError])

      /** 开始出卷；传 resumeRunId 表示「续跑这一份」（失败/中断的那份）。 */
      const run = useCallback(async (resumeRunId) => {
        setBusy(true); setAssembleRunning(true); setGaps([]); setDropped([]); setPipeline([])
        setProg({ percent: 0, made: 0, wanted: 0, stage: '', paused: false })
        const t0 = Date.now()
        // 续跑时用那份存档自己的参数（题量、章节、补充说明都按当时的来），
        // 不拿界面现在可能已改过的表单值去覆盖它
        const rp = resumeRunId && resume?.params ? resume.params : null
        const plan = {
          subjectId: subject.id,
          chapters: rp ? rp.chapters : chapters,
          counts: rp ? rp.counts : counts,
          totalScore: rp ? rp.totalScore : totalScore,
          order: usableOrder,
          version: rp ? rp.version : version,
          customNote: rp ? rp.customNote : customNote,
          difficulty: rp ? rp.difficulty : (difficultyMode === 'single' ? difficulty : 0),
          sets: rp ? 1 : Math.max(1, Math.min(6, sets)),
          ...(resumeRunId ? { resumeRunId } : {}),
        }
        try {
          // 出卷是分钟级的活，走后台任务 + 轮询，别把 HTTP 连接挂死
          const started = await rpc('assembleStart', plan)
          const jobId = started.jobId
          jobRef.current = jobId
          if (started.text) setPhase(started.text)
          const payload = await followJob(jobId, t0)
          const made = payload.papers ?? []
          setPapers(prev => {
            const ids = new Set(made.map(p => p.id))
            return [...made, ...prev.filter(p => !ids.has(p.id))]
          })
          const allSteps = []
          const allDropped = []
          const allGaps = []
          for (const s of payload.sets ?? []) {
            allSteps.push(...(s.pipeline?.steps ?? []))
            allDropped.push(...(s.dropped ?? []))
            allGaps.push(...(s.gaps ?? []))
          }
          setPipeline(allSteps)
          setDropped(allDropped)
          setGaps(allGaps)
          setProg({ percent: 100, made: payload.totalCount ?? 0, wanted: payload.totalCount ?? 0, stage: 'save', paused: false })
          setPhase(`完成：${made.length} 套，共 ${payload.totalCount} 题（用时 ${fmtDuration(Math.round((Date.now() - t0) / 1000))}）`)
          await loadPapers()
          await loadResume()
        } catch (e) {
          if (e.stopped) {
            setPhase(e.message)
            await loadResume()
          } else {
            onError(e.message)
            setPhase('失败：' + e.message)
            await loadResume()
          }
        } finally { setBusy(false); setAssembleRunning(false); jobRef.current = null }
      }, [subject, chapters, counts, totalScore, usableOrder, version, customNote, difficultyMode, difficulty, sets, onError, loadPapers, loadResume])

      /** 补齐缺题：对一张没做满的卷子再写一轮，新题并进这张卷子。 */
      const doTopUp = useCallback(async paper => {
        setBusy(true); setAssembleRunning(true)
        const t0 = Date.now()
        setProg({ percent: 0, made: 0, wanted: 0, stage: 'blueprint', paused: false })
        try {
          const started = await rpc('assembleTopUp', { paperId: paper.id })
          jobRef.current = started.jobId
          setPhase('补齐缺题：正在写还缺的题…')
          const payload = await followJob(started.jobId, t0)
          const after = payload.papers?.[0] ?? payload.paper
          setPhase(`补齐完成：现在 ${after?.totalCount ?? '?'} 题`)
          await loadPapers()
        } catch (e) {
          if (e.stopped) setPhase(e.message)
          else { onError(e.message); setPhase('失败：' + e.message) }
          await loadPapers()
        } finally { setBusy(false); setAssembleRunning(false); jobRef.current = null }
      }, [followJob, loadPapers, onError])

      /** 批量补齐缺题：一次把所有有缺口的卷子依次补上。 */
      const doTopUpAll = useCallback(async () => {
        const targets = papers.filter(p => (p.gaps ?? []).reduce((n, g) => n + (Number(g.missing) || 0), 0) > 0)
        if (!targets.length) { onError('这个科目没有缺题的卷子'); return }
        setBusy(true); setAssembleRunning(true)
        const t0 = Date.now()
        setProg({ percent: 0, made: 0, wanted: 0, stage: 'blueprint', paused: false })
        try {
          const started = await rpc('assembleTopUpAll', { subjectId: subject.id })
          jobRef.current = started.jobId
          setPhase(`批量补齐缺题：${targets.length} 张卷子…`)
          const payload = await followJob(started.jobId, t0)
          const okCount = payload.okCount ?? 0
          setPhase(`批量补齐完成：${okCount} / ${payload.total ?? targets.length} 张卷子补上了`)
          await loadPapers()
        } catch (e) {
          if (e.stopped) setPhase(e.message)
          else { onError(e.message); setPhase('失败：' + e.message) }
          await loadPapers()
        } finally { setBusy(false); setAssembleRunning(false); jobRef.current = null }
      }, [papers, subject.id, followJob, loadPapers, onError])

      /** 续出缺的那一套（批次里还差第 N 套）。 */
      const doResumeSet = useCallback(async batch => {
        setBusy(true); setAssembleRunning(true)
        const t0 = Date.now()
        setProg({ percent: 0, made: 0, wanted: 0, stage: 'blueprint', paused: false })
        try {
          const started = await rpc('assembleResumeSet', {
            batchId: batch.batchId || '',
            subjectId: subject.id,
            totalSets: Number(batch.totalSets) || 0,
          })
          jobRef.current = started.jobId
          setPhase(`继续出题：正在出第 ${(batch.missing?.[0] ?? 0) + 1} 套…`)
          const payload = await followJob(started.jobId, t0)
          setPhase(`完成：${payload.papers?.length ?? 1} 套，共 ${payload.totalCount ?? 0} 题`)
          await loadPapers()
        } catch (e) {
          if (e.stopped) setPhase(e.message)
          else { onError(e.message); setPhase('失败：' + e.message) }
          await loadPapers()
        } finally { setBusy(false); setAssembleRunning(false); jobRef.current = null }
      }, [subject.id, followJob, loadPapers, onError])

      const doExport = useCallback(async paper => {
        setBusy(true)
        try {
          setPhase(`导出：${paper.title}`)
          const res = await rpc('export', { paperId: paper.id, version })
          setPhase(`完成：${res.pdfPath.split(/[\\/]/).pop()}`)
        } catch (e) { onError(e.message); setPhase('导出失败') } finally { setBusy(false) }
      }, [version, onError])

      /**
       * 用系统打印存成 PDF —— 零依赖，任何平台都能用（含鸿蒙、手机、没装 Chrome 的机器）。
       *
       * 关键：不能在 iframe 上直接调 print()。多数浏览器会把 iframe 的打印请求
       * 转给父窗口，结果是打印整个工作台而不是试卷。做法是把 HTML 提到独立的
       * 顶层窗口再打印，公式字体已经内嵌在 HTML 里，所以新窗口也能正常渲染。
       */
      const doPrint = useCallback(paperId => {
        const html = preview?.paperId === paperId ? preview.html : ''
        if (!html) { onError('请先打开预览，再点打印'); return }
        try {
          const w = window.open('', '_blank')
          if (!w) { onError('浏览器拦截了新窗口，请允许弹窗后重试'); return }
          w.document.open()
          w.document.write(html)
          w.document.close()
          // 等 KaTeX 落版与字体就绪再打印，否则可能出现公式未渲染
          const fire = () => { try { w.focus(); w.print() } catch (e) { onError('打印失败：' + e.message) } }
          if (w.document.readyState === 'complete') setTimeout(fire, 400)
          else w.addEventListener('load', () => setTimeout(fire, 400), { once: true })
          setPhase('打印：在弹出的对话框里选「另存为 PDF / 存成 PDF」')
        } catch (e) { onError('调用打印失败：' + e.message) }
      }, [preview, onError])

      const doAiReview = useCallback(async paper => {
        setBusy(true)
        setAiPaper(paper.title)
        setAiText('正在审题…（先自己把每道题解一遍，再核对答案）')
        try {
          const res = await rpc('aiReview', { paperId: paper.id })
          setAiText(res.text || res.summary || '未发现明显问题')
          setPhase(`审题完成：${res.model.provider} / ${res.model.model}，共审 ${res.checked} 题`)
        } catch (e) { setAiText('审题失败：' + e.message); onError(e.message) } finally { setBusy(false) }
      }, [onError])

      const doPreview = useCallback(async (paper, v) => {
        setPreviewBusy(true)
        try {
          const res = await rpc('previewPaper', { paperId: paper.id, version: v })
          setPreview({ paperId: paper.id, title: res.title, version: res.version, html: res.html })
        } catch (e) { onError(e.message) } finally { setPreviewBusy(false) }
      }, [onError])

      const doShare = useCallback(async paper => {
        setBusy(true)
        setPhase('分享包：正在打包 HTML 与 PDF…')
        try {
          const res = await rpc('share', { paperId: paper.id, withPdf: true })
          setPhase(`完成：${res.zipPath.split(/[\\/]/).pop()}（${Math.round(res.bytes / 1024)} KB）`)
          if (res.pdfWarnings?.length) onError(res.pdfWarnings.join('；'))
        } catch (e) { onError(e.message); setPhase('分享包失败') } finally { setBusy(false) }
      }, [onError])

      const doBatchExport = useCallback(async () => {
        setBusy(true)
        try {
          setPhase('批量导出：正在导出本科目全部试卷…')
          const res = await rpc('exportBatch', { subjectId: subject.id, version })
          setPhase(`批量导出完成：${res.okCount}/${res.total} 份 → ${res.dir}`)
          if (res.failed) onError(`${res.failed} 份导出失败`)
        } catch (e) { onError(e.message); setPhase('批量导出失败') } finally { setBusy(false) }
      }, [subject.id, version, onError])

      const doOpenFolder = useCallback(async () => {
        try {
          const res = await rpc('openFolder', { subjectId: subject.id })
          setPhase(`已打开输出文件夹：${res.dir}`)
        } catch (e) { onError(e.message) }
      }, [subject.id, onError])
      const doDeletePaper = useCallback(async paper => {        try {
          await rpc('deletePaper', { paperId: paper.id })
          if (preview?.paperId === paper.id) setPreview(null)
          await loadPapers()
        } catch (e) { onError(e.message) }
      }, [preview, loadPapers, onError])

      const openSwap = useCallback(async uid => {
        if (!preview?.paperId) return
        setSwapBusy(true)
        try {
          const res = await rpc('swapCandidates', { paperId: preview.paperId, uid })
          setSwap({ uid, ...res })
        } catch (e) { onError(e.message) } finally { setSwapBusy(false) }
      }, [preview, onError])

      const doSwap = useCallback(async newUid => {
        if (!swap || !preview?.paperId) return
        setSwapBusy(true)
        try {
          await rpc('swapQuestion', { paperId: preview.paperId, uid: swap.uid, newUid })
          await doPreview({ id: preview.paperId }, preview.version)
          await loadPapers()
          setSwap(null)
        } catch (e) { onError(e.message) } finally { setSwapBusy(false) }
      }, [swap, preview, doPreview, loadPapers, onError])

      useEffect(() => {
        const onMsg = e => {
          const data = e.data
          if (data?.source === 'dsh-quiz-studio' && data.type === 'select-question' && data.uid) {
            void openSwap(data.uid)
          }
        }
        window.addEventListener('message', onMsg)
        return () => window.removeEventListener('message', onMsg)
      }, [openSwap])

      return h('div', { className: 'sq-col' },
        // 出题进行中不再显示那一长串纯文字：改由上面的任务条说（步骤、题数、剩余时间、并发）
        // 只有完成/失败/停止这类结论才回到这里显示
        phase && !assembleRunning ? h('div', { className: 'sq-phase' }, busy ? h(Spin, { text: phase }) : h('span', null, phase)) : null,

        h('div', { className: 'sq-split' },
          // 左：配置
          h('aside', { className: 'sq-side' },
            h('section', null,
              h('h4', null, '章节'),
              h('label', { className: 'sq-check' },
                h('input', {
                  type: 'checkbox',
                  checked: chapters.length === subject.chapters.length,
                  onChange: e => setChapters(e.target.checked ? subject.chapters.map(c => c.chapter) : []),
                }), h('span', null, '全选')),
              subject.chapters.map(c => h('div', {
                key: c.chapter, className: 'sq-chap-pick',
                onContextMenu: e => {
                  e.preventDefault()
                  setChapterCtx({ chapter: c.chapter, title: c.title, x: e.clientX, y: e.clientY })
                },
              },
                h('label', { className: 'sq-check' },
                  h('input', { type: 'checkbox', checked: chapters.includes(c.chapter), onChange: () => toggleChapter(c.chapter) }),
                  h('span', { className: 'sq-check-label' }, chapterLabel(c.chapter, c.title)),
                  h('span', { className: 'sq-count' }, c.count))))),

            h('section', null,
              h('div', { className: 'sq-sec-head' },
                h('h4', null, '题型与数量'),
                h('button', {
                  type: 'button', className: 'sq-add-type',
                  onClick: () => setTypeDialog({ mode: 'add', label: '', options: false, rubric: false, scorePer: 2 }),
                }, '＋ 新题型'),
                h('span', { className: 'sq-hint sq-inline-hint' }, '右键题型可改名/改分/删除')),
              usableOrder.length === 0
                ? h('p', { className: 'sq-hint' }, '这个科目还没有题型，点「＋ 新题型」加一个。')
                : null,
              usableOrder.map((t, i) => h('div', {
                key: t,
                className: 'sq-type' + (dragIdx === i ? ' sq-type-drag' : ''),
                draggable: true,
                onDragStart: () => setDragIdx(i),
                onDragEnd: () => setDragIdx(-1),
                onDragOver: e => { e.preventDefault(); if (dragIdx >= 0) moveType(dragIdx, i); setDragIdx(i) },
                onContextMenu: e => openTypeMenu(e, t),
              },
                h('span', { className: 'sq-grip' }, h(Icon, { name: 'drag', size: 13 })),
                h('span', { className: 'sq-type-name' }, typeLabel(t)),
                h('input', { type: 'number', min: 0, value: counts[t] ?? 0, className: 'sq-num',
                  onChange: e => setCounts(c => ({ ...c, [t]: Math.max(0, Math.floor(Number(e.target.value) || 0)) })) }),
                h('span', { className: 'sq-count' }, '题')))
            ),

            h('section', null,
              h('h4', null, '总分'),
              h('div', { className: 'sq-inline' },
                h('input', {
                  type: 'number', min: 1, value: totalScore, className: 'sq-num sq-num-wide',
                  onChange: e => setTotalScore(Math.max(1, Math.floor(Number(e.target.value) || 1))),
                }),
                h('span', { className: 'sq-count' }, '分')),
              h('p', { className: 'sq-hint' }, '只填总分，每题分值按题型自动分配。题量多时总分至少要够每题 1 分。')),

            h('section', null,
              h('h4', null, '难度'),
              h('div', { className: 'sq-seg' },
                h('button', { type: 'button', className: difficultyMode === 'single' ? 'on' : '', onClick: () => setDifficultyMode('single') }, '单一'),
                h('button', { type: 'button', className: difficultyMode === 'ladder' ? 'on' : '', onClick: () => setDifficultyMode('ladder') }, '阶梯')),
              difficultyMode === 'single'
                ? h('div', { className: 'sq-seg sq-seg-wide' },
                  [0, 1, 2, 3].map(d => h('button', {
                    key: d, type: 'button', className: difficulty === d ? 'on' : '', onClick: () => setDifficulty(d),
                  }, DIFF_LABEL[d])))
                : h('p', { className: 'sq-hint' }, '按第 1 套最易、最后 1 套最难自动分配难度。')),

            h('section', null,
              h('h4', null, '输出卷数'),
              h('div', { className: 'sq-inline' },
                h('input', { type: 'number', min: 1, max: 6, value: sets, className: 'sq-num',
                  onChange: e => setSets(Math.max(1, Math.min(6, Number(e.target.value) || 1))) }),
                h('span', { className: 'sq-count' }, '共 ' + sets + ' 套'))),

            h('section', null,
              h('h4', null, '版本'),
              h('div', { className: 'sq-seg sq-seg-wide' },
                h('button', { type: 'button', className: version === 'teacher' ? 'on' : '', onClick: () => setVersion('teacher') }, '教师版'),
                h('button', { type: 'button', className: version === 'student' ? 'on' : '', onClick: () => setVersion('student') }, '学生版'))),

            h('section', null,
              h('h4', null, '补充说明'),
              h('textarea', {
                rows: 3, className: 'sq-textarea', value: customNote,
                placeholder: '会写进卷首，例如：考试时间 120 分钟',
                onChange: e => setCustomNote(e.target.value),
              })))

          // 右：结果
          , h('div', { className: 'sq-result' },
            h('div', { className: 'sq-bar' },
              h('span', { className: 'sq-bar-info' }, `共 ${totalCount} 题 · 目标总分 ${totalScore} 分`),
              // 出题中：暂停/取消都在下面的任务条上，这里不再重复放一个「停止」
              busy
                ? null
                : h(Btn, { variant: 'primary', onClick: () => { void run() } }, '生成新题卷')),

            // 续跑提示：上次没做完 / 失败了的卷，点一下接着写，不重头来
            !busy && resume
              ? (() => {
                const failed = resume.status === 'failed'
                const why = String(resume.error ?? '').replace(/\s+/g, ' ').slice(0, 120)
                return h('div', { className: 'sq-resume' + (failed ? ' sq-resume--failed' : '') },
                  h(Icon, { name: 'refresh', size: 14 }),
                  h('span', { className: 'sq-resume-text' },
                    failed
                      ? `上次出题失败了（${why || '未知原因'}）· 已规划 ${resume.points || 0} 个考点、写出 ${resume.made} 道题`
                      : `上次有一份没做完（已写 ${resume.made} 道，${resume.percent}%）`),
                  h('button', {
                    type: 'button', className: 'sq-resume-go',
                    // 续跑这份具体的存档：保留已规划考点，只补还没写的题
                    onClick: () => { void run(resume.runId) },
                  }, failed ? '继续任务' : '接着写'),
                  h('button', {
                    type: 'button', className: 'sq-resume-drop',
                    onClick: async () => {
                      await rpc('dropResume', { runId: resume.runId })
                      setResume(null)
                    },
                  }, '丢弃'))
              })()
              : null,

            // ── 出题任务条（学 StudyHub）：状态点 + 当前步骤 + 百分比 + 分段彩色条 + 状态行 + 暂停/取消 ──
            (() => {
              if (!(busy || prog.percent > 0)) return null
              const keys = STAGE_LABEL.map(s => s[0])
              const curIdx = Math.max(0, keys.indexOf(prog.stage || 'blueprint'))
              const failed = String(phase || '').startsWith('失败')
              // 跑完（100%）时六段都算完成，别让最后一段停在「进行中」
              const allDone = !busy && prog.percent >= 100 && !failed
              const stateOf = i => allDone ? 'done' : i < curIdx ? 'done' : i === curIdx ? 'active' : 'idle'
              return h('div', { className: 'sq-task' + (prog.paused ? ' sq-task--paused' : '') },
                h('div', { className: 'sq-task-top' },
                  h('span', { className: 'sq-task-dot ' + (failed ? 'is-fail' : prog.paused ? 'is-paused' : busy ? 'is-run' : 'is-done') }),
                  h('span', { className: 'sq-task-title' }, '出题任务'),
                  h('span', { className: 'sq-task-step' },
                    STAGE_LABEL[curIdx] ? `第 ${STAGE_LABEL[curIdx][2]} 步 / 6 · ${STAGE_LABEL[curIdx][1]}` : ''),
                  h('span', { className: 'sq-task-pct' }, String(prog.percent).padStart(2, '0') + '%'),
                  busy ? h('button', { type: 'button', className: 'sq-task-btn', onClick: togglePause }, prog.paused ? '继续' : '暂停') : null,
                  busy ? h('button', { type: 'button', className: 'sq-task-btn sq-task-cancel', onClick: stopRun }, '取消') : null,
                  // 失败了：给一个「继续任务」按钮，接着这份存档把没写完的题补上
                  !busy && failed && resume
                    ? h('button', { type: 'button', className: 'sq-task-btn sq-task-continue', onClick: () => { void run(resume.runId) } }, '继续任务')
                    : null),
                h('div', {
                  className: 'sq-task-bar', role: 'progressbar',
                  'aria-valuenow': prog.percent, 'aria-valuemin': 0, 'aria-valuemax': 100, 'aria-label': '出题进度',
                },
                  STAGE_LABEL.map(([key, label], i) => {
                    const [from, to] = STAGE_RANGE[key] ?? [0, 100]
                    const ratio = Math.max(0, Math.min(1, (prog.percent - from) / Math.max(1, to - from)))
                    return h('span', { key, className: 'sq-task-seg is-' + stateOf(i), title: label + ' ' + Math.round(ratio * 100) + '%' },
                      h('span', { className: 'sq-task-segfill', style: { width: (ratio * 100) + '%' } }))
                  })),
                h('div', { className: 'sq-task-steps' },
                  STAGE_LABEL.map(([key, label], i) =>
                    h('span', { key, className: 'sq-task-chip is-' + stateOf(i) }, label))),
                h('div', { className: 'sq-task-meta' },
                  prog.paused ? h('span', { className: 'sq-task-paused' }, '已暂停') : null,
                  prog.wanted > 0 ? h('span', null, `${prog.made} / ${prog.wanted} 题`) : null,
                  prog.concurrency ? h('span', null, `并发 ${prog.concurrency}`) : null,
                  busy ? h('span', { className: 'sq-task-note' }, '关掉窗口下次接着写，已写的题不会丢') : null))
            })(),

            pipeline.length || gaps.length || dropped.length
              ? h('div', { className: 'sq-flow' },
                pipeline.length
                  ? h('div', { className: 'sq-flow-steps' },
                    STAGE_LABEL.map(([key, label, idx]) => {
                      const start = pipeline.find(s => s.stage === key && s.status === 'start')
                      const done = pipeline.find(s => s.stage === key && s.status === 'done')
                      const state = done ? 'done' : start ? 'active' : 'idle'
                      return h('span', { key, className: `sq-flow-step sq-flow-${state}` },
                        h('b', null, idx), ' ', label,
                        done && key === 'blueprint' ? ` ${done.points} 个` : '',
                        done && key === 'author' ? ` ${done.made} 题` : '',
                        done && key === 'audit' ? ` 留 ${done.kept} 题` : '',
                        done && key === 'review' ? ` 过 ${done.passed} / 疑 ${done.failed}` : '',
                        done && key === 'repair' ? ` 救回 ${done.recovered}` : '')
                    }))
                  : null,
                gaps.length
                  ? h('div', { className: 'sq-gaps' },
                    h('strong', null, '这套没做满：'),
                    ...gaps.map((g, i) => h('span', { key: i }, `${g.label ?? g.type} 要 ${g.requested} 题，实际做出 ${g.made} 题`)))
                  : null,
                dropped.length
                  ? h('details', { className: 'sq-dropped' },
                    h('summary', null, `被拦下的 ${dropped.length} 道题（为什么没用）`),
                    ...dropped.map((d, i) => h('div', { key: i, className: 'sq-dropped-row' },
                      h('span', { className: 'sq-dropped-kp' }, d.kp || '（无考点）'),
                      h('span', { className: 'sq-dropped-why' }, d.reason || ''))))
                  : null)
              : null,

            papers.length === 0 && !preview
              ? h('div', { className: 'sq-center' }, h('p', null, '还没有生成。左侧选好题型数量与总分，点「生成新题卷」。'))
              : preview
                // 预览占满整个结果区：试卷是 A4 竖版，挤在历史列表下面根本看不清
                ? h('div', { className: 'sq-preview' },
                  h('div', { className: 'sq-preview-head' },
                    h('button', { type: 'button', className: 'sq-icon-btn', title: '返回列表', 'aria-label': '返回列表', onClick: () => setPreview(null) }, h(Icon, { name: 'left', size: 13 })),
                    h('span', { className: 'sq-preview-title' }, preview.title),
                    h('div', { className: 'sq-seg' },
                      h('button', { type: 'button', className: preview.version === 'teacher' ? 'on' : '', onClick: () => doPreview({ id: preview.paperId }, 'teacher') }, '教师版'),
                      h('button', { type: 'button', className: preview.version === 'student' ? 'on' : '', onClick: () => doPreview({ id: preview.paperId }, '学生版') })),
                    // 预览时也要能审题、打包、导出，否则进了预览就被卡住
                    h('div', { className: 'sq-preview-acts' },
                      h(Btn, { disabled: busy, onClick: () => doAiReview({ id: preview.paperId, title: preview.title }) }, 'AI 审题'),
                      h(Btn, { disabled: busy, onClick: () => doPrint({ id: preview.paperId }) }, '打印 / 存 PDF'),
                      h(Btn, { disabled: busy, onClick: () => doShare({ id: preview.paperId }) }, '分享包'),
                      h(Btn, { disabled: busy, onClick: () => doExport({ id: preview.paperId }) }, '导出 PDF')),
                    h('button', { type: 'button', className: 'sq-icon-btn', title: '关闭预览', 'aria-label': '关闭预览', onClick: () => setPreview(null) }, h(Icon, { name: 'close', size: 13 }))),
                  h('iframe', {
                    className: 'sq-preview-frame', title: '试卷预览',
                    sandbox: 'allow-scripts allow-same-origin',
                    srcDoc: preview.html,
                  }))
                : h('div', { className: 'sq-history' },
                  h('div', { className: 'sq-history-bar' },
                    h('span', { className: 'sq-history-title' }, `历史卷（${papers.length}）`),
                    h('div', { className: 'sq-history-acts' },
                      // 批量补齐缺题：一次把所有有缺口的卷子补上（不用一张张点）
                      (() => {
                        const gapCount = papers.filter(p => (p.gaps ?? []).reduce((n, g) => n + (Number(g.missing) || 0), 0) > 0).length
                        return gapCount > 0
                          ? h(Btn, { disabled: busy, onClick: doTopUpAll, title: `还有 ${gapCount} 张卷子缺题` }, `批量补齐缺题（${gapCount} 张）`)
                          : null
                      })(),
                      h(Btn, { disabled: busy, onClick: doBatchExport }, '批量导出全部试卷'),
                      h(Btn, { disabled: false, onClick: doOpenFolder }, '打开输出文件夹'))),
                  // 还差套的提示：这批卷子还差第 N 套 → 直接在这里点「继续出」
                  (batches ?? []).filter(b => (b.missing ?? []).length).map(b =>
                    h('div', { key: b.batchId || ('legacy-' + b.subjectId + '-' + b.totalSets), className: 'sq-batch-missing' },
                      h('span', null, `这一组共 ${b.totalSets} 套，还差第 ${b.missing.map(i => i + 1).join('、')} 套`),
                      h('button', {
                        type: 'button', className: 'sq-resume-go', disabled: busy,
                        onClick: () => { void doResumeSet(b) },
                      }, '继续出' + (b.missing.length > 1 ? `第 ${b.missing[0] + 1} 套` : '')))),
                  h('div', { className: 'sq-papers' },
                    (historyAll ? papers : papers.slice(0, 5)).map((p, i) => {
                      const missing = (p.gaps ?? []).reduce((s, g) => s + (Number(g.missing) || 0), 0)
                      const bad = missing > 0 || (p.auditErrors ?? 0) > 0
                      return h('div', { key: p.id, className: 'sq-paper-row' + (bad ? ' sq-paper-bad' : '') },
                        h('div', { className: 'sq-paper-main' },
                          h('strong', null, p.title),
                          h('span', { className: 'sq-paper-meta' }, `${p.totalCount} 题 · ${p.totalScore} 分`),
                          missing > 0 ? h('span', { className: 'sq-paper-warn' }, `缺 ${missing} 题`) : null,
                          (p.auditErrors ?? 0) > 0 ? h('span', { className: 'sq-paper-warn' }, `审核 ${p.auditErrors} 个错误`) : null,
                          p.aiModel ? h('span', { className: 'sq-paper-model' }, `${p.aiModel.provider}/${p.aiModel.model}`) : null),
                        h('div', { className: 'sq-paper-actions' },
                          // 有缺口：这张卷子自己就有「补齐缺题」入口（不用去找别的地方）
                          missing > 0 ? h(Btn, { disabled: busy, onClick: () => doTopUp(p), title: `还缺 ${missing} 题，点这里接着写` }, `补齐缺题（${missing}）`) : null,
                          h(Btn, { disabled: busy || previewBusy, onClick: () => doPreview(p, version) }, '预览'),
                          h(Btn, { disabled: busy, onClick: () => doAiReview(p) }, 'AI 审题'),
                          h(Btn, { disabled: busy, onClick: () => doShare(p) }, '分享包'),
                          h(Btn, { disabled: busy || bad, onClick: () => doExport(p) }, '导出 PDF'),
                          h(Btn, { disabled: busy, onClick: () => doDeletePaper(p) }, '删除')))
                    })),
                  papers.length > 5
                    ? h('button', {
                      type: 'button', className: 'sq-history-more',
                      onClick: () => setHistoryAll(v => !v),
                    }, historyAll ? '收起历史' : `显示全部 ${papers.length} 张历史卷`)
                    : null),

            swap
              ? h(Overlay, { title: '换题', onClose: () => setSwap(null), wide: true },
                h('div', { className: 'sq-swap' },
                  h('p', { className: 'sq-hint' }, '当前：' + String(swap.current?.stem ?? '').slice(0, 160)),
                  swap.candidates?.length
                    ? swap.candidates.map(c => h('button', {
                      key: c.uid, type: 'button', className: 'sq-swap-item', disabled: swapBusy,
                      onClick: () => doSwap(c.uid),
                    },
                      h('span', { className: 'sq-swap-meta' }, `第 ${c.chapter} 章 · ${c.difficultyLabel ?? ''}`),
                      h('span', { className: 'sq-swap-stem' }, String(c.stem ?? '').slice(0, 140))))
                    : h('p', { className: 'sq-hint' }, '没有可替换的同题型题目')))
              : null,

            aiText
              ? h('div', { className: 'sq-ai-box' },
                h('div', { className: 'sq-ai-head' },
                  h('span', null, 'AI 审题 · ' + aiPaper),
                  h('button', { type: 'button', className: 'sq-icon-btn', onClick: () => setAiText(''), 'aria-label': '关闭 AI 文本' }, h(Icon, { name: 'close', size: 13 }))),
                h('pre', { className: 'sq-ai-text' }, aiText))
              : null,

        chapterCtx ? h(CtxMenu, {
          x: chapterCtx.x, y: chapterCtx.y,
          title: chapterLabel(chapterCtx.chapter, chapterCtx.title),
          initial: chapterCtx.title,
          renameLabel: '重命名章节', deleteLabel: '从出卷章节移除',
          onRename: title => renamePaperChapter(chapterCtx.chapter, title),
          onDelete: () => deletePaperChapter(chapterCtx.chapter),
          onError,
          onClose: () => setChapterCtx(null),
        }) : null,

        typeCtx ? h(CtxMenu, {
          x: typeCtx.x, y: typeCtx.y,
          title: typeCtx.label,
          initial: typeCtx.label,
          renameLabel: '重命名题型',
          editLabel: '改每题分值',
          deleteLabel: '删除题型',
          onRename: label => renameType(typeCtx.typeId, label),
          onEdit: () => setTypeDialog({
            mode: 'score', typeId: typeCtx.typeId, label: typeCtx.label, scorePer: typeCtx.scorePer,
          }),
          onDelete: () => deleteType(typeCtx.typeId),
          onError,
          onClose: () => setTypeCtx(null),
        }) : null,

        typeDialog
          ? h(TypeDialog, {
            state: typeDialog, busy,
            onClose: () => setTypeDialog(null),
            onSubmit: async values => {
              if (typeDialog.mode === 'add') await addType(values)
              else await changeTypeScore(typeDialog.typeId, Number(values.scorePer) || 1)
              setTypeDialog(null)
            },
            onError,
          }) : null)))
    }
    /**
     * 新建题型 / 改分值的轻量浮层。
     * 和删除章节一样是小窗口，不跳整页。
     */
    function TypeDialog({ state, onClose, onSubmit, onError, busy }) {
      const isAdd = state.mode === 'add'
      const [label, setLabel] = useState(state.label ?? '')
      const [scorePer, setScorePer] = useState(String(state.scorePer ?? 2))
      const [hasOptions, setHasOptions] = useState(Boolean(state.options))
      const [needsRubric, setNeedsRubric] = useState(Boolean(state.rubric))
      const [localBusy, setLocalBusy] = useState(false)
      const ref = useRef(null)

      useEffect(() => {
        const onDown = e => { if (ref.current && !ref.current.contains(e.target)) onClose() }
        const onKey = e => { if (e.key === 'Escape') onClose() }
        document.addEventListener('mousedown', onDown)
        document.addEventListener('keydown', onKey)
        return () => {
          document.removeEventListener('mousedown', onDown)
          document.removeEventListener('keydown', onKey)
        }
      }, [onClose])

      const submit = async () => {
        const clean = label.trim()
        if (!clean) { onError?.('题型名称不能为空'); return }
        setLocalBusy(true)
        try {
          if (isAdd) await onSubmit({ label: clean, scorePer: Number(scorePer) || 2, options: hasOptions, rubric: needsRubric })
          else await onSubmit({ scorePer: Number(scorePer) || 1 })
        } catch (e) { onError?.(e.message) } finally { setLocalBusy(false) }
      }

      const left = Math.max(8, Math.min(window.innerWidth / 2 - 140, window.innerWidth - 296))
      const top = Math.max(8, Math.min(window.innerHeight / 2 - 120, window.innerHeight - 300))
      const disabled = localBusy || busy

      return h('div', {
        ref, className: 'sq-ctx sq-ctx-wide', style: { left, top }, role: 'dialog',
        onContextMenu: e => e.preventDefault(),
      },
        h('div', { className: 'sq-ctx-title' }, isAdd ? '新建题型' : `「${state.label}」每题分值`),
        isAdd
          ? h('input', {
            className: 'sq-ctx-input', value: label, autoFocus: true, placeholder: '例如：名词解释、判断题（双语）',
            onChange: e => setLabel(e.target.value),
            onKeyDown: e => { if (e.key === 'Enter') void submit() },
          })
          : null,
        h('div', { className: 'sq-ctx-field' },
          h('label', null, '每题分值'),
          h('input', {
            type: 'number', min: 1, className: 'sq-num', value: scorePer,
            onChange: e => setScorePer(e.target.value),
          })),
        isAdd
          ? h('div', { className: 'sq-ctx-checks' },
            h('label', null,
              h('input', { type: 'checkbox', checked: hasOptions, onChange: e => setHasOptions(e.target.checked) }),
              ' 有选项（选择题式）'),
            h('label', null,
              h('input', { type: 'checkbox', checked: needsRubric, onChange: e => setNeedsRubric(e.target.checked) }),
              ' 需要评分点（按步给分）'))
          : null,
        h('div', { className: 'sq-ctx-row' },
          h('button', { type: 'button', className: 'sq-ctx-btn', onClick: onClose, disabled }, '取消'),
          h('button', { type: 'button', className: 'sq-ctx-btn on', onClick: submit, disabled }, isAdd ? '创建' : '保存')))
    }

    /* ───────── 资料（勾选哪些材料用于出题 / 生成知识点） ───────── */
    function MaterialsTab({ subject, onError }) {
      const [items, setItems] = useState([])
      const [loading, setLoading] = useState(false)
      const [busy, setBusy] = useState(false)
      const [drag, setDrag] = useState(false)
      const [msg, setMsg] = useState('')
      const [matCtx, setMatCtx] = useState(null)
      const [bulk, setBulk] = useState(false)
      const [picked, setPicked] = useState([])
      const [confirmBulk, setConfirmBulk] = useState(false)
      const inputRef = useRef(null)

      const load = useCallback(async () => {
        setLoading(true)
        try { const r = await rpc('listMaterials', { subjectId: subject.id }); setItems(r.materials ?? []) }
        catch (e) { onError(e.message) } finally { setLoading(false) }
      }, [subject.id, onError])
      useEffect(() => { setItems([]); setMsg(''); setMatCtx(null); setBulk(false); setPicked([]); setConfirmBulk(false); load() }, [load])

      const save = async next => {
        setItems(next)
        try {
          const r = await rpc('setMaterialSelection', { subjectId: subject.id, selected: next.filter(x => x.selected).map(x => x.batch) })
          if (r.materials) setItems(r.materials)
        } catch (e) { onError(e.message); load() }
      }
      const toggle = batch => save(items.map(x => x.batch === batch ? { ...x, selected: !x.selected } : x))
      const toggleAll = on => save(items.map(x => ({ ...x, selected: on })))

      const beginBulk = batch => {
        setBulk(true); setPicked(batch ? [batch] : []); setConfirmBulk(false)
        setMsg('勾选要删除的资料，再点「删除所选」')
      }
      const togglePick = batch => setPicked(prev => prev.includes(batch) ? prev.filter(x => x !== batch) : [...prev, batch])
      const renameOne = async (m, name) => {
        const r = await rpc('renameMaterial', { subjectId: subject.id, batch: m.batch, name })
        if (r.materials) setItems(r.materials)
        setMsg('已重命名为「' + name + '」')
      }
      const remove = async batches => {
        const r = await rpc('deleteMaterials', { subjectId: subject.id, batches })
        if (r.materials) setItems(r.materials)
        setPicked(prev => prev.filter(x => !batches.includes(x)))
        setBulk(false); setConfirmBulk(false)
        setMsg('已删除 ' + batches.length + ' 份资料')
      }
      const openFolder = async m => {
        const r = await rpc('openMaterialFolder', { subjectId: subject.id, batch: m.batch })
        setMsg('已打开：' + r.dir)
      }
      const openCtx = (m, e) => { e.preventDefault(); setMatCtx({ m, x: e.clientX, y: e.clientY }) }

      const readBase64 = f => new Promise((resolve, reject) => {
        const fr = new FileReader()
        fr.onload = () => resolve(String(fr.result || '').split(',')[1] || '')
        fr.onerror = () => reject(new Error('读不到文件：' + f.name))
        fr.readAsDataURL(f)
      })

      const submit = async fileList => {
        const files = Array.from(fileList || [])
        if (!files.length) return
        setBusy(true); setMsg('正在识别并导入…')
        try {
          const paths = files.filter(f => f.path).map(f => f.path)
          const rest = files.filter(f => !f.path)
          const uploads = await Promise.all(rest.map(async f => ({ name: f.name, dataBase64: await readBase64(f) })))
          const r = await rpc('addMaterials', { subjectId: subject.id, paths, files: uploads })
          if (r.materials) setItems(r.materials)
          if (r.failed?.length) setMsg(r.failed.map(f => (f.name || '文件') + '：' + f.message).join('；'))
          else setMsg(r.added?.length ? '已加入 ' + r.added.length + ' 份资料' : '没有新增资料')
        } catch (e) { onError(e.message); setMsg('') } finally { setBusy(false) }
      }

      const onDrop = e => {
        e.preventDefault(); e.stopPropagation(); setDrag(false)
        submit(e.dataTransfer?.files ?? [])
      }
      const allOn = items.length > 0 && items.every(x => x.selected)
      const pickedUse = items.filter(x => x.selected).length

      return h('div', { className: 'sq-materials' },
        h('div', { className: 'sq-sec-head' },
          h('h2', null, '资料'),
          h('span', { className: 'sq-hint' }, items.length ? '已选 ' + pickedUse + ' / ' + items.length + ' 份 · 勾选的资料用于出题和生成知识点' : '勾选的资料用于出题和生成知识点'),
          items.length ? h(Btn, { onClick: () => { if (bulk) { setBulk(false); setPicked([]); setConfirmBulk(false) } else beginBulk() } }, bulk ? '退出批量' : '批量管理') : null),
        bulk && items.length ? h('div', { className: 'sq-mat-bulk' },
          h(Btn, { onClick: () => setPicked(items.map(x => x.batch)) }, '全选'),
          h(Btn, { onClick: () => setPicked([]) }, '取消全选'),
          h('span', { className: 'sq-hint' }, '已选 ' + picked.length + ' 份'),
          h(Btn, { variant: 'danger', disabled: busy || !picked.length, onClick: () => setConfirmBulk(true) }, '删除所选（' + picked.length + '）'),
          h(Btn, { onClick: () => { setBulk(false); setPicked([]); setConfirmBulk(false) } }, '退出批量')) : null,
        bulk && confirmBulk ? h('div', { className: 'sq-mat-confirm' },
          h(Note, { tone: 'error' }, '将删除 ' + picked.length + ' 份资料及其磁盘文件，不可恢复。'),
          h('div', { className: 'sq-dialog-actions' },
            h(Btn, { onClick: () => setConfirmBulk(false) }, '取消'),
            h(Btn, { variant: 'danger', disabled: busy, onClick: () => { void remove(picked).catch(e => onError(e.message)) } }, '确认删除'))) : null,
        loading ? h('p', { className: 'sq-hint' }, '读取资料中…') :
          items.length ? h('div', { className: 'sq-mat-list' },
            h('label', { className: 'sq-check sq-check-all' },
              h('input', { type: 'checkbox', checked: allOn, disabled: busy, onChange: e => toggleAll(e.target.checked) }),
              h('span', null, '全选')),
            items.map(m => h('div', { key: m.batch, className: 'sq-mat-item', onContextMenu: e => openCtx(m, e) },
              bulk ? h('input', { type: 'checkbox', className: 'sq-mat-pick', checked: picked.includes(m.batch), disabled: busy, 'aria-label': '选择删除 ' + m.name, onChange: () => togglePick(m.batch) }) : null,
              h('label', { className: 'sq-check' },
                h('input', { type: 'checkbox', checked: Boolean(m.selected), disabled: busy, onChange: () => toggle(m.batch) }),
                h('span', { className: 'sq-check-label', title: m.name }, m.name),
                m.parsed ? h('span', { className: 'sq-mat-tag' }, m.pending ? '待解析' : '解析') : null,
                h('span', { className: 'sq-count' }, m.blocks ? m.blocks + ' 段' : m.files + ' 文件')),
              h('button', { type: 'button', className: 'sq-mat-more', title: '资料操作（右键）', 'aria-label': m.name + ' 资料操作',
                onClick: e => { const r = e.currentTarget.getBoundingClientRect(); setMatCtx({ m, x: r.left, y: r.bottom }) } }, '⋯'))))
          : h('p', { className: 'sq-hint' }, '还没有资料。把文件拖进下面的框里，或点加号选择文件。'),
        h('div', {
          className: 'sq-drop' + (drag ? ' on' : ''), role: 'button', tabIndex: 0, 'aria-label': '添加资料',
          onClick: () => inputRef.current?.click(),
          onKeyDown: e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); inputRef.current?.click() } },
          onDragOver: e => { e.preventDefault(); e.stopPropagation(); setDrag(true) },
          onDragLeave: e => { e.preventDefault(); setDrag(false) },
          onDrop,
        },
          h(Icon, { name: 'plus', size: 22 }),
          h('span', { className: 'sq-drop-hint' }, busy ? '处理中…' : '拖入文件'),
          h('input', { ref: inputRef, type: 'file', multiple: true, style: { display: 'none' },
            onChange: e => { submit(e.target.files); e.target.value = '' } })),
        msg ? h('p', { className: 'sq-hint' }, msg) : null,
        matCtx ? h(CtxMenu, {
          x: matCtx.x, y: matCtx.y, title: matCtx.m.name, initial: matCtx.m.name,
          renameLabel: '重命名资料', deleteLabel: '删除资料',
          extra: [
            { key: 'open', label: '打开所在文件夹', onClick: () => { void openFolder(matCtx.m).catch(e => onError(e.message)) } },
            { key: 'bulk', label: '批量删除…', onClick: () => beginBulk(matCtx.m.batch) },
          ],
          onRename: name => renameOne(matCtx.m, name),
          onDelete: () => remove([matCtx.m.batch]),
          onError,
          onClose: () => setMatCtx(null),
        }) : null)
    }

    /* ───────── 知识点 ───────── */
    function CardsTab({ subject, onError, onRefresh }) {
      const [data, setData] = useState(null)
      const [loading, setLoading] = useState(false)
      const [phase, setPhase] = useState('')
      const [query, setQuery] = useState('')
      const [level, setLevel] = useState('')
      const [chapter, setChapter] = useState(0)
      const [genOpen, setGenOpen] = useState(false)
      const [confirmAll, setConfirmAll] = useState(false)
      const [confirmAllDelete, setConfirmAllDelete] = useState(false)
      const [ctxMenu, setCtxMenu] = useState(null)
      const [editCard, setEditCard] = useState(null)
      const [cleanPreview, setCleanPreview] = useState(null)
      const [recycleOpen, setRecycleOpen] = useState(false)
      const [bin, setBin] = useState({ items: [] })

      const flat = data ? data.flat === true : subject.cardChapters === false

      useEffect(() => {
        setChapter(0)
        setData(null)
      }, [subject.id])

      const load = useCallback(async () => {
        if (!subject.hasCards) { setData(null); return }
        setLoading(true)
        try {
          const res = await rpc('cards', { subjectId: subject.id, chapter: chapter || undefined, level: level || undefined, query: query || undefined })
          setData(res)
        } catch (e) { onError(e.message) } finally { setLoading(false) }
      }, [subject.id, subject.hasCards, chapter, level, query, onError])
      useEffect(() => { void load() }, [load])

      const loadBin = useCallback(async () => {
        try { setBin(await rpc('recycle', { action: 'list' })) } catch { /* 忽略 */ }
      }, [])
      useEffect(() => { void loadBin() }, [loadBin])

      const runGenerate = useCallback(async ({ mode = 'all', chapters: only, demand = '' }) => {
        setGenOpen(false)
        setConfirmAll(false)
        setLoading(true)
        setPhase(mode === 'chapters' ? '生成：正在按所选章节生成' : '生成：正在生成全部知识点')
        try {
          await new Promise(r => setTimeout(r, 30))
          const res = await rpc('generateCards', {
            subjectId: subject.id, mode, chapters: only, demand, useImport: true,
          })
          setPhase(`完成：${mode === 'chapters' ? '已更新所选章节' : '已生成全部'}，共 ${res.totals?.cards ?? 0} 张卡片`)
          setChapter(0)
          await load()
          onRefresh?.()
        } catch (e) { onError(e.message); setPhase('失败：' + e.message) } finally { setLoading(false) }
      }, [subject.id, load, onError, onRefresh])

      const doDelete = useCallback(async target => {
        if (!target) return
        setLoading(true)
        try {
          if (target.kind === 'chapter') {
            await rpc('deleteChapter', { subjectId: subject.id, chapterNo: target.no })
            setPhase(`已删除第 ${target.no} 章（${target.count} 张），已移入回收站`)
            setChapter(0)
          } else {
            await rpc('deleteCard', { subjectId: subject.id, cardId: target.id })
            setPhase('已移入回收站（下次重启 DSH 时清空）')
          }
          await load()
          await loadBin()
          onRefresh?.()
        } catch (e) { onError(e.message) } finally { setLoading(false) }
      }, [subject.id, load, loadBin, onError, onRefresh])

      const doRestore = useCallback(async file => {
        try {
          await rpc('recycle', { action: 'restore', file })
          await load()
          await loadBin()
          onRefresh?.()
        } catch (e) { onError(e.message) }
      }, [load, loadBin, onError, onRefresh])

      const doDeleteAll = useCallback(async () => {
        setConfirmAllDelete(false)
        setLoading(true)
        try {
          const res = await rpc('deleteAllCards', { subjectId: subject.id })
          setPhase(`已完成：删除全部知识点（${res.removedCards ?? 0} 张），已移入回收站`)
          setChapter(0)
          await load()
          await loadBin()
          onRefresh?.()
        } catch (e) { onError(e.message) } finally { setLoading(false) }
      }, [subject.id, load, loadBin, onError, onRefresh])

      const doRename = useCallback(async (target, value) => {
        if (!target) return
        setLoading(true)
        try {
          if (target.kind === 'chapter') {
            await rpc('renameChapter', { subjectId: subject.id, chapterNo: target.no, title: value })
          } else {
            await rpc('renameCard', { subjectId: subject.id, cardId: target.id, name: value })
          }
          await load()
          onRefresh?.()
        } catch (e) { onError(e.message) } finally { setLoading(false) }
      }, [subject.id, load, onError, onRefresh])

      const doSaveCard = useCallback(async patch => {
        if (!editCard) return
        setLoading(true)
        try {
          await rpc('updateCard', { subjectId: subject.id, cardId: editCard.id, patch })
          setEditCard(null)
          await load()
          onRefresh?.()
        } catch (e) { onError(e.message) } finally { setLoading(false) }
      }, [editCard, subject.id, load, onError, onRefresh])

      /** AI 清洗走后台任务 + 轮询：显示用时、可取消（一次模型调用没有可分的阶段）。 */
      const [cleanJob, setCleanJob] = useState(null) // { jobId, elapsed, status }
      const cleanJobRef = useRef(null)
      const cleanPollRef = useRef(null)

      const doClean = useCallback(async () => {
        if (!chapter) { onError('先选一个章节再清洗'); return }
        setLoading(true)
        setCleanJob({ jobId: '', elapsed: 0, status: 'running' })
        setPhase('AI 清洗：正在整理本章卡片…')
        try {
          const started = await rpc('aiCleanStart', { subjectId: subject.id, chapterNo: chapter })
          cleanJobRef.current = started.jobId
          setCleanJob({ jobId: started.jobId, elapsed: 0, status: 'running' })
          let res = null
          for (;;) {
            await new Promise(r => setTimeout(r, 1000))
            let q
            try { q = await rpc('aiCleanPoll', { jobId: started.jobId }) } catch (e) { throw e }
            setCleanJob({ jobId: started.jobId, elapsed: Number(q.elapsed) || 0, status: q.status })
            if (q.status === 'done') { res = q; break }
            if (q.status === 'stopped') { setPhase(q.text || '已取消 AI 清洗'); setCleanJob(null); return }
            if (q.status === 'failed') throw new Error(q.error || 'AI 清洗失败')
          }
          setCleanPreview(res)
          setPhase(`AI 清洗完成：${res.before} 张 → ${res.after} 张，等待确认`)
          setCleanJob(null)
        } catch (e) { onError(e.message); setPhase('AI 清洗失败'); setCleanJob(null) } finally { setLoading(false) }
      }, [chapter, subject.id, onError])

      const stopClean = useCallback(async () => {
        const jobId = cleanJobRef.current
        if (!jobId) return
        try { await rpc('aiCleanStop', { jobId }); setPhase('正在取消 AI 清洗…') } catch (e) { onError(e.message) }
      }, [onError])

      const applyClean = useCallback(async () => {
        if (!cleanPreview) return
        setLoading(true)
        try {
          await rpc('aiCleanApply', { subjectId: subject.id, chapterNo: cleanPreview.chapterNo, cards: cleanPreview.cards })
          setCleanPreview(null)
          setPhase('AI 清洗已应用')
          await load()
          onRefresh?.()
        } catch (e) { onError(e.message) } finally { setLoading(false) }
      }, [cleanPreview, subject.id, load, onError, onRefresh])

      const doPurgeBin = useCallback(async () => {
        try {
          await rpc('recycle', { action: 'purge' })
          await loadBin()
        } catch (e) { onError(e.message) }
      }, [loadBin, onError])

      const doExport = useCallback(async bare => {
        setLoading(true)
        try {
          setPhase(bare ? '导出：只把知识点生成为 PDF' : '导出：完整 PDF')
          const res = await rpc('exportCards', {
            subjectId: subject.id, chapter: chapter || undefined, level: level || undefined, query: query || undefined,
            scope: !flat && chapter ? 'chapter' : 'book', bare,
          })
          setPhase('完成：' + res.pdfPath.split(/[\\/]/).pop())
        } catch (e) { onError(e.message); setPhase('导出失败') } finally { setLoading(false) }
      }, [subject.id, chapter, level, query, flat, onError])

      return h('div', { className: 'sq-col' },
        // AI 清洗的任务条：一次模型调用没有可分的阶段，就显示「进行中 + 已用时间 + 取消」
        cleanJob
          ? h('div', { className: 'sq-task sq-task--single' },
            h('div', { className: 'sq-task-top' },
              h('span', { className: 'sq-task-dot is-run' }),
              h('span', { className: 'sq-task-title' }, 'AI 清洗 · 第 ' + chapter + ' 章'),
              h('span', { className: 'sq-task-step' }, cleanJob.status === 'stopping' ? '正在取消…' : '正在整理本章卡片（一次模型调用）'),
              h('button', { type: 'button', className: 'sq-task-btn sq-task-cancel', onClick: stopClean }, '取消')),
            h('div', { className: 'sq-task-meta' },
              h('span', null, '已用 ' + fmtDuration(cleanJob.elapsed || 0)),
              h('span', { className: 'sq-task-note' }, '取消不会改动任何卡片')))
          : (phase ? h('div', { className: 'sq-phase' }, loading ? h(Spin, { text: phase }) : phase) : null),

        h('div', { className: 'sq-toolbar' },
          h('div', { className: 'sq-toolbar-left' },
            !flat ? h(Btn, { icon: 'refresh', disabled: loading, onClick: () => setGenOpen(true) }, '生成章节知识点') : null,
            h(Btn, { icon: 'refresh', disabled: loading, onClick: () => setConfirmAll(true) }, '生成全部知识点'),
            !flat ? h(Btn, { disabled: loading || !chapter, onClick: doClean, title: chapter ? '用模型清洗当前章节' : '先选一章' }, 'AI 清洗') : null),
          h('div', { className: 'sq-toolbar-right' },
            h(Btn, { icon: 'trash', onClick: () => { setRecycleOpen(v => !v); void loadBin() } },
              '回收站' + (bin.items?.length ? '(' + bin.items.length + ')' : '')),
            h(Btn, { icon: 'trash', disabled: loading || !(data?.totals?.cards > 0), onClick: () => setConfirmAllDelete(true) }, '全部删除'))),

        recycleOpen ? h('div', { className: 'sq-recycle' },
          h('div', { className: 'sq-recycle-head' },
            h('span', null, '回收站（下次重启 DSH 时清空）'),
            (bin.items ?? []).length ? h(Btn, { onClick: doPurgeBin }, '清空回收站') : null),
          (bin.items ?? []).length === 0
            ? h('p', { className: 'sq-hint' }, '回收站为空')
            : bin.items.map(it => h('div', { key: it.file, className: 'sq-recycle-item' },
              h('span', null, it.name + (it.subjectId ? ' · ' + it.subjectId : '')),
              h(Btn, { onClick: () => doRestore(it.file) }, '恢复')))) : null,

        !data
          ? h('div', { className: 'sq-center' },
            loading ? h(Spin, { text: '载入中…' })
              : h('p', null, '本科目还没有知识点。在会话里让我导入资料后，再点「生成全部知识点」。'))
          : h('div', { className: 'sq-split' + (flat ? ' sq-flat' : '') },
            flat ? null : h('aside', { className: 'sq-side' },
              h('section', null,
                h('h4', null, '章节'),
                h('div', { className: 'sq-chap-row' },
                  h('button', { type: 'button', className: 'sq-chap' + (chapter === 0 ? ' on' : ''), onClick: () => setChapter(0) },
                    h('span', { className: 'sq-chap-name' }, '全部'),
                    h('span', { className: 'sq-count' }, data.totals?.cards ?? 0))),
                (data.chapters ?? []).map(c => h('div', {
                  key: c.no, className: 'sq-chap-row',
                  onContextMenu: e => {
                    e.preventDefault()
                    setCtxMenu({ kind: 'chapter', no: c.no, title: c.title, count: c.count, x: e.clientX, y: e.clientY })
                  },
                  title: '右键：重命名 / 删除整章',
                },
                  h('button', {
                    type: 'button', className: 'sq-chap' + (chapter === c.no ? ' on' : ''),
                    onClick: () => setChapter(c.no),
                  },
                    h('span', { className: 'sq-chap-name' }, chapterLabel(c.no, c.title)),
                    h('span', { className: 'sq-count' }, c.count)),
                  h('button', {
                    type: 'button', className: 'sq-chap-del', title: '删除整章',
                    onClick: e => {
                      const r = e.currentTarget.getBoundingClientRect()
                      setCtxMenu({ kind: 'chapter', no: c.no, title: c.title, count: c.count, mode: 'delete', x: r.left, y: r.bottom })
                    },
                  }, h(Icon, { name: 'trash', size: 12 })))))),

            h('div', { className: 'sq-result' },
              h('div', { className: 'sq-bar' },
                h('input', { className: 'sq-input', value: query, placeholder: '搜索…', onChange: e => setQuery(e.target.value) }),
                h('div', { className: 'sq-seg' },
                  ['', 'A', 'B', 'C'].map(l => h('button', {
                    key: l || 'all', type: 'button', className: level === l ? 'on' : '', onClick: () => setLevel(l),
                  }, l || '全部'))),
                h(Btn, { icon: 'down', disabled: loading, onClick: () => doExport(false) }, '导出 PDF'),
                h(Btn, { icon: 'down', disabled: loading, onClick: () => doExport(true) }, '只导出知识点')),

              loading ? h('div', { className: 'sq-center' }, h(Spin, { text: '载入中…' }))
                : (data.cards ?? []).length === 0 ? h('div', { className: 'sq-center' }, h('p', null, '没有匹配的卡片'))
                  : h('div', { className: 'sq-cards' },
                    data.cards.map((c, i) => h(Card, {
                      key: (c.id || '') + '-' + i, card: c,
                      // 段落模板由后端按学科给出，界面与导出 PDF 保持一致
                      template: data.template,
                      onContext: e => setCtxMenu({ kind: 'card', id: c.id, name: c.name, x: e.clientX, y: e.clientY }),
                    }))))),

        genOpen ? h(GenerateDialog, {
          subject,
          chapters: (data?.chapters?.length
            ? data.chapters.map(c => ({ chapter: c.no, title: c.title, count: c.count }))
            : subject.chapters),
          busy: loading,
          onClose: () => setGenOpen(false),
          onSubmit: payload => runGenerate({ mode: 'chapters', ...payload }),
        }) : null,

        confirmAll ? h(Overlay, { title: '生成全部知识点', onClose: () => setConfirmAll(false) },
          h('p', { className: 'sq-hint' },
            `将重新生成全部章节，覆盖现有 ${data?.totals?.cards ?? 0} 张卡片。`),
          h('div', { className: 'sq-dialog-actions' },
            h(Btn, { onClick: () => setConfirmAll(false) }, '取消'),
            h(Btn, { variant: 'primary', onClick: () => runGenerate({ mode: 'all' }), disabled: loading }, '重新生成全部'))) : null,

        ctxMenu ? h(CtxMenu, {
          x: ctxMenu.x, y: ctxMenu.y,
          title: ctxMenu.kind === 'chapter' ? chapterLabel(ctxMenu.no, ctxMenu.title) : ctxMenu.name,
          initial: ctxMenu.kind === 'chapter' ? ctxMenu.title : ctxMenu.name,
          mode: ctxMenu.mode || 'menu',
          renameLabel: ctxMenu.kind === 'chapter' ? '重命名章节' : '重命名知识点',
          editLabel: '编辑知识点',
          deleteLabel: ctxMenu.kind === 'chapter' ? '删除整章' : '删除知识点',
          onRename: value => doRename(ctxMenu, value),
          onEdit: ctxMenu.kind === 'card' ? async () => {
            try {
              const r = await rpc('cardDetail', { subjectId: subject.id, cardId: ctxMenu.id })
              setEditCard(r.card)
            } catch (e) { onError(e.message) }
          } : undefined,
          onDelete: () => doDelete(ctxMenu),
          onError,
          onClose: () => setCtxMenu(null),
        }) : null,

        confirmAllDelete ? h(Overlay, { title: '全部删除', onClose: () => setConfirmAllDelete(false) },
          h('p', { className: 'sq-hint' },
            `删除「${subject.name}」的全部知识点（${data?.totals?.cards ?? 0} 张）？将移入回收站，下次重启 DSH 时清空。`),
          h('div', { className: 'sq-dialog-actions' },
            h(Btn, { onClick: () => setConfirmAllDelete(false) }, '取消'),
            h(Btn, { variant: 'primary', onClick: doDeleteAll, disabled: loading }, '全部移入回收站'))) : null,

        cleanPreview ? h(Overlay, { title: 'AI 清洗预览', onClose: () => setCleanPreview(null), wide: true },
          h('div', { className: 'sq-form' },
            h('p', { className: 'sq-hint' },
              `第 ${cleanPreview.chapterNo} 章 ${cleanPreview.chapterTitle}：${cleanPreview.before} 张 → ${cleanPreview.after} 张。${cleanPreview.cleanedPart < cleanPreview.before ? `只清洗前 ${cleanPreview.cleanedPart} 张，其余保留。` : ''}确认后写入，原卡片会被替换。`),
            h('div', { className: 'sq-clean-list' },
              (cleanPreview.cards ?? []).slice(0, 20).map((c, i) => h('div', { key: i, className: 'sq-clean-item' },
                h('span', { className: 'sq-lv lv' + c.level }, c.level),
                h('span', null, c.name)))),
            h('div', { className: 'sq-dialog-actions' },
              h(Btn, { onClick: () => setCleanPreview(null) }, '取消'),
              h(Btn, { variant: 'primary', onClick: applyClean, disabled: loading }, loading ? '写入中…' : '确认写入')))) : null,

        editCard ? h(EditCardDialog, {
          card: editCard,
          busy: loading,
          profile: data?.profile,
          onClose: () => setEditCard(null),
          onSave: doSaveCard,
        }) : null)
    }

    /* ───────── 编辑知识点 ───────── */
    function EditCardDialog({ card, busy, onClose, onSave, profile }) {
      const [name, setName] = useState(card.name ?? '')
      const [level, setLevel] = useState(card.level ?? 'B')
      const [what, setWhat] = useState(card.what ?? '')
      const [formula, setFormula] = useState((card.formula ?? []).join('\n'))
      const [symbols, setSymbols] = useState(card.symbols ?? '')
      const [howto, setHowto] = useState((card.howto ?? []).join('\n'))
      const [pitfall, setPitfall] = useState(card.pitfall ?? '')
      const save = () => onSave({
        name: name.trim(), level, what, symbols, pitfall,
        formula: formula.split('\n').map(x => x.trim()).filter(Boolean),
        howto: howto.split('\n').map(x => x.trim()).filter(Boolean),
      })
      return h(Overlay, { title: '编辑知识点', onClose, wide: true },
        h('div', { className: 'sq-form' },
          h('div', { className: 'sq-edit-row' },
            h('label', { className: 'sq-form-field' }, '名称',
              h('input', { className: 'sq-input', value: name, onChange: e => setName(e.target.value) })),
            h('label', { className: 'sq-form-field sq-edit-level' }, '等级',
              h('select', { className: 'sq-input', value: level, onChange: e => setLevel(e.target.value) },
                ['A', 'B', 'C'].map(x => h('option', { key: x, value: x }, x))))),
          h('label', { className: 'sq-form-field' }, profile?.needsFormula === false ? '核心内容' : '是什么',
            h('textarea', { className: 'sq-textarea', rows: 3, value: what, onChange: e => setWhat(e.target.value) })),
          // 只有理科体例才显示公式与符号输入框：解剖学这类学科没有这两段，
          // 留着输入框只会让人以为「必须填公式」。
          profile?.needsFormula ? h('label', { className: 'sq-form-field' }, '公式（一行一条，KaTeX/LaTeX）',
            h('textarea', { className: 'sq-textarea', rows: 3, value: formula, onChange: e => setFormula(e.target.value) })) : null,
          profile?.needsSymbols ? h('label', { className: 'sq-form-field' }, '符号/单位',
            h('textarea', { className: 'sq-textarea', rows: 2, value: symbols, onChange: e => setSymbols(e.target.value) })) : null,
          h('label', { className: 'sq-form-field' }, '怎么用（一行一步）',
            h('textarea', { className: 'sq-textarea', rows: 4, value: howto, onChange: e => setHowto(e.target.value) })),
          h('label', { className: 'sq-form-field' }, '易错',
            h('textarea', { className: 'sq-textarea', rows: 2, value: pitfall, onChange: e => setPitfall(e.target.value) })),
          h('div', { className: 'sq-dialog-actions' },
            h(Btn, { onClick: onClose, disabled: busy }, '取消'),
            h(Btn, { variant: 'primary', onClick: save, disabled: busy || !name.trim() }, busy ? '保存中…' : '保存'))))
    }

    /* ───────── 生成章节知识点（新页面） ───────── */
    function GenerateDialog({ subject, chapters, busy, onClose, onSubmit }) {
      const list = chapters?.length ? chapters : subject.chapters
      const all = list.map(c => c.chapter)
      const [sel, setSel] = useState(all)
      const [demand, setDemand] = useState('')
      const toggle = ch => setSel(prev => prev.includes(ch) ? prev.filter(x => x !== ch) : [...prev, ch])
      return h(Overlay, { title: '生成章节知识点', onClose, wide: true },
        h('div', { className: 'sq-form' },
          h('div', { className: 'sq-form-field' }, '选择章节',
            h('label', { className: 'sq-check sq-check-all' },
              h('input', {
                type: 'checkbox', checked: sel.length === all.length,
                onChange: e => setSel(e.target.checked ? all : []),
              }), h('span', null, '全选')),
            h('div', { className: 'sq-chap-grid' },
              list.map(c => h('label', { key: c.chapter, className: 'sq-check' },
                h('input', { type: 'checkbox', checked: sel.includes(c.chapter), onChange: () => toggle(c.chapter) }),
                h('span', { className: 'sq-check-label' }, chapterLabel(c.chapter, c.title)),
                h('span', { className: 'sq-count' }, c.count))))),
          h('label', { className: 'sq-form-field' }, '生成要求（可空）',
            h('textarea', {
              className: 'sq-textarea', rows: 3, value: demand,
              placeholder: '例如：每章 8—12 个；重点覆盖公式推导；只保留考试会考的',
              onChange: e => setDemand(e.target.value),
            })),
          h('div', { className: 'sq-dialog-actions' },
            h(Btn, { onClick: onClose, disabled: busy }, '取消'),
            h(Btn, {
              variant: 'primary', disabled: busy || !sel.length,
              onClick: () => onSubmit({ chapters: sel, demand }),
            }, busy ? '生成中…' : '开始生成'))))
    }

    /**
     * 一张知识点卡片。
     *
     * 段落不写死，按后端给的 template 渲染——和导出 PDF 用同一套规则。
     * 这样解剖学这类没有公式的学科，界面上不会再出现「公式 无公式 / 符号 —」，
     * 而是显示「核心内容 / 要点 / 易错辨析 / 临床联系」。
     */
    const DEFAULT_TEMPLATE = [
      { field: 'what', label: '是什么' },
      { field: 'formula', label: '公式' },
      { field: 'symbols', label: '符号/单位' },
      { field: 'howto', label: '怎么用' },
      { field: 'pitfall', label: '易错' },
    ]

    /** 某字段在这张卡片里有没有内容（等价后端 fieldVisible）。 */
    function hasField(card, field) {
      if (field === 'what') return Boolean(String(card.whatHtml || '').trim())
      if (field === 'formula') return Boolean(card.formulaHtml?.length)
      if (field === 'symbols') return Boolean(String(card.symbolsHtml || '').trim())
      if (field === 'howto') return Boolean(card.howtoHtml?.length)
      if (field === 'pitfall') return Boolean(String(card.pitfallHtml || '').trim())
      if (field === 'clinical') return Boolean(card.clinicalHtml?.length)
      return false
    }

    function Card({ card, onContext, template }) {
      const [open, setOpen] = useState(false)
      const tpl = template?.length ? template : DEFAULT_TEMPLATE
      // 按模板挑出真正要显示的段落；空段落整段不出现
      const sections = tpl.filter(sec => hasField(card, sec.field))
      return h('article', {
        className: 'sq-card lv' + card.level,
        onContextMenu: e => { e.preventDefault(); onContext?.(e) },
        title: '右键：重命名 / 删除这张卡片',
      },
        h('header', {
          className: 'sq-card-h', role: 'button', tabIndex: 0,
          onClick: () => setOpen(o => !o),
          onKeyDown: e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setOpen(o => !o) } },
        },
          h('span', { className: 'sq-card-idx' }, card.id?.split('-')[1] ?? ''),
          h('span', { className: 'sq-card-name' }, card.name),
          card.kind ? h('span', { className: 'sq-card-kind' }, card.kind) : null,
          h('span', { className: 'sq-lv lv' + card.level }, card.level),
          h('span', { className: 'sq-card-chev' }, h(Icon, { name: open ? 'down' : 'chev', size: 14 }))),
        open
          ? h('div', { className: 'sq-card-body' },
            sections.map(sec => {
              if (sec.field === 'formula') {
                return h('div', { key: sec.field, className: 'sq-sec' },
                  h('span', { className: 'sq-tag' }, sec.label),
                  card.formulaHtml.map((f, i) => h('div', { key: i, className: 'sq-formula', dangerouslySetInnerHTML: { __html: f } })))
              }
              if (sec.field === 'howto') {
                return h('div', { key: sec.field, className: 'sq-sec' },
                  h('span', { className: 'sq-tag' }, sec.label),
                  h('ol', { className: 'sq-howto' }, card.howtoHtml.map((s, i) => h('li', { key: i, dangerouslySetInnerHTML: { __html: s } }))))
              }
              if (sec.field === 'clinical') {
                return h('div', { key: sec.field, className: 'sq-sec sq-sec-cli' },
                  h('span', { className: 'sq-tag' }, sec.label),
                  card.clinicalHtml.map((s, i) => h('div', { key: i, dangerouslySetInnerHTML: { __html: s } })))
              }
              const html = sec.field === 'what' ? card.whatHtml
                : sec.field === 'symbols' ? card.symbolsHtml
                : card.pitfallHtml
              const cls = sec.field === 'pitfall' ? 'sq-sec sq-sec-pit' : 'sq-sec'
              return h('div', { key: sec.field, className: cls },
                h('span', { className: 'sq-tag' }, sec.label),
                h('div', { dangerouslySetInnerHTML: { __html: html || '' } }))
            })
          )
          : h('div', { className: 'sq-card-peek', dangerouslySetInnerHTML: { __html: card.whatHtml || '' } })
      )
    }

    /* ───────── 弹窗容器 ───────── */
    function Overlay({ title, children, onClose, wide }) {
      const ref = useRef(null)
      useEffect(() => {
        const onKey = e => { if (e.key === 'Escape') { e.preventDefault(); onClose() } }
        document.addEventListener('keydown', onKey)
        return () => document.removeEventListener('keydown', onKey)
      }, [onClose])
      return h('div', { className: 'sq-overlay', onClick: e => { if (e.target === e.currentTarget) onClose() } },
        h('section', { className: 'sq-dialog' + (wide ? ' sq-dialog-wide' : ''), ref, role: 'dialog', 'aria-modal': true, 'aria-label': typeof title === 'string' ? title : undefined },
          h('header', { className: 'sq-dialog-head' },
            h('h2', null, title),
            h('button', { type: 'button', className: 'sq-icon-btn', onClick: onClose, 'aria-label': '关闭' },
              h(Icon, { name: 'close', size: 16 }))),
          h('div', { className: 'sq-dialog-body' }, children)))
    }

    /* ───────── 外壳与样式 ───────── */
    function Shell({ children }) {
      return h('section', { className: 'sq' }, h('style', null, CSS), children)
    }

    const CSS = `
.sq{
  --bg:var(--dsw-alias-bg-layer-1,#161618);--soft:var(--dsw-alias-bg-layer-2,#1f1f22);
  --text:var(--dsw-alias-label-primary,#f5f5f7);--muted:var(--dsw-alias-label-secondary,#a1a1aa);
  --line:var(--dsw-alias-border-l2,#3a3a3e);--accent:var(--dsw-alias-brand-primary,#f5f5f7);
  --err:var(--dsw-alias-state-error-primary,#ff6b6b);--ok:var(--dsw-alias-state-success-primary,var(--ok));
  --brand:var(--dsw-alias-brand-primary,var(--brand));--on-brand:#ffffff;--warn:var(--dsw-alias-state-warning-primary,var(--warn));
  display:flex;flex-direction:column;height:100%;min-height:0;min-width:0;
  background:var(--bg);color:var(--text);font:13px/1.55 var(--dsh-font-family-content,system-ui,-apple-system,"Segoe UI","Microsoft YaHei",sans-serif);
  padding:calc(14px + var(--dsh-frame-top-clearance,0px)) 18px 0 max(18px,var(--dsh-frame-leading-clearance,0px));
  box-sizing:border-box;overflow:hidden;
}
.sq *,.sq *::before,.sq *::after{box-sizing:border-box}
.sq h2,.sq h4,.sq p{margin:0}
.sq button,.sq input,.sq textarea{font:inherit;color:inherit}
.sq :focus-visible{outline:2px solid var(--brand,var(--brand));outline-offset:2px;border-radius:4px}
.sq h4{font-size:12px;font-weight:600;color:var(--muted);letter-spacing:.04em;margin:0 0 7px}

.sq-form{display:flex;flex-direction:column;gap:12px}
.sq-form-field{display:flex;flex-direction:column;gap:5px;font-size:12px;color:var(--muted)}
.sq-edit-row{display:flex;gap:8px}
.sq-edit-row .sq-form-field:first-child{flex:1}
.sq-edit-level{width:90px;flex:0 0 auto}
.sq-clean-list{display:flex;flex-direction:column;gap:3px;max-height:240px;overflow:auto;border:1px solid var(--line);border-radius:5px;padding:6px}
.sq-clean-item{display:flex;align-items:center;gap:6px;font-size:12px;padding:2px 3px}
.sq-recycle{display:flex;flex-direction:column;gap:5px;margin-top:10px;border-top:1px solid var(--line);padding-top:10px}
.sq-recycle-head{display:flex;align-items:center;justify-content:space-between;gap:8px;font-size:12px;color:var(--muted)}
.sq-recycle-item{display:flex;align-items:center;justify-content:space-between;gap:8px;font-size:12px;color:var(--muted)}

.sq-body{display:grid;grid-template-columns:208px minmax(0,1fr);gap:14px;flex:1;min-height:0;padding-top:0}
.sq-body.sq-nav-min{grid-template-columns:44px minmax(0,1fr)}
.sq-nav-min .sq-nav-item span{display:none}
.sq-nav-min .sq-nav-item{justify-content:center;padding:9px 4px}
.sq-nav-min .sq-nav-toggle span{display:none}
.sq-nav{display:flex;flex-direction:column;gap:2px;border-right:1px solid var(--line);padding-right:10px;min-height:0;min-width:0}
.sq-nav-title{font-size:12px;font-weight:600;color:var(--muted);letter-spacing:.06em;padding:2px 8px 5px;flex:0 0 auto}
.sq-subj-list{display:flex;flex-direction:column;gap:1px;flex:0 1 auto;min-height:0;overflow:auto}
.sq-subj-item{display:flex;align-items:center;gap:7px;width:100%;padding:6px 8px;border:0;border-radius:6px;background:transparent;color:var(--muted);font-size:13px;text-align:left;cursor:pointer;white-space:nowrap}
.sq-subj-item:hover{background:var(--soft);color:var(--text)}
.sq-subj-item.on{background:var(--soft);color:var(--text);font-weight:600}
.sq-subj-badge{display:none;width:22px;height:22px;border-radius:5px;background:var(--soft);align-items:center;justify-content:center;font-size:12px;font-weight:600;flex:0 0 auto}
.sq-subj-name{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis}
.sq-subj-count{font-size:12px;color:var(--muted);flex:0 0 auto}
.sq-subj-add{display:flex;align-items:center;gap:6px;width:100%;padding:6px 8px;border:0;border-radius:6px;background:transparent;color:var(--muted);font-size:12px;cursor:pointer;margin-top:3px;white-space:nowrap}
.sq-subj-add:hover{background:var(--soft);color:var(--text)}
.sq-nav-sep{height:1px;background:var(--line);margin:8px 2px;flex:0 0 auto}
.sq-nav-main{display:flex;flex-direction:column;gap:2px;min-height:0}
.sq-nav-item{display:flex;align-items:center;gap:8px;padding:8px 9px;border:0;border-radius:6px;background:transparent;color:var(--muted);cursor:pointer;font-size:13px;text-align:left;white-space:nowrap}
.sq-nav-item:hover{background:var(--soft);color:var(--text)}
.sq-nav-toggle{display:flex;align-items:center;gap:6px;margin-top:auto;padding:7px 9px;border:0;border-radius:6px;background:transparent;color:var(--muted);cursor:pointer;font-size:12px}
.sq-nav-toggle:hover{background:var(--soft);color:var(--text)}
.sq-nav-on{background:var(--soft);color:var(--text);font-weight:600}
.sq-nav-min .sq-nav-title{display:none}
.sq-nav-min .sq-subj-name,.sq-nav-min .sq-subj-count,.sq-nav-min .sq-subj-add span{display:none}
.sq-nav-min .sq-subj-item,.sq-nav-min .sq-subj-add{justify-content:center;padding:6px 4px}
.sq-nav-min .sq-subj-badge{display:inline-flex}

.sq-main{min-width:0;min-height:0;overflow:auto;padding-right:2px}
.sq-col{display:flex;flex-direction:column;gap:9px;min-height:0;height:100%}
.sq-phase{display:flex;align-items:center;gap:7px;padding:6px 10px;border:1px solid var(--line);border-radius:6px;background:var(--soft);font-size:12px;color:var(--muted);flex:0 0 auto}

.sq-split{display:grid;grid-template-columns:250px minmax(0,1fr);gap:14px;flex:1;min-height:0}
.sq-split.sq-flat{grid-template-columns:minmax(0,1fr)}
.sq-toolbar{display:flex;align-items:center;justify-content:space-between;gap:8px;flex:0 0 auto;flex-wrap:wrap;padding-bottom:8px;border-bottom:1px solid var(--line)}
.sq-toolbar-left,.sq-toolbar-right{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
.sq-side{min-width:0;overflow:auto;padding-right:4px}
.sq-side section{margin-bottom:16px}
.sq-result{display:flex;flex-direction:column;min-width:0;min-height:0}

.sq-check{display:flex;align-items:center;gap:6px;padding:3px 2px;border-radius:4px;font-size:12px;cursor:pointer}
.sq-check:hover{background:var(--soft)}
.sq-check input{width:13px;height:13px;accent-color:var(--accent);flex:0 0 auto}
.sq-check-label{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.sq-count{font-size:12px;color:var(--muted);flex:0 0 auto}

.sq-type{display:flex;align-items:center;gap:4px;padding:4px 2px;font-size:12px;border-radius:4px;cursor:grab}
.sq-type:hover{background:var(--soft)}
.sq-type-drag{opacity:.5}
.sq-grip{display:flex;color:var(--muted);cursor:grab;flex:0 0 auto}
.sq-type-name{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.sq-num{width:44px;padding:2px 4px;border:1px solid var(--line);border-radius:4px;background:var(--bg);text-align:center;font-size:12px;flex:0 0 auto}
.sq-num-wide{width:60px}

.sq-seg{display:inline-flex;gap:2px;padding:2px;border-radius:6px;background:var(--soft);flex-wrap:wrap}
.sq-seg-wide{display:flex;width:100%}
.sq-seg button{padding:4px 9px;border:0;border-radius:4px;background:transparent;color:var(--muted);font-size:12px;cursor:pointer;white-space:nowrap}
.sq-seg button.on{background:var(--bg);color:var(--text);font-weight:600}

.sq-row{display:flex;align-items:center;justify-content:space-between;gap:8px;font-size:12px;margin-top:6px}
.sq-row > span{white-space:nowrap;flex:0 0 auto}
.sq-textarea,.sq-input{width:100%;padding:6px 8px;border:1px solid var(--line);border-radius:5px;background:var(--bg);font-size:12px;resize:vertical}
.sq-textarea{min-height:56px}
.sq-inline{display:flex;gap:6px;align-items:center}
.sq-bar{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:7px 0;border-bottom:1px solid var(--line);flex:0 0 auto;flex-wrap:wrap}
.sq-bar > .sq-input{flex:1 1 160px;width:auto;min-width:120px}
.sq-bar-info{font-size:12px;color:var(--muted)}
.sq-papers{display:flex;flex-direction:column;gap:6px;overflow:auto;padding-top:8px}
.sq-history{display:flex;flex-direction:column;min-height:0}
.sq-history-more{align-self:flex-start;padding:4px 6px;border:0;border-radius:4px;background:transparent;color:var(--muted);font-size:12px;cursor:pointer}
.sq-history-more:hover{background:var(--soft);color:var(--text)}
.sq-aigen{display:flex;flex-direction:column;gap:6px;overflow:auto;padding-top:8px}
.sq-aigen-head{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:6px 0;border-bottom:1px solid var(--line);font-size:12px;color:var(--muted)}
.sq-aigen-item{display:flex;flex-direction:column;gap:4px;padding:8px 10px;border:1px solid var(--line);border-radius:6px;background:var(--soft)}
.sq-aigen-meta{display:flex;justify-content:space-between;gap:8px;font-size:12px;color:var(--muted)}
.sq-aigen-stem{font-size:13px;line-height:1.7}
.sq-aigen-stem .katex{font-size:1em}
.sq-aigen-opts{margin:0;padding-left:18px;font-size:12px;line-height:1.7}
.sq-aigen-opts .katex{font-size:1em}
.sq-aigen-ans{font-size:12px;color:var(--ok);display:flex;gap:2px;align-items:baseline}
.sq-aigen-ana{font-size:12px;color:var(--muted);line-height:1.65;max-height:120px;overflow:hidden}
.sq-aigen-ana .katex{font-size:1em}
.sq-aigen-rejected{margin-top:8px;border-top:1px dashed var(--line);padding-top:6px}
.sq-aiq .sq-side section{margin-bottom:14px}
.sq-gaps{display:flex;flex-direction:column;gap:4px;padding:7px 9px;margin-top:6px;border:1px solid rgba(251,191,36,.35);border-radius:6px;background:rgba(251,191,36,.07);font-size:12px;color:var(--warn);flex:0 0 auto}
.sq-flow{display:flex;flex-direction:column;gap:6px;margin-top:8px;flex:0 0 auto}
/* ── 出题任务条（学 StudyHub 的 CompactJobCard / StackedBar）──────────────────
   - 状态点：运行=蓝(呼吸)，暂停=黄，完成=绿，失败=红
   - 分段条：六段按 STAGE_RANGE 的宽度排布，已完成段=绿、当前段=蓝(呼吸)、未开始=灰
   - 一行状态：当前步骤 · 已写/目标 · 并发
   ─────────────────────────────────────────────────────────────────────────── */
.sq-task{display:flex;flex-direction:column;gap:6px;margin-top:8px;padding:10px 12px;border:1px solid var(--line);border-radius:8px;background:var(--bg);flex:0 0 auto}
.sq-task--paused{border-color:rgba(251,191,36,.5)}
.sq-task-top{display:flex;align-items:center;gap:8px;min-width:0}
.sq-task-dot{flex:0 0 auto;width:8px;height:8px;border-radius:50%;background:var(--muted)}
.sq-task-dot.is-run{background:var(--brand);box-shadow:0 0 0 3px rgba(59,130,246,.22);animation:sq-pulse 1.4s ease-in-out infinite}
.sq-task-dot.is-paused{background:var(--warn)}
.sq-task-dot.is-done{background:var(--ok)}
.sq-task-dot.is-fail{background:var(--err)}
@keyframes sq-pulse{0%,100%{opacity:1}50%{opacity:.45}}
.sq-task-title{font-size:13px;font-weight:600;color:var(--text);white-space:nowrap}
.sq-task-step{font-size:12px;color:var(--muted);min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.sq-task-pct{margin-left:auto;font-size:15px;font-weight:600;color:var(--brand);font-variant-numeric:tabular-nums}
.sq-task-btn{flex:0 0 auto;padding:2px 10px;border:1px solid var(--line);border-radius:5px;background:transparent;color:var(--text);font-size:12px;cursor:pointer;white-space:nowrap}
.sq-task-btn:hover{border-color:var(--brand);color:var(--brand)}
.sq-task-cancel:hover{border-color:var(--err);color:var(--err)}
.sq-task-bar{display:flex;gap:2px;height:8px;border-radius:999px;overflow:hidden;background:var(--line)}
.sq-task-seg{position:relative;display:block;height:100%;border-radius:2px;overflow:hidden;background:rgba(128,128,128,.22);flex:1 1 0}
.sq-task-seg.is-done{background:rgba(74,222,128,.55)}
.sq-task-seg.is-active{background:rgba(59,130,246,.25)}
.sq-task-segfill{display:block;height:100%;border-radius:2px;background:rgba(59,130,246,.85);transition:width .4s ease}
.sq-task-seg.is-done .sq-task-segfill{background:rgba(74,222,128,.85)}
.sq-task-steps{display:flex;flex-wrap:wrap;gap:4px}
.sq-task-chip{padding:1px 6px;border:1px solid var(--line);border-radius:4px;font-size:12px;color:var(--muted);white-space:nowrap}
.sq-task-chip.is-done{border-color:rgba(74,222,128,.45);color:var(--ok)}
.sq-task-chip.is-active{border-color:var(--brand);color:var(--text);background:rgba(59,130,246,.10)}
.sq-task-meta{display:flex;flex-wrap:wrap;gap:12px;font-size:12px;color:var(--muted);font-variant-numeric:tabular-nums}
.sq-task-paused{color:var(--warn);font-weight:600}
.sq-task-note{opacity:.75}
/* 进度条：出题时的主视觉，比一行小字直观得多 */
.sq-prog{display:flex;flex-direction:column;gap:5px;margin-top:8px;padding:9px 11px;border:1px solid var(--line);border-radius:7px;background:var(--bg);flex:0 0 auto}
.sq-prog-head{display:flex;align-items:baseline;justify-content:space-between;gap:10px}
.sq-prog-label{font-size:12px;color:var(--text);font-weight:500}
.sq-prog-pct{font-size:15px;font-weight:600;color:var(--brand);font-variant-numeric:tabular-nums}
.sq-prog-track{height:8px;border-radius:999px;background:var(--line);overflow:hidden}
.sq-prog-fill{height:100%;border-radius:999px;background:linear-gradient(90deg,rgba(59,130,246,.75),var(--brand));transition:width .45s ease}
.sq-prog-meta{display:flex;gap:12px;font-size:12px;color:var(--muted);font-variant-numeric:tabular-nums}
.sq-prog-note{font-size:12px;color:var(--muted);opacity:.75}
/* 续跑提示：上次没做完的卷 */
.sq-batch-missing{display:flex;align-items:center;gap:8px;margin:6px 0 8px;padding:7px 10px;border:1px solid rgba(251,191,36,.45);border-radius:6px;background:rgba(251,191,36,.08);font-size:12px;color:var(--text)}
.sq-batch-missing .sq-resume-go{margin-left:auto}
.sq-resume{display:flex;align-items:center;gap:8px;margin-top:7px;padding:6px 10px;border:1px solid rgba(59,130,246,.35);border-radius:6px;background:rgba(59,130,246,.07);font-size:12px;color:var(--text);flex:0 0 auto;flex-wrap:wrap}
.sq-resume-go{margin-left:auto;padding:3px 10px;border:1px solid var(--brand);border-radius:5px;background:var(--brand);color:var(--on-brand,#fff);font-size:12px;cursor:pointer;font-weight:500}
.sq-resume-go:hover{filter:brightness(1.08)}
.sq-resume-drop{padding:3px 8px;border:1px solid var(--line);border-radius:5px;background:transparent;color:var(--muted);font-size:12px;cursor:pointer}
.sq-resume-drop:hover{color:var(--text);border-color:var(--muted)}
.sq-flow-steps{display:flex;flex-wrap:wrap;gap:5px;font-size:12px}
.sq-flow-step{padding:3px 7px;border:1px solid var(--line);border-radius:5px;color:var(--muted);background:var(--bg);white-space:nowrap}
.sq-flow-step.sq-flow-active{border-color:var(--brand);color:var(--text);background:rgba(59,130,246,.10)}
.sq-flow-step.sq-flow-done{border-color:rgba(74,222,128,.45);color:var(--ok);background:rgba(74,222,128,.07)}
.sq-flow-step b{color:inherit;font-weight:600}
.sq-dropped{margin-top:6px;border:1px solid var(--line);border-radius:6px;background:var(--bg);font-size:12px;color:var(--muted);padding:6px 9px}
.sq-dropped summary{cursor:pointer;color:var(--muted)}
.sq-dropped summary:hover{color:var(--text)}
.sq-dropped-row{display:flex;gap:8px;padding:3px 0;border-top:1px dashed var(--line);margin-top:3px}
.sq-dropped-kp{color:var(--text);flex:0 0 auto;max-width:180px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.sq-dropped-why{color:var(--warn);min-width:0}
.sq-gap{display:flex;flex-direction:column;gap:2px}
.sq-gap-tip{color:var(--muted);font-size:12px}
.sq-ai-box{margin-top:8px;border:1px solid var(--line);border-radius:6px;background:var(--soft);flex:0 0 auto;max-height:220px;display:flex;flex-direction:column}
.sq-ai-head{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:5px 8px;border-bottom:1px solid var(--line);font-size:12px;color:var(--muted)}
.sq-ai-text{margin:0;padding:8px 10px;overflow:auto;white-space:pre-wrap;font:12px/1.6 var(--dsh-font-family-content,system-ui,sans-serif);color:var(--text)}
.sq-preview{display:flex;flex-direction:column;min-height:0;flex:1;margin-top:8px;border:1px solid var(--line);border-radius:6px;overflow:hidden;background:var(--bg)}
.sq-preview-head{display:flex;align-items:center;gap:8px;justify-content:space-between;padding:5px 8px;border-bottom:1px solid var(--line);flex:0 0 auto;flex-wrap:wrap}
.sq-preview-title{font-size:12px;color:var(--muted);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:1;min-width:90px}
.sq-preview-acts{display:flex;gap:5px;flex:0 0 auto}
.sq-preview-acts .sq-btn{font-size:12px;padding:3px 8px}
.sq-preview-frame{flex:1;width:100%;min-height:0;height:100%;border:0;background:#fff}
.sq-swap{display:flex;flex-direction:column;gap:5px;max-height:52vh;overflow:auto}
.sq-swap-item{display:flex;flex-direction:column;gap:2px;width:100%;padding:7px 8px;border:1px solid var(--line);border-radius:5px;background:var(--bg);color:var(--text);text-align:left;cursor:pointer}
.sq-swap-item:hover:not(:disabled){background:var(--soft);border-color:var(--muted)}
.sq-swap-meta{font-size:12px;color:var(--muted)}
.sq-swap-stem{font-size:12px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.sq-paper-row{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:8px 10px;border:1px solid var(--line);border-radius:6px;background:var(--soft);flex-wrap:wrap}
.sq-paper-row.sq-paper-bad{border-color:rgba(255,107,107,.45)}
.sq-paper-main{display:flex;align-items:baseline;gap:7px;flex-wrap:wrap;min-width:0}
.sq-paper-warn{font-size:12px;color:var(--warn)}
.sq-paper-model{font-size:12px;color:var(--muted)}
.sq-paper-row strong{font-size:13px;display:block}
.sq-paper-meta{font-size:12px;color:var(--muted)}
.sq-paper-actions{display:flex;gap:6px;flex:0 0 auto}

.sq-btn{display:inline-flex;align-items:center;justify-content:center;gap:5px;padding:6px 11px;border:1px solid var(--line);border-radius:6px;background:var(--bg);font-size:12px;cursor:pointer;white-space:nowrap}
.sq-btn:hover:not(:disabled){background:var(--soft)}
.sq-btn:disabled{opacity:.45;cursor:not-allowed}
.sq .sq-btn-primary{background:#2b3550;border-color:var(--brand);color:#f5f5f7;font-weight:600}
.sq .sq-btn-primary:hover:not(:disabled){background:#35415f}
.sq .sq-btn-primary:disabled{background:#2b3550;color:#8a8a92}
/* 停止按钮：出题中途想收手时用，暗红底，不刺眼但看得出是打断动作 */
.sq .sq-btn-danger{background:#7f2d2d;border-color:#9c3a3a;color:#f5f5f7;font-weight:600}
.sq .sq-btn-danger:hover:not(:disabled){background:#9c3a3a}

.sq-note{display:flex;gap:7px;align-items:flex-start;padding:7px 10px;border:1px solid var(--line);border-radius:6px;background:var(--soft);font-size:12px;margin-bottom:8px}
.sq-note svg{flex:0 0 auto;margin-top:2px}
.sq-note-error{color:var(--err)}
.sq-note-success{color:var(--ok)}

.sq-center{display:flex;flex-direction:column;align-items:center;justify-content:center;gap:9px;text-align:center;padding:40px 16px;color:var(--muted);font-size:13px;flex:1}
.sq-offline{display:flex;flex-direction:column;align-items:center;gap:9px;padding:26px 24px;border:1px solid var(--line);border-radius:10px;background:var(--soft);max-width:340px}
.sq-offline h2{font-size:15px}
.sq-offline p{font-size:12px;color:var(--muted)}

.sq-chap{display:flex;align-items:center;gap:6px;flex:1;min-width:0;padding:4px 6px;border:0;border-radius:4px;background:transparent;color:var(--text);font-size:12px;text-align:left;cursor:pointer}
.sq-chap:hover{background:var(--soft)}
.sq-chap.on{background:var(--soft);font-weight:600}
.sq-chap-name{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.sq-chap-row{display:flex;align-items:center;gap:2px;border-radius:4px}
.sq-chap-row:hover{background:var(--soft)}
.sq-chap-del{display:inline-flex;align-items:center;justify-content:center;width:22px;height:22px;border:0;border-radius:4px;background:transparent;color:var(--muted);cursor:pointer;opacity:.4;flex:0 0 auto}
.sq-chap-row:hover .sq-chap-del{opacity:1}
.sq-chap-del:hover{color:var(--err);background:rgba(255,107,107,.12)}
.sq-chap-grid{display:grid;grid-template-columns:1fr 1fr;gap:1px 12px;max-height:260px;overflow:auto;padding:4px 0}
.sq-check-all{font-weight:600}
.sq-materials{display:flex;flex-direction:column;gap:12px;padding:18px 20px;max-width:760px}
.sq-materials h2{font-size:16px;font-weight:650}
.sq-mat-list{display:flex;flex-direction:column;gap:2px;border:1px solid var(--line);border-radius:8px;padding:6px;background:var(--bg)}
.sq-mat-item{display:flex;align-items:center}
.sq-mat-item .sq-check{flex:1;min-width:0}
.sq-mat-tag{flex:0 0 auto;font-size:10px;padding:1px 5px;border-radius:4px;background:var(--soft);color:var(--muted)}
.sq-mat-item{gap:4px}
.sq-mat-pick{flex:0 0 auto;width:14px;height:14px;margin:0;accent-color:var(--accent)}
.sq-mat-more{flex:0 0 auto;display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;border:0;border-radius:5px;background:transparent;color:var(--muted);font-size:16px;line-height:1;cursor:pointer;opacity:.55}
.sq-mat-item:hover .sq-mat-more,.sq-mat-more:focus-visible{opacity:1}
.sq-mat-more:hover{background:var(--soft);color:var(--text)}
.sq-mat-bulk{display:flex;align-items:center;gap:6px;flex-wrap:wrap;padding:6px 8px;border:1px solid var(--line);border-radius:6px;background:var(--soft)}
.sq-mat-confirm{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap}
.sq-mat-confirm .sq-dialog-actions{margin-top:0}
.sq-drop{position:relative;display:flex;align-items:center;justify-content:center;min-height:92px;border:1.5px dashed var(--line);border-radius:10px;color:var(--muted);cursor:pointer;background:transparent;transition:border-color .15s,background .15s}
.sq-drop:hover,.sq-drop:focus-visible{border-color:var(--accent);color:var(--accent);outline:none}
.sq-drop.on{border-color:var(--accent);background:var(--soft);color:var(--accent)}
.sq-drop>svg{pointer-events:none}
.sq-drop-hint{position:absolute;bottom:7px;font-size:10px;color:var(--muted)}
.sq-muted{color:var(--muted);font-size:12px}

.sq-cards{display:flex;flex-direction:column;gap:6px;overflow:auto;padding-top:8px}
.sq-card{border:1px solid var(--line);border-radius:6px;overflow:hidden;flex:0 0 auto;background:var(--bg)}
.sq-card.lvA{border-left:3px solid var(--ok)}
.sq-card.lvB{border-left:3px solid var(--brand)}
.sq-card.lvC{border-left:3px solid var(--warn)}
.sq-card-h{display:flex;align-items:center;gap:7px;padding:7px 10px;cursor:pointer;min-height:36px}
.sq-card-h:hover{background:var(--soft)}
.sq-card-idx{font-size:12px;color:var(--muted);min-width:16px}
.sq-card-name{flex:1;font-size:13px;font-weight:600;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.sq-lv{padding:0 5px;border-radius:3px;font-size:12px;color:#111}
.sq-lv.lvA{background:var(--ok)}.sq-lv.lvB{background:var(--brand)}.sq-lv.lvC{background:var(--warn)}
.sq-card-chev{display:flex;color:var(--muted)}
.sq-card-peek{padding:0 10px 7px;font-size:12px;color:var(--muted);line-height:1.5;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
.sq-card-body{padding:0 10px 9px;display:flex;flex-direction:column;gap:5px}
.sq-sec{display:flex;gap:8px;align-items:flex-start;font-size:12px;line-height:1.6}
.sq-tag{flex:0 0 42px;font-size:12px;font-weight:600;color:var(--muted);background:var(--soft);border-radius:3px;text-align:center;padding:1px 0}
.sq-sec > div{min-width:0;flex:1;overflow-wrap:anywhere}
.sq-card-kind{font-size:12px;color:var(--muted,#888);border:1px solid rgba(128,128,128,.35);border-radius:3px;padding:0 4px;margin-left:6px;white-space:nowrap}
      .sq-sec-cli .sq-tag{background:rgba(47,111,78,.15);color:#2f6f4e}
      .sq-sec-pit .sq-tag{background:rgba(255,107,107,.15);color:var(--err)}
.sq-sec-pit > div{color:var(--err)}
.sq-formula{overflow-x:auto;padding:1px 0}
.sq-howto{margin:0;padding-left:16px}
.sq-howto li{margin:1px 0}

.sq-ctx{position:fixed;z-index:1400;width:216px;padding:5px;border:1px solid var(--line);border-radius:8px;background:var(--bg);box-shadow:0 10px 30px rgba(0,0,0,.45);display:flex;flex-direction:column;gap:2px}
.sq-ctx-title{font-size:12px;color:var(--muted);padding:4px 7px 5px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.sq-ctx-btn{display:flex;align-items:center;width:100%;padding:7px 8px;border:0;border-radius:5px;background:transparent;color:var(--text);font-size:13px;text-align:left;cursor:pointer}
.sq-ctx-btn:hover:not(:disabled){background:var(--soft)}
.sq-ctx-btn:disabled{opacity:.45;cursor:not-allowed}
.sq-ctx-btn.danger{color:var(--err)}
.sq-ctx-btn.muted{color:var(--muted)}
.sq-ctx-btn.on{background:#2b3550;color:#f5f5f7;justify-content:center}
.sq-ctx-input{width:100%;padding:5px 7px;border:1px solid var(--line);border-radius:5px;background:var(--soft);font-size:13px}
.sq-ctx-note{font-size:12px;color:var(--muted);padding:2px 7px 6px}
.sq-ctx-row{display:flex;gap:4px;justify-content:flex-end;padding-top:3px}
.sq-ctx-row .sq-ctx-btn{width:auto;padding:5px 10px;border:1px solid var(--line);justify-content:center}
.sq-ctx-row .sq-ctx-btn.on{border-color:var(--brand)}
.sq-ctx-row .sq-ctx-btn.danger{color:#fff;background:#7f2d2d;border-color:#9c3a3a}
.sq-ctx-wide{width:272px}
.sq-ctx-field{display:flex;align-items:center;gap:8px;padding:4px 7px 2px;font-size:12px;color:var(--muted)}
.sq-ctx-field label{flex:1}
.sq-ctx-field .sq-num{width:62px}
.sq-ctx-checks{display:flex;flex-direction:column;gap:5px;padding:6px 7px 3px;font-size:12px;color:var(--text)}
.sq-ctx-checks label{display:flex;align-items:center;gap:6px;cursor:pointer}
.sq-sec-head{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
.sq-sec-head h4{margin:0}
.sq-add-type{margin-left:auto;padding:3px 8px;border:1px solid var(--line);border-radius:5px;background:var(--soft);color:var(--text);font-size:12px;cursor:pointer}
.sq-add-type:hover{background:var(--bg);border-color:var(--brand)}
.sq-inline-hint{font-size:12px;flex-basis:100%}

.sq-overlay{position:fixed;inset:0;background:rgba(8,10,16,.55);display:flex;align-items:center;justify-content:center;padding:20px;z-index:1200;overflow:auto}
.sq-dialog{width:min(560px,100%);max-height:86vh;display:flex;flex-direction:column;background:var(--bg);border:1px solid var(--line);border-radius:12px;box-shadow:0 18px 60px rgba(0,0,0,.5);overflow:hidden}
.sq-dialog-wide{width:min(720px,100%)}
.sq-dialog-head{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:13px 16px;border-bottom:1px solid var(--line)}
.sq-dialog-head h2{font-size:14.5px;font-weight:650}
.sq-dialog-body{overflow:auto;padding:14px 16px;min-height:0}
.sq-dialog-actions{display:flex;justify-content:flex-end;gap:8px;margin-top:14px}
.sq-icon-btn{display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;border:0;border-radius:6px;background:transparent;color:var(--muted);cursor:pointer}
.sq-icon-btn:hover{background:var(--soft);color:var(--text)}
.sq-spin{display:inline-flex;align-items:center;gap:6px}
.sq-spin-dot{width:11px;height:11px;border:2px solid var(--line);border-top-color:var(--accent);border-radius:50%;animation:sq-sp .7s linear infinite;display:inline-block}
@keyframes sq-sp{to{transform:rotate(360deg)}}
@media (prefers-reduced-motion:reduce){
  .sq *,.sq *::before,.sq *::after{animation-duration:.01ms!important;animation-iteration-count:1!important;transition-duration:.01ms!important;scroll-behavior:auto!important}
  .sq-spin-dot{animation:none}
}

.sq-hint{font-size:12px;color:var(--muted);line-height:1.6}

@media (max-width:820px){
  .sq{padding:calc(10px + var(--dsh-frame-top-clearance,0px)) 10px 0 max(10px,var(--dsh-frame-leading-clearance,0px))}
  .sq-body{grid-template-columns:52px minmax(0,1fr);gap:9px}
  .sq-nav-item span{display:none}
  .sq-nav-item{justify-content:center;padding:9px 6px}
  .sq-nav-title,.sq-subj-name,.sq-subj-count,.sq-subj-add span{display:none}
  .sq-subj-item,.sq-subj-add{justify-content:center;padding:6px 4px}
  .sq-subj-badge{display:inline-flex}
  .sq-split{grid-template-columns:1fr;grid-template-rows:auto minmax(0,1fr)}
  .sq-side{max-height:210px}
  .sq-chap-grid{grid-template-columns:1fr}
  .sq-toolbar{gap:6px}
}

/* 可点击目标 ≥32px；375px 宽下主操作可达、不横向滚动 */
.sq-btn,.sq-nav-item,.sq-subj-item,.sq-subj-add,.sq-nav-toggle,.sq-seg button,.sq-task-btn,.sq-resume-go,.sq-resume-drop,.sq-history-more,.sq-ctx-btn,.sq-icon-btn,.sq-add-type,.sq-chap{min-height:32px}
.sq-icon-btn{width:32px;height:32px}
@media (max-width:520px){
  .sq{padding:calc(10px + var(--dsh-frame-top-clearance,0px)) 10px 0 max(10px,var(--dsh-frame-leading-clearance,0px))}
  .sq-body{grid-template-columns:minmax(0,1fr);gap:8px}
  .sq-nav{border-right:0;border-bottom:1px solid var(--line);padding:0 0 8px}
  .sq-nav-title,.sq-nav-sep,.sq-nav-toggle{display:none}
  .sq-subj-list,.sq-nav-main{flex-direction:row;flex-wrap:wrap}
  .sq-subj-item,.sq-nav-item{width:auto}
  .sq-split{grid-template-columns:minmax(0,1fr)}
  .sq-side{max-height:none}
  .sq-toolbar{gap:6px}
  .sq-dialog{padding:0}
}

`

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        let localeService = null
        try { localeService = ctx.get?.('locale') || ctx.locale } catch { localeService = ctx.locale }
        const PanelIcon = ({ size }) => h(Icon, { name: 'quiz', size: size ?? 16 })

        ctx.slots.inject('main', () => ctx.slots.register({
          name: 'main', key: PANEL_KEY, inject: () => ({ workbench: true, locale: localeService }),
        }, App))

        ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist', id: PANEL_KEY, order: 58, label: () => '自学出题',
        }, PanelIcon))

        // 设置放进 DSH 设置页（不再占用插件页面）
        ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section', id: 'dsh-quiz-studio', order: 60, label: () => '自学出题',
        }, SettingsPanel))
      },
    }

    /* ───────── 设置页（DSH 设置里） ───────── */
    function SettingsPanel() {
      const [s, setS] = useState(null)
      const [mdl, setMdl] = useState(null)
      const [msg, setMsg] = useState('')
      const [busy, setBusy] = useState(false)
      const load = useCallback(async () => {
        try { setS(await rpc('status')) } catch (e) { setMsg(e.message) }
      }, [])
      const loadModels = useCallback(async () => {
        try { setMdl(await rpc('models')) } catch (e) { setMsg(e.message) }
      }, [])
      useEffect(() => { void load(); void loadModels() }, [load, loadModels])

      const save = async patch => {
        setBusy(true)
        try { const r = await rpc('saveSettings', { patch }); setS(prev => ({ ...prev, settings: r.settings })); setMsg('已保存') }
        catch (e) { setMsg(e.message) } finally { setBusy(false) }
      }

      const chooseModel = async e => {
        const [provider, model] = e.target.value.split('\u0000')
        setBusy(true)
        try {
          const r = await rpc('setModel', { provider, model })
          setMdl(prev => ({ ...(prev ?? {}), current: r.current }))
          setMsg('已切换默认模型')
        } catch (err) { setMsg(err.message) } finally { setBusy(false) }
      }

      const chooseAiModel = async e => {
        const raw = e.target.value
        setBusy(true)
        try {
          const payload = raw === 'session'
            ? { mode: 'session' }
            : (([provider, model]) => ({ mode: 'custom', provider, model }))(raw.split('\u0000'))
          const r = await rpc('setAiModel', payload)
          setMdl(prev => ({ ...(prev ?? {}), aiModel: r.aiModel, resolved: r.resolved }))
          setMsg('出题模型已保存')
        } catch (err) { setMsg(err.message) } finally { setBusy(false) }
      }

      const testAi = async () => {
        setBusy(true)
        setMsg('正在测试模型…')
        try {
          const r = await rpc('testAiModel')
          setMsg(`模型正常：${r.model.provider} / ${r.model.model}，返回「${r.text}」`)
        } catch (err) { setMsg('模型测试失败：' + err.message) } finally { setBusy(false) }
      }

      if (!s) return h('div', { className: 'sq' }, h('style', null, CSS), h('p', { className: 'sq-hint', role: 'status', 'aria-live': 'polite' }, msg || '载入中…'))
      const current = mdl?.current
      const currentKey = current ? `${current.provider}\u0000${current.model}` : ''
      const known = (mdl?.providers ?? []).some(p => (p.models ?? []).some(m => `${p.id}\u0000${m.id}` === currentKey))
      const aiMode = mdl?.aiModel?.mode === 'custom' ? 'custom' : 'session'
      const aiKey = aiMode === 'custom'
        ? `${mdl?.aiModel?.provider ?? ''}\u0000${mdl?.aiModel?.model ?? ''}`
        : 'session'
      const resolved = mdl?.resolved
      const sourceLabel = { session: '关联会话', custom: '手动指定', default: 'DSH 默认' }[resolved?.source] ?? '未解析'
      return h('div', { className: 'sq', style: { padding: '0', background: 'transparent' } },
        h('style', null, CSS),
        h('div', { style: { display: 'flex', flexDirection: 'column', gap: '14px', maxWidth: '560px' } },
          h('div', { className: 'sq-row' }, h('span', null, '出题模型'),
            mdl?.available
              ? h('select', { className: 'sq-input', value: aiKey, disabled: busy, onChange: chooseAiModel },
                h('option', { value: 'session' }, '跟随关联会话（默认）'),
                (mdl.providers ?? []).map(p => h('optgroup', { key: p.id, label: p.name },
                  p.models.map(m => h('option', { key: m.id, value: `${p.id}\u0000${m.id}` }, m.name)))))
              : h('span', { className: 'sq-hint' }, resolved ? `${resolved.provider} / ${resolved.model}` : '宿主未提供模型目录')),
          h('p', { className: 'sq-hint' },
            resolved ? `当前使用：${resolved.provider} / ${resolved.model}（来源：${sourceLabel}）` : '当前没有可用模型'),
          h('div', { className: 'sq-row' }, h('span', null, ''),
            h(Btn, { onClick: testAi, disabled: busy }, busy ? '测试中…' : '测试模型')),
          h('div', { className: 'sq-row' }, h('span', null, 'DSH 默认模型'),
            mdl?.available
              ? h('select', { className: 'sq-input', value: currentKey, disabled: busy, onChange: chooseModel },
                current && !known ? h('option', { value: currentKey }, `${current.provider} / ${current.model}`) : null,
                (mdl.providers ?? []).map(p => h('optgroup', { key: p.id, label: p.name },
                  p.models.map(m => h('option', { key: m.id, value: `${p.id}\u0000${m.id}` }, m.name)))))
              : h('span', { className: 'sq-hint' }, current ? `${current.provider} / ${current.model}` : '宿主未提供模型目录')),
          h('div', { className: 'sq-row' }, h('span', null, '导出引擎'),
            h('select', { className: 'sq-input', value: s.settings?.pdfEngine ?? 'auto', onChange: e => save({ pdfEngine: e.target.value }) },
              h('option', { value: 'auto' }, '自动'),
              h('option', { value: 'chrome' }, 'Chrome'),
              h('option', { value: 'xelatex' }, 'XeLaTeX'))),
          h('div', { className: 'sq-row' }, h('span', null, '独立审稿'),
            h('select', {
              className: 'sq-input',
              value: s.settings?.aiReview === false ? 'off' : 'on',
              disabled: busy,
              onChange: e => save({ aiReview: e.target.value === 'on' }),
            },
              h('option', { value: 'on' }, '开启（推荐）'),
              h('option', { value: 'off' }, '关闭（只跑规则检查）'))),
          h('p', { className: 'sq-hint' },
            '开启后，每道题会再交给模型独立解一遍并核对答案，判不过的先重写再审，还不过才丢。慢一些，但能挡住答案错误的题。'),
          h('p', { className: 'sq-hint' }, '出题模型默认跟随关联会话；改 DSH 默认模型只影响新会话。'),
          h('p', { className: 'sq-hint', role: 'status', 'aria-live': 'polite' }, msg),
          h('p', { className: 'sq-hint' }, '工作区：' + (s.workspace ?? '')),
          h('div', { className: 'sq-row' }, h('span', null, '输出文件夹'),
            h(Btn, { onClick: async () => { try { const r = await rpc('openFolder', {}); setMsg('已打开：' + (r.dir ?? '')) } catch (e) { setMsg(e.message) } } }, '打开输出文件夹'))))
    }
  },
})
