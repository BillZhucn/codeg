# AGENTS.md

This file provides guidance to coding agents when working with code in this repository.

## 项目概述

Codeg（Code Generation）是一个多智能体编码工作台，它将多个智能体（Claude Code、Codex CLI、OpenCode、Gemini CLI、OpenClaw、Cline 等）统一到一个工作区中，支持会话聚合和多智能体协作，支持桌面安装，服务器/Docker 部署。

## 个人维护版约定（BillZhucn/codeg）

### 1. 仓库与分支拓扑

- **单工作区约定**：所有构建、调试均在当前克隆目录执行，多任务并发时在同级目录创建临时 git worktree，不要在用户主目录下另建散落副本。
- **远端仓库**：
  - `origin`：`https://github.com/BillZhucn/codeg.git`（个人集成主线为 **`fork/personal`**，本地已将 `origin/HEAD` 指向 `fork/personal`）。
  - `upstream`：`https://github.com/spacering-net/codeg.git`（上游参考分支为 `upstream/main`）。
- **主线保护约定**：个人改造统一合入 `fork/personal`，**绝不**直接向个人分支 `main` 提交/推送个人定制内容（`main` 仅作上游镜像参考）。

### 2. 分支、Worktree 与 PR 集成管线

- **功能/修复与上游同步走 PR**：所有新功能、Bug 修复与上游同步均应从 `origin/fork/personal` 拉取短生命周期主题分支（命名：`fork/feat-<topic>`、`fork/fix-<topic>`、`fork/sync-upstream-vX.Y.0`），通过 **Pull Request → `fork/personal`** 合入并等待 `.github/workflows/fork-test.yml` 全部通过后再 Merge/Squash（其中 `Frontend checks (Linux)` 覆盖前端检查，门禁 `Rust checks (Linux)` 汇总上游同等覆盖度的 **Linux + Windows** 6 单元 Rust 矩阵 `desktop` / `server` / `crates`，仅跳过 macOS）；禁止未经 PR 直接向 `fork/personal` 推送功能代码。
  - **PR 模板与协作信息**：创建 PR 时统一使用 `.github/pull_request_template.md`，填写面向用户的中文摘要、技术改动明细、验证测试清单以及 AI 协作信息（**Agent 工具**与**使用模型**；已在 PR 评论区体现的 Codex 审查状态无需在正文中重复罗列）。
  - **先审后测闭环（Draft Review → Ready CI，CI 失败回退重审）**：所有 PR 默认先通过 `node scripts/fork-pr-workflow.mjs create ...` 以 **Draft PR** 创建（`.github/workflows/fork-test.yml` 在 Draft 阶段仅运行秒级 `Fork metadata & guardrails (Draft)` 校验，跳过耗时前端构建与 6 单元 Rust 编译），创建后立即调用 `node scripts/fork-pr-workflow.mjs review <pr>` 触发 `@codex review`；若 Codex 提出审查意见，直接在 Draft 阶段完成本地修复与轻量检查、单次提交推送并再次 `review <pr>`，直至最新 `HEAD` 上 `codexClean === true` 且通过 `resolve <pr> --all` 清空全部未解决线程后，再调用 `ready <pr>` 转为 **Ready for review** 仅触发一次完整 CI。若 Ready 后 CI 失败，先执行 `draft <pr>` 退回 Draft（除非确认为纯 runner 偶发故障且无需改代码，可调用 `rerun-failed <pr>`），本地修复并推送后重新走完 `review <pr>` 与线程归零，再转 Ready 运行一次完整 CI；避免在审查收敛前反复取消或浪费 CI 计算资源。
  - **单命令封装与防篡改授权规则**：日常 PR 全生命周期操作（`status` / `branch` / `worktree-add` / `commit` / `push` / `create` / `poll` / `review` / `resolve` / `ready` / `draft` / `rerun-failed` / `merge` / `sync`）**必须**拆分为单条无串联命令（禁止 `;`、`|`、`&`、`$(...)`、`$LASTEXITCODE` 或散落临时脚本）；同时 `push` 会在校验本地维护者 `noreply` 提交身份时自动豁免经 `upstream`（`spacering-net/codeg`）核验的上游祖先提交以兼容 `fork/sync-upstream-*` 同步分支。**禁止**在工作区 Allow 列表中放行工作区内可写的 `command(node scripts/fork-pr-workflow.mjs)`；如需免确认执行，应由维护者在 PR 合入后手动将 `scripts/fork-pr-workflow.mjs` 与 `scripts/with-fork-gh.mjs` 复制到工作区之外的受信任目录（可选设只读），并在工作区 Allow 规则中**仅**放行 `command(node <trusted-tools-dir>/fork-pr-workflow.mjs)`（脚本会自动识别 `cwd`、核验 `origin` 指向 `BillZhucn/codeg` 并禁用工作区本地 git hooks 与 `fsmonitor`）。
