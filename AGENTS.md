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
| 桌面列表与预览 | `frontend/src/useWorkspaceData.ts` 处理快照、轮询和过期响应，`taskFeed.ts` 合并分页。漫画阅读页码和相邻双页预读范围见 `comicNavigation.ts`。卡片、缩略图和详情分别见 `TweetCard.tsx`、`TweetThumbnail.tsx`、`TweetDetail.tsx` |
| 通用组件 | `frontend/src/components/ui/`：`button.tsx`、`dialog.tsx`；已有变体优先 |
| 公共前端方法 | `frontend/src/lib/utils.ts`（类名合并）和 `frontend/src/api.ts`（桌面桥接请求、本地播放地址校验 `loopbackUrl`）；不要另外造同义的 `utils/` |
| 局域网手机网页 | `frontend/public/lan/`：`share.js` 管理会话与列表，`video-feed.js` 管理队列与评分，`feed-buffer.js` 管理预加载，`feed-gestures.js` 处理手势与转场，`comic-reader.js` 处理阅读。新增模块同步 `lan_share.py` 的 `CORE_ASSETS` 和 `frontend/tests/lan-assets.mjs`，不引入桌面桥接 |
| 资源与分页 | `local_video/playback_io.py` 的 `playback_read` 和 `yield_to_playback` 协调同盘播放与下载写入。`local_video/resources.py` 管理资源分页、按页加载详情和共享可见性。调度只需判断有无待下载项时用 `Store.has_automatic_jobs` |
| 后台任务协调 | Telegram 列表增量刷新见 `TelegramQueue.changes`，游标失效时返回全量快照。 `local_video/services/task_coordination.py` 统一检查任务冲突与迁移前暂停。查重和电报写入扫描分别通过 `DuplicateScan.scanning`、`TelegramService.scanning_into` 查看，按库保存下载断点用 `TelegramQueue.pause_for_storage`。定时触发见 `scheduler.py` |
| Python 服务、共享和持久化 | `local_video/`；局域网服务在 `local_video/services/lan_share.py`，共享配置在 `lan_password.py`，HTTPS 证书生成与公开根证书导出在 `lan_https.py` |
| 去重后的桌面媒体引用 | `local_video/duplicate_links.py`；仅在明确读取媒体时解析，不得用于原文件删除或跨库局域网授权 |
| 文件同步 | `local_video/services/directory_watch.py` 接收 Windows 目录变化，`file_sync.py` 核对已登记位置、内容和共享范围，提交后更新索引及两个客户端。 |
| 媒体排序 | `local_video/library_sort.py` 统一卡片排序规则，`sort_index.py` 后台补充文件时间和视频时长。`frontend/src/LibrarySort.tsx` 提供桌面排序选择。 |
| 目录检索 | `frontend/src/LibrarySearch.tsx`、`local_video/library_search.py`；共享目录由 `ShareCatalog.directories` 校验，只显示库内相对目录 |
| 视频观看记录与推荐 | `local_video/watch_history.py` 维护按用户隔离的观看记录和选库轮次。`draw` 只分配候选，前台首帧才能提交展示记录。 |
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

- 依赖：`npm ci --prefix frontend`，以及 `python -m pip install -r requirements-local-video.txt`。
- 前端：`npm test --prefix frontend`、`npm run build --prefix frontend`、`npm run test:ui --prefix frontend`。
- 后端：`python -m unittest discover -s tests -v`；也可用 `-p test_lan_share.py` 仅复查共享。
- 仅使用合成媒体、临时目录及本机回环服务；发布流程见 `CONTRIBUTING.md`。

## 项目特殊约定

- 后续开发使用 `develop`；`main` 保持发布分支。开始修改前检查当前分支与未提交内容。若当前在 main，先切到 develop，不直接在 main 开发。
- 需要隔离任务时，从 develop 建立功能分支，完成后合回 develop。合并到 main、打标签或发布新版本需有用户对应指示，不因完成开发自动发版。
- 用户可见变更同步更新 CHANGELOG.md 的“未发布”；实际发版时统一代码版本、标签、更新记录和下载包名称。
- 保留凭证、历史去重、断点续传、完整性校验及中断恢复保障。性能优化不能以跳过必要校验或明文保存凭证为代价。
- 测试和性能分析只用临时目录、合成数据与本机测试服务；访问真实账号或下载私人视频应有任务依据。不得提交凭证、下载数据、队列、日志或 audit。
- 行为变化运行相关回归测试和全套 Windows 测试；纯文档修改检查内容、链接与 Git 差异即可。
- 发布流程和锁定依赖要求见 CONTRIBUTING.md。技术栈评估见 docs/architecture-and-performance.md，迁移建议不代表迁移已经获批。

- 后续常规开发按小版本递增（例如 0.7.1、0.7.2），除非用户另行要求中版本。

- 每次开发完成并验证后提交、推送 GitHub 的 develop 分支；日常迭代不常规打包。仅用户明确要求发布时才合并 main、打包并发布。
