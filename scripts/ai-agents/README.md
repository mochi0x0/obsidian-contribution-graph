# AI 编辑统计接入

这些文件只提供 Agent 的项目级接入适配，不修改 Codex、Pi、Antigravity 的用户配置，也不写入正式库。启用前先在 CMBK 设置中打开“统计 AI 编辑”。

共享写入工具是构建产物 `ai-note-write.cjs`。它接收一条 JSON：

```json
{"path":"临床医学/测试.md","beforeSha256":"...","content":"写入后的全文"}
```

启动参数必须包含 `--vault <CMBK 绝对路径>` 和 `--source <agent-id>`。工具负责校验路径、写入前哈希、AI 统计开关、字符差异和本地待处理队列。只有通过它写入的内容才会按来源计入统计。

## 安全写入与异常恢复

从 0.31.0 开始，插件和写入脚本需要一起更新。请在所有写入完成后更新文件，重载插件并重启使用该脚本的 MCP 进程。旧进程仍会执行已加载的代码。

1. 先用 `read_note` 取全文摘要。新建必须传 `mode: "create"`，省略模式只允许替换已有笔记。优先使用 `patch_note`，整篇替换和补丁都会保护嵌入、块 ID、文档属性和大幅删减。仅在用户明确要求删除时传 `confirmDestructive: true`。
2. 写入或恢复可提供唯一 `operationId`。未提供时脚本生成编号。最近 500 条终态记录用于核验和去重。成功回执表示该次提交的结果，不能证明笔记此后没有其他改动。
3. `commitState` 为 `committed` 或 `unchanged` 时无需重写。统计延迟或审计警告不影响正文提交。`not_committed` 表示未提交，按错误原因处理并重新读取最新摘要。
4. `unknown` 或 `OPERATION_PENDING` 表示尚未确认。禁止直接重复提交、改用其他工具写盘或删除锁文件。先回读核对并等待桥接回执。若原写入进程已崩溃且没有回执，保存所有手写内容，退出 Obsidian 和原 MCP 进程，重新启动 MCP 并在离线状态下完整读取目标笔记。确认当前内容和备份后，再按最新摘要生成新操作。
5. `restore_note_backup` 需要有效的快照和当前笔记摘要，恢复前会保存当前内容。新建前的空状态不能用于恢复或删除笔记。

检测到任何 Obsidian 进程时，即使仅打开其他库，也不能自动离线写入。桥接超时、损坏、版本不兼容及鉴权失败不会触发写入重放。磁盘读取的 `editorState` 为 `unknown`，可能缺少编辑器中尚未保存的内容。外部同步程序不遵守插件锁，临近文件替换时仍有竞争风险。

## Codex

将 `codex-mcp.example.toml` 合并到项目的 `.codex/config.toml`。替换写入工具和笔记库的绝对路径。先调用 `read_note` 取得正文及版本摘要，再用摘要调用 `write_note`。

Codex 原生 `apply_patch`、Bash、PowerShell 或外部脚本不自动计数；它们没有一个可靠的、写入前且不重复执行的统一入口。需要计入统计的修改必须改用 MCP 写入工具。

## Pi

把 `pi-ai-statistics.ts` 放入项目的 `.pi/extensions/`。扩展注册 `contribution_graph_ai_read` 和 `contribution_graph_ai_edit`。写入必须使用先前读取时返回的版本摘要。

Pi 默认从项目的 `.obsidian/plugins/contribution-graph-local/ai-note-write.cjs` 启动写入工具，也可以设置下列环境变量。

```powershell
$env:CONTRIBUTION_GRAPH_VAULT_ROOT = 'C:\path\to\CMBK'
$env:CONTRIBUTION_GRAPH_AI_WRITER = 'C:\path\to\ai-note-write.cjs'
```

需要统计 AI 编辑时使用 `contribution_graph_ai_edit`，不要对同一笔记再调用原生 `edit`、`write`、Bash 或 PowerShell 写入。

## Antigravity

将配置合并到项目的 `.agents/mcp_config.json`，并替换笔记库与工具的绝对路径。分别验证终端和 T3 ACP 的工具发现。需要区分两者时，分别配置来源标识。绕过接入工具的原生写入不计入。

## 通用 MCP 模板

`mcp-config.example.json` 只保留 source 占位符，可用于其他支持 stdio MCP 的 Agent。每个 Agent 应使用稳定、可识别的 source 值，避免多个来源共用一个标识。

## 离线检查

```powershell
$env:CONTRIBUTION_GRAPH_VAULT_ROOT = 'C:\path\to\CMBK'
Get-Content request.json | node C:\path\to\ai-note-write.cjs --vault $env:CONTRIBUTION_GRAPH_VAULT_ROOT --source test-agent
```

先用测试库验证图表新增、删除、版本冲突和重复投递。历史 AI 编辑不会回填。开启「排除 Markdown 格式」时，当前版本仍可通过工具写入笔记，但跳过 AI 计数。