- **多智能体并发与 Worktree**：主工作目录忙碌或需要多智能体并行开发时，在同级目录使用：
  ```bash
  git worktree add ../codeg-wt/<topic> -b fork/<type>-<topic> origin/fork/personal
  ```
  合入后及时执行 `git worktree remove ../codeg-wt/<topic>` 并清理对应的临时目录与关闭文件夹记录。
- **日常开发与发版解耦**：普通功能/修复 PR **不要顺手递增版本号**，避免并发 PR 在 `package.json`、`src-tauri/Cargo.toml`、`src-tauri/Cargo.lock` 与 `FORK_CHANGELOG.md` 上互相冲突。仅在准备发布新版本时统一执行发版变更（运行 `node scripts/bump-fork-version.mjs <0.55.x>` 同步三处版本文件与 `Cargo.lock` 中 15 个 workspace crate，并在 `FORK_CHANGELOG.md` 中补充该版本说明；由脚本自动调用 `node scripts/verify-fork-metadata.mjs` 校验 10 种语言包与元数据一致性），合入 `fork/personal` 后再推送 `v0.55.x` 标签触发 `.github/workflows/fork-release.yml` 构建 Windows x64 NSIS 安装包并归档至仓库根目录下未追踪的 `dist/` 目录（`dist/` 与二进制安装包不纳入 Git）。
- **中文通俗版发版说明**：新增的 `FORK_CHANGELOG.md` 条目应以普通用户看得懂的中文分节撰写（如 `### ✨ 新增功能`、`### 🐛 问题修复`、`### ⚡ 体验与性能优化`），结合对应 PR 摘要说明对实际使用体验的影响并附带 `(#PR)` 编号，避免在发版说明中堆砌内部函数名或源码路径（技术细节保留在 PR 与 commit 中）。
- **GitHub PR Codex 自动代码审查（强制检查与闭环）**：`BillZhucn/codeg` 已接入 **`chatgpt-codex-connector[bot]`**，Draft PR 创建或后续修复提交推送后均应通过 `node scripts/fork-pr-workflow.mjs review <pr>` 触发 `@codex review`；**同一 `HEAD` commit 最多触发一次**（脚本默认会拦截已有请求、正在 `running` 或已 `completed` 的同一提交，避免堆积重复审查）。合入 `fork/personal` 前，必须通过 `node scripts/fork-pr-workflow.mjs poll <pr>` 核查 `gate.readyToMerge === true`（要求最新 `HEAD` commit 上 `codex-review-state:v1` 达到 `"status":"completed"` 且 `has_unresolved_findings: false`、`Frontend checks (Linux)` 与 `Rust checks (Linux)` 严格为 `success` 而非 `skipped`、且全部 Review Thread 已通过 `resolve <pr> --all` 归零，已由 GitHub Ruleset `Protect fork/personal` 的 `required_review_thread_resolution` 强制门禁）后再执行 `merge <pr>`。
- **PR 全自动追踪与闭环合入（默认交付终点）**：除非用户明确要求仅创建 Draft 或在合入前停下来确认，智能体在创建 PR 后，**必须留在当前任务内持续主动追踪直至合入并完成收尾，不得在建完 PR 后停手询问用户是否继续跟进**。具体闭环动作包括：
  - **定时唤醒红线（Tool-Result-Gated `schedule`）**：**严禁**在未调用 `schedule` 工具并拿到返回的 `task-XXX` ID 前输出“已设 X 分钟定时器 / X 分钟后再看 / 稍后继续核查”等等待话术；每次等待追踪前必须**先**调用 `schedule` 工具，并在回执中明确引用本次返回的 `task-XXX` ID，随后立即结束当前回合等待系统唤醒。
  - **持续跟踪 Codex 审查与 CI**：通过 `node scripts/fork-pr-workflow.mjs poll <pr>` 轮询状态（其底层自动通过 `node scripts/with-fork-gh.mjs` 以进程级 `GH_TOKEN` 执行，严禁修改全局 `gh` 活跃账号）；Draft 阶段先完成 Codex 审查与修复再 `ready <pr>` 跑 CI；若 Ready 后 CI 失败需改代码，先 `draft <pr>` 再修复、重审、`ready <pr>`。若 Codex 审查看似排队或卡顿（无 👀 响应或 `codex-review-state:v1` 未更新），**严禁**重复评论 `@codex review` 或反复切换 Draft/Ready 堆叠 `ready_for_review` 请求（积压恢复后会连发多轮冗余审查）；应通过 `schedule` 退避轮询（例如间隔 3–5 分钟，最多 2–3 轮），仍无响应则暂停并向用户汇报，仅在用户显式指示时才允许使用 `review <pr> --force`。
  - **自动合入与清理**：当 `gate.readyToMerge === true` 时，执行 `node scripts/fork-pr-workflow.mjs merge <pr>` 完成 Squash Merge 并删除远端分支；随后执行 `node scripts/fork-pr-workflow.mjs sync [--remove-worktree <topic>] --delete-branch <branch> --pr <pr>` 在干净主仓库同步 `fork/personal` 并清理临时 worktree/本地分支，确认全程未改动本机全局 `gh` 活跃账号。
  - **暂停交由用户拍板的边界**：仅当遇到需要用户决定的产品/交互/架构歧义、合并冲突涉及他人未预期改动、超出原任务范围的高风险变更，或 CI/权限/外部审查连续异常无法自动恢复时，暂停并向用户汇报；**打发版标签（`v0.55.x`）、触发发版流程以及升级或重启宿主 `codeg.exe` 始终需要用户显式指令，不在自动合入范围内**。

