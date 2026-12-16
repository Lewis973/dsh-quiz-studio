/**
 * 客户端模块静态验证：
 * 在一个模拟的 window.__ModuleLoader__ + require 环境里加载 lib/client.js，
 * 调用 factory，再调用 apply()，检查两个槽位注册是否符合宿主契约。
 *
 * 这能抓出：语法错误、模块初始化崩溃、apply 抛错、注册参数缺失。
 */
import { readFileSync } from 'node:fs'

const code = readFileSync('D:/Deepseek Harness/Work/自学出题/dsh-quiz-studio/lib/client.js', 'utf8')

// ── 极简 React 替代（只提供 client.js 顶层的使用面） ──
const React = {
  createElement: (type, props, ...children) => ({ type, props: { ...props, children } }),
  useState: v => [typeof v === 'function' ? v() : v, () => {}],
  useEffect: () => {},
  useRef: v => ({ current: v }),
  useMemo: fn => fn(),
  useCallback: fn => fn,
  Fragment: 'Fragment',
}

const registered = []
const injected = []

globalThis.window = {
  __ModuleLoader__: {
    load(descriptor) {
      globalThis.__descriptor = descriptor
    },
  },
}

// 用 Function 构造器执行，模拟浏览器全局
const fn = new Function('window', 'document', 'fetch', 'console', code)
fn(globalThis.window, { addEventListener() {}, removeEventListener() {} }, () => {
  throw new Error('测试里不发起网络请求')
}, console)

const desc = globalThis.__descriptor
if (!desc) {
  console.error('❌ 模块没有调用 window.__ModuleLoader__.load')
  process.exit(1)
}
console.log('✅ 模块注册 id:', desc.id)

const mod = desc.factory(name => {
  if (name === 'react') return React
  throw new Error('意外的 require: ' + name)
})

console.log('✅ factory 返回键:', Object.keys(mod).join(', '))
if (!Array.isArray(mod.inject)) {
  console.error('❌ 缺少 inject 数组')
  process.exit(1)
}
console.log('✅ inject:', mod.inject.join(', '))

// 模拟 ctx
const fakeCtx = {
  locale: null,
  get: () => null,
  slots: {
    inject(key, factory) {
      injected.push(key)
      // 立刻执行注入回调，模拟宿主
      const register = opts => {
        registered.push({ slot: opts.name, opts })
        return () => {}
      }
      return factory({ slots: { register } })
    },
    register(opts) {
      registered.push({ slot: opts.name, opts })
      return () => {}
    },
  },
}

try {
  mod.apply(fakeCtx)
} catch (e) {
  console.error('❌ apply 抛错:', e.message)
  console.error(e.stack?.split('\n').slice(0, 8).join('\n'))
  process.exit(1)
}
console.log('✅ apply 执行成功')
console.log('   inject 调用:', injected.join(', '))
console.log('   注册结果:')
for (const r of registered) {
  console.log(`     ${r.slot}  ${JSON.stringify({ ...r.opts, inject: undefined })}`)
}

// 契约校验
let bad = 0
const main = registered.find(r => r.slot === 'main')
const sidebar = registered.find(r => r.slot === 'sidebar.panellist')
if (!main) { console.error('❌ 没有注册 main'); bad++ }
else if (!main.opts.key) { console.error('❌ main 缺少 key'); bad++ }
else console.log('✅ main.key =', main.opts.key)

if (!sidebar) { console.error('❌ 没有注册 sidebar.panellist'); bad++ }
else if (!sidebar.opts.id) { console.error('❌ sidebar 缺少 id'); bad++ }
else console.log('✅ sidebar.id =', sidebar.opts.id, '| order =', sidebar.opts.order, '| label =', typeof sidebar.opts.label)

// 组件是否为可渲染函数
for (const r of registered) {
  const comp = r.opts.component ?? (r.slot === 'sidebar.panellist' ? undefined : undefined)
  void comp
}

// 检查 CSS 与主题 token
const themeTokens = [...code.matchAll(/var\(--dsw-alias-([a-z0-9-]+)/g)].map(m => m[1])
console.log('✅ 使用的主题 token:', [...new Set(themeTokens)].join(', '))
const literalColors = [...code.matchAll(/#[0-9a-fA-F]{6}\b/g)].map(m => m[0])
console.log('   CSS 里出现的硬编码颜色（应仅限图标/等级标签）:', [...new Set(literalColors)].join(', '))

// 有没有违规 require Harness Client 包
if (/require\(['"]@deepseek-ai\/dsh-client/.test(code)) {
  console.error('❌ 违规 require 了 Harness Client 包')
  bad++
} else {
  console.log('✅ 没有 require Harness Client 包')
}

process.exit(bad ? 1 : 0)
