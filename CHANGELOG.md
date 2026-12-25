# 更新记录

- **1.3.0**：资料页可管理。
  - 资料条目右键菜单：重命名、删除、批量删除；行尾「⋯」也能打开同一菜单。
  - 批量管理：全选 / 取消全选 / 删除所选（二次确认）；删除会同时删掉 `_导入/<批次>` 的磁盘文件并清理勾选。
  - 资料条目支持「打开所在文件夹」（优先 source 所在目录，源不存在时回退批次目录）。
  - 修复测试隔离：`DSH_HOME` 在任何项目模块 import 前设为临时目录；`node --test` 27 条全过，不再写真实科目库。

- **1.2.0**：新增「资料」页（在「知识点」下面）。
  - 资料列表：像勾选章节一样，每份资料有文件名 + 勾选框，可全选；勾选存 `<科目>_导入/_materials.json`，未动过默认全选。
  - 勾选真实生效：生成知识点只读勾选批次的 blocks；出题时把勾选资料节选送进考点蓝图与写题提示词（不再只读最新一批、也不只是摆设）。
  - 拖拽框：资料列表下方一个带中央小加号的框，可把文件从任意位置拖入，也可点加号选文件；支持多文件。
  - 解析文件自动找文件夹：拖入 `full.md` / `content_list.json` / `layout.json` 等 MinerU 解析产物时，自动取其所在文件夹整包导入；普通 docx / pdf / ppt 等文件直接导入该文件。
  - 新 RPC：listMaterials / setMaterialSelection / addMaterials；新模块 lib/materials.js；测试 26 条全过。

- **1.1.0**：体验与质量升级（对照 StudyHub 的出题规范，MIT，EricWang1358/dsh-web-studyhub）。
  - 出题默认自动补满：一套卷写完后仍有缺口，自动按缺口继续补，最多 3 轮（带停止/暂停）；不用再手动点「补齐缺题」。补齐参数抽成 topUpParamsOf 单一来源（并修回补题时难度丢失）。
  - 停掉「一直重写」：写题重试 MAX_RETRY 2→1、审稿回包重问 MAX_REASKS 2→1；修复仍只修一轮，不会无限循环。
  - 删卷＝不要了：deletePaper 把该套记进 batch.dismissed，missingSetsOf 不再算缺；legacy 反推也尊重 dismissed；无 done 且无同组卷的旧批次自动清理（修「三套缺一套，删了还一直黄条提示」）。
  - 新增 quiz_make：一句话出卷，内部等完成 → 自动补满 → 导出 PDF → 返回文件路径；quiz_resume / quiz_resume_set / quiz_topup / quiz_topup_all 默认等完成（wait:false 可只要 jobId）。
  - 报错说人话：新增 lib/errors.js，把模型超时、非 JSON、无文本、未选模型等翻成中文原因 + 下一步；原始技术错误只进日志 / errorDetail。
  - StudyHub 质量规范：本科目出题守则（subject.rules，最多 12 条×200 字，quiz_rules 读写）进入蓝图/写题/审稿/修复提示词；逐题 reviewRecord 验收记录；保留六维审稿、题解质量、泄题检查、被拒原因。
  - 压缩：补题参数去重（原 assembleTopUp 与自动补题共用一份），补测试 21 条全过。

- **1.0.9**：按 dsh-plugin-devkit 的 UI 规范重写界面：宿主主题 token（补 --brand、--warn）、:focus-visible 焦点环、aria-live / aria-label / aria-controls、prefers-reduced-motion、375px 单列布局、字号 ≥12px、点击目标 ≥32px。说明文档合并为单一来源：README 收编「文件地图」，删 docs/文件清单.md；locale 去掉未用的 ui 文案。

- **1.0.8**：多场景试验后修 3 个问题：① saveSettings 白名单缺 aiReview，设置页「AI 审题」开关存不上；② 数组格式的题库 JSON 经 quiz_import 被 detectImportKind 当文档导入（题目不进库），现按 uid/stem 识别为 bank；③ 删除批次里的试卷后不同步 batch.done（过期 done 条目 + legacy 反推多出「还差第 N 套」提示）。
- **1.0.7**：修掉残留的「这一组共 N 套，还差第 X 套」：出卷参数校验（如 counts 全 0）提前到建批次之前，无效参数不再留下 partial 批次；失败/停止且一套都没出成的批次自动清掉；papers() 会对 partial 批次按「同科目 + 题量结构 + 总分」自动认领已完成卷补 done。另：去掉出题请求里的 reasoningEffort 参数（模型不接受，导致考点规划全失败）。
- **1.0.6**：按 dsh-plugin-devkit 的 plugin_check 补齐工程信息：package.json 增加 engines.dsh 与 scripts.test；新增 test.mjs、CHANGELOG.md；README 增「使用」一节。合并重复代码：readJson（storage.js / subjects.js 共用 util.js）、章节反推 chaptersFromItems（index.js 复用 subjects.js）、KaTeX 自动渲染脚本（cards.js / render.js 共用 katexAutoRenderScript）。无行为变化。
- **1.0.5**：知识点卡片按学科体例渲染；出题任务条（分段进度、暂停/取消）；失败或中断后可「继续任务」；批次账本；批量补齐缺题；移除 ETA 显示。
- **1.0.0**：更名为 dsh-quiz-studio（前身 dsh-self-quiz 1.3.0），迁到新仓库。
