# 更新记录

- **1.0.9**：按 dsh-plugin-devkit 的 UI 规范重写界面：宿主主题 token（补 --brand、--warn）、:focus-visible 焦点环、aria-live / aria-label / aria-controls、prefers-reduced-motion、375px 单列布局、字号 ≥12px、点击目标 ≥32px。说明文档合并为单一来源：README 收编「文件地图」，删 docs/文件清单.md；locale 去掉未用的 ui 文案。

- **1.0.8**：多场景试验后修 3 个问题：① saveSettings 白名单缺 aiReview，设置页「AI 审题」开关存不上；② 数组格式的题库 JSON 经 quiz_import 被 detectImportKind 当文档导入（题目不进库），现按 uid/stem 识别为 bank；③ 删除批次里的试卷后不同步 batch.done（过期 done 条目 + legacy 反推多出「还差第 N 套」提示）。
- **1.0.7**：修掉残留的「这一组共 N 套，还差第 X 套」：出卷参数校验（如 counts 全 0）提前到建批次之前，无效参数不再留下 partial 批次；失败/停止且一套都没出成的批次自动清掉；papers() 会对 partial 批次按「同科目 + 题量结构 + 总分」自动认领已完成卷补 done。另：去掉出题请求里的 reasoningEffort 参数（模型不接受，导致考点规划全失败）。
- **1.0.6**：按 dsh-plugin-devkit 的 plugin_check 补齐工程信息：package.json 增加 engines.dsh 与 scripts.test；新增 test.mjs、CHANGELOG.md；README 增「使用」一节。合并重复代码：readJson（storage.js / subjects.js 共用 util.js）、章节反推 chaptersFromItems（index.js 复用 subjects.js）、KaTeX 自动渲染脚本（cards.js / render.js 共用 katexAutoRenderScript）。无行为变化。
- **1.0.5**：知识点卡片按学科体例渲染；出题任务条（分段进度、暂停/取消）；失败或中断后可「继续任务」；批次账本；批量补齐缺题；移除 ETA 显示。
- **1.0.0**：更名为 dsh-quiz-studio（前身 dsh-self-quiz 1.3.0），迁到新仓库。
