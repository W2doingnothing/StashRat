# StashRat 开发约定

## 开工前：项目工程规则

本节三条优先于本文件其余开发约定；仍须遵守用户当前指示和安全要求。开始改动前先读本文件，并检查当前分支和未提交改动。

1. **复用优先。** 先查下方索引及同类页面。已有组件优先扩展 props、变体或组合；已有工具在保持调用方兼容的前提下改进，不复制一份只换名。
2. **禁止含义不明的硬编码。** 新增或修改的颜色、字号、行高、间距、圆角和图层使用对应体系的 CSS 变量或既有语义工具类；业务分页、超时、轮询和手势阈值用命名常量，适当标单位。字面就有明确含义的值（例如 `0`、`100%`、初始下标）不必硬抽。主题变量定义和合成测试数据可直接写实际值；不要为了清理旧值顺手改无关页面。
3. **以仓库根目录的 `AGENTS.md` 为入口。** 新增公共组件、公共方法、设计规范或测试命令时更新这里的索引；规范的实际定义只保留一份。

### 目录和复用索引

| 找什么 | 在哪里 |
| --- | --- |
| 桌面工作台 | `frontend/src/App.tsx` 组装页面，`api.ts` 连接桌面桥接。导航与视图恢复见 `useWorkspaceNavigation.ts`，侧栏见 `WorkspaceSidebar.tsx`，局域网开关见 `useLanShare.tsx` |
| 桌面列表与预览 | `frontend/src/useWorkspaceData.ts` 处理快照、轮询和过期响应，`taskFeed.ts` 合并分页。桌面与共享网页共用 `frontend/public/lan/comic-navigation.js` 计算漫画页码和相邻双页预读范围。卡片、缩略图和详情分别见 `TweetCard.tsx`、`TweetThumbnail.tsx`、`TweetDetail.tsx` |
| 通用组件 | `frontend/src/components/ui/`：`button.tsx`、`dialog.tsx`；已有变体优先 |
| 公共前端方法 | `frontend/src/lib/utils.ts`（类名合并）和 `frontend/src/api.ts`（桌面桥接请求、本地播放地址校验 `loopbackUrl`）；不要另外造同义的 `utils/` |
| 局域网手机网页 | `frontend/public/lan/`：`share.js` 管理会话与列表，`video-feed.js` 管理队列与评分，`feed-buffer.js` 管理预加载，`feed-gestures.js` 处理手势与转场，`comic-reader.js` 处理阅读。新增模块同步 `lan_share.py` 的 `CORE_ASSETS` 和 `frontend/tests/lan-assets.mjs`，不引入桌面桥接 |
| 桌面播放器 | `frontend/src/feedControls.ts` 管理桌面随机播放快捷键和提示，换片时清除输入状态。`frontend/vite.config.ts` 将 Artplayer 5.4.0 的全屏监听纳入实例清理。升级时复核能否移除补丁，并通过 `frontend/tests/player-lifecycle.mjs` 在普通播放和刷视频回归中检查监听器是否释放。 |
| 资源与分页 | `local_video/playback_io.py` 的 `playback_read` 和 `yield_to_playback` 协调同盘播放与下载写入。`local_video/resources.py` 管理资源分页、按页加载详情和共享可见性。调度只需判断有无待下载项时用 `Store.has_automatic_jobs` |
| 后台任务协调 | Telegram 列表增量刷新见 `TelegramQueue.changes`，游标失效时返回全量快照。 `local_video/services/task_coordination.py` 统一检查任务冲突与迁移前暂停。查重和电报写入扫描分别通过 `DuplicateScan.scanning`、`TelegramService.scanning_into` 查看，按库保存下载断点用 `TelegramQueue.pause_for_storage`。定时触发见 `scheduler.py` |
| Python 服务、共享和持久化 | `local_video/`；局域网服务在 `local_video/services/lan_share.py`，共享配置在 `lan_password.py`，HTTPS 证书生成与公开根证书导出在 `lan_https.py` |
| 去重后的桌面媒体引用 | `local_video/duplicate_links.py`；仅在明确读取媒体时解析，不得用于原文件删除或跨库局域网授权 |
| 0 分位置保护 | `LocalCollection.trash_protected` 校验登记位置，`VideoRatings` 管理回收与恢复。文件状态、扫描和手动操作都要避开垃圾库。 |
| 自动入库 | `AutoImport.tsx` 和 `services/auto_import.py` 通过 `file_auto_configure` 按库授权，复用 FileSync 核对线程和扫描保护。 |
| 文件批处理 | `FileBatchPanel.tsx` 和 `services/file_batches.py` 管理只读预览、执行、取消和撤销。仅处理后端核实的位置和用户选定目录。 |
| 文件同步 | `local_video/services/directory_watch.py` 接收 Windows 目录变化，`file_sync.py` 核对已登记位置、内容和共享范围，提交后更新索引及两个客户端。 |
| 媒体排序 | `local_video/library_sort.py` 统一卡片排序规则，`sort_index.py` 后台补充文件时间和视频时长。`frontend/src/LibrarySort.tsx` 提供桌面排序选择。 |
| 直放诊断 | `frontend/public/lan/video-feed.js` 的 `playbackIssue`，失败后才按区间读取容器声明，不能将编码提示当作解码能力证明。 |
| 账号续看 | `ShareHandler.post_resume` 和 `frontend/public/lan/share.js`，按当前账号、库和媒体授权，显式保存并校验修订值。 |
| 保存筛选 | `frontend/src/SavedFilters.tsx` 调用 `QueryService.library_filters`。动态条件在 SQL 分页前计算。 |
| 目录检索 | `frontend/src/LibrarySearch.tsx`、`local_video/library_search.py`；共享目录由 `ShareCatalog.directories` 校验，只显示库内相对目录 |
| 视频观看记录与推荐 | `local_video/watch_history.py` 维护按用户隔离的观看记录和选库轮次。`draw` 只分配候选，前台首帧才能提交展示记录。 |
| 相似图片 | `frontend/src/SimilarReview.tsx` 和 `local_video/services/similar.py`，近似结果仅供人工复核，不得进入精确去重或删除队列。 |
| 整理清单 | `frontend/src/PortableBackup.tsx` 和 `local_video/services/portable.py`。桌面文件选择器、一次性预演、同一事务内补缺。 |
| 评分与垃圾库 | `local_video/video_ratings.py`：两端共享持久评分，只有已登记且独占的文件才可移动；使用签名和目录身份验证回收、恢复 |
| 测试和开发说明 | `tests/`（Python）、`frontend/tests/`（单元与浏览器回归）、`docs/` |

