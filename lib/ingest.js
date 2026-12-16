/**
 * 导入：把任何文件变成统一的内容块。
 *
 * 原则只有一条：**宁可存着不用，绝不因为格式不认识就拒绝导入**。
 *
 * 五个梯队：
 *   1. MinerU 产物  full.md / *_content_list.json / layout.json —— 公式字段最干净，优先
 *   2. 纯文本       md / txt / tex / csv / json / html / xml / yaml / rtf / srt …
 *   3. Office       docx / pptx / xlsx / odt / odp / ods / epub —— 自己解 zip 取文字，零依赖
 *   4. 二进制       pdf / doc / ppt / xls / 图片 —— 归档，能捞文字就捞
 *   5. 未知         任何扩展名 —— 归档并标记待解析
 *
 * 输出统一是 block：{ type: 'title'|'text'|'equation'|'table'|'image', text, level? }
 * 后面生成知识点、出题全都吃同一种结构。
 */
import { existsSync, readFileSync, statSync, readdirSync } from 'node:fs'
import { join, extname, basename } from 'node:path'
import { inflateRawSync, inflateSync } from 'node:zlib'

import { block } from './util.js'

/** 单文件读取上限，超大文件归档但不解析。 */
const MAX_TEXT_BYTES = 32 * 1024 * 1024
/** 目录递归深度上限。 */
const MAX_DEPTH = 6

/* ═════════════════════ 1. MinerU 产物 ═════════════════════ */

/**
 * 找 MinerU 产物目录里的关键文件。
 * 用户可能给：MinerU 输出目录、full.md 路径、content_list.json 路径、或一个批次目录。
 */
function findMineruFiles(inputPath) {
  const out = { contentList: null, markdown: null, root: null }
  if (!existsSync(inputPath)) return out

  let stat
  try { stat = statSync(inputPath) } catch { return out }

  if (stat.isFile()) {
    const ext = extname(inputPath).toLowerCase()
    if (ext === '.json' && /content_list/i.test(inputPath)) out.contentList = inputPath
    else if (ext === '.md') out.markdown = inputPath
    out.root = join(inputPath, '..')
    return out
  }

  out.root = inputPath
  let entries = []
  try { entries = readdirSync(inputPath) } catch { return out }
  for (const name of entries) {
    const lower = name.toLowerCase()
    if (lower.endsWith('.json') && lower.includes('content_list')) {
      // v2 优先（字段更全）
      if (lower.includes('v2') || !out.contentList) out.contentList = join(inputPath, name)
    } else if (lower === 'full.md') {
      out.markdown = join(inputPath, name)
    }
  }
  if (!out.markdown) {
    const anyMd = entries.find(n => n.toLowerCase().endsWith('.md'))
    if (anyMd) out.markdown = join(inputPath, anyMd)
  }
  return out
}

/** 把 v2 的内联元素数组拼成混合文本（行内公式包 $...$）。 */
function inlineToText(items) {
  if (!Array.isArray(items)) return String(items ?? '')
  const out = []
  for (const item of items) {
    if (typeof item === 'string') { out.push(item); continue }
    if (!item || typeof item !== 'object') continue
    const type = String(item.type ?? '').toLowerCase()
    const content = item.content ?? item.text ?? ''
    if (type === 'text') out.push(content)
    else if (type === 'equation_inline' || type === 'inline_equation') out.push(`$${content}$`)
    else if (type === 'equation_interline') out.push(`\n$$${content}$$\n`)
    else if (typeof content === 'string') out.push(content)
  }
  return out.join('')
}

/**
 * 解析 content_list.json 成统一块数组。
 * 兼容两种形态：
 *   v1（扁平数组）：{ type:'equation', latex:'...', text:'...' }
 *   v2（按页数组）：[[ {type:'paragraph', content:{...}} , ... ], ... ]
 */
