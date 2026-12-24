/**
 * 把底层技术错误翻成用户能懂、知道下一步做什么的中文。
 * 原始信息只写日志；界面和工具只显示这里的结果。
 */
export function humanError(error) {
  const raw = typeof error === 'string' ? error : String(error?.message ?? error ?? '')
  if (!raw.trim()) return '出题没有成功，请再试一次。'
  const t = raw.trim()
  if (/没有可用的出题模型|没有可用的模型/.test(t)) return '还没有选出题模型：请在「自学出题」的设置里选一个模型，或绑定当前会话后再试。'
  if (/宿主没有提供.*llm|没有提供模型|没有提供.*llm/i.test(t)) return '当前会话没有可用的模型服务：请在设置里检查出题模型后再试。'
  if (/超时|timeout|timed out|aborted|deadline/i.test(t)) return '模型这次响应超时了。已自动重试；再等一会儿或换一个出题模型会更快。'
  if (/不是合法 JSON|不是 JSON|JSON 解析|Unexpected token|Unexpected end|Expected |position \d+/i.test(t)) return '模型这次返回的格式不完整，已自动重试。若仍失败，请再试一次或换一个模型。'
  if (/没有返回文本|没有返回内容|empty/i.test(t)) return '模型这次没有返回内容，可能被限流或暂时不可用。请稍后再试或换一个模型。'
  if (/模型调用失败|finish|kind.*error/i.test(t)) return '出题模型这次调用失败了，已自动重试。若连续失败，请在设置里换一个模型。'
  if (/没有写出.*可用|没有生成有效题目|所有题目都没通过审稿|没有留下可用题目/.test(t)) return '这次没有留下可用的题（审核没通过）。请放宽章节范围或补充要求后再试。'
  if (/没有产出.*考点|考点规划/.test(t)) return '考点规划没有成功，可能是章节或要求太窄。请放宽章节范围后再试。'
  if (/已停止/.test(t)) return t
  return t.length > 240 ? t.slice(0, 240) + '…' : t
}