### 前端设计值

桌面主题以 `frontend/src/style.css` 的变量为准，手机共享页以 `frontend/public/lan/share.css` 的变量为准；不要在各组件重新写一套。

| 类别 | 复用约定 |
| --- | --- |
| 色板 | 使用 `--bg`、`--surface`、`--text`、`--text-muted`、`--border`、`--accent` 和已有状态色，而不是直接填色值 |
| 字号和行高 | 桌面使用已有 `text-xs`（12px）、`text-sm`（14px）、`text-base`（16px）、`text-lg`（18px）、`text-xl`（20px）、`text-2xl`（24px）等标准档位及配套行高；没有可复用值时先定义变量再用 |
| 间距 | 同类控件 8px（`--space-2`），表单小分组 12px（`--space-3`），同级设置卡片 16px（`--settings-section-gap`），较松分组 20px（`--space-5`） |
| 层级和布局 | 卡片外间距由父布局的 `gap` 管，卡片只管内部留白；窄屏可以换列，不临时加一套同级间距 |

### 常用命令

- 正式发布用独立 Windows x64 构建环境。先执行 `python scripts/prepare-release.py --preflight` 检查正式版本、依赖和更新记录。构建、双包验收、升级和回退见 [CONTRIBUTING.md](CONTRIBUTING.md)。

- 依赖：`npm ci --prefix frontend`，以及 `python -m pip install -r requirements-local-video.txt`。
- 提交前暂存后运行 `python scripts/check-repository.py`，核对作者、提交者、误跟踪文件和新增文本中的常见凭证及个人目录。CI 用 `--ci --base=<完整提交 SHA>` 复查增量，首次建分支无基线时只查顶端。身份警告需人工核对，正则不覆盖二进制和所有隐私类型。勿把原文贴进工单或日志。
- 大库切片：先构建前端，将 `PYTHON` 指向已安装项目依赖的解释器，运行 `node frontend/tests/benchmark-feed.mjs 100`。输出字段、对照结果见[开发安排](docs/development-roadmap.md)。
- 前端：`npm test --prefix frontend`、`npm run build --prefix frontend`、`npm run test:ui --prefix frontend`。
- 后端：`python -m unittest discover -s tests -v`；也可用 `-p test_lan_share.py` 仅复查共享。
- 仅使用合成媒体、临时目录及本机回环服务；发布流程见 `CONTRIBUTING.md`。

## 开发流程与 Git 规范

### 开始与计划

1. 先读本文件，运行 `git status -sb`、`git log -1 --oneline`，核对远端地址与 develop 基线。保留已有工作，明确哪些修改属于本次需求；远端有新提交先核对差异。旧历史、旧实验分支只移植经检查的独有改动，禁止直接合回已清理的历史。
2. 对照[开发安排](docs/development-roadmap.md)及[审阅建议](docs/product-and-engineering-review.md)，按风险和依赖逐项处理。开工前用简短记录说明用户场景、成功标准、数据风险、失败恢复及测试办法。缺陷先复现并补上能暴露问题的测试。技术评估不等于迁移授权。
3. 日常以 `develop` 为集成分支。普通小改可在此完成；鉴权、删除、数据恢复、迁移和发布等高风险工作从干净的 develop 建立本地短分支，如 `fix/rating-confirm`。审查后优先快进合回。仅推 develop 的任务不向远端创建其他分支。多人协作且允许远端分支时用 PR 记录风险、测试、回退步骤和评审意见。单人维护时逐项自查并记录结论，不虚构独立评审。
4. `main` 只承载经验证并获授权的稳定版。默认禁止直接开发、强推、改写历史和移动已发布标签。仓库管理建议为 main 配置 PR、必需的 Windows 检查和禁止强推、删除。更改线上规则或账号设置须有对应授权，不假定已启用。