function parseContentList(json) {
  if (Array.isArray(json) && Array.isArray(json[0])) return parseV2(json)

  const list = Array.isArray(json) ? json : Array.isArray(json?.blocks) ? json.blocks : []
  const blocks = []
  for (const raw of list) {
    if (!raw || typeof raw !== 'object') continue
    const type = String(raw.type ?? raw.block_type ?? '').toLowerCase()
    const page = Number.isFinite(raw.page_idx) ? raw.page_idx : undefined

    if (type === 'title' || type === 'header') {
      const level = Number(raw.text_level ?? raw.level ?? 2) || 2
      blocks.push(block('title', raw.text ?? raw.latex, { level: Math.min(6, Math.max(1, level)), page }))
    } else if (type === 'equation' || type === 'interline_equation' || type === 'inline_equation') {
      blocks.push(block('equation', raw.latex ?? raw.text ?? '', { page }))
    } else if (type === 'table') {
      blocks.push(block('table', raw.latex ?? raw.table_body ?? raw.text ?? '', { page }))
    } else if (type === 'image' || type === 'figure') {
      blocks.push(block('image', raw.img_caption ?? raw.text ?? '', { page }))
    } else if (type === 'list' || type === 'list_item') {
      blocks.push(block('text', raw.text ?? '', { page, list: true }))
    } else {
      const text = raw.text ?? raw.content ?? ''
      if (text) blocks.push(block('text', text, { page }))
    }
  }
  return blocks
}

/** v2：展平每页的块，跳过页眉/页脚/页码这些运行元素。 */
function parseV2(pages) {
  const blocks = []
  const SKIP = new Set(['page_header', 'page_footer', 'page_aside_text', 'index', 'page_number'])

  for (let pageIdx = 0; pageIdx < pages.length; pageIdx += 1) {
    const page = pages[pageIdx]
    if (!Array.isArray(page)) continue
    for (const raw of page) {
      if (!raw || typeof raw !== 'object') continue
      const type = String(raw.type ?? '').toLowerCase()
      if (SKIP.has(type)) continue
      const content = raw.content ?? {}

      if (type === 'title') {
        const text = inlineToText(content.title_content ?? content.text ?? '')
        const level = Number(content.level ?? 2) || 2
        if (text.trim()) blocks.push(block('title', text, { level: Math.min(6, Math.max(1, level)), page: pageIdx }))
      } else if (type === 'paragraph') {
        const text = inlineToText(content.paragraph_content ?? content.text ?? '')
        if (text.trim()) blocks.push(block('text', text, { page: pageIdx }))
      } else if (type === 'list') {
        const lines = []
        for (const item of content.list_items ?? []) {
          const t = inlineToText(item.item_content ?? item.content ?? item)
          if (String(t).trim()) lines.push(t)
        }
        if (lines.length) blocks.push(block('text', lines.join('\n'), { page: pageIdx, list: true }))
      } else if (type === 'equation_interline' || type === 'equation') {
        const tex = content.math_content ?? content.latex ?? content.text ?? ''
        if (String(tex).trim()) blocks.push(block('equation', tex, { page: pageIdx }))
      } else if (type === 'table') {
        const html = content.html ?? content.table_body ?? ''
        if (String(html).trim()) blocks.push(block('table', html, { page: pageIdx }))
      } else if (type === 'image') {
        blocks.push(block('image', inlineToText(content.image_caption ?? content.caption ?? ''), { page: pageIdx }))
      } else {
        const text = inlineToText(content.paragraph_content ?? content.text ?? '')
        if (text.trim()) blocks.push(block('text', text, { page: pageIdx }))
      }
    }
  }
  return blocks
}

/**
 * 解析 Markdown 成统一块数组。
 * 标题按 # 数量定层级；代码块跳过；表格保留为 table 块。
 */
