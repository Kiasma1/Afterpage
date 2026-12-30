<p align="center">
  <img src="./memory-failover/desktop/afterpage-app.svg" alt="续页" width="92">
</p>

<h1 align="center">续页 · Afterpage</h1>

<p align="center">每一次对话，都有前文。</p>
<p align="center">Windows x64 · Rust · WebView2 · 0.1.6</p>
<p align="center"><a href="Afterpage-Iris-Identity.pdf">品牌手册 PDF</a> · <a href="memory-failover/维护.md">部署与维护</a> · <a href="memory-failover/browser/README.md">浏览器扩展</a> · <a href="LICENSE">MITNC-1.1</a></p>

续页是一款面向 Windows 的本地 AI 记忆管理工具。它把 ai-memory 和 Hindsight 放在同一个界面里，让你按项目查找对话、查看会话时间线，并在不同客户端之间接续工作。

![续页的鸢尾紫桌面图标和四种托盘状态](Afterpage-Iris.png)

## 下载 Windows 安装包

**[下载续页 0.1.6 · Windows x64 安装包](https://github.com/Kiasma1/Afterpage/releases/download/v0.1.6/Afterpage-0.1.6-Windows-x64-Setup.exe)**　[发布说明及 SHA-256](https://github.com/Kiasma1/Afterpage/releases/tag/v0.1.6)

适用于 Windows 10 / 11 x64。运行安装程序，完成后从桌面或开始菜单打开「续页 Afterpage」。安装器按当前用户安装，若设备缺少 WebView2，首次安装需要联网。此版本的安装包未签名。

**想立即记录内容**　点击「新建记忆」，直接保存到收件箱，或在所属项目中输入新名称。按 Ctrl + K 搜索当前项目。单机使用无需额外安装模型、Node.js 或 Python。记录存放在 `%LOCALAPPDATA%\Afterpage\local.sqlite3`，未单独加密，卸载时保留。

**已有双库**　检测到兼容的本机桥接时会尝试读取已登记项目。自动双写、原生托盘和跨客户端接续需要独立的 ai-memory、Hindsight 及桥接配置。安装包不会修改客户端 Hook、安装数据库或把本地记忆自动同步到双库。

## 它怎样工作

- **项目记忆**　按项目隔离内容，搜索主库或备用库，打开命中的会话并查看上下文。
- **双写与恢复**　主库由 ai-memory 管理，桥接按采集策略向独立的 Hindsight Bank 写入允许保存的内容。主库不可读时尝试备用库，故障记录和待处理队列可以单独核查。
- **跨客户端接续**　支持 Codex、Antigravity 和 Gemini CLI 的相关接入。并行任务无法可靠区分时保留确认步骤。ChatGPT 和 Gemini 网页通过浏览器扩展手动选择项目和标签页。
- **备份与服务**　核对快照，恢复到隔离副本。可在“服务与托盘”页查看原生托盘、服务及待回灌状态。

## 从源码开始

希望参与开发或自行构建时，可以先运行以下测试。访问双库还需要配置两套本机服务、桥接目录和项目映射。仓库不含个人记忆、配置原件、凭据、已登录的浏览器数据或数据库备份。

建议使用 Windows x64、Node.js 24、支持 Rust 2024 edition 的 MSVC 工具链、Visual Studio C++ Build Tools 和 Windows SDK。界面运行需要 Microsoft Edge WebView2 Runtime。

在 PowerShell 中运行以下命令。首次构建需要下载锁文件列出的依赖。

```powershell
git clone https://github.com/Kiasma1/Afterpage.git
Set-Location .\Afterpage\memory-failover
node --test test.cjs smoke.cjs windows.test.cjs handoff.test.cjs deploy.test.cjs browser/browser.test.cjs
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

安装程序仅打包应用程序、许可证、第三方声明和品牌手册，另外内置 WebView2 官方在线引导程序。发布前请解包检查文件清单、版本、个人路径和依赖项。

## 目录

| 入口 | 内容 |
| --- | --- |
| [memory-failover](memory-failover/README.md) | 采集策略、双写、队列、交接与 Windows 部署工具 |
| [desktop](memory-failover/desktop/) | Rust 桌面程序、内嵌界面、图标、快照工具和测试 |
| [browser](memory-failover/browser/) | Chrome 与 Edge 扩展和 Native Messaging 注册 |
| [会话排序补丁](memory-failover/late-session-end.patch) | 防止较晚到达的旧会话交接覆盖较新任务 |
| [托盘补丁](memory-failover/desktop/afterpage-tray.patch) | 为原生 Windows 托盘接入续页的四组图标 |
| [品牌手册](Afterpage-Iris-Identity.pdf) | 图标、配色、字标和使用示例 |

## 部署前须知

[维护指南](memory-failover/维护.md)列出了本机目录、服务端口、补丁基线、验证命令和回滚顺序。部署脚本需要针对自己的工作目录和既有客户端配置进行核对。直接运行可能修改客户端 Hook、注册启动项或创建 Bank。

公开版保留自动化测试和合成数据。真实环境检查需要自行准备隔离的验收项目。请勿把真实提示词、日志、会话正文、密钥或备份附在公开 Issue 中。

## 许可

本项目原创部分采用 [MIT + No Capture License 1.1](LICENSE)（`LicenseRef-MITNC-1.1`），属于源码可用许可。两份补丁所含的上游代码保留原许可，详见[第三方声明](THIRD_PARTY_NOTICES.md)。
