<div align="center">

# StashRat

**在 Windows 整理本地收藏，在手机和平板接着看。**

[English](README.md) · [使用指南](docs/guide.zh-CN.md) · [下载 1.0.0](https://github.com/W2doingnothing/StashRat/releases/tag/v1.0.0) · [更新记录](CHANGELOG.md)

</div>

![收藏总览，随机推荐、下载状态和媒体库入口](docs/images/workspace.png)

把不同硬盘里的照片、视频和漫画放进同一个工作台，用标签和筛选找回它们。可以只用本地文件，也可以从 X 和 Telegram 下载有权保存的媒体。手机浏览需要在电脑上主动开启局域网共享。截图使用演示数据。

## 下载 Windows x64 版

| 选择 | 使用方式 |
| --- | --- |
| [安装包 EXE](https://github.com/W2doingnothing/StashRat/releases/download/v1.0.0/StashRat-1.0.0-windows-x64-setup.exe) | 推荐日常使用。按当前 Windows 用户安装，可选桌面快捷方式，登录启动默认关闭。 |
| [免安装 ZIP](https://github.com/W2doingnothing/StashRat/releases/download/v1.0.0/StashRat-1.0.0-windows-x64.zip) | 完整解压到独立文件夹，双击 `StashRat.exe`。保留旁边的运行目录。 |

两种版本共用同一份用户数据。升级前退出托盘程序并[备份配置和媒体](docs/guide.zh-CN.md)。程序未签名，请在[发布页](https://github.com/W2doingnothing/StashRat/releases/tag/v1.0.0)核对 SHA-256。如缺少运行环境，请安装 [WebView2](https://developer.microsoft.com/microsoft-edge/webview2/)。

## 从第一批收藏开始

1. **建库**　打开「媒体库 → 新建媒体库」，选择目录。进入媒体库，点「扫描此库」查找已有文件，或点「导入本地」。
2. **播放**　在「媒体库 → 随机刷视频」勾选一个或多个库，点「开始播放」。按 H 查看快捷键，按 C 隐藏控件。**0 分会触发垃圾库确认**，只想跳过请按 ↓。
3. **跨设备**　在「设置 → 媒体库与文件 → 局域网共享」指定库和账号权限。同一 Wi-Fi 下用浏览器打开电脑显示的地址，登录后可看视频和读漫画。

| 搜索与整理 | 横屏双页阅读 |
| --- | --- |
| ![媒体库](docs/images/library.png) | ![双页漫画](docs/images/spread.png) |

文件换了位置？先到「媒体工具 → 文件状态」查看，再选择重新定位或清理失效记录。查看[完整指南](docs/guide.zh-CN.md)了解自动入库、去重、触控手势和恢复方法。

## 项目与许可

[GPL-2.0-only](LICENSE) · [第三方声明](THIRD_PARTY_NOTICES.md) · [开发与构建](https://github.com/W2doingnothing/StashRat/blob/v1.0.0/CONTRIBUTING.md) · [Issues](https://github.com/W2doingnothing/StashRat/issues)
