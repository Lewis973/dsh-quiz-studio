/**
 * 分享包与打包：把一张卷做成「双击就能看」的 zip。
 *
 * 内容：
 *   <科目>_<标题>_学生版.html   自包含 HTML（KaTeX 已内联，断网也能看）
 *   <科目>_<标题>_教师版.html   同上，带答案解析
 *   <科目>_<标题>_学生版.pdf    可选
 *   <科目>_<标题>_教师版.pdf    可选
 *   使用说明.txt
 *
 * zip 是自己写的极简实现（store + deflate），不引第三方依赖。
 * HTML 是唯一「零依赖、双击就能看」的形式，所以不用 .tex 源码。
 */
import { writeFileSync, readFileSync, existsSync, unlinkSync, mkdirSync } from 'node:fs'
import { deflateRawSync, crc32 } from 'node:zlib'
import { join } from 'node:path'

import { uniquePath, commitOutput, safeName } from './storage.js'
import { renderPaper, loadKatex } from './render.js'
import { htmlToPdf } from './output.js'

/* ═════════════════════ ZIP ═════════════════════ */

/** CRC32（zlib 的 crc32 在 Node 20.12+ 才有，这里自带兜底）。 */
const CRC_TABLE = (() => {
  const table = new Int32Array(256)
  for (let i = 0; i < 256; i += 1) {
    let c = i
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[i] = c
  }
  return table
})()

function crc32Fallback(buf) {
  let c = -1
  for (let i = 0; i < buf.length; i += 1) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
  return (c ^ -1) >>> 0
}

const crcOf = typeof crc32 === 'function' ? buf => crc32(buf) >>> 0 : crc32Fallback

function dosTime(date) {
  const d = date instanceof Date ? date : new Date()
  const time = ((d.getHours() & 0x1f) << 11) | ((d.getMinutes() & 0x3f) << 5) | (Math.floor(d.getSeconds() / 2) & 0x1f)
  const day = (((d.getFullYear() - 1980) & 0x7f) << 9) | (((d.getMonth() + 1) & 0x0f) << 5) | (d.getDate() & 0x1f)
  return { time, day }
}

/**
 * 打包。
 * @param {Array<{name:string, data:Buffer|Uint8Array|string}>} entries
 * @returns {Buffer}
 */
function zip(entries) {
  const now = new Date()
  const { time, day } = dosTime(now)
  const locals = []
  const centrals = []
  let offset = 0

  for (const entry of entries) {
    const name = String(entry.name ?? '').replace(/\\/g, '/')
    if (!name) continue
    const raw = Buffer.isBuffer(entry.data)
      ? entry.data
      : entry.data instanceof Uint8Array
        ? Buffer.from(entry.data)
        : Buffer.from(String(entry.data ?? ''), 'utf8')

    const nameBuf = Buffer.from(name, 'utf8')
    const crc = crcOf(raw)
    let compressed = raw
    let method = 0
    if (raw.length > 256) {
      try {
        const deflated = deflateRawSync(raw, { level: 9 })
        if (deflated.length < raw.length) { compressed = deflated; method = 8 }
      } catch { /* 保持 store */ }
    }

    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0x0800, 6)   // UTF-8 文件名
    local.writeUInt16LE(method, 8)
    local.writeUInt16LE(time, 10)
    local.writeUInt16LE(day, 12)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(compressed.length, 18)
    local.writeUInt32LE(raw.length, 22)
    local.writeUInt16LE(nameBuf.length, 26)
    local.writeUInt16LE(0, 28)

    locals.push(local, nameBuf, compressed)

    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(0x0800, 8)
    central.writeUInt16LE(method, 10)
    central.writeUInt16LE(time, 12)
    central.writeUInt16LE(day, 14)
    central.writeUInt32LE(crc, 16)
    central.writeUInt32LE(compressed.length, 20)
    central.writeUInt32LE(raw.length, 24)
    central.writeUInt16LE(nameBuf.length, 28)
    central.writeUInt16LE(0, 30)
    central.writeUInt16LE(0, 32)
    central.writeUInt16LE(0, 34)
    central.writeUInt16LE(0, 36)
    central.writeUInt32LE(0, 38)
    central.writeUInt32LE(offset, 42)
    centrals.push(central, nameBuf)

    offset += local.length + nameBuf.length + compressed.length
  }

  const centralBuf = Buffer.concat(centrals)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(0, 4)
  end.writeUInt16LE(0, 6)
  end.writeUInt16LE(centrals.length / 2, 8)
  end.writeUInt16LE(centrals.length / 2, 10)
  end.writeUInt32LE(centralBuf.length, 12)
  end.writeUInt32LE(offset, 16)
  end.writeUInt16LE(0, 20)

  return Buffer.concat([...locals, centralBuf, end])
}

/* ═════════════════════ 分享包 ═════════════════════ */