function parseMarkdown(md) {
  const lines = String(md ?? '').replace(/\r\n?/g, '\n').split('\n')
  const blocks = []
  let buffer = []
  let inCode = false

  const flush = () => {
    const text = buffer.join('\n').trim()
    buffer = []
    if (!text) return
    if (/^\$\$[\s\S]*\$\$$/.test(text) || /^\\\[[\s\S]*\\\]$/.test(text)) {
      blocks.push(block('equation', text.replace(/^\$\$|\$\$$/g, '').replace(/^\\\[|\\\]$/g, '').trim()))
    } else {
      blocks.push(block('text', text))
    }
  }

  for (const line of lines) {
    const trimmed = line.trim()
    if (trimmed.startsWith('```')) {
      if (inCode) { inCode = false; continue }
      inCode = true
      flush()
      continue
    }
    if (inCode) continue

    const heading = /^(#{1,6})\s+(.+)$/.exec(trimmed)
    if (heading) { flush(); blocks.push(block('title', heading[2], { level: heading[1].length })); continue }
    if (!trimmed) { flush(); continue }

    // 单独的公式行
    if (/^\$\$/.test(trimmed) && /\$\$$/.test(trimmed) && trimmed.length > 4) {
      flush()
      blocks.push(block('equation', trimmed.replace(/^\$\$|\$\$$/g, '').trim()))
      continue
    }
    // 表格行
    if (/^\|/.test(trimmed)) { flush(); blocks.push(block('table', trimmed)); continue }
    buffer.push(line)
  }
  flush()
  return blocks
}

/** 读取一个 MinerU 产物目录/文件。 */
function readMineru(inputPath) {
  const files = findMineruFiles(inputPath)
  if (files.contentList) {
    try {
      const blocks = parseContentList(JSON.parse(readFileSync(files.contentList, 'utf8')))
      if (blocks.length) return { ok: true, blocks, source: files.contentList, kind: 'content_list' }
    } catch { /* 落到 markdown */ }
  }
  if (files.markdown) {
    try {
      const blocks = parseMarkdown(readFileSync(files.markdown, 'utf8'))
      if (blocks.length) return { ok: true, blocks, source: files.markdown, kind: 'markdown' }
      return { ok: false, blocks: [], source: files.markdown, kind: 'markdown', reason: '文件里没有可提取的文字（可能是扫描件）' }
    } catch (error) {
      return { ok: false, blocks: [], source: files.markdown, kind: 'markdown', reason: '读取失败：' + error.message }
    }
  }
  return { ok: false, blocks: [], source: inputPath, kind: null, reason: '没有找到 MinerU 产物（需要 full.md 或 *_content_list.json）' }
}

/** 统计块类型，供导入前预览。 */
export function summarizeBlocks(blocks) {
  const counts = { title: 0, text: 0, equation: 0, table: 0, image: 0 }
  for (const b of blocks) counts[b.type] = (counts[b.type] ?? 0) + 1
  const words = blocks.reduce((sum, b) => sum + (b.type === 'text' ? b.text.length : 0), 0)
  return { ...counts, chars: words }
}

/* ═════════════════════ 2. 格式归类 ═════════════════════ */

/** 纯文本类：直接读字节当文字。 */
const TEXT_EXT = new Set([
  '.md', '.markdown', '.txt', '.text', '.tex', '.latex', '.csv', '.tsv',
  '.json', '.jsonl', '.ndjson', '.html', '.htm', '.xhtml', '.xml', '.svg',
  '.yaml', '.yml', '.rtf', '.srt', '.vtt', '.ass', '.log', '.ini', '.toml',
  '.py', '.js', '.ts', '.c', '.h', '.cpp', '.java', '.sh', '.sql',
])

/** Office OOXML / ODF 类：zip 容器，取里面的 XML 文字。 */
const OFFICE_EXT = new Set(['.docx', '.pptx', '.xlsx', '.odt', '.odp', '.ods', '.epub'])

/** 二进制文档：只能归档或交给外部解析。 */
const BINARY_EXT = new Set([
  '.pdf', '.doc', '.ppt', '.xls', '.wps', '.et', '.dps',
  '.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp', '.tif', '.tiff',
])

function kindOf(path) {
  const ext = extname(String(path ?? '')).toLowerCase()
  if (OFFICE_EXT.has(ext)) return 'office'
  if (TEXT_EXT.has(ext)) return 'text'
  if (BINARY_EXT.has(ext)) return 'binary'
  return 'unknown'
}

/** 对外说明这一批里每种格式各是什么，界面直接显示。 */
export function describeKind(kind) {
  return {
    text: '纯文本，直接读',
    office: 'Office 文档，拆包取文字',
    mineru: 'MinerU 解析产物',
    binary: '二进制文档，归档后待解析',
    unknown: '未知格式，归档后待解析',
    mixed: '多种格式混在一起，逐个处理',
  }[kind] ?? kind
}

/* ═════════════════════ 3. 纯文本 ═════════════════════ */

/** HTML 剥标签变纯文字，保留标题与段落边界。 */
function htmlToBlocks(html) {
  const src = String(html ?? '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
  const blocks = []
  const parts = src.split(/<\/(?:p|div|li|tr|h[1-6]|section|article|blockquote|pre)>/i)
  for (const raw of parts) {
    const heading = /<h([1-6])[^>]*>([\s\S]*)$/i.exec(raw)
    const text = raw
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<[^>]+>/g, '')
      .replace(/&nbsp;/g, ' ')
      .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&')
      .replace(/[ \t]+/g, ' ')
      .trim()
    if (!text) continue
    if (heading) blocks.push(block('title', text, { level: Number(heading[1]) || 2 }))
    else if (text.length >= 2) blocks.push(block('text', text))
  }
  return blocks
}

/** 纯文本按格式切成块。 */
function textToBlocks(text, ext) {
  if (['.html', '.htm', '.xhtml'].includes(ext)) return htmlToBlocks(text)
  if (['.md', '.markdown', '.tex', '.latex'].includes(ext)) return parseMarkdown(text)

  // CSV/TSV：按行拆，第一行当表头，不做「短行=标题」的猜测
  if (['.csv', '.tsv'].includes(ext)) {
    const lines = String(text ?? '').replace(/\r\n?/g, '\n').split('\n').filter(l => l.trim())
    if (!lines.length) return []
    return [block('title', lines[0].trim(), { level: 2 }), ...lines.slice(1).map(l => block('text', l.trim()))]
  }

  // JSON：能解析就按值拆，不能解析就当纯文字
  if (['.json', '.jsonl', '.ndjson'].includes(ext)) {
    if (ext === '.json') {
      try {
        const obj = JSON.parse(text)
        const list = Array.isArray(obj) ? obj : Object.values(obj ?? {})
        const out = []
        for (const v of list.slice(0, 4000)) {
          const s = typeof v === 'string' ? v : JSON.stringify(v)
          if (s && s.length > 1) out.push(block('text', s))
        }
        if (out.length) return out
      } catch { /* 落到按行处理 */ }
    }
    return String(text ?? '').split('\n').map(l => l.trim()).filter(Boolean).map(l => block('text', l)).slice(0, 5000)
  }

  const blocks = []
  for (const chunk of String(text ?? '').replace(/\r\n?/g, '\n').split(/\n{2,}/)) {
    const t = chunk.trim()
    if (!t) continue
    if (t.length <= 40 && !t.includes('\n') && !/[。.!?；;：:，,]$/.test(t)) blocks.push(block('title', t, { level: 2 }))
    else blocks.push(block('text', t))
  }
  return blocks
}

/* ═════════════════════ 4. Office 拆包 ═════════════════════ */

/** 从 zip 容器里读一个成员（只支持 store 与 deflate，OOXML/ODF 只用这两种）。 */
function readZipEntry(buf, name) {
  let eocd = -1
  for (let i = buf.length - 22; i >= 0 && i >= buf.length - 66000; i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break }
  }
  if (eocd < 0) return null
  const count = buf.readUInt16LE(eocd + 10)
  let off = buf.readUInt32LE(eocd + 16)
  const target = String(name).toLowerCase()

  for (let n = 0; n < count; n += 1) {
    if (off + 46 > buf.length || buf.readUInt32LE(off) !== 0x02014b50) return null
    const method = buf.readUInt16LE(off + 10)
    const csize = buf.readUInt32LE(off + 20)
    const nameLen = buf.readUInt16LE(off + 28)
    const extraLen = buf.readUInt16LE(off + 30)
    const commentLen = buf.readUInt16LE(off + 32)
    const localOff = buf.readUInt32LE(off + 42)
    const entryName = buf.toString('utf8', off + 46, off + 46 + nameLen)
    off += 46 + nameLen + extraLen + commentLen
    if (entryName.toLowerCase() !== target) continue

    if (localOff + 30 > buf.length || buf.readUInt32LE(localOff) !== 0x04034b50) return null
    const start = localOff + 30 + buf.readUInt16LE(localOff + 26) + buf.readUInt16LE(localOff + 28)
    const data = buf.subarray(start, start + csize)
    if (method === 0) return Buffer.from(data)
    if (method === 8) { try { return inflateRawSync(data) } catch { return null } }
    return null
  }
  return null
}

