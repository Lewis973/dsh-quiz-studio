import { existsSync, readFileSync } from 'node:fs'

/**
 * 公共小工具：全插件只此一份。
 *
 * 以前 runPool 在 3 个文件里各写一遍、esc 在 3 个文件里各写一遍、
 * block 在 2 个文件里各写一遍。合并到这里，改一处全局生效。
 */

/** 读 JSON 文件；不存在或解析失败时返回 fallback。 */
export function readJson(path, fallback = null) {
  try {
    if (!existsSync(path)) return fallback
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch { return fallback }
}

/** 限并发的任务池。tasks 是「返回 Promise 的函数」数组，结果按原顺序返回。 */
export async function runPool(tasks, limit) {
  const out = new Array(tasks.length)
  let next = 0
  const workers = Array.from({ length: Math.min(limit, tasks.length) }, async () => {
    for (;;) {
      const i = next
      next += 1
      if (i >= tasks.length) return
      out[i] = await tasks[i]()
    }
  })
  await Promise.all(workers)
  return out
}

/** HTML 转义。用于试卷与知识点排版，凡是插入用户内容的地方都要过一遍。 */
export function esc(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

/** 统一内容块。MinerU 解析、各种格式导入都用这个结构。 */
export function block(type, text, extras = {}) {
  return { type, text: String(text ?? '').trim(), ...extras }
}

/** 数字夹在区间里。 */
export function clamp(n, min, max) {
  return Math.max(min, Math.min(max, Number(n) || 0))
}