### 3. Git 身份与多账号隔离（强制检查）

- **提交作者/提交者核验**：执行提交、改写历史或打标签前，**必须**检查当前仓库/worktree 生效身份：
  ```bash
  git var GIT_AUTHOR_IDENT
  git var GIT_COMMITTER_IDENT
  ```
  确认作者与提交者归属当前仓库维护者（使用 GitHub 官方 noreply 隐私邮箱，禁止提交私人邮箱；若派遣子智能体写入代码，必须将该项核验显式写入子智能体任务说明）。
- **多 `gh` 账号并发隔离（严禁 `gh auth switch`）**：多个智能体会话可能并发操作本仓库。**严禁**调用 `gh auth switch` 修改全局活跃账号（避免与并行会话或其他仓库产生竞态串号）；所有面向 `BillZhucn/codeg` 的日常 PR 操作应优先使用 `node scripts/fork-pr-workflow.mjs <subcommand> ...`，其它定制 `gh`/`git` 写操作必须统一通过 `node scripts/with-fork-gh.mjs <gh|git> ...` 以单次子进程环境变量 `GH_TOKEN` 注入仓库归属账号凭据执行（执行 `git` 时自动通过 `-c credential.helper= -c "credential.helper=!gh auth git-credential"` 覆盖凭据链，全程不改动本机全局 `gh` 配置、不向终端打印任何 token）。

### 4. Windows 终端与宿主进程安全

