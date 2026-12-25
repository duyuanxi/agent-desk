# Agent Desk

Windows x64 桌面工作台，查看项目进度、跨会话交接、服务额度和想法。支持 Codex 与 Claude Code 自动同步。

## 安装

从 [最新 Release](https://github.com/duyuanxi/agent-desk/releases/latest) 下载唯一的 Setup EXE，双击即可为当前用户安装并启动。安装无需联网、管理员权限、Node.js 或 Python。更新前请从托盘退出旧版。静默安装可传入 `/S`，完成后从开始菜单启动。

- 应用安装到 `%LOCALAPPDATA%\Programs\AgentDesk`。运行 `AgentDesk.exe`，旁边的运行库须一起保留。首次启动默认开启登录启动，可从托盘关闭。
- 安装程序写入 `~/.agents/skills/agent-desk/SKILL.md` 和 `~/.claude/skills/agent-desk/SKILL.md`，在 `~/.codex/AGENTS.md`、`~/.claude/CLAUDE.md` 中维护标记区块。新开会话后生效。安装前的同名 Skill 和受管区块保存在 `%LOCALAPPDATA%\AgentDesk\integration.json`。如需保留对受管区块的手工编辑，请另行备份。
- 卸载前退出托盘程序，在 Windows 应用列表卸载 Agent Desk。卸载恢复原有受管配置，保留项目、交接和想法数据。
- 安装包未进行代码签名。可用 PowerShell 的 `Get-FileHash` 与发布页 SHA-256 核对。

## 数据与联网

程序会在本机读取 Codex 和 Claude Code 会话以提取任务及交接信息，数据存放在 `%LOCALAPPDATA%\AgentDesk\v1`。项目上报与交接读取使用随附的 `desk.exe`。安装包不包含第三方 Agent 客户端、账号或密钥。

- 额度查询会调用已安装的 CLI 和已配置的服务。DeepSeek 使用当前用户在 CC Switch 中配置的官方服务。主动提炼历史摘要会将选中会话的片段发给 DeepSeek。
- 整理想法时可选 DeepSeek 或本机已登录的 Codex，选中的想法会交给相应服务。选择复制提示词时，内容会写入系统剪贴板，由你粘贴发送。
- WorkBuddy、CodeBuddy、Qoder、TRAE CLI 和 Command Code 的用量来自本机日志。连接 WorkBuddy 积分后，应用通过独立的持久化浏览器会话读取官方页面显示的积分。可在托盘菜单断开并清除该会话的存储数据。

详见[桌面使用说明](desktop/README.md)。

## 从源码构建

在 Windows x64 上准备 Node.js 24、Python 3.14 和 PyInstaller 6.20.0。构建时需要联网获取依赖及校验过的 NSIS 工具。安装成品可离线运行。

~~~powershell
python -m pip install pyinstaller==6.20.0
cd desktop
npm ci
npm test
npm run installer
~~~

最终安装文件在 `desktop/dist/` 下。开发环境可用 `npm start` 启动。Skill 源码和命令行入口位于 [agent-desk](agent-desk)。
