# Context Ring · 上下文圆环

> [English README](README.en.md) · 面向 **Google Antigravity** 的零依赖免编译原生插件（含完整 TypeScript / React 开源源码）

仿 DeepSeek Harness 风格的极简上下文水位圆环侧边栏 + **0-Token 过线自动提醒钩子**，实时解析 Antigravity 对话真实 Token 占用与模型硬上限占比，在长对话变钝前精准提醒压缩或交棒。

## 核心特性

- **实时水位圆环**：自动跟踪当前活跃对话的真实上下文占用与模型硬上限占比（支持自动识别主流 Gemini / Claude / GPT 模型上限）。
- **多维度拆解与趋势**：查看输入 / 缓存 / 输出构成拆解、增长曲线及预计剩余可用轮次。
- **0-Token 过线提醒钩子**：通过 `PostInvocation` Hook 在本地判定水位阈值并展示给用户，**不注入模型上下文、不消耗任何额外 Token**。
- **快捷压缩衔接**：支持自定义提醒阈值（预警线 / 危险线）与浅色/深色主题，一键复制 `/compact` 或调用 `/compact-new`。

## 环境要求

- **Google Antigravity** 桌面客户端（2.0+）
- **Node.js ≥ 22.5**（推荐 Node 24 LTS）

## 快速安装（免编译）

### 方式一：一行命令自动安装（最推荐）

**Windows (PowerShell)**
```powershell
irm https://raw.githubusercontent.com/IIIZHTIII/context-ring/main/scripts/install.ps1 | iex
```

**macOS / Linux**
```bash
curl -fsSL https://raw.githubusercontent.com/IIIZHTIII/context-ring/main/scripts/install.sh | bash
```

### 方式二：下载 Release 成品压缩包

1. 前往本仓库 [Releases](https://github.com/IIIZHTIII/context-ring/releases/latest) 下载 `context-ring-plugin.zip` 并解压。
2. Windows 直接双击 **`一键安装_Windows.bat`**；macOS / Linux 运行 `bash ./install.sh`。
3. 也可手动将解压出的 `context-ring` 目录复制到 `~/.gemini/config/plugins/context-ring`。

### 方式三：Git 克隆直装（本仓库根目录已内置零依赖成品）

```bash
git clone https://github.com/IIIZHTIII/context-ring.git ~/.gemini/config/plugins/context-ring
```

安装完成后，打开或重启 Antigravity，在左侧 **Plugins / Customizations** 确认已启用，即可从**右侧边栏 `+` 号**、**左侧导航栏**或输入 `/context-ring` 随时唤起。

## 从源码构建（开发者）

```bash
git clone https://github.com/IIIZHTIII/context-ring.git
cd context-ring
npm install
npm run typecheck
npm run build      # 自动重新编译并同步 ui/app.html 与 server/index.mjs / hooks/context_hook.mjs
npm run verify     # 在临时目录运行独立 MCP 冒烟测试
npm run deploy     # 部署精简运行文件到 ~/.gemini/config/plugins/context-ring
```

## 隐私与本地数据

- 所有统计与状态均保存在本地 `~/.gemini/antigravity/plugin_data/`，**不上传任何外部服务器**。
- 钩子仅读取本机 Antigravity 会话日志的 Token 统计元数据，不修改对话历史。

## 同系列 Antigravity 极简插件

- **[Memory Atlas 记忆星图](https://github.com/IIIZHTIII/memory-atlas)**：本地 SQLite 长期记忆 + 3D 玻璃神经脑图 / 2D 知识图谱
- **[Usage Pulse 用量日历](https://github.com/IIIZHTIII/usage-pulse)**：GitHub 风格月度 Token 用量热力图与模型分布统计

## 更新日志

### v1.1.0 (2026-12-29)
- **多窗合流压缩（Multi-Session Merge）**：新增 `app_prepare_multi_compact` 工具、`shared/multi_compact.ts`、`shared/project_catalog.ts` 与 CLI 预筛脚本，支持在侧边栏勾选多个对话按时间轴合并预筛，并联动 Memory Atlas 对账去重。
- **子会话与侧边追问双隔离**：自动过滤 `run_workflow` 子会话，并将划词引用侧边追问隔离至独立池，按项目分组展示更清晰。
- **界面与技能说明升级**：优化 `App.tsx` / `styles.css` 多窗合流交互，同步更新 `SKILL.md` 区分单窗交棒与多窗合流。

## License

[MIT](LICENSE) © 2026 IIIZHTIII
