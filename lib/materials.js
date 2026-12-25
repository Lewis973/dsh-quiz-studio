/** 资料：<科目>_导入 下的导入批次清单 + 勾选（_materials.json）+ 出题/知识点用的节选。 */
import { readFileSync, writeFileSync, mkdirSync, rmSync } from 'node:fs'
import { basename, join } from 'node:path'
import { importDir, listImportBatches } from './storage.js'

const SELECTION_FILE = '_materials.json'
const UUID_SUFFIX = /-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export function materialMeta(subjectName, batch) {
  let meta = {}
  try { meta = JSON.parse(readFileSync(join(importDir(subjectName), batch, '_import.json'), 'utf8')) } catch {}
  let name = String(meta.name ?? '').trim()
  if (!name) {
    name = String(meta.source ?? '').trim()
    if (name) name = basename(name.replace(/[\\/]+$/, ''))
    name = name.replace(UUID_SUFFIX, '').trim()
  }
  return { name: name || batch, kind: meta.kind || 'doc', createdAt: String(meta.createdAt ?? ''), pending: (meta.pendingFiles ?? []).length }
}

export function readMaterialSelection(subjectName) {
  try {
    const j = JSON.parse(readFileSync(join(importDir(subjectName), SELECTION_FILE), 'utf8'))
    if (Array.isArray(j.selected)) return j.selected.map(String)
  } catch {}
  return null
}

function allBatchNames(subjectName) { return listImportBatches(subjectName).map(x => x.batch).sort() }

/** 没有 _materials.json 时默认全部选中；显式空数组 = 一份也不用。 */
export function selectedMaterialBatches(subjectName) {
  const all = allBatchNames(subjectName)
  const sel = readMaterialSelection(subjectName)
  if (sel === null) return all
  const want = new Set(sel)
  return all.filter(b => want.has(b))
}

export function writeMaterialSelection(subjectName, selected) {
  const all = allBatchNames(subjectName)
  const want = new Set((Array.isArray(selected) ? selected : []).map(String))
  const clean = all.filter(b => want.has(b))
  mkdirSync(importDir(subjectName), { recursive: true })
  writeFileSync(join(importDir(subjectName), SELECTION_FILE), JSON.stringify({ selected: clean }, null, 2) + '\n', 'utf8')
  return clean
}

/** 新导入的资料默认加入勾选（未动过勾选 = 全选，不用写文件）。 */
export function selectMaterialBatch(subjectName, batch) {
  const all = allBatchNames(subjectName)
  if (!all.includes(batch)) return
  const sel = readMaterialSelection(subjectName)
  if (sel === null) return
  if (!sel.includes(batch)) writeMaterialSelection(subjectName, [...sel, batch])
}

export function listMaterials(subjectName) {
  const list = listImportBatches(subjectName).map(item => {
    const m = materialMeta(subjectName, item.batch)
    let blocks = 0
    try { blocks = (JSON.parse(readFileSync(join(item.path, '_blocks.json'), 'utf8')).blocks ?? []).length } catch {}
    return { batch: item.batch, ...m, files: item.fileCount, blocks }
  }).sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)) || a.batch.localeCompare(b.batch))
  const sel = readMaterialSelection(subjectName)
  const set = new Set(sel === null ? list.map(x => x.batch) : sel)
  return list.map(x => ({ ...x, selected: set.has(x.batch), parsed: x.kind === 'mineru' || x.blocks > 0 }))
}

export function renameMaterial(subjectName, batch, name) {
  const clean = String(name ?? '').trim().slice(0, 120)
  if (!clean) throw new Error('资料名称不能为空')
  const b = String(batch ?? '')
  if (!listImportBatches(subjectName).some(x => x.batch === b)) throw new Error('资料不存在或已删除')
  const file = join(importDir(subjectName), b, '_import.json')
  let meta = {}
  try { meta = JSON.parse(readFileSync(file, 'utf8')) } catch {}
  meta.name = clean
  writeFileSync(file, JSON.stringify(meta, null, 2) + '\n', 'utf8')
  return listMaterials(subjectName)
}

export function deleteMaterials(subjectName, batches) {
  const all = new Set(listImportBatches(subjectName).map(x => x.batch))
  const wanted = [...new Set((Array.isArray(batches) ? batches : []).map(String))].filter(b => all.has(b))
  if (!wanted.length) throw new Error('没有选中要删除的资料')
  const root = importDir(subjectName)
  for (const b of wanted) rmSync(join(root, b), { recursive: true, force: true })
  const sel = readMaterialSelection(subjectName)
  if (sel !== null) writeMaterialSelection(subjectName, sel.filter(b => !wanted.includes(b)))
  return listMaterials(subjectName)
}

export function readBatchBlocks(subjectName, batch) {
  try {
    const j = JSON.parse(readFileSync(join(importDir(subjectName), batch, '_blocks.json'), 'utf8'))
    return Array.isArray(j.blocks) ? j.blocks : []
  } catch { return [] }
}

export function selectedMaterialBlocks(subjectName) {
  const blocks = []
  for (const batch of selectedMaterialBatches(subjectName)) blocks.push(...readBatchBlocks(subjectName, batch))
  return blocks
}

/** 给模型看：把勾选资料的正文按批次节选出来（总长封顶，避免 prompt 过大）。 */
export function materialText(subjectName, maxChars = 6000) {
  const parts = []
  for (const batch of selectedMaterialBatches(subjectName)) {
    const text = readBatchBlocks(subjectName, batch).map(b => String(b.text ?? '').trim()).filter(Boolean).join('\n').replace(/\n{3,}/g, '\n\n')
    if (!text) continue
    parts.push(`《${materialMeta(subjectName, batch).name}》\n${text}`)
  }
  let out = parts.join('\n\n')
  if (out.length > maxChars) out = out.slice(0, maxChars) + '\n…（资料节选到此）'
  return out
}

/** MinerU / 解析产物里的标志文件；拖到其中任何一个，就导入它所在的整个文件夹。 */
export const PARSE_ARTIFACT_RE = /^(?:full\.md|.*_content_list(?:_v2)?\.json|content_list(?:_v2)?\.json|layout\.json|middle\.json|model\.json|block_list\.json)$/i
export function isParseArtifact(filePath) { return PARSE_ARTIFACT_RE.test(basename(String(filePath ?? ''))) }
