# 更新记录

- **1.0.6**：按 dsh-plugin-devkit 的 plugin_check 补齐工程信息：package.json 增加 engines.dsh 与 scripts.test；新增 test.mjs、CHANGELOG.md；README 增「使用」一节。合并重复代码：readJson（storage.js / subjects.js 共用 util.js）、章节反推 chaptersFromItems（index.js 复用 subjects.js）、KaTeX 自动渲染脚本（cards.js / render.js 共用 katexAutoRenderScript）。无行为变化。
- **1.0.5**：知识点卡片按学科体例渲染；出题任务条（分段进度、暂停/取消）；失败或中断后可「继续任务」；批次账本；批量补齐缺题；移除 ETA 显示。
- **1.0.0**：更名为 dsh-quiz-studio（前身 dsh-self-quiz 1.3.0），迁到新仓库。