### 实现与验收

- 每项只解决一个可独立验收的问题，按上方索引复用现有代码。保留凭证保护、去重历史、断点、完整性检查、共享边界和中断恢复。涉及文件操作先预览影响，提交时重新校验身份和权限；覆盖离线、撤权、取消、重试、并发和恢复冲突。不得以性能为由跳过校验。
- 只用临时目录、合成媒体和回环服务测试。行为变化先跑相关测试，再按上方命令执行 Windows 全套回归。连续迭代可各项定向验证、分项提交，在整批推送前对最终快照全量验证。交互变化另做真实浏览器或 WebView2 验收。纯文档核对链接、示例、版本事实和差异；配置变更另验配置行为。
- 性能修改保留同机同数据基线，区分选片、地址返回和首帧，报告样本数、P50、P95、复用和失败。CI 优先断言正确性和工作量；绝对耗时单独在固定环境评估。数据库变更在副本验证旧库升级、中断恢复和回退，禁止用旧程序直接写入不兼容新库。
- 用户可见改动更新 `CHANGELOG.md` 的“未发布”、使用说明和对应待办。按项目惯例每个常规用户可见修订递增补丁号；纯文档、测试及内部维护不单独升版。同步 Python、前端及锁文件根版本。中版本由用户指定。依赖变更同步锁文件、开源声明和许可证，记录用途和风险。

### 开发完成后的用户说明

- 每次开发完成，在最终回复中先简要介绍本次用户能直接感受到的变化。多项改动按使用场景合并，按交付版本的最终行为说明。
- 每项用一两句话讲清从哪里进入、要点什么、操作后有什么效果。沿用界面上的实际名称。需要手动开启、涉及共享或删除、桌面端与 Web 端有差异时，点明关键条件。
- 底层改动只简述对使用者的实际影响。没有新增操作就说明无需额外设置，未经实测的性能收益不得写成已验证的结果。
- 版本、测试、CI、重启结果及已知限制按下方规范简要列在使用说明之后。

### 提交、推送和 CI

1. 核对 `git var GIT_AUTHOR_IDENT` 和 `git var GIT_COMMITTER_IDENT`，提交前后均检查实际身份符合预期公开身份，优先使用 GitHub noreply。输出脱敏。只按明确路径暂存，检查 `git diff --cached --stat`、`git diff --cached --check` 及完整暂存差异。使用 `git ls-files -ci --exclude-standard` 和 `git check-ignore -v` 排查误跟踪。禁止提交凭证、个人路径、下载数据、队列、日志、运行库、临时审计及备份。
2. 每项独立提交，使用 `type(scope): 动作和对象`，如 `fix(player): confirm zero ratings before moving files`。类型选用 feat、fix、perf、test、docs、refactor、build、ci、chore，范围可省略。不兼容变更写明迁移和恢复方案。不为统一格式改写既有历史。
3. 验证通过后常规只推送 GitHub 的 develop。记录准确 SHA，按仓库、分支、事件及 SHA 跟踪 Actions 和通知至结束。失败先定位步骤和断言，真实缺陷用新提交解决；仅有偶发证据时原样重跑并报告第一次失败。不得复用旧绿灯、关闭测试或放宽安全检查。交付时写明结果、限制和未验证项。
4. **小版本自动重启。** 每次小版本开发完成并通过本地验收后，只推送到 `develop`（即 dev）。由执行开发的本机代理等待本次推送最终提交的 GitHub Windows CI 全部通过，确认本地代码、前端构建与远端分支仍对应已测版本后，自动重启本项目正在运行的 Windows 桌面端，无需再次询问。CI 未通过或版本不一致时不重启，修复后重新跟踪对应提交。
5. 重启前核对当前实例的启动路径和用户配置。源码版在仓库根目录运行 `& .\.local-runtime\Scripts\pythonw.exe .\launch_local_video.py --restart`，让应用自行关闭并重新启动。核实旧进程退出、新窗口可响应，交付时报告版本、CI 和重启结果。不得强杀进程。没有运行中的实例时不另行启动，纯文档更新不触发重启。
6. 合 main、打标签、打包或发布仍须另获授权且目标提交 CI 通过。合并前重核远端，优先快进已测 SHA；若产生新提交须重新验证。按[发布指南](CONTRIBUTING.md)核对附件、许可证、来源、校验和、解压自检和升级回退。发布后检查下载链接，区分开发版、稳定分支及已公开附件。
7. 每月复查依赖告警、Actions 版本及权限、间歇失败和遗漏测试。CI 默认只读、外部 Action 优先固定到核实过的完整提交。发现泄露先限制影响、吊销可撤销凭证，私下记录范围。历史清除须明确引用和授权，先离线备份、逐提交核对，再用精确租约原子更新并重新克隆验证。服务端缓存、旧克隆另行核查，禁止在公开记录中引用敏感值。