/** 列出 zip 里所有成员名。 */
function listZipEntries(buf) {
  let eocd = -1
  for (let i = buf.length - 22; i >= 0 && i >= buf.length - 66000; i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break }
  }
  if (eocd < 0) return []
  const count = buf.readUInt16LE(eocd + 10)
  let off = buf.readUInt32LE(eocd + 16)
  const names = []
  for (let n = 0; n < count; n += 1) {
    if (off + 46 > buf.length || buf.readUInt32LE(off) !== 0x02014b50) break
    const nameLen = buf.readUInt16LE(off + 28)
    names.push(buf.toString('utf8', off + 46, off + 46 + nameLen))
    off += 46 + nameLen + buf.readUInt16LE(off + 30) + buf.readUInt16LE(off + 32)
  }
  return names
}

/** 从一段 XML 里按段落取出文字。 */
function xmlParagraphs(xml, tag) {
  const blocks = []
  const parts = String(xml ?? '').match(new RegExp(`<${tag}[\\s>][\\s\\S]*?<\\/${tag}>|<${tag}\\/>`, 'gi')) ?? []
  for (const p of parts) {
    const style = /w:val="([^"]+)"/.exec(p)
    const text = [...p.matchAll(/<(?:w:)?t(?:\s[^>]*)?>([\s\S]*?)<\/(?:w:)?t>/gi)]
      .map(m => m[1]).join('')
      .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
      .replace(/&apos;/g, "'").replace(/&amp;/g, '&')
      .trim()
    if (!text) continue
    if (style && /heading|标题|title/i.test(style[1])) blocks.push(block('title', text, { level: 2 }))
    else blocks.push(block('text', text))
  }
  return blocks
}

