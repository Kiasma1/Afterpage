# ai-memory 与 Hindsight 本机桥接

Windows 双库安装版自动运行 [engine.cjs](engine.cjs)，通过 [client-hooks.cjs](client-hooks.cjs) 维护客户端接入，用 [dual.cjs](dual.cjs) 管理按项目隔离的接续和补写。普通用户按[安装说明](../README.md)操作即可。

## 独立桥接维护

先阅读[部署与维护](维护.md)和[浏览器接入](browser/README.md)。本目录提供桥接程序、管理工具和测试，不包含任何用户的本机运行配置。

正常使用从 PowerShell 运行 `memory-failover status`。用 `memory-failover doctor` 查看客户端授权、运行文件和服务状态。首次使用 Codex CLI 需在 `/hooks` 审核两条新增命令。不要重复执行安装向导或另装一套自动采集插件。

## 可编辑源文件

| 文件 | 用途 |
|---|---|
| [memory.cjs](memory.cjs) | 会话配对、路由、脱敏、持久队列、Native Messaging |
| [windows.cjs](windows.cjs) | 采集策略、子会话隔离和 Antigravity 日志解析 |
| [handoff.cjs](handoff.cjs) | 校验本机问答与会话状态，按任务时间选择只读接续内容 |
| [daemon.py](daemon.py) | 本机 Hindsight 与 Ollama 启停、凭据隔离、PostgreSQL 一致性备份 |
| [deploy.cjs](deploy.cjs) | 对照原备份部署及恢复配置，校验中途失败后的文件状态 |
| [manage.py](manage.py) | 当前用户的启动项、队列检查、诊断和回滚 |
| [browser/extension](browser/extension) | 仅对选定标签页生效的 Chrome 和 Edge 扩展 |
| [browser/register.ps1](browser/register.ps1) | 仅对固定扩展 ID 开放的本机程序注册 |

本机使用 Node.js 24.22.3 与 Python 3.12.10。AGY 会话所有权检查依赖 Node 内置的 `node:sqlite`。桥接本身没有 npm 运行依赖。Hindsight 在单独的 Python 虚拟环境里运行。

## 复验入口

```powershell
memory-failover test
node .\memory-failover\live-failover.cjs
node .\memory-failover\live-hooks.cjs
```

后两条在项目根目录运行，依赖此机的测试配置。第一条使用隔离夹具及本机策略检查。第二条对已建立的测试 Bank 和本机回环故障响应进行读取测试。第三条会新增明确标记的合成会话、交接和备用文档，不会启动在线模型。真实客户端的审核和已登录网页需单独验证。

源码目录和部署副本分离。原工具的通用单项 `install/remove` 仍供独立测试使用，检测到本机托管配置时会拒绝覆盖。修改本机版本前应重新核对原有规则和备份，按[维护文档](维护.md)操作。
