# StashRat

[English](README.md) · [下载 Windows 版](https://github.com/W2doingnothing/StashRat/releases/latest)

StashRat 是一款在 Windows 上下载和整理本地媒体的桌面软件。

## 许可证

本次修订中的 StashRat 自有代码、文档和原创图标采用 [MITNC-1.0（MIT + NO CLAUDE）](LICENSE) 源码可见许可。许可允许商用，须保留规定的声明，并遵守第 2 节对 Anthropic 等主体及相关用途的限制。此前已分发的版本仍按各自原有条款授权。

[第三方组件](THIRD_PARTY_NOTICES.md)保留各自的许可证。项目直接导入 GPL-2.0-only 的 `gallery-dl`，分发组合包前请阅读[发布说明](CONTRIBUTING.md)。

## 功能

- 从 X 点赞和推文链接，以及 Telegram 频道、消息链接和「我的收藏」下载图片与视频。Telegram 支持增量扫描。
- 支持暂停、断点续传、失败重试和 SHA-256 完整性校验。
- 可在「设置 → 下载与自动任务」设置 Telegram 同时下载文件数，最多 8 个。
- 导入本地图片、视频和漫画。支持多库管理、搜索、标签、聚合、播放和阅读。
- 按原目录层级迁移整库。支持自动脱壳，把媒体集中保存，归档记录留在原目录。
- 支持深浅主题和四款鼠鼠图标。默认打开收藏工作台，外观设置可切回经典界面及原主题色。隐私模式可模糊预览，登录凭证由 Windows DPAPI 加密保存。

## 文件状态与随机播放

媒体库可按名称、大小、时间、时长、评分及漫画阅读记录等排序。桌面运行期间会核对外部移动和删除。请在「媒体工具 → 文件状态」查看异常、重新定位或扫描新增。移动到库外或无法验证身份的文件需手动处理。硬盘离线时请先重新连接，避免误清理记录。

随机播放优先展示未看和未评分视频，预加载不计观看。桌面与各共享账号分别记录进度。可在媒体工具或手机共享首页清除记录。0 分涉及电脑上的垃圾库，详见[评分与恢复](docs/video-ratings.md)。

## 重复文件

在「媒体工具 → 重复文件」选择一个或多个库再开始检查，可暂停、继续或取消。结果只匹配内容完全相同的文件，区分独立磁盘副本和多个引用共用的文件，并列出跳过项。扫描不会改动文件。单组和批量操作都勾选**要保留的副本**，每组至少保留一份。确认清单后，未保留的副本才会移入 Windows 回收站。

## 局域网媒体库

电脑端在「设置 → 媒体库与文件 → 局域网共享」创建账号并开启共享。同一 Wi-Fi 下的手机登录后可按账号权限查看媒体。只共享选中的库，默认不启动。勾选 HTTPS 后由自己电脑生成证书，手机只需信任公开证书。[设置和排查](docs/lan-sharing.md) · [HTTPS 安装与回退](docs/lan-https.md)。

## Windows 安装

1. 在 [GitHub Releases](https://github.com/W2doingnothing/StashRat/releases/latest) 下载该版本附件中以 `-windows-x64.zip` 结尾的程序包。
2. 完整解压到本地文件夹，保留 `StashRat.exe` 旁边的运行目录。
3. 双击 `StashRat.exe`。如果系统提示缺少 WebView2，请安装 [Microsoft Edge WebView2 Runtime](https://developer.microsoft.com/microsoft-edge/webview2/)。

从 X2LT 升级时，先关闭旧版程序。StashRat 会沿用已有的设置和媒体库索引。