function docxToBlocks(buf) {
  const doc = readZipEntry(buf, 'word/document.xml')
  return doc ? xmlParagraphs(doc.toString('utf8'), 'w:p') : []
}

function pptxToBlocks(buf) {
  const names = listZipEntries(buf)
    .filter(n => /^ppt\/slides\/slide\d+\.xml$/i.test(n))
    .sort((a, b) => Number(/(\d+)/.exec(a)?.[1] ?? 0) - Number(/(\d+)/.exec(b)?.[1] ?? 0))
  const blocks = []
  for (const [i, n] of names.entries()) {
    const xml = readZipEntry(buf, n)
    if (!xml) continue
    blocks.push(block('title', `第 ${i + 1} 页`, { level: 2 }))
    blocks.push(...xmlParagraphs(xml.toString('utf8'), 'a:p'))
  }
  return blocks
}

function xlsxToBlocks(buf) {
  const ss = readZipEntry(buf, 'xl/sharedStrings.xml')
  if (ss) {
    const items = [...ss.toString('utf8').matchAll(/<si>([\s\S]*?)<\/si>/gi)].map(m =>
      [...m[1].matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/gi)].map(x => x[1]).join('')
        .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&').trim()
    ).filter(Boolean)
    if (items.length) return items.map(t => block('text', t))
  }
  const blocks = []
  for (const n of listZipEntries(buf).filter(x => /^xl\/worksheets\/sheet\d+\.xml$/i.test(x))) {
    const xml = readZipEntry(buf, n)
    if (xml) blocks.push(...xmlParagraphs(xml.toString('utf8'), 'is'))
  }
  return blocks
}

function odfToBlocks(buf) {
  const content = readZipEntry(buf, 'content.xml')
  if (!content) return []
  const xml = content.toString('utf8')
  const blocks = [...xmlParagraphs(xml, 'text:h'), ...xmlParagraphs(xml, 'text:p')]
  if (blocks.length) return blocks
  return [...xml.matchAll(/<text:p[\s\S]*?<\/text:p>/gi)]
    .map(m => m[0].replace(/<[^>]+>/g, '').trim()).filter(Boolean).map(t => block('text', t))
}

function epubToBlocks(buf) {
  const blocks = []
  for (const n of listZipEntries(buf).filter(x => /\.(xhtml|html|htm)$/i.test(x)).sort((a, b) => a.localeCompare(b))) {
    const xml = readZipEntry(buf, n)
    if (xml) blocks.push(...htmlToBlocks(xml.toString('utf8')))
  }
  return blocks
}