- **强制 PowerShell 7 与 UTF-8 无 BOM**：本机所有脚本与终端命令均应使用 PowerShell 7（`pwsh -NoLogo -NoProfile`），不要调用 Windows PowerShell 5.1（`powershell.exe`）或 `cmd.exe`；读写文件或管道传输非 ASCII 文本时保持 UTF-8 无 BOM（`-Encoding utf8NoBOM`、`[Console]::OutputEncoding = [System.Text.Encoding]::UTF8`、`PYTHONIOENCODING=utf-8`）。
- **宿主进程与当前会话保护**：**严禁智能体强杀正在运行的 `codeg.exe` 进程、严禁在回合进行中断开或移动当前正在执行本任务的宿主会话，也严禁智能体代为触发客户端升级或重启**；用户本人可在确认重要会话空闲后，通过客户端内带活跃会话确认保护的「重启以更新」或手动运行本地构建或下载的安装包完成升级。

### 5. 后台磁盘 I/O 与 SQLite 访问红线

- **`auto_sync` 单遍全量同步与收敛零写入**：`src-tauri/src/auto_sync.rs` 必须调用 `import_service::collect_all_local_summaries_once` 与 `auto_sync_summaries_for_folders`，严禁按已打开 folder 循环调用 `import_local_conversations_core` 或 `list_conversations`；已收敛行不得触发 SQLite 写入或 `token_usage_sync` 失效。
- **历史 SQLite 解析器锁定与指纹缓存**：`src-tauri/crates/codeg-history/src/parsers/` 下所有基于 `rusqlite` 的会话解析器必须使用 `summary_cache::get_or_parse_sqlite_with_companions` 缓存摘要（`SqliteHeaderFingerprint`），并通过 `sqlite_ro::with_read_tx`（持 `BEGIN DEFERRED` 读事务 + 显式错误传播）读取；**严禁**对活跃或可能存在未恢复 `-journal` 的数据库使用 `immutable=1`；`sqlite_ro::open_snapshot` 必须保持无活动事务以兼容 `PRAGMA data_version` 轮询；表探测必须使用 `SELECT 1 FROM <table> LIMIT 1`，禁止 `SELECT count(*)` 全表扫描。
- **周期性文件写入幂等**：定时任务或启动链路触发的本地脚本/配置写入（如 `git_credential::create_credential_helper_script`）必须在内容未变化时跳过 `fs::write` 与权限修改。
- **自动化回归门禁**：涉及解析器、`auto_sync`、`import_service`、CI 工作流或上游同步的改动，合入前必须在本地与 CI 中通过 `node scripts/verify-disk-io-guardrails.mjs` 与 `node --test scripts/verify-disk-io-guardrails.test.mjs`。

### 6. 本地验证与远程 CI 分工红线（严禁本地当 CI）

- **禁止把本机当 CI（保护本机 SSD）**：**严禁**在本机通过 WSL2 / Docker 容器或宿主机执行全量多模式 Rust 编译、全矩阵 `cargo test` / `cargo clippy`、`pnpm build` 静态导出全量构建，以防高频重编译与虚拟磁盘写放大损耗本机 SSD。
- **本地仅允许低 I/O 轻量检查**：
  - **元数据与磁盘 I/O 守卫（必跑，秒级）**：`node scripts/verify-fork-metadata.mjs`、`node scripts/verify-disk-io-guardrails.mjs`、`node --test scripts/verify-disk-io-guardrails.test.mjs`、`node --test scripts/generate-fork-updater-manifest.test.mjs`、`node --test scripts/with-fork-gh.test.mjs`、`node --test scripts/fork-pr-workflow.test.mjs`。
  - **前端轻量检查（按改动范围执行）**：`pnpm lint .`、`pnpm browser:agent:check`、`pnpm browser:agent:types`，以及针对改动文件的定向 `vitest` 单测（如 `pnpm exec vitest run <test-file>`）；无需在本地反复执行完整 `pnpm build`。
  - **Rust 纯静态脚本检查（零编译）**：`bash src-tauri/scripts/check-crate-boundaries.sh`、`python3 src-tauri/scripts/check_tracing_targets.py`、Web handler 路由检查、`bash scripts/test-superpowers-skill-layouts.sh`。
- **重型编译与全矩阵测试统一交由远程 CI**：完整前端静态导出构建（`pnpm build`）、全量前端单测，以及下文「代码检查与测试」中列出的 Linux + Windows 6 单元 Rust `desktop` / `server` / `crates` 编译、测试与 `clippy`，统一交由 GitHub Actions（`.github/workflows/fork-test.yml`）在 PR 转为 Ready 后执行，**不得**在本地整套复跑。
- **沙盒与 GUI 约束**：无论何时**智能体均禁止私自启动 Windows 沙盒或弹出 GUI 窗口**。

