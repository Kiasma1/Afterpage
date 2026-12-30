<p align="center">
  <img src="./memory-failover/desktop/afterpage-app.svg" alt="续页" width="92">
</p>

<h1 align="center">续页 · Afterpage</h1>

<p align="center">每一次对话，都有前文。</p>
<p align="center">Windows x64 · Rust · WebView2 · 0.2.1</p>
<p align="center"><a href="Afterpage-Iris-Identity.pdf">品牌手册 PDF</a> · <a href="memory-failover/维护.md">部署与维护</a> · <a href="memory-failover/browser/README.md">浏览器扩展</a> · <a href="LICENSE">MITNC-1.1</a></p>

续页是一款面向 Windows 的本地 AI 记忆管理工具。它把 ai-memory 和 Hindsight 放在同一个界面里，让你按项目查找对话、查看会话时间线，并在不同客户端之间接续工作。

![续页的鸢尾紫桌面图标和四种托盘状态](Afterpage-Iris.png)

## 下载 Windows 双库版

**[下载续页 0.2.1 · Windows x64 安装包](https://github.com/Kiasma1/Afterpage/releases/download/v0.2.1/Afterpage-0.2.1-Windows-x64-Setup.exe)**　[发布说明和 SHA-256](https://github.com/Kiasma1/Afterpage/releases/tag/v0.2.1)　[保留 0.1.6 单机版](https://github.com/Kiasma1/Afterpage/releases/tag/v0.1.6)

适用于 Windows 10 / 11 x64。使用当前用户安装，安装包未作代码签名。首次启动需要联网，预留至少 2 GB 磁盘空间。

1. 运行安装包，阅读数据保存及客户端接入说明，同意后安装。程序内含 ai-memory 3.7.5 和 Node.js，会自动下载约 337 MB 的 Hindsight、Python 和 PostgreSQL 运行文件，缺少 WebView2 时也会联网安装。无需配置端口、模型或 API 密钥。
2. 打开「续页 Afterpage 双库版」，等待「双库运行中」。点「双库与接续」检查接入情况。重启已打开的客户端。在 Codex 的 `/hooks` 中审核续页的两条 Hook。其他客户端若要求授权，也需本人确认。
3. 用 Codex、Antigravity 或 Gemini CLI 在一个本地项目里完成一轮对话。打开「查看接续记录」确认主库和备用库均显示「已核验」。换一个已接入的客户端，打开同一项目，输入 **继续之前的工作**。

自动接入面向已有用户配置的客户端。浏览器扩展仍需主动开启。遇到已部署的独立桥接，续页保留原配置和服务。双库版与 0.1.6 的安装位置和快捷方式分开，手动笔记沿用同一份本地数据库。

### 托盘与更新

双击鸢尾紫托盘图标或点击「打开主窗口」回到续页。已经打开的窗口会重新显示。选择「高级管理」可在独立窗口中使用 ai-memory 原生控制台。

- 已安装 0.2.0 双库版时，请先关闭窗口，从 Windows 设置卸载旧版本，再安装 0.2.1。个人数据和运行环境会保留。
- 已有独立桥接及原生托盘时，使用[独立桥接更新包](https://github.com/Kiasma1/Afterpage/releases/download/v0.2.1/Afterpage-0.2.1-Existing-Bridge-x64.zip)中的两个程序，按内附说明成对更新。此方式继续使用原有数据库、客户端配置及登录启动项。

### 保存范围

- 自动接入只处理今后的任务和最终回复摘录。按 Git 项目根目录或同一工作文件夹隔离。记忆和配置留在当前 Windows 用户的电脑上，接续时选中的历史摘录会进入接收端 AI 的上下文，受该客户端自身的数据政策约束。
- 手动笔记通过「新建记忆」保存，按 Ctrl + K 搜索。笔记独立保存在 `%LOCALAPPDATA%\Afterpage\local.sqlite3`，不会自动写入 AI 的两个数据库。
- 本地文件没有额外加密，自动脱敏无法识别所有敏感信息。处理保密内容前，请在「双库与接续」暂停采集，或在项目根目录创建 `.afterpage-off`。卸载时移除本版管理的 Hook 和登录启动项，保留个人数据与恢复材料。

## 它怎样工作

- **项目记忆**　按项目隔离内容，搜索主库或备用库，打开命中的会话并查看上下文。
- **双写与恢复**　主库由 ai-memory 管理，桥接按采集策略向独立的 Hindsight Bank 写入允许保存的内容。主库不可读时尝试备用库，故障记录和待处理队列可以单独核查。
- **跨客户端接续**　支持 Codex、Antigravity 和 Gemini CLI 的相关接入。并行任务无法可靠区分时保留确认步骤。ChatGPT 和 Gemini 网页通过浏览器扩展手动选择项目和标签页。
- **备份与服务**　核对快照，恢复到隔离副本。可在“服务与托盘”页查看原生托盘、服务及待回灌状态。

## 从源码开始

希望参与开发或自行构建时，可以先运行以下测试。从源代码单独运行桌面程序时，不会自动带上安装器的运行环境。仓库不含个人记忆、配置原件、凭据、已登录的浏览器数据或数据库备份。

建议使用 Windows x64、Node.js 24、支持 Rust 2024 edition 的 MSVC 工具链、Visual Studio C++ Build Tools 和 Windows SDK。界面运行需要 Microsoft Edge WebView2 Runtime。

在 PowerShell 中运行以下命令。首次构建需要下载锁文件列出的依赖。

```powershell
git clone https://github.com/Kiasma1/Afterpage.git
Set-Location .\Afterpage\memory-failover
node --test test.cjs smoke.cjs windows.test.cjs handoff.test.cjs deploy.test.cjs browser/browser.test.cjs dual.test.cjs client-hooks.test.cjs
Set-Location .\desktop
node --test app.test.cjs
cargo test --release --locked
cargo build --release --locked
```

默认输出为 `memory-failover\desktop\target\release\MemoryDesk.exe`。更改过 `CARGO_TARGET_DIR` 时请在指定目录下查找。程序沿用原文件名，以兼容已有快捷方式和缓存路径。

### 生成安装程序

在上述 desktop 目录，用 PowerShell 7、NSIS 3.13 及 [Microsoft WebView2 Evergreen Bootstrapper](https://developer.microsoft.com/en-us/microsoft-edge/webview2/) 生成安装包和校验文件。将示例路径替换为实际文件路径。

```powershell
.\build-windows.ps1 -MakeNSIS 'C:\NSIS\makensis.exe' -WebView2Bootstrapper 'C:\Downloads\MicrosoftEdgeWebview2Setup.exe'
```

构建脚本获取并核验官方 ai-memory 和 Node.js 二进制文件，加入双库接入脚本、运行依赖锁、许可、品牌手册和 WebView2 引导程序。发布前请解包检查文件清单、版本、个人路径和依赖项。

## 目录

| 入口 | 内容 |
| --- | --- |
| [memory-failover](memory-failover/README.md) | 采集策略、双写、队列、交接与 Windows 部署工具 |
| [desktop](memory-failover/desktop/) | Rust 桌面程序、内嵌界面、图标、快照工具和测试 |
| [browser](memory-failover/browser/) | Chrome 与 Edge 扩展和 Native Messaging 注册 |
| [会话排序补丁](memory-failover/late-session-end.patch) | 防止较晚到达的旧会话交接覆盖较新任务 |
| [托盘补丁](memory-failover/desktop/afterpage-tray.patch) | 独立桥接原生托盘的主窗口、高级管理和四组图标 |
| [品牌手册](Afterpage-Iris-Identity.pdf) | 图标、配色、字标和使用示例 |

## 部署前须知

[维护指南](memory-failover/维护.md)列出了本机目录、服务端口、补丁基线、验证命令和回滚顺序。手动部署旧版独立桥接时，部署脚本需要针对自己的工作目录和既有客户端配置进行核对。直接运行可能修改客户端 Hook、注册启动项或创建 Bank。

公开版保留自动化测试和合成数据。真实环境检查需要自行准备隔离的验收项目。请勿把真实提示词、日志、会话正文、密钥或备份附在公开 Issue 中。

## 许可

本项目原创部分采用 [MIT + No Capture License 1.1](LICENSE)（`LicenseRef-MITNC-1.1`），属于源码可用许可。两份补丁所含的上游代码保留原许可，详见[第三方声明](THIRD_PARTY_NOTICES.md)。
