# 开发与发布

提交问题只附脱敏的错误、版本和复现步骤，不提交 Cookie、代理密码、队列、下载 JSON 或视频。

## 分支

`main` 保留稳定发布代码，日常开发使用 `develop`。需要隔离任务时从 develop 创建功能分支，完成后合回 develop。合并 main 和发布版本另行确认。开发前检查工作区和当前分支，完整约定见 AGENTS.md。

开发优先级和验收场景见[功能现状与后续开发安排](docs/development-roadmap.md)。当前技术栈与性能评估见[架构评估](docs/architecture-and-performance.md)。

## 验证修改

在 Windows 安装运行依赖后执行：

```powershell
.\.local-runtime\Scripts\python.exe -m unittest discover -s tests -v
npm ci --prefix frontend
npm test --prefix frontend
npm run build --prefix frontend
npm run test:ui --prefix frontend
```

测试只用临时目录、合成视频和本机 HTTP 服务，不使用实际账号和下载队列。

参考[同类产品对比、开发流程与 GitHub 托管审阅](docs/product-and-engineering-review.md)，提交前检查作者及提交者均使用预期的公开身份。

## 每次更新

1. 用户可见修改写入 CHANGELOG.md 的“未发布”。
2. 发版时更新 local_video/__init__.py 的 __version__，把记录归入同名版本及实际日期。
3. 同步 README 操作说明，行为变化增加测试，运行全套测试。
4. 依赖变更时更新依赖文件、锁定版本及 THIRD_PARTY_NOTICES.md，准备对应源码，保留许可证。
5. 检查 git diff --cached 与发布清单；gitignore 不会取消已经跟踪的文件，也不代替隐私检查。

## Windows 发布

用相应发布版本注明的 Windows CPython（1.0.0 使用 3.14.11 x64）安装 requirements-build.txt（引用完整锁定依赖）后，先提交源码再运行 build-local-video.ps1。可用 `-PythonExe` 指定与锁文件一致的独立发布环境。构建记录 Git 提交、版本与所有运行文件 SHA256；打包时拒绝未提交修改、依赖漂移、旧构建或被修改的运行文件。Windows 启动图标使用根目录的 app.ico，应用内的四款图标位于 frontend/public/app-icons。

仅从明确清单组装下载包：StashRat.exe、local-video-runtime、启动脚本、中英文 README、CHANGELOG、中英文指南与已跟踪截图、局域网设置、评分与 HTTPS 指南、LICENSE、第三方声明及许可证。不要直接打包工作目录。

同时发布该 Git 标签的 StashRat 源码 ZIP、锁定 Python 第三方源码包、npm 运行依赖及 CSS/构建辅助源码包（web-sources.zip）和 SHA256SUMS.txt。先用包内 EXE 执行 --self-check、临时目录的 --smoke-gui 和 --smoke-desktop，通过后再上传。WebView2 测试会验证实际 React 渲染、设置写回和受限桥接，不读取真实账号。

从 [Inno Setup](https://jrsoftware.org/inno-setup/downloads) 获取 7.1.1 x64 并验证签名。把 `STASHRAT_ISCC` 设为 ISCC.exe 的完整路径，或将编译器放在 PATH 中。安装版和 ZIP 均从同一个临时目录生成。请使用干净的发布分支、已完成测试的提交和独立虚拟环境。在仓库根目录运行以下命令，按实际位置调整解释器路径。

```powershell
$python = '.\.release-work\venv-3.14.11\Scripts\python.exe'
& $python scripts/prepare-release.py --preflight
.\build-local-video.ps1 -PythonExe $python -ReleaseOnly
& $python scripts/prepare-release.py --fetch-third-party
& $python scripts/frontend-sources.py
& $python scripts/prepare-release.py
```

文件生成于忽略目录 `.release/`。第三方源码下载只访问公开 PyPI，核对元数据提供的 SHA256。发布前核对包内版本和当前 Git 提交；打包脚本不会替你提交或上传。

以临时目录分别解压 ZIP 和安装 EXE。校验两个目录中所有发行文件逐字节一致并执行上述三个自检。用合成旧版配置和队列副本验证升级，在程序完全退出后从升级前的副本回退。复测覆盖安装、程序目录中的非安装文件保留、卸载和登录启动项归属。卸载不得遍历删除用户目录。不得在真实配置或媒体库上做回退测试。

确认 5 个文件的摘要均在 SHA256SUMS.txt 中。版本、标签、更新记录和下载包名称保持一致。先上传草稿并下载核对，再公开 Release，最后验证两个直接下载链接。