### 7. Fork 定制模块速查

- **底栏多智能体额度胶囊**（`5h`/`7d` 窗口区分、Codex 订阅回退）：`src-tauri/crates/codeg-acp/src/usage_limits/`（`service.rs`、`sources/*.rs`）、`src/components/usage-limits/status-bar-summary.tsx`、`src/components/layout/status-bar.tsx`
- **外部会话自动同步与 Codex 被动事件防虚高/自愈**：`src-tauri/src/auto_sync.rs`、`src-tauri/crates/codeg-core/src/db/service/import_service.rs`、`src-tauri/crates/codeg-core/src/db/service/conversation_service.rs`、`src-tauri/crates/codeg-core/src/git_credential.rs`、`src-tauri/crates/codeg-history/src/parsers/codex.rs`、`antigravity.rs`、`cursor.rs`、`sqlite_ro.rs`、`summary_cache.rs`
- **会话详情「子智能体」统一分区与 Antigravity `run_workflow` 适配**：`src/lib/session-subagents.ts`、`src/components/layout/session-details-insights.tsx`、`src-tauri/crates/codeg-history/src/parsers/antigravity.rs`
- **文件工作区按会话分组快关 & 左侧文件夹最近 5 条折叠预览**：`src/components/files/file-workspace-tab-bar.tsx`、`src/components/files/file-workspace-panel.tsx`、`src/components/conversations/sidebar-conversation-list.tsx`、`src/components/conversations/sidebar-conversation-grouping.ts`
- **双源 GitHub 更新提醒、发版校验、PR 工作流封装与磁盘 I/O 守卫脚本**：`src-tauri/src/update/`、`scripts/verify-fork-metadata.mjs`、`scripts/verify-disk-io-guardrails.mjs`、`scripts/extract-fork-release-notes.mjs`、`scripts/with-fork-gh.mjs`、`scripts/fork-pr-workflow.mjs`、`scripts/fork-pr-workflow.test.mjs`、`FORK_CHANGELOG.md`

## 技术栈

- **桌面运行时**: Tauri 2（Rust 后端 + webview 前端）
- **服务器运行时**: 独立 Rust 二进制（Axum HTTP + WebSocket）
- **前端**: Next.js 16（静态导出模式）+ React 19 + TypeScript（strict）
- **样式**: Tailwind CSS v4 + shadcn/ui（radix-maia 风格）
- **国际化**: next-intl
- **数据库**: SeaORM + SQLite
- **包管理器**: pnpm

## 代码检查与测试（任务完成后进行必要的检查）

### 前端

```bash
pnpm lint .                    # lint
pnpm test                      # vitest 全跑（CI 用同一条命令）
pnpm test:watch                # 开发时增量重跑
pnpm test:coverage             # 覆盖率报告（输出到 coverage/index.html）
pnpm build                     # 静态导出构建
```

### 后端 Rust（在 `src-tauri/` 目录下执行）

`src-tauri/` 是 Cargo workspace，`default-members = ["."]`：不带 `-p`/`--workspace` 的命令只作用于根包 `codeg`。根包与中间层五个包（`codeg-core`、`codeg-acp`、`codeg-work`、`codeg-harness`、`codeg-personal-agent`）在 CI 里一起测，下面用 `$APP` 代表这组 `-p`：