/* ═════════════════════ 5. 二进制：尽力捞文字 ═════════════════════ */

/**
 * PDF 文字提取（尽力而为，不引依赖）。
 * 解开 FlateDecode 流，从 (…)Tj / […]TJ 里取字。
 * 中文 PDF 多是 CID 字体，取出来是乱码 —— 那就如实返回空，标「待 MinerU」。
 */
function pdfToBlocks(buf) {
  const texts = []
  const raw = buf.toString('latin1')
  const streamRe = /stream\r?\n([\s\S]*?)endstream/g
  let m
  while ((m = streamRe.exec(raw)) !== null) {
    const chunk = Buffer.from(m[1], 'latin1')
    let plain = null
    try { plain = inflateRawSync(chunk) } catch { try { plain = inflateSync(chunk) } catch { plain = null } }
    if (!plain) continue
    const s = plain.toString('latin1')
    for (const t of s.matchAll(/\((?:\\.|[^\\()])*\)\s*Tj/g)) {
      const v = t[0].replace(/\)\s*Tj$/, '').slice(1).replace(/\\([()\\])/g, '$1').trim()
      if (v) texts.push(v)
    }
    for (const t of s.matchAll(/\[([\s\S]*?)\]\s*TJ/g)) {
      const v = [...t[1].matchAll(/\((?:\\.|[^\\()])*\)/g)]
        .map(x => x[0].slice(1, -1)).join('').replace(/\\([()\\])/g, '$1').trim()
      if (v) texts.push(v)
    }
  }
  const joined = texts.join(' ')
  const printable = joined.replace(/[^\x20-\x7e\u4e00-\u9fff]/g, '').length
  if (joined.length < 40 || printable / joined.length < 0.6) return []
  return texts.map(t => block('text', t))
}

/* ═════════════════════ 6. 统一入口 ═════════════════════ */

/**
 * 读任意路径（文件或目录），返回统一结果。
 *
 * @returns {{ok, blocks, source, kind, files, pending, reason?, dropped?}}
 */
export function readAny(inputPath) {
  if (!existsSync(inputPath)) {
    return { ok: false, blocks: [], source: inputPath, kind: null, files: [], pending: [], reason: '路径不存在' }
  }
  return statSync(inputPath).isFile() ? readOneFile(inputPath) : readDirectory(inputPath)
}

/** 读单个文件。 */
function readOneFile(path) {
  const kind = kindOf(path)
  const name = basename(path)
  const bytes = statSync(path).size
  const ext = extname(path).toLowerCase()

  // MinerU 产物优先
  if (['.json', '.md'].includes(ext) && /content_list|full\.md|layout\.json/i.test(name)) {
    const r = readMineru(path)
    if (r.ok && r.blocks.length) {
      return { ok: true, blocks: r.blocks, source: path, kind: 'mineru', files: [{ name, kind: 'mineru', blocks: r.blocks.length, bytes }], pending: [] }
    }
  }

  if (kind === 'text') {
    if (bytes > MAX_TEXT_BYTES) {
      return { ok: false, blocks: [], source: path, kind, files: [], pending: [name], reason: '文件太大（超过 32 MB），已归档但不解析' }
    }
    try {
      const blocks = textToBlocks(readFileSync(path, 'utf8'), ext)
      return {
        ok: blocks.length > 0, blocks, source: path, kind,
        files: [{ name, kind, blocks: blocks.length, bytes }],
        pending: blocks.length ? [] : [name],
        reason: blocks.length ? undefined : '文件里没有可用的文字',
      }
    } catch (error) {
      return { ok: false, blocks: [], source: path, kind, files: [], pending: [name], reason: '读取失败：' + error.message }
    }
  }

  if (kind === 'office') {
    try {
      const buf = readFileSync(path)
      const blocks =
        ext === '.docx' ? docxToBlocks(buf) :
        ext === '.pptx' ? pptxToBlocks(buf) :
        ext === '.xlsx' ? xlsxToBlocks(buf) :
        ext === '.epub' ? epubToBlocks(buf) :
        odfToBlocks(buf)
      return {
        ok: blocks.length > 0, blocks, source: path, kind,
        files: [{ name, kind, blocks: blocks.length, bytes }],
        pending: blocks.length ? [] : [name],
        reason: blocks.length ? undefined : '这个 Office 文件里没有找到文字（可能是纯图片）',
      }
    } catch (error) {
      return { ok: false, blocks: [], source: path, kind, files: [], pending: [name], reason: '拆包失败：' + error.message }
    }
  }

  if (kind === 'binary' && ext === '.pdf') {
    try {
      const blocks = pdfToBlocks(readFileSync(path))
      return {
        ok: blocks.length > 0, blocks, source: path, kind: 'binary',
        files: [{ name, kind: 'binary', blocks: blocks.length, bytes }],
        pending: blocks.length ? [] : [name],
        reason: blocks.length ? undefined : 'PDF 里的文字取不出来（多为扫描件或中文 CID 字体），已归档，请用 MinerU 解析后再导入',
      }
    } catch {
      return { ok: false, blocks: [], source: path, kind: 'binary', files: [], pending: [name], reason: 'PDF 读取失败，已归档' }
    }
  }

  // 二进制图片与其他未知格式：归档，不报错
  return {
    ok: false, blocks: [], source: path, kind,
    files: [{ name, kind, blocks: 0, bytes }],
    pending: [name],
    reason: kind === 'binary' ? '二进制文档，已归档，请用 MinerU 解析后再导入' : '未知格式，已归档但未解析',
  }
}

