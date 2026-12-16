/**
 * 插件自己的模型调用封装。
 *
 * 只做一件事：按 host 的 llm 服务发一次非流式收集的补全请求。
 * 默认模型由 settings.aiModel 决定：跟随关联会话，或用户指定。
 */

/**
 * @param {Object} llm host 的 llm 服务（ctx.llm）
 * @param {{provider:string, model:string}} selection
 * @param {{system?:string, prompt:string, maxTokens?:number, temperature?:number}} opts
 * @returns {Promise<string>}
 */
export async function complete(llm, selection, opts = {}) {
  if (!llm?.stream) throw new Error('宿主没有提供模型调用能力')
  if (!selection?.provider || !selection?.model) throw new Error('没有可用的出题模型')

  const request = {
    provider: selection.provider,
    model: selection.model,
    messages: [{ role: 'user', content: [{ type: 'text', text: opts.prompt }] }],
    maxTokens: opts.maxTokens ?? 1024,
    temperature: opts.temperature ?? 0.2,
  }
  if (opts.reasoningEffort) request.reasoningEffort = opts.reasoningEffort
  if (opts.system) request.system = opts.system
  if (opts.signal) request.signal = opts.signal

  const parts = []
  const seen = []
  let finish = ''
  for await (const chunk of llm.stream(request)) {
    const type = String(chunk?.type ?? 'unknown')
    if (seen.length < 12 && !seen.includes(type)) seen.push(type)
    if (chunk?.type === 'text-delta') parts.push(chunk.text ?? '')
    if (chunk?.type === 'finish') {
      finish = JSON.stringify(chunk.reason ?? '')
      if (chunk.reason?.kind === 'error' || chunk.reason?.kind === 'aborted') throw new Error('模型调用失败：' + finish)
    }
  }
  const text = parts.join('').trim()
  if (!text) throw new Error(`模型没有返回文本（chunk: ${seen.join(',') || '无'}；finish: ${finish || '无'}）`)
  return text
}