```bash
APP="-p codeg -p codeg-core -p codeg-acp -p codeg-work -p codeg-harness -p codeg-personal-agent"

# 桌面模式（默认 feature）
cargo check
cargo test $APP --features codeg/test-utils
cargo clippy $APP --all-targets --features codeg/test-utils -- -D warnings

# 服务器模式
cargo check --no-default-features --features server-bin --bin codeg-server
cargo test $APP --no-default-features --features codeg/server-bin --lib --bins
cargo clippy $APP --no-default-features --features codeg/server-bin --lib --bins -- -D warnings

# 单个中间层包（改了哪个包就只测它和它上面的包，下面的包不重编）
cargo test -p codeg-acp --features codeg-acp/test-utils

# 其余拆出的库与程序包（crates/codeg-{base,protocol,db-schema,history,macros,extension}、apps/*，CI 的 crates 格）
cargo test --workspace --exclude codeg --exclude codeg-core --exclude codeg-acp --exclude codeg-work --exclude codeg-harness --exclude codeg-personal-agent --features codeg-history/test-utils,codeg-extension/test-utils
cargo clippy --workspace --exclude codeg --exclude codeg-core --exclude codeg-acp --exclude codeg-work --exclude codeg-harness --exclude codeg-personal-agent --all-targets --features codeg-history/test-utils,codeg-extension/test-utils -- -D warnings
cargo check -p codeg-mcp                       # 单个包：codeg-mcp / codeg-cli / codeg-computer-helper / codeg-history / codeg-extension …
cargo clippy -p codeg-mcp --all-targets -- -D warnings
bash scripts/check-crate-boundaries.sh         # 依赖方向（见下文）与服务器构建不含 tauri
python3 scripts/check_tracing_targets.py       # crates/、apps/ 里的 tracing 宏必须写明原 target（codeg_lib::…）

# 解析器快照评审（输出变化时）
cargo insta review
INSTA_UPDATE=auto cargo test -p codeg-history --features test-utils    # 解析器快照（crates/codeg-history/tests）
INSTA_UPDATE=auto cargo test --features test-utils                     # 根包里的快照
```

## 架构

### 双模式运行与 workspace

`src-tauri/` 是 Cargo workspace，依赖自下而上：

- **底层库**（`crates/`）：`codeg-base`（paths、process、logging）、`codeg-protocol`（跨进程消息类型）、`codeg-db-schema`（entities、migration）、`codeg-history`（parsers、消息与会话模型）、`codeg-macros`、`codeg-extension`（扩展的契约：清单与校验、宿主 API 方法表、进程协议、钩子与运行时的 trait、撤销闸门；`test-utils` 下的替身 `codeg_extension::testing`）。不依赖其它层和 tauri/wry/axum；sea-orm 仅限 `codeg-db-schema`、`codeg-history`。
- **中间层**（`crates/`）：`codeg-core` → `codeg-acp` → `codeg-work` / `codeg-harness`（互不依赖）→ `codeg-personal-agent`。
- **根包 `codeg`**（lib 名 `codeg_lib`）：桌面二进制 `codeg`（默认 feature）；服务器二进制 `codeg-server`（`--no-default-features --features server-bin`，不含 tauri）。
- **`apps/`**：`codeg-mcp`（注入 agent 的 MCP 服务，提供子智能体委托）、`codeg-cli`、`codeg-computer-helper`。不依赖根包，由 `pnpm tauri:prepare-sidecars` 构建为 sidecar。

约定：

- 模块路径与所在包无关：`crates/codeg-acp/src/acp/manager.rs` 是 `crate::acp::manager`，根包以 `codeg_lib::acp::manager` 重导出。同一模块跨多个包时，上层同名模块重导出下层部分。
- 下层用到上层功能时走钩子：下层定义，上层启动时注入（`acp::pa_bridge`、`work_task::pa_hooks`、`db::init_database_with`），未注入即视为没有上层。
- 中间层包的 feature 为 `tauri-runtime`、`test-utils`，由根包转发；跨包共用的测试辅助放在 `#[cfg(any(test, feature = "test-utils"))]` 下。
- `crates/`、`apps/` 中的 tracing 宏和 `#[instrument]` 必须写 `target: "codeg_lib::<模块路径>"`。
- 被根包直接 await 的中间层 async 函数加 `#[codeg_macros::boxed_async]`（紧贴 `fn`，泛型函数不适用）。
- 版本号在 `src-tauri/Cargo.toml` 的 `[workspace.package].version`、`tauri.conf.json`、`package.json` 三处保持一致；改后在 `src-tauri/` 下跑 `cargo update --workspace --offline` 同步 `Cargo.lock`。

### 共享核心