/** 读整个目录：逐个文件处理，合并结果。 */
function readDirectory(root) {
  // 判定要严格：必须有 content_list.json 或 full.md，不能因为目录里恰好有个 .md 就当 MinerU
  const names = (() => { try { return readdirSync(root) } catch { return [] } })()
  const looksMineru = names.some(n => /content_list.*\.json$/i.test(n)) || names.includes('full.md')
  if (looksMineru) {
    const mf = findMineruFiles(root)
    const r = readMineru(root)
    if (r.ok && r.blocks.length) {
      const files = []
      for (const p of [mf.contentList, mf.markdown].filter(Boolean)) {
        files.push({ name: basename(p), kind: 'mineru', blocks: r.blocks.length, bytes: statSync(p).size })
      }
      for (const n of names) {
        if (/\.(png|jpg|jpeg|webp|gif)$/i.test(n)) {
          try { files.push({ name: n, kind: 'binary', blocks: 0, bytes: statSync(join(root, n)).size }) } catch {}
        }
      }
      return { ok: true, blocks: r.blocks, source: root, kind: 'mineru', files, pending: [] }
    }
  }

  const blocks = []
  const files = []
  const pending = []
  const dropped = []
  const seen = new Set()

  const walk = (dir, depth) => {
    if (depth > MAX_DEPTH) return
    let entries = []
    try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const e of entries) {
      if (e.name.startsWith('.') || e.name.startsWith('_')) continue
      const p = join(dir, e.name)
      if (e.isDirectory()) { walk(p, depth + 1); continue }
      if (seen.has(e.name)) continue
      seen.add(e.name)

      const one = readOneFile(p)
      for (const f of one.files) files.push(f)
      if (one.blocks.length) blocks.push(...one.blocks)
      else if (one.pending.length) pending.push(...one.pending)
      if (!one.ok && one.reason) dropped.push({ name: e.name, reason: one.reason })
    }
  }
  walk(root, 0)

  const kinds = new Set(files.map(f => f.kind))
  const kind = kinds.size > 1 ? 'mixed' : (kinds.size === 1 ? [...kinds][0] : 'unknown')

  return {
    ok: blocks.length > 0, blocks, source: root, kind, files, pending, dropped,
    reason: blocks.length ? undefined : (pending.length
      ? '这批文件里没有能直接读出文字的（已全部归档，请用 MinerU 解析后再导入）'
      : '目录里没有文件'),
  }
}

/** 导入前给用户看的统计。 */
export function summarize(result) {
  const base = summarizeBlocks(result.blocks ?? [])
  const byKind = {}
  for (const f of result.files ?? []) byKind[f.kind] = (byKind[f.kind] ?? 0) + 1
  return { ...base, byKind, pendingCount: (result.pending ?? []).length, fileCount: (result.files ?? []).length }
}