function escapeHtml(text) {
  return String(text ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

/** 给 HTML 加一条「打印 / 存成 PDF」的轻提示，不影响打印。 */
function decorate(html, { title, version }) {
  const versionLabel = version === 'teacher' ? '教师版（含答案）' : '学生版'
  const banner = `<div class="share-bar">
  <span class="share-title">${escapeHtml(title)} · ${versionLabel}</span>
  <span class="share-actions"><button type="button" onclick="window.print()">打印 / 存成 PDF</button></span>
</div>
<style>
.share-bar{position:sticky;top:0;z-index:99;display:flex;align-items:center;justify-content:space-between;gap:12px;
padding:8px 16px;background:#1f2937;color:#f5f5f7;font:13px/1.5 system-ui,-apple-system,"Segoe UI","Microsoft YaHei",sans-serif}
.share-title{font-weight:600}
.share-actions button{padding:4px 12px;border:1px solid #4b5563;border-radius:5px;background:#374151;color:#f5f5f7;font:inherit;cursor:pointer}
.share-actions button:hover{background:#4b5563}
@media print{.share-bar{display:none}}
</style>
`
  return html.replace(/<body([^>]*)>/i, `<body$1>\n${banner}`)
}

/**
 * 生成分享包。
 * @param {Object} opts
 *   paper, bank, subject  试卷与科目
 *   withPdf               是否附带 PDF
 *   outDir                写 zip 的目录
 */
export async function buildSharePackage({ paper, bank, subject, withPdf = true, outDir }) {
  const k = loadKatex()
  const assetOpts = { katexJs: k.js, katexCss: k.css, katexAutoRender: k.autoRender }
  // 标题里常已含科目名，避免「高等数学 D_高等数学 D 期末模拟试卷」
  const rawTitle = String(paper.title ?? '')
  const content = rawTitle.startsWith(subject.name)
    ? rawTitle.slice(subject.name.length).replace(/^[\s·:：_-]+/, '') || '试卷'
    : rawTitle
  const baseName = safeName(`${subject.name}_${content}_${paper.totalCount}题`, 60)

  const entries = []
  const files = []
  const pdfWarnings = []

  for (const version of ['student', 'teacher']) {
    const html = renderPaper(paper, bank, subject, {
      version,
      showAnswers: version === 'teacher',
      formulaFormat: subject.formulaFormat,
      customNote: paper.customNote,
      ...assetOpts,
    })
    const decorated = decorate(html, { title: paper.title, version })
    const suffix = version === 'teacher' ? '教师版' : '学生版'
    const name = `${baseName}_${suffix}.html`
    entries.push({ name, data: Buffer.from(decorated, 'utf8') })
    files.push({ name, kind: 'html', bytes: Buffer.byteLength(decorated, 'utf8') })

    if (withPdf) {
      const tmp = join(outDir, `.share-${Date.now()}-${version}.pdf`)
      const res = await htmlToPdf(decorated, tmp)
      if (res.ok && existsSync(tmp)) {
        const bytes = readFileSync(tmp)
        const pdfName = `${baseName}_${suffix}.pdf`
        entries.push({ name: pdfName, data: bytes })
        files.push({ name: pdfName, kind: 'pdf', bytes: bytes.length })
      } else {
        pdfWarnings.push(`${suffix} PDF 生成失败：${res.reason ?? '未知原因'}`)
      }
      try { unlinkSync(tmp) } catch { /* 忽略 */ }
    }
  }

  const readme = [
    `${subject.name} · ${paper.title}`,
    '',
    `题数：${paper.totalCount}　总分：${paper.totalScore} 分`,
    `生成时间：${new Date().toLocaleString('zh-CN')}`,
    '',
    '怎么用：',
    '1. 双击 .html 文件，用任意浏览器（Chrome / Edge / 微信内置也行）打开，公式已经内嵌，不需要联网。',
    '2. 学生版不含答案；教师版含答案解析与易错点。',
    '3. 浏览器里点右上角「打印 / 存成 PDF」，就能再导出一份 PDF。',
    '4. 附带的 .pdf 文件已经排好版，可直接打印或转发。',
    '',
    '文件清单：',
    ...files.map(f => `  - ${f.name}`),
  ].join('\n')
  entries.push({ name: '使用说明.txt', data: Buffer.from(readme, 'utf8') })

  const buf = zip(entries)
  const zipName = `${baseName}_分享包_${new Date().toISOString().slice(0, 10)}.zip`
  // 与 PDF 一致：同样的包重导时覆盖同名旧文件，不累积 _2/_3
  const tmpZip = join(outDir, zipName.slice(0, -4) + '.' + Date.now() + '.tmp.zip')
  mkdirSync(outDir, { recursive: true })
  writeFileSync(tmpZip, buf)
  const zipPath = commitOutput(outDir, zipName, tmpZip).target

  return {
    ok: true,
    zipPath,
    bytes: buf.length,
    files,
    pdfWarnings,
    entries: entries.length,
  }
}