- **`app_state.rs`** — `AppState` 共享状态结构，两种模式通过 `EventEmitter` 枚举区分事件发射方式
- **`web/event_bridge.rs`** — `EventEmitter::Tauri(AppHandle)` 或 `EventEmitter::WebOnly(Arc<WebEventBroadcaster>)`
- **`web/router.rs`** — Axum 路由，接受 `Arc<AppState>`
- **`web/handlers/`** — HTTP API 端点，全部使用 `Extension<Arc<AppState>>`

### Rust 后端（`src-tauri/src/`，以及 `crates/`、`apps/`；下面按模块路径列，实际文件可能在中间层某个包里）

后端负责读取和解析本地文件系统上的代理会话文件：

- **`app_state.rs`** — 共享状态（db、连接管理器、终端管理器、事件广播器）
- **`models/`** — 共享数据结构（消息与会话模型在 `crates/codeg-history`）
- **`parsers/`** — 每个智能体一个解析器（在 `crates/codeg-history/src/parsers/`，根包重导出）
- **`commands/`** — 业务逻辑，`_core` 函数供两种模式共用，`#[tauri::command]` 函数仅桌面模式
- **`web/`** — Axum HTTP API + WebSocket + 静态文件服务 + 认证中间件
- **`acp/`** — Agent Client Protocol 连接管理
- **`db/`** — SeaORM + SQLite（entities 与 migration 在 `crates/codeg-db-schema`）

### 前端（`src/`）

#### 核心库（`lib/`）

- **`transport/`** — Transport 抽象层（自动检测 Tauri/Web 环境切换 `invoke()`/`fetch()`）
- **`adapters/`** — AI 响应到组件渲染的适配器
- **`types.ts`** — Rust 模型的 TypeScript 镜像
- **`api.ts`** — 主 API 客户端
- **`tauri.ts`** — Tauri API 封装

#### 国际化（`i18n/`）

- 支持 10 种语言：英语、简体中文、繁体中文、日语、韩语、西班牙语、德语、法语、葡萄牙语、阿拉伯语
- 使用 next-intl 框架，消息文件存放在 `i18n/messages/`

### 数据流

桌面模式：前端 `invoke()` → Tauri 命令 → 业务逻辑 → 返回数据
服务器模式：前端 `fetch()` → Axum HTTP API → 同一业务逻辑 → 返回 JSON
实时通信：后端事件 → EventEmitter（Tauri 事件 / WebSocket 广播）→ 前端

### 条件编译约定

- `#[cfg(feature = "tauri-runtime")]` — 仅桌面模式编译（Tauri 窗口、通知、`tauri::State` 参数等）
- `#[cfg_attr(feature = "tauri-runtime", tauri::command)]` — 函数始终可用，仅在桌面模式标记为 Tauri 命令；新命令注册到 `src-tauri/src/invoke_handler.rs` 里列着同模块其它命令的那一组（每组一个 `generate_handler!`，按命令名分派；拆组是为了 release 构建不必优化一个几百个分支的大函数）
- `_core` 后缀函数 — 接受普通引用参数（`&AppDatabase`、`&EventEmitter`），供 Web handlers 和 Tauri 命令共用

## 关键约束

- **仅支持静态导出**：`next.config.ts` 设置 `output: "export"`，不支持动态路由（`[param]`），必须使用查询参数替代
- **路径别名**：`@/*` 映射到 `./src/*`，导入写法为 `@/lib/utils`、`@/components/ui/button`
- **服务器部署**：通过环境变量配置（`CODEG_PORT`、`CODEG_HOST`、`CODEG_TOKEN`、`CODEG_DATA_DIR`、`CODEG_STATIC_DIR`）
- **Docker 支持**：多阶段构建（Node.js + Rust），支持 `docker-compose` 一键部署

## 代码风格

- Prettier：无分号、尾逗号（es5）、2 空格缩进、80 字符宽度
- ESLint：next/core-web-vitals + typescript + prettier
- TypeScript：strict 模式，启用 `noUnusedLocals` 和 `noUnusedParameters`
- Rust：2021 edition，使用 `thiserror` 定义错误类型

<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->
