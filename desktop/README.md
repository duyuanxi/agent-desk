# Agent Desk 桌面小组件

在 Windows 上双击 `dist\AgentDesk\AgentDesk.exe`。程序默认置顶并以折叠状态打开，标题栏可拖动。指针停在折叠条或所在屏幕的右上角约 0.3 秒时展开，移开约 2.6 秒后收起。输入想法时保持展开。

置顶适用于普通窗口和无边框全屏窗口。Windows 独占全屏和系统安全界面的显示由系统控制。右键 Windows 通知区域的 Agent Desk 图标，可以切换置顶、悬停展开和登录时启动。首次运行打包版本会为当前 Windows 用户登记登录启动。

- 额度页和折叠条通过 CC Switch 中已验证的 DeepSeek 官方配置查询 API 余额，按接口返回的币种显示。展开后标题栏显示置顶状态。
- 额度页通过本机 CLI 读取 Codex、Claude Code、Antigravity、Grok、Kimi Code 和 MiniMax 的登录状态与剩余额度。面板只列出当前检查确认已登录的服务，登录但未返回额度的服务会显示查询状态。每十分钟后台刷新，也可手动刷新。CLI 路径可在托盘菜单指定。
- 展开额度页可查看本地重置时刻和倒计时，悬停可看秒数。折叠条不显示重置时间。开启自动刷新后，额度到点会单独重新查询对应服务。未返回重置时刻时不推算时间。
- 同一配置只运行一个工作台。正常退出、注销时释放托盘图标。异常退出后，下次启动会先清理同一路径和配置对应的旧图标。升级前可执行 `AgentDesk.exe --agent-desk-quit` 正常退出。
- 想法页可输入、编辑、归档及恢复记录。回车保存，Shift + 回车换行。
- 点击“整理”可只读使用本机 CC Switch 中的 DeepSeek Codex 供应商配置。选中的想法会发送到配置对应的 DeepSeek 官方 API。整理稿和标题可编辑，确认后可加入现有项目或创建同名的新目录，并选择 Codex 桌面端或 Claude Code 终端。
- 整理稿保存在目标项目的 `.agent-desk/ideas`。已有项目的路径和项目状态保留。新目录在工作台标记为计划中。Codex 对话保存标题和上下文后打开，Claude Code 在 Windows 终端启动同名的交互式计划会话。
- 项目页读取 `agent-desk` Skill 的上报，显示进展和最多三项待办。Agent 更新每一项的实际状态，完成显示勾，未通过或取消显示叉。旧版的“受阻”项目按“进行中”显示。已配置用户级工作约定的 Codex 和 Claude Code 会在新会话中主动上报。项目和想法保存在 `%LOCALAPPDATA%\AgentDesk\v1`。
- 项目卡片默认折叠，单击标题查看待办。项目页的刷新按钮可立即检查本机对话，后台也每分钟检查一次。检查使用 Codex 的明确计划和目标，以及 Claude Code 的任务记录，并与工作台上报合并。检测到来源的待办可点击「打开对话」，在 Codex 桌面端返回对应会话，或在 Windows 终端恢复原项目目录的 Claude Code 会话。

开发时可运行 `npm ci`、`npm test` 和 `npm start`。运行 `npm run package` 可生成免安装的目录版，移动程序时请保留整个 `AgentDesk` 文件夹。

额度接入参考 [VibeBar](https://github.com/NanmiCoder/VibeBar) 公布的 CLI 阶段和输出格式。
