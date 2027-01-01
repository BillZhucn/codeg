# Codeg 个人维护版手册（BillZhucn/codeg）

本文档承接根目录 `AGENTS.md` 中精简拆出的完整维护细则、命令清单与定制模块索引，按需在执行 PR、发版、上游同步或修改 Fork 定制模块时查阅。

## 1. 仓库、分支拓扑与多智能体 Worktree 并发

- **单工作区约定**：所有构建、调试均在当前克隆目录执行，多任务并发时在同级目录创建临时 git worktree，不要在用户主目录下另建散落副本。
- **远端仓库**：
  - `origin`：`https://github.com/BillZhucn/codeg.git`（个人集成主线为 **`fork/personal`**，本地已将 `origin/HEAD` 指向 `fork/personal`）。
  - `upstream`：`https://github.com/spacering-net/codeg.git`（上游参考分支为 `upstream/main`）。
- **主线保护约定**：个人改造统一合入 `fork/personal`，**绝不**直接向个人分支 `main` 提交/推送个人定制内容（`main` 仅作上游镜像参考）；禁止未经 PR 直接向 `fork/personal` 推送功能代码。
- **多智能体并发与 Worktree**：主工作目录忙碌或需要多智能体并行开发时，在同级目录使用：
  ```bash
  git worktree add ../codeg-wt/<topic> -b fork/<type>-<topic> origin/fork/personal
  ```
  或通过封装命令创建：
  ```bash
  node scripts/fork-pr-workflow.mjs worktree-add <topic> fork/<type>-<topic>
  ```
  合入后及时执行 `git worktree remove ../codeg-wt/<topic>`（或通过 `sync --remove-worktree <topic>`）并清理对应的临时目录与关闭文件夹记录。若主工作区正被其他会话占用或有未提交改动，仅清理自己的临时 worktree 与本地已合入分支，切勿切换或覆盖主工作区。

## 2. PR 全生命周期与先审后测闭环

### 2.1 分支命名与 PR 模板

- 所有新功能、Bug 修复与上游同步均应从 `origin/fork/personal` 拉取短生命周期主题分支，命名：`fork/feat-<topic>`、`fork/fix-<topic>`、`fork/sync-upstream-vX.Y.0`。
- 通过 **Pull Request → `fork/personal`** 合入并等待 `.github/workflows/fork-test.yml` 全部通过后再 Merge/Squash（其中 `Frontend checks (Linux)` 覆盖前端检查，门禁 `Rust checks (Linux)` 汇总上游同等覆盖度的 **Linux + Windows** 6 单元 Rust 矩阵 `desktop` / `server` / `crates`，仅跳过 macOS）。
- 创建 PR 时统一使用 `.github/pull_request_template.md`，填写面向用户的中文摘要、技术改动明细、验证测试清单以及 AI 协作信息（**Agent 工具**与**使用模型**；已在 PR 评论区体现的 Codex 审查状态无需在正文中重复罗列）。

### 2.2 分级审查与先测后审闭环（Ready CI → Tiered Review → Merge）

- 本仓库为公开仓库，GitHub Actions CI 边际成本为零，而 Codex 云端审查受额度限制。GitHub App 侧应关闭 `PR opened` 与 `Draft marked ready` 自动审查，仅保留手动 `@codex review`，避免重复计费。
- **先 CI 后审查（CI-first）**：
  1. 默认通过 `node scripts/fork-pr-workflow.mjs create ...` 直接创建 **Ready PR**，立即运行免费 `Fork CI`（仅真正未完成的 WIP 半成品才传 `--draft`；从 Draft 转 Ready 使用 `ready <pr>`，不再前置阻塞于 Codex）。
  2. CI 全部通过（`gate.ciReadyForReview === true`）后，按分层决定是否触发 Codex 审查：
     - **免审层（`exempt`）**：以下低风险 PR 由 `classifyPrReviewPolicy` 自动识别为免云端 Codex 审查，CI 全绿且线程归零后直接 `merge <pr>`（0 credit）：
       1. `acp_bump`：纯 ACP 升级分支（`fork/feat-acp-bump-<agent>-<X.Y.Z>` 且仅修改白名单文件，已过 Linux + Windows 隔离冒烟）。
       2. `release_prep`：`chore(release):` / `fork/(feat-)release-*` 且仅修改版本文件（`package.json`、`src-tauri/tauri.conf.json`、`src-tauri/Cargo.toml`、`src-tauri/Cargo.lock`、`FORK_CHANGELOG.md`）或纯文档。
       3. `docs_only`：仅修改非 `src-tauri/genui/` 的 Markdown / `docs/` / `.docs/` / PR 模板。
       4. `tests_or_i18n_only`：仅修改上述文档或 `src/` 下的测试、`src/i18n/messages/*.json`、`src/**/*.css`（不含 `scripts/*.test.mjs`）。
       5. `small_ui_only`：除上述支持文件外，仅修改 `src/` 下非高危路径（排除 `src/stores/`、`src/contexts/`、`src/lib/transport/`、`src/lib/api.ts`、`src/lib/browser/`、`src/lib/delegation-card.ts`、`src/lib/conversation-unchecked-attendance.ts`、`src/components/conversations/conversation-detail-panel.tsx`、`src/components/files/doc-guest*`、`src/hooks/use-message-queue.ts`、`src/hooks/use-connection*`），且生产代码文件 `<= 2` 个、改动行数 `<= 100`。
     - **标准层（`standard`）**：仅在 `gate.readyToRequestReview === true`（非 Draft 且当前 `HEAD` CI 全绿）后调用 `node scripts/fork-pr-workflow.mjs review <pr>`（否则脚本自动拦截以防浪费额度，除非 `--force`）；若上一轮在当前 `HEAD` 上以 `status: "failed"`（如额度不足）结束，可直接重试而无需 `--force`。
  3. 若 Codex 提出审查意见，直接在当前 Ready PR 分支完成修复、推送并等待免费 CI 再次转绿（无需退回 Draft），再视情况复审。**2 轮止损**：当最新 `HEAD` 上 `codexClean === true`，或累计已完成 `>= 2` 轮审查且最新一轮无 `P0`/`P1` 发现、无安全审查阻塞、且通过 `resolve <pr> --all` 清空全部未解决线程时，即视为 `codexSatisfied === true`（`P0`/`P1` 发现不受轮次上限豁免，须修复、CI 绿后重审）。
  4. 若遇额度耗尽或外部服务不可用，在 CI 全绿且本地完成跨模型/人工审查后，可使用 `merge <pr> --skip-review-check` 降级合入（仍严格校验 CI 全绿、线程归零、非 Draft、无冲突）。

### 2.3 单命令封装清单与防篡改授权规则

- 日常 PR 全生命周期操作**必须**拆分为单条无串联命令（禁止 `;`、`|`、`&`、`$(...)`、`$LASTEXITCODE` 或散落临时脚本）：
  - `node scripts/fork-pr-workflow.mjs status [--dir <dir>]` — 检查仓库/worktree 与提交身份
  - `node scripts/fork-pr-workflow.mjs branch <branch>` — 从 `origin/fork/personal` 拉取 `fork/*` 分支
  - `node scripts/fork-pr-workflow.mjs worktree-add <topic> <branch>` — 创建同级 `../codeg-wt/<topic>` worktree
  - `node scripts/fork-pr-workflow.mjs commit (--message <msg> | --message-file <path>) (--all-modified | --files <path...>) [--dir <dir>]` — 校验身份后提交
  - `node scripts/fork-pr-workflow.mjs push [--dir <dir>] [--allow-upstream-history] [branch]` — 非强推主题分支并核验 `noreply` 历史与上游跨仓引用（`fork/sync-upstream-*` 默认拦截未压平合并提交，确需保留上游合并祖先时传 `--allow-upstream-history`）
  - `node scripts/fork-pr-workflow.mjs create --title <title> --body-file <path> [--head <branch>] [--dir <dir>] [--draft]` — 创建 PR（默认 Ready 立即跑免费 CI；WIP 传 `--draft`）
  - `node scripts/fork-pr-workflow.mjs poll <pr>                                              ` — 拉取 CI、`codex-review-state:v1` 与未解决线程
  - `node scripts/fork-pr-workflow.mjs review <pr> [--force]` — 要求当前 `HEAD` CI 全绿后按分级规则与 2 轮止损（P0/P1 例外）触发 `@codex review`；免审 PR 自动跳过，同一 `HEAD` 若上次 `status: "failed"` 可直接重试
  - `node scripts/fork-pr-workflow.mjs resolve <pr> (--all | <threadId...>)` — 通过 GraphQL 解决 PR 审查线程
  - `node scripts/fork-pr-workflow.mjs ready <pr>` — 将 Draft PR 转为 Ready 立即跑免费 CI（无需等待 Codex）
  - `node scripts/fork-pr-workflow.mjs draft <pr>` — 退回 Draft 以便修复重审
  - `node scripts/fork-pr-workflow.mjs rerun-failed <pr>` — 重跑当前 `HEAD` 失败的 CI 任务
  - `node scripts/fork-pr-workflow.mjs merge <pr> [--skip-review-check]` — 门禁全绿后显式传干净 `--subject`/`--body` 执行 Squash Merge 并删远端分支，防止 GitHub 自动拼接上游 commit 正文触发跨仓引用（`--skip-review-check` 仅豁免 Codex 审查，仍校验 CI 与未解决线程）
  - `node scripts/fork-pr-workflow.mjs sync [--remove-worktree <topic>] [--delete-branch <branch>] [--pr <pr>]` — 在干净主仓库同步 `fork/personal` 并清理 worktree/本地分支
- **`upstream` 祖先提交豁免与防跨仓引用**：当使用 `--allow-upstream-history` 保留合并祖先时，`push` 会在校验本地维护者 `noreply` 提交身份与消息跨仓引用时自动豁免经 `upstream`（`spacering-net/codeg`）核验的上游祖先提交；默认情况下，`fork/sync-upstream-*` 推送前应压平为基于 `origin/fork/personal` 的单条干净提交，且本地提交消息与 PR 标题禁止出现上游 Issue/PR 链接、`spacering-net/codeg#NNN` 或裸关闭关键词（`Fixes/Closes/Resolves #NNN`）。
- **防篡改授权规则**：**禁止**在工作区 Allow 列表中放行工作区内可写的 `command(node scripts/fork-pr-workflow.mjs)`；如需免确认执行，应由维护者在 PR 合入后手动将 `scripts/fork-pr-workflow.mjs` 与 `scripts/with-fork-gh.mjs` 复制到工作区之外的受信任目录（可选设只读），并在工作区 Allow 规则中**仅**放行 `command(node <trusted-tools-dir>/fork-pr-workflow.mjs)`（脚本会自动识别 `cwd`、核验 `origin` 指向 `BillZhucn/codeg` 并禁用工作区本地 git hooks 与 `fsmonitor`）。

### 2.4 Codex 自动代码审查、自动合入与暂停边界

- **分级审查门禁**：`BillZhucn/codeg` 已接入 **`chatgpt-codex-connector[bot]`**（已关闭 `PR opened` 与 `Draft marked ready` 自动触发，仅手动 `@codex review`）。`standard` PR 须先跑绿免费 `Fork CI`，再通过 `review <pr>` 触发审查（**同一 `HEAD` commit 最多触发一次**，若上次 `status: "failed"` 可直接重试）；`exempt` PR（`acp_bump` / `release_prep` / `docs_only` / `tests_or_i18n_only` / `small_ui_only`）可免审在 CI 全绿后直接合入。
- **合入门禁判定**：合入 `fork/personal` 前，必须通过 `node scripts/fork-pr-workflow.mjs poll <pr>` 核查 `gate.readyToMerge === true`，要求：
  1. `gate.codexSatisfied === true`（`exempt` 免审，或最新 `HEAD` 上 `codexClean === true`，或 `standard` 已完成 `>= 2` 轮审查且最新一轮无 `P0`/`P1` 发现、无安全审查阻塞；额度耗尽/服务故障且已完成本地跨模型或人工审查时，可用 `merge <pr> --skip-review-check` 降级）；
  2. `Frontend checks (Linux)` 与 `Rust checks (Linux)` 严格为 `success` 而非 `skipped`；
  3. 全部 Review Thread 已通过 `resolve <pr> --all` 归零（已由 GitHub Ruleset `Protect fork/personal` 的 `required_review_thread_resolution` 强制门禁）。
- **默认自动追踪闭环**：除非用户明确要求仅创建 Draft 或在合入前停下来确认，智能体在创建 PR 后，**必须留在当前任务内持续主动追踪直至合入并完成收尾，不得在建完 PR 后停手询问用户是否继续跟进**。
- **等待审查和 CI**。每次只选一种方式，避免重复追踪。
  - **Codeg 原生 PR / Actions 监听（优先推荐）**。若当前会话具备 `codeg-mcp` 的 `forge_watch` 工具组，提完 PR 或触发工作流后直接调用 `watch_pull_request` / `watch_workflow_run` 并立即结束本回合进入零 token 休眠，由宿主使用「设置 → 版本控制」账号在后台低配额轮询并在 CI 完成/失败、评论新增或编辑、冲突或 PR/工作流结束时自动唤醒原会话；不需要再手动跑轮询脚本。
  - **Codex 会话内等待**。可直接调用 `clock.sleep`（例如 `duration_ms: 180000`，即 3 分钟），保持当前回合，醒来后执行 `node scripts/fork-pr-workflow.mjs poll <pr>` 核对最新提交和状态。若用户消息提前唤醒，先处理新指示。此方式无需任务 ID，不能保证会话结束后唤醒，禁止宣称已安排后台任务。
  - **后台定时唤醒**。必须先调用 `schedule` 并取得 `task-XXX` ID 才能声明已设定时器。回执中明确引用本次 ID，随后结束当前回合等待系统唤醒。
- **排队与卡顿退避**：若 Codex 审查看似排队或卡顿（无 👀 响应或 `codex-review-state:v1` 未更新），**严禁**重复评论 `@codex review` 或反复切换 Draft/Ready 堆叠 `ready_for_review` 请求（积压恢复后会连发多轮冗余审查）；按上述等待方式退避轮询（例如间隔 3–5 分钟，最多 2–3 轮），仍无响应则暂停并向用户汇报，仅在用户显式指示时才允许使用 `review <pr> --force`。
- **自动合入与清理**：当 `gate.readyToMerge === true` 时，执行 `node scripts/fork-pr-workflow.mjs merge <pr>` 完成 Squash Merge 并删除远端分支；随后执行 `node scripts/fork-pr-workflow.mjs sync [--remove-worktree <topic>] --delete-branch <branch> --pr <pr>` 在干净主仓库同步 `fork/personal` 并清理临时 worktree/本地分支，确认全程未改动本机全局 `gh` 活跃账号。
- **暂停交由用户拍板的边界**：仅当遇到需要用户决定的产品/交互/架构歧义、合并冲突涉及他人未预期改动、超出原任务范围的高风险变更，或 CI/权限/外部审查连续异常无法自动恢复时，暂停并向用户汇报；**打发版标签（`vX.Y.Z-N`，如 `v0.59.0-1`）、触发发版流程以及升级或重启宿主 `codeg.exe` 始终需要用户显式指令，不在自动合入范围内**。

## 3. 发版流程、版本号规范（`<上游版本>-<N>`）与中文通俗版 `FORK_CHANGELOG.md`

- **个人版版本号规范（方案 A：`<MAJOR>.<MINOR>.<PATCH>-<BUILD>`）**：
  - 为彻底避免上游高频更新（含 Patch 热修如 `0.58.1`、`0.58.2`）与个人版发生 Git Tag 同名冲突或 SemVer 倒挂，自 `v0.59.0` 基线起个人版统一采用 **`<上游基线版本>-<N>`** 格式（如 **`0.59.0-1`**、**`0.59.0-2`**、…、**`0.59.0-10`**，`N >= 1` 且无前导零；对应 Git 标签 **`v0.59.0-1`**）。
  - **逢发必带 `-N` 后缀（铁律）**：在 SemVer 2.0 优先级中 `0.59.0-1 < 0.59.0`，因此个人版**永远从 `-1` 起步、绝不发布无后缀的裸版本号 `X.Y.Z`**（哪怕某次仅纯同步上游无额外改动，首个同步版也命名为 `X.Y.Z-1`）。这样既与上游裸标签 `vX.Y.Z` 物理隔离，又保证 `0.59.0-1 < 0.59.0-2 < 0.59.0-10 < 0.59.1-1 < 0.60.0-1` 在 Cargo、NSIS（`SemverCompare`）与 `tauri-plugin-updater` 中严格单调递增；构建彩排统一使用 `fork-release.yml` 的 `workflow_dispatch`（不勾选 `publish_release`），不使用 `-rc` 或 `+build` 后缀。
- **日常开发与发版解耦**：普通功能/修复/上游同步 PR **不要顺手递增产品 `version`**（上游同步 PR 仅同步更新 `upstreamVersion` / `FORK_UPSTREAM_BASE_VERSION`），避免并发 PR 在 `package.json`、`src-tauri/Cargo.toml`、`src-tauri/Cargo.lock` 与 `FORK_CHANGELOG.md` 上互相冲突。
- **发版步骤**：仅在准备发布新版本时统一执行发版变更——运行 `node scripts/bump-fork-version.mjs <X.Y.Z-N> [--upstream <U.V.W>]`（如 `node scripts/bump-fork-version.mjs 0.59.0-1`）同步三处版本文件与 `Cargo.lock` 中全部 workspace crate，并在 `FORK_CHANGELOG.md` 中补充 `## vX.Y.Z-N` 版本说明；脚本会自动调用 `node scripts/verify-fork-metadata.mjs` 校验版本规范、10 种语言包与元数据一致性。合入 `fork/personal` 后，在用户显式指示下再推送 `vX.Y.Z-N` 标签触发 `.github/workflows/fork-release.yml` 构建签名 Windows x64 NSIS 安装包与 `latest.json`（本地归档的 `dist/` 与二进制安装包不纳入 Git）。
- **中文通俗版发版说明**：新增的 `FORK_CHANGELOG.md` 条目应以普通用户看得懂的中文分节撰写（如 `### ✨ 新增功能`、`### 🐛 问题修复`、`### ⚡ 体验与性能优化`），结合对应 PR 摘要说明对实际使用体验的影响并附带 `(#PR)` 编号，避免在发版说明中堆砌内部函数名或源码路径（技术细节保留在 PR 与 commit 中）。

### 3.1 彩排与发布保护

- 在个人主线运行 `fork-release.yml` 时，彩排显式传 `publish_release=false`。以包含 `scripts/fork-release-target.mjs` 的工作流为准。旧标签会执行该标签自带的旧工作流，不要在旧标签上做手动彩排。
- 构建任务只有读取仓库内容的权限。彩排时核对日志中的 `publish=false`、安装包 artifact 和跳过的 `Publish verified Windows release`。彩排产物可沿用旧版本号，不代表已发布的同版本安装包。
- 正式发布仍需明确授权。推送个人版标签或手动指定发布时，远端标签解引用后必须与构建提交一致，且提交属于 `fork/personal` 历史。发布前复核，遇到已有 Release 停止，不覆盖资产。手动发布不会创建缺失的标签。

### 从个人版 0.60.0-3 升级、失败重试与回退

0.60.0-3 有 77 项数据库迁移。0.61.0 基线保留这 77 项并增加了 10 项，0.62.0 基线在此基础上再增加 1 项（共 88 项），0.62.1 基线在此基础上再增加 1 项（`m20261231_000001_next_keep_all`，共 89 项，相对 0.60.0-3 净增 12 项）。使用旧库需要执行这些变更。已有程序不认识新迁移，不能靠重装旧程序打开升级过的数据库。

**正式切换前**

- 让正在运行的回合停在合适的位置，保存未提交输入。安装过程重启应用会中断活动连接，数据库快照无法复制运行中的进程。
- 核对实际数据目录、旧安装包版本、工作区和每个智能体的存储位置。Windows 正式版常用 `%APPDATA%\app.codeg`，目录覆盖设置可能改变实际路径。以启动报告显示的路径为准。调试版会使用 `codeg-dev.db`。
- 保存一份独立、受访问控制的回退档。先正常关闭所有使用该数据目录的桌面和服务端实例，再保存整个应用数据目录以及另行配置的上传、智能体目录与原始历史。不要从运行中的 SQLite 只拷走主文件。保留原副本、恢复到空目录检查，禁止把另一状态的 WAL、SHM 与主库混用。
- 还要单独保护 CLI 配置和登录资料。普通导出包不包括 `agent-homes/`、`agent-runtimes/`、`before-sources/`、`before-terminal/` 及 Codex 的 `auth.json`。数据库内可保存自定义绝对目录，仅改变测试程序的数据目录不能隔离 CLI。测试用临时账户、合成数据与受控路径，禁止将真实密钥和备份上传 CI。
- 对于正式升级前的独立回退档，请放在自动备份清理范围之外。不要把唯一副本留成数据目录内的 `codeg.db.before-*`。备份占用、临时文件和新版索引均需要可用空间。

**按失败阶段处理**

| 现象 | 可采取的动作 |
| --- | --- |
| 首次创建升级前副本失败，迁移尚未开始 | 新版退出。按错误信息检查路径、写权限、可用空间和占用。排除原因后重新打开同一版本。若确认迁移从未开始，可继续使用与原库匹配的旧版。 |
| 写入迁移标记后中断，或者提示原副本丢失、损坏、校验不符 | 保留主库、日志和完整原副本。不要清除标记、将临时文件当成备份，或用当前库冒充原库。恢复匹配的原副本后重试。无法确认时先停止操作，在另一目录验证独立回退档。 |
| 数据库已迁移，个别智能体无法启动或需要重新选账号 | 检查接入实例、CLI 路径和旧配置转换日志。先处理该来源，避免整库降级。原生转换和来源转换有各自的完成标记，未完成工作会再尝试。 |
| 必须退回旧版 | 保存新版现场和新增内容。关闭所有实例，在隔离目录恢复旧版回退档，核对旧程序、数据库、原始日志、上传、账号和配置属于同一时点。确认可打开和检索后再切换。升级以后新写的应用记录不会自动带回旧版，不要用旧工作区副本覆盖正在编辑的项目。 |

**范围和限制**

数据库副本是一次一致性快照。副本名中的版本指执行迁移的程序。桌面端不会在打开失败时自动用旧库覆盖新库。服务器有独立的受监督试运行回滚逻辑；它的启动窗口不能替代升级前的独立备份。

部分旧 Codex 混合认证会触发 `config.toml` 与 `auth.json` 的协调转换。转换前的文件可能位于 `before-sources/<UTC 时间[-序号]>/` 中，重复内容可能引用较早批次。该目录还可能含令牌，勿直接分享。数据库副本不能还原这些文件，也不保证外部 CLI 登录仍有效。恢复时应按修改记录比对，避免覆盖升级后更换的登录。

从 0.60 首次升级时，旧搜索迁移保留未删除的普通、聊天、追问和委派会话的已存正文。委派正文仅供个人版深入搜索在原日志不可用时回查，不为此扩大后台采集、快捷搜索或个人助手的范围。循环任务仍不迁入。已经执行过旧版 0.61 迁移的库不会自动补回遗漏内容。若原日志已丢，旧库可能是唯一来源。不要删除唯一的旧库。升级后按项目核对重点会话、消息和附件、额度来源、草稿、工作树快照及 Token 历史，再决定是否继续使用新版。

## 4. Git 身份核验与多 `gh` 账号并发隔离

- **提交作者/提交者核验**：执行提交、改写历史或打标签前，**必须**检查当前仓库/worktree 生效身份：
  ```bash
  git var GIT_AUTHOR_IDENT
  git var GIT_COMMITTER_IDENT
  ```
  确认作者与提交者归属当前仓库维护者（使用 GitHub 官方 `noreply` 隐私邮箱，禁止提交私人邮箱；若派遣子智能体写入代码，必须将该项核验显式写入子智能体任务说明）。
- **多 `gh` 账号并发隔离（严禁 `gh auth switch`）**：多个智能体会话可能并发操作本仓库。**严禁**调用 `gh auth switch` 修改全局活跃账号（避免与并行会话或其他仓库产生竞态串号）；所有面向 `BillZhucn/codeg` 的日常 PR 操作应优先使用 `node scripts/fork-pr-workflow.mjs <subcommand> ...`，其它定制 `gh`/`git` 写操作必须统一通过 `node scripts/with-fork-gh.mjs <gh|git> ...` 以单次子进程环境变量 `GH_TOKEN` 注入仓库归属账号凭据执行（执行 `git` 时自动通过 `-c credential.helper= -c "credential.helper=!gh auth git-credential"` 覆盖凭据链，全程不改动本机全局 `gh` 配置、不向终端打印任何 token）。

## 5. Windows 终端、沙盒兼容与宿主保护

- **避免沙盒内嵌套 `pwsh`**：Windows 商店/应用别名 `WindowsApps\pwsh.exe`（App Execution Alias）在 Windows 沙盒（Codex / Antigravity）内会被拒绝访问（`The file cannot be accessed by the system`）。因此，**单条原生二进制命令（`git`、`node`、`rg`、`python` 等）应直接调用原二进制，不要在沙盒内额外嵌套 `pwsh` 包装或把多条命令揉进超长 `-Command { ... }` 块**，以免反复触发宿主提权弹窗并破坏前缀免审批匹配。
- **PowerShell 脚本与 UTF-8 无 BOM**：仅在确实需要运行 PowerShell 脚本时使用 PowerShell 7（`pwsh -NoLogo -NoProfile`），不要调用 Windows PowerShell 5.1（`powershell.exe`）或 `cmd.exe`；读写文件或管道传输非 ASCII 文本时保持 UTF-8 无 BOM（`-Encoding utf8NoBOM`、`[Console]::OutputEncoding = [System.Text.Encoding]::UTF8`、`PYTHONIOENCODING=utf-8`）。

### 5.1 日常命令的前缀可匹配约定

为降低不必要的权限弹窗并让规则推荐更易命中，日常工具调用也应尽量保持单条、无串联、可前缀匹配（注意：这只是合作式交互约定，后端 Rust 的 `strict_single` 守卫保持不变，仍是最终硬安全边界）：

- **一件事一条命令**：不要用 `;`、`&&`、`||` 或 `|` 把多个操作拼成一条命令，宁可拆成两次独立调用。
- **优先使用工具原生参数**：例如用 `git log -n 20`、`git grep` 或专用检索工具，替代 `git log | Select-Object -First 20`、`Get-ChildItem | Select-String` 等管道组合；尽量传字面量，少用 `$VAR`、`$(...)` 或 `$LASTEXITCODE`。
- **直接调用目标二进制**：直接运行 `git`、`node`、`pnpm`、`cargo` 等命令本身，不要在非必要时外包 `pwsh -Command`、`env`、`timeout` 等壳层，也避免无谓使用 `git -c`、`git -C`、`cargo --config` 等前置注入/切换参数。
- **文件读写走专用工具**：优先使用文件读取、编辑与写入工具，避免通过 shell 重定向（`>`、`>>`、`cat`、`Set-Content`）绕行。
- **宿主进程与当前会话保护**：**严禁智能体强杀正在运行的 `codeg.exe` 进程、严禁在回合进行中断开或移动当前正在执行本任务的宿主会话，也严禁智能体代为触发客户端升级或重启**；用户本人可在确认重要会话空闲后，通过客户端内带活跃会话确认保护的「重启以更新」或手动运行本地构建或下载的安装包完成升级。
- **沙盒与 GUI 约束**：无论何时**智能体均禁止私自启动 Windows 沙盒或弹出 GUI 窗口**。

## 6. 后台磁盘 I/O 与 SQLite 访问细则

- **`auto_sync` 单遍全量同步与收敛零写入**：`src-tauri/src/auto_sync.rs` 必须调用 `import_service::collect_all_local_summaries_once` 与 `auto_sync_summaries_for_folders`，严禁按已打开 folder 循环调用 `import_local_conversations_core` 或 `list_conversations`；已收敛行不得触发 SQLite 写入或 `token_usage_sync` 失效。
- **历史 SQLite 解析器锁定与指纹缓存**：`src-tauri/crates/codeg-history/src/parsers/` 下所有基于 `rusqlite` 的会话解析器必须使用 `summary_cache::get_or_parse_sqlite_with_companions` 缓存摘要（`SqliteHeaderFingerprint`），并通过 `sqlite_ro::with_read_tx`（持 `BEGIN DEFERRED` 读事务 + 显式错误传播）读取；**严禁**对活跃或可能存在未恢复 `-journal` 的数据库使用 `immutable=1`；`sqlite_ro::open_snapshot` 必须保持无活动事务以兼容 `PRAGMA data_version` 轮询；表探测必须使用 `SELECT 1 FROM <table> LIMIT 1`，禁止 `SELECT count(*)` 全表扫描。
- **周期性文件写入幂等**：定时任务或启动链路触发的本地脚本/配置写入（如 `git_credential::create_credential_helper_script`）必须在内容未变化时跳过 `fs::write` 与权限修改。
- **自动化回归门禁**：涉及解析器、`auto_sync`、`import_service`、CI 工作流或上游同步的改动，合入前必须在本地与 CI 中通过 `node scripts/verify-disk-io-guardrails.mjs` 与 `node --test scripts/verify-disk-io-guardrails.test.mjs`。

## 7. 本地轻量检查与远程 CI 分工清单

- **禁止把本机当 CI（保护本机 SSD）**：**严禁**在本机通过 WSL2 / Docker 容器或宿主机执行全量多模式 Rust 编译、全矩阵 `cargo test` / `cargo clippy`、`pnpm build` 静态导出全量构建，以防高频重编译与虚拟磁盘写放大损耗本机 SSD。
- **本地仅允许低 I/O 轻量检查**：
  - **元数据、指令体积与磁盘 I/O 守卫（必跑，秒级）**：
    - `node scripts/verify-fork-metadata.mjs`
    - `node scripts/verify-disk-io-guardrails.mjs`
    - `node --test scripts/verify-disk-io-guardrails.test.mjs`
    - `node scripts/verify-boxed-async.mjs`
    - `node --test scripts/verify-boxed-async.test.mjs`
    - `node --test scripts/bump-fork-version.test.mjs`
    - `node --test scripts/generate-fork-updater-manifest.test.mjs`
    - `node --test scripts/with-fork-gh.test.mjs`
    - `node --test scripts/fork-pr-workflow.test.mjs`
    - `node --test scripts/acp-upstream-verify.test.mjs`
    - `node --test scripts/acp-pr-autopromote.test.mjs`
  - **前端轻量检查（按改动范围执行）**：
    - `pnpm lint .`、`pnpm browser:agent:check`、`pnpm browser:agent:types`
    - 针对改动文件的定向 `vitest` 单测（如 `pnpm exec vitest run <test-file>`），无需在本地反复执行完整 `pnpm build`。
  - **Rust 纯静态脚本检查（零编译）**：
    - `bash src-tauri/scripts/check-crate-boundaries.sh`
    - `python3 src-tauri/scripts/check_tracing_targets.py`
    - `node scripts/verify-boxed-async.mjs --base origin/fork/personal`
    - Web handler 路由检查
    - `bash scripts/test-superpowers-skill-layouts.sh`
- **重型编译与全矩阵测试统一交由远程 CI**：完整前端静态导出构建（`pnpm build`）、全量前端单测，以及 `AGENTS.md`「代码检查与测试」中列出的 Linux + Windows 6 单元 Rust `desktop` / `server` / `crates` 编译、测试与 `clippy`，统一交由 GitHub Actions（`.github/workflows/fork-test.yml`）在 PR 转为 Ready 后执行，**不得**在本地整套复跑。

## 会话交互的按需性能测试

这些测试默认跳过。它们不接触工作区的真实会话，不调用模型，也不随客户端启动。比较分支时固定依赖、机器、窗口大小和供电模式。按原版、候选版、候选版、原版交错运行，保留每组样本数、中位数和第 95 百分位数。计时不作跨机器的硬门槛。内容、顺序、身份、权限和输入输出必须一致。

### 点击至消息可见

在有完整 Git 历史和 Chrome 的环境运行。默认比较 `dfc93c0bf` 与工作树的虚拟消息列表。可用 `CODEG_VIEWPORT_BASE` 指定兼容基线的完整提交哈希，用 `CODEG_TEST_CHROME` 指定 Chromium。每组使用独立临时配置并在退出后删除。仅在回环地址提供临时页面，不开调试端口。

```powershell
$env:CODEG_VIEWPORT_BENCH = '1'
node node_modules/vitest/vitest.mjs run src/lib/session-viewport.perf.test.ts --no-cache --maxWorkers=1 --disableConsoleIntercept
Remove-Item Env:CODEG_VIEWPORT_BENCH
```

生产模式的 React、MessageThread 和 Virtua 运行在无界面 Chromium 内。测试页模拟 10、50、150 个可切换入口，每次取一页 120 行，固定等待 45 ms 模拟数据返回。点击后每个动画帧检查目标末行是否可见且命中测试通过，并检查串会话。每组开 10 次，去掉前两次。输出点击到可见、数据到达到可见、帧数和延后处理的尺寸通知数。帧观测是可绘制时间的近似，未计入 Tauri、真实网络和原生历史解析。结束时的堆大小也只代表该测试页。

### 新建、提问和发送

```powershell
$env:CODEG_SESSION_BENCH = '1'
node node_modules/vitest/vitest.mjs run src/components/conversations/session-interactions.perf.test.tsx --no-cache --maxWorkers=1 --disableConsoleIntercept
Remove-Item Env:CODEG_SESSION_BENCH
```

对 Codex、Claude Code、Antigravity 分别测普通和提问草稿。测量 1、5、10 路同步输出下的挂载、连接就绪、首发与续发的乐观回显和发送调用。普通首发从发送计，带预填内容的提问首发从打开计。另测 5、8、9、10 路轮转下的内容复用。使用真实的会话状态、连接生命周期和抽屉组件，jsdom 中的输入、消息展示和后端使用简化替身。没有测模型首字或桌面绘制。

### 长历史与磁盘

```powershell
$env:CODEG_HISTORY_BENCH = '1'
node node_modules/vitest/vitest.mjs run src/lib/history-window.perf.test.ts --no-cache --maxWorkers=1 --disableConsoleIntercept
Remove-Item Env:CODEG_HISTORY_BENCH
```

在内存中交替解析原有和紧凑的页面，按原始 JSON 累计约 1、10、100、400 MiB。每页包含 500 次嵌套工具调用和 1,000 个时间线条目。分别报告取得摘要、再展开全部记录的总耗时与字节数。这项测试只测传输后的前端处理。不要当作同样大小的原生会话文件首次打开耗时。

Rust 验证交给 Fork CI。核对三种代理冷读并发时打开主文件的次数、失效与失败恢复、跨页工具结果、提示正文、紧凑响应还原、Git 查询取消和 MCP 工具列表一致性。原始历史和统计检查点始终是完整来源。折叠后仍展示中途正文，展开直接用本页数据，不为取回步骤再次读取文件。

### Windows 资源抽样

用 PowerShell 7 手动运行 `./scripts/bench/measure-session-process.ps1 -Seconds 30`。先在空闲窗口测一次，再重复相同操作。多实例时用 `-CodegId` 指定进程。请在两个版本分别使用相同配置和负载，勿为测试重启有活动会话的客户端。

只做首尾两次采样。主进程和归属它的 WebView2 进程分别按 PID、创建时间匹配，进程数不稳定时应重新采样。工作集求和可能重复计算共享页，私有提交量不等于物理内存。进程传输字节含管道，整机物理磁盘计数包含其他应用，二者都不能直接归因为 Codeg 的 SSD 写入。工具不保存命令行、聊天、文件路径或后台任务。

## 8. Fork 定制模块速查表

- **Codex 额度自动唤醒**。在「用量限制」的设置里按账号开启。5 小时可选运行 Codeg 的设备当地时间每天一次（预填 07:00），或每轮重置后一次。每周额度独立选择重置后唤醒。两项默认关闭。仅支持可核实成员身份的文件型 ChatGPT 登录和 Codeg 能确认的官方 Codex CLI。更换账号后旧规则不会授权新账号，需先关闭再开启。
  - 运行中的桌面端和服务端按账号实际额度安排，公开公告不会直接触发消息。睡眠或退出后最多补最近 30 分钟内的触发。到点先读额度，已使用就跳过，两项同时符合只发一次。每条请求用临时只读会话、默认模型和低推理力度发送 `Reply only OK.`，消耗真实额度。CLI 仍可能携带用户全局说明。不能通过它增加额度或兑换重置券。
  - 主动读取至少间隔 60 秒，服从服务端限流。过期旧时间不算刷新成功，新时间连续两次相差不超过 5 秒才确认，最多复查 30 分钟。明确因额度不足拒绝时至多重试一次，发送结果不明只复查。普通用量显示的复查无需开启唤醒。
  - `src-tauri/crates/codeg-acp/src/usage_limits/service/{plan,reset,wake}.rs` 负责时间、读数确认、持久化和调度。`sources/codex/wake.rs` 负责隔离发送，`src/components/usage-limits/codex-wake-options.tsx` 负责设置。

- **Computer Use 主动请求与共享范围**。开启电脑操作后启动的智能体可以调用 `computer_request_access` 请求一个窗口或整个应用。请求卡片由用户选择只读、允许操作或拒绝。会话权限随当前连接断开或切换会话而失效。项目权限按已绑定的 Codeg 项目目录 ID 匹配，单独登记的工作树互相隔离。普通聊天和个人助手专用目录没有项目选项。全局授权对同一实例中具备电脑操作工具的会话有效。
  - 一次请求最多等待 5 分钟。支持另设 15 分钟或 1 小时的绝对时限，空闲超时仍生效。每个目标一次保留一份共享，批准新范围会替换旧范围。底栏新建共享沿用全局范围，调整已有共享的读写等级保留原范围和时限。整屏只能手动共享。停止全部共享也会取消待处理请求。
  - `src-tauri/apps/codeg-mcp/src/companion.rs` 和 `src-tauri/crates/codeg-acp/src/acp/delegation/listener.rs` 传递请求和已验证的连接身份。`src-tauri/src/commands/computer/access.rs` 核实用户的选择和当前会话，`src-tauri/crates/codeg-protocol/src/computer/targets.rs` 检查实际读取、操作和剪贴板来源。`src/components/chat/computer-access-card.tsx` 仅接受用户明确选择，独立于工具自动批准设置。

- **本机 HTML 预览**：在「设置 → 内置浏览器 → HTML 可信目录」添加生成报告的专用目录，确认解析后的真实路径。仅本机内置预览默认运行该目录及子目录的脚本。脚本不能联网，文件读取限于工作区和可信目录的交集。关闭某份文件的脚本后，本次会话保留该选择。移除目录时，如果仍有上级目录被信任，子目录仍在其范围内。
  - `src-tauri/src/browser/doc_guest/{trust,watch}.rs` 管理本机数据目录下的 `html-preview-trust.json` 和文件变更监听。连续写入合并 180 毫秒后刷新，单文档最多监听 128 个目录和 4096 个文件。监听无法启动时沿用文件保存触发的刷新。
  - `src/components/files/doc-guest-cache.ts` 每个窗口最多保留两个已隐藏的可信预览，30 秒后释放。切换回来时仅复用同一文件和根目录中仍指向原页面的视图。内联预览、远程文件和未信任目录不继承此授权。

- **底栏多智能体额度胶囊**（`5h`/`7d` 窗口区分、Codex 订阅回退、重置券独立行、Codex 与 Antigravity 公开重置排期在底栏显示倒计时范围，浮层与额度页显示本地起止时间。整日排期显示到截止前一分钟，倒计时和过期判断使用原始截止时间。AGY 无排期时显示 24 小时内的公开重置，按公告标注模型范围，两个站点独立开关与缓存）：`src-tauri/crates/codeg-acp/src/usage_limits/`（`service.rs`、`sources/*.rs`、`public_reset.rs`）、`src/stores/public-reset-store.ts`、`src/components/usage-limits/{public-reset-tracker.tsx,reset-text.ts,status-bar-summary.tsx,usage-limit-card.tsx,usage-limits-panel.tsx,usage-limits-trends.tsx}`、`src/lib/usage-limits/trends.ts`、`src/components/layout/status-bar.tsx`
- **外部会话自动同步与 Codex 被动事件防虚高/自愈**：`src-tauri/src/auto_sync.rs`、`src-tauri/crates/codeg-core/src/db/service/import_service.rs`、`src-tauri/crates/codeg-core/src/db/service/conversation_service.rs`、`src-tauri/crates/codeg-core/src/git_credential.rs`、`src-tauri/crates/codeg-history/src/parsers/codex.rs`、`antigravity.rs`、`cursor.rs`、`sqlite_ro.rs`、`summary_cache.rs`
- **Antigravity 瞬态重试横幅解析增强**：`src-tauri/crates/codeg-history/src/parsers/antigravity/failure.rs`（`model_call_retry` / `extract_transport_retry_text`）与 `src-tauri/crates/codeg-acp/src/parsers/antigravity/background.rs` 对应回归单测——解析 Go `agy` 重复拼接的 `transport error (Unavailable, HTTP 503): <msg>: UNAVAILABLE (code 503): <msg>`，去重文案并提取 `http_status`（400..=599）、剥离 `Details`、折叠空白并限长 240 字符，避免重试横幅重复拼接原始错误。
- **会话详情「子智能体」与「委派会话」分离、Antigravity `run_workflow` 适配**：`src/lib/session-subagents.ts`（仅含 ACP 原生子智能体）、`src/components/layout/session-details-insights.tsx`、`src/stores/delegated-conversation-status-store.ts`、`src/hooks/use-open-conversation-tab.ts`、`src-tauri/crates/codeg-history/src/parsers/antigravity.rs`
- **[Windows 输入法与自动聚焦](windows-ime.md)**。原生激活和拖边后的焦点交接由 `src-tauri/src/webview_focus.rs` 处理。会话自动聚焦保护在 `src/components/chat/message-input.tsx` 与 `composer/rich-composer.tsx`。升级 wry 后复核焦点顺序。
- **Windows 标题栏拖动补丁（tao 上游缺陷）**：`src-tauri/src/window_drag.rs`，在 `src-tauri/src/lib.rs` 中注册为插件。tao 0.37.3 起，在标题栏上快速点一下（系统收到拖动请求时鼠标已松开）会让窗口此后都拖不动，直到从边缘缩放一次；该模块在每次按下后补发一次拖动结束消息。上游缺陷见 [tao #1470](https://github.com/tauri-apps/tao/issues/1470)，修复见 [tao #1472](https://github.com/tauri-apps/tao/pull/1472)。同步上游后若单测 `without_the_hook_a_quick_click_ends_dragging` 失败，说明 tao 已自行修复，删除该模块、其注册代码和 `src-tauri/Cargo.toml` 中仅供其测试使用的 `tauri-runtime-wry` 开发依赖即可。
- **文件工作区按会话分组快关 & 左侧文件夹最近 5 条折叠预览**：`src/components/files/file-workspace-tab-bar.tsx`、`src/components/files/file-workspace-panel.tsx`、`src/components/conversations/sidebar-conversation-list.tsx`、`src/components/conversations/sidebar-conversation-grouping.ts`
- **Codex 风格胶囊文件头、同标签页原位差异对比、Markdown 页内查找与多编辑器自动探测**：`src/components/files/{file-workspace-header.tsx,file-workspace-panel.tsx,file-panel-controls.ts,git-file-diff.ts,external-open-apps.tsx,markdown-document-preview.tsx,file-viewer-drawer.tsx,pdf-viewer.tsx}`、`src/components/diff/diff-viewer.tsx`、`src-tauri/src/commands/open_in.rs`。右侧文件列顶栏升级为圆角胶囊工具组——支持同标签页原位「显示更改」（`HEAD ↔ 工作区` 双栏/内联切换）、预览/源码分段切换与视图菜单、跨 Monaco / Diff / Markdown（CSS Custom Highlight API 无损高亮）/ PDF 的页内查找、正文右上角一键复制全文、自动探测本机已安装 IDE 与终端并记住默认打开目标（支持源码态 `:line` 直达行号，后台探测结果 60 秒内存缓存零重复磁盘 I/O）及右侧文件树一键展开定位。
- **双源 GitHub 更新提醒、发版校验、PR 工作流封装与磁盘 I/O / `boxed_async` 守卫脚本**：`src-tauri/src/update/`、`scripts/verify-fork-metadata.mjs`、`scripts/verify-disk-io-guardrails.mjs`、`scripts/verify-boxed-async.mjs`、`scripts/verify-boxed-async.test.mjs`、`scripts/extract-fork-release-notes.mjs`、`scripts/with-fork-gh.mjs`、`scripts/fork-pr-workflow.mjs`、`scripts/fork-pr-workflow.test.mjs`、`FORK_CHANGELOG.md`
- **会话级 PR / GitHub Actions 后台监听与自动唤醒**：`src-tauri/crates/codeg-protocol/src/acp/forge_watch.rs`、`src-tauri/crates/codeg-acp/src/acp/forge_watch.rs`、`src-tauri/src/forge_watch/`（`mod.rs`、`store.rs`、`poll.rs`、`wake.rs`）、`src-tauri/src/commands/forge_watch.rs`、`src-tauri/src/web/handlers/forge_watch.rs`、`src-tauri/apps/codeg-mcp/src/companion.rs`、`src/stores/forge-watch-store.ts`、`src/components/conversations/conversation-forge-watch-badge.tsx`、`src/lib/forge-watch-wake-envelope.ts`、`src/components/message/forge-watch-wake-bubble.tsx`、`src/lib/codeg-mcp-tool.ts`、`src/components/message/codeg-mcp-tool-card.tsx`（经 `codeg-mcp` 暴露 `watch_pull_request` / `unwatch_pull_request` / `watch_workflow_run` / `unwatch_workflow_run` 并渲染紧凑工具行，复用「设置 → 版本控制」账号与 `ETag` 304 零写入/低配额轮询、过滤纯 `@codex review` 自触发假唤醒，监听活跃期间跨回合结束与空闲断开保持会话 `in_progress` 黄色进行中状态并抑制提前完成通知，待全部监听取消/结束/关闭设置且会话空闲后再回落 `pending_review`，在 CI/评论/冲突/终态时自动唤醒原会话并以结构化监听通知卡片与顶栏监听徽章展示）
- **AGY 的 ACP 版本巡检、隔离 A/B 冒烟验证与升级 PR**：`scripts/acp-upstream-verify.mjs`、`scripts/acp-upstream-verify.test.mjs`、`.github/workflows/fork-acp-verify.yml`、`scripts/acp-pr-autopromote.mjs`、`scripts/acp-pr-autopromote.test.mjs`、`.github/workflows/fork-acp-autopromote.yml`（每日 02:15 UTC + 手动触发；仅在 Linux + Windows 隔离临时目录 + 本地 loopback Mock 网关双双通过后创建升级 PR。由于纯 ACP 升级已归入免 Codex 审查层，配置 `FORK_ACP_BOT_TOKEN` 时 `fork-acp-verify.yml` 直接以 `--ready` 创建 PR 触发一次完整 `Fork CI`，不再调用 `@codex review`，**绝不自动合并或自动发版**，保留人工一键 Merge 拍板；未配置 `FORK_ACP_BOT_TOKEN` 时退回 `GITHUB_TOKEN` 创建 Draft 升级 PR 与补丁 artifact。`fork-acp-autopromote.yml` 仅保留手动 `workflow_dispatch` 触发，已移除噪声 `issue_comment` 监听；其与 `acp-pr-autopromote.mjs` 兼容 `gate.codexSatisfied` 门禁。`FORK_ACP_BOT_TOKEN` 权限仅开单仓 `Contents: Read and write`、`Pull requests: Read and write`、`Issues: Read and write`，**禁止授予 `Workflows` 权限**）

- **会话输入框双行常驻与常驻发送按钮**：`src/components/chat/message-input.tsx`、`src/components/chat/session-settings-picker.tsx`。桌面与移动端统一常驻双行布局（上方全宽输入区、下方左对齐 `+`/扩展/模型与配置胶囊，右侧麦克风与常驻发送/停止按钮），移除单行折叠与打字时模型胶囊缩为纯图标的跳变，空态保持发送按钮在麦克风右侧禁用锚定。
- **草稿归属与划词内联评论引用**：`src/lib/message-input-draft.ts`、`src/lib/message-quote.ts`、`src/lib/selection-quote-anchor.ts`、`src/components/message/{selection-action-bubble.tsx,selection-comment-popover.tsx,plain-text-with-badges.tsx,message-list-view.tsx}`、`src/components/chat/composer/{composer-quote-tiles.tsx,legacy-draft-recovery.tsx,add-to-draft.ts}`、`src/components/chat/message-input.tsx`。划词点击引用后在正文内固定高亮与编号蓝色角标（`1`、`2`）并弹出「添加可选评论...」浮窗，输入框上方展示紧凑横向胶囊与 `...` 溢出展开，发送时以 `> quote` + `↳ comment` 成对序列化并在用户气泡内成对渲染。桌面区分本机和远端连接及地址；升级前的旧草稿在对应会话空输入框确认后取回；共用来源的嵌入式中继页面仅保留内存草稿；原生手机使用每台电脑独立的回环来源。
- **移动端软键盘下审批卡片防裁切滚动与保活切页失焦保护**：`src/lib/blur-focused-element.ts`、`src/components/chat/{blocking-prompt-scroll-area.tsx,conversation-shell.tsx,permission-dialog.tsx,blocking-card-collapse.tsx}`、`src/components/message/live-transcript-view.tsx`、`src/components/mobile/{mobile-navigator.tsx,mobile-shell.tsx,use-keyboard-inset.ts}`、`src/components/mobile/conversation/mobile-conversation-host.tsx`、`src/components/mobile/workbench/mobile-extension-host.tsx`。软键盘抬高 `--kb-inset` 时允许底部阻塞审批区内部滚动并自动把聚焦输入框（不挪动 WebKit 根视口）滚入可视区，窄屏下「沉淀为规则」输入框独占整行（`16px` 防缩放），并在折叠/关闭抽屉、保活图层隐藏与 `/mobile` 导航返回前同步 `blur` 活跃元素，防止 iOS `WKWebView` 原生表单配件栏（`^ v ✓`）失步残留。
- **移动端/触屏划词底栏接管与 iOS 选词不显示修复**：`src/components/message/selection-action-dock-context.tsx`、`src/components/chat/conversation-shell.tsx`、`src/components/message/selection-action-bubble.tsx`。移动端或触屏（`mobileUi` / `(pointer: coarse)` / `touch` 指针）划词时通过 `ConversationShell` 树内门户插槽临时接管底部输入框区域（含 `×` 取消选区与放大触控热区，无输入框时自动回退至消息区底栏，「提问」浮窗贴底居中且限高可滚），彻底避开 iOS/Android 系统级原生选词菜单遮挡与消息区重排；同时不再对 `touch` `pointerdown` 武装 `draggingRef`、补充 `touchend`/`touchcancel` 与 `getClientRects()` 兜底以及 `pressedInsideRef` 滑脱恢复计时器，修复 iOS `WKWebView` 吞掉 `pointerup`/`pointercancel` 导致划词后须二次点击屏幕才弹出操作条的问题。
- **更新失败恢复**：`src-tauri/windows/installer-hooks.nsh` 与 `src-tauri/src/update/install.rs`。Windows x64 安装包先保留旧语音目录，失败或取消时恢复。服务器升级用同目录待提交备份，覆盖连续升级失败后再回滚。复测需包含旧版本 A、当前版本 B 和失败的版本 C。
- **账号开关**：`src-tauri/src/srn/mod.rs`、`src-tauri/src/commands/srn.rs`、`src-tauri/src/web/handlers/srn_account.rs`。个人版在命令和 Web 处理层拒绝实例账号登录及在线检查，保留取消和退出。
- **右键菜单惰性挂载、非模态隔离与响应性能优化**：`src/components/ui/context-menu.tsx`、`src/hooks/use-nested-layer-dismiss-guard.ts`、`src/components/ui/image-preview-dialog.tsx`、`src/components/conversations/conversation-detail-panel.tsx`、`src/components/chat/message-input.tsx`、`src/components/chat/composer/use-composer-shortcuts.ts`、`src/components/personal-agent/roster.tsx`、`src/app/globals.css`、`src/app/pet/_components/{PetWindow,PetMenu}.tsx`、`src-tauri/src/commands/windows.rs`（`ContextMenu` 关闭态不挂载 Radix `Menu` 树与全局 `keydown` 监听器，默认非模态 `modal=false` + 单层 `fixed inset-0` 遮罩避免 `body` 继承 `pointer-events` 全文档重排、`RemoveScroll` 样式注入与 WebView2 无障碍树重建；隔离会话主面板与输入框右键状态及快捷消息按需刷新；消除 `body:has(...)` 与桌宠右键查库阻塞）。
- **隔离索引勾选提交（防未选暂存误提）**：`src-tauri/crates/codeg-core/src/git_repo.rs`（`ScratchIndex`、`prepare_selective_commit_index`、`verify_selective_commit_baseline`、`execute_selective_commit_plan`、`sync_real_index_after_selective_commit`）、`src-tauri/crates/codeg-core/src/commands/folders.rs`（`git_commit_core`）、`src-tauri/crates/codeg-work/src/commit_message/scope.rs`、`src-tauri/crates/codeg-work/src/work_task/git.rs`、`src/components/layout/commit-dialog.tsx`。勾选提交与提交信息生成共用绑定精确 `HEAD` 基线 OID 的隔离 `GIT_INDEX_FILE`，提交前后按本次实际生成提交 OID 校验父提交（仅在提交前基线漂移时 CAS 回滚该次提交，不误伤 `post-commit` 等后置提交），生成说明时也固定同一基线。文件与目录替换会影响未勾选路径时拒绝部分提交。提交钩子附带改动时，回填真实索引须保留未选文件的独立暂存版本。
- **跨智能体无损交接续接会话（Portable Handoff）**：`src-tauri/crates/codeg-core/src/db/service/conversation_handoff_service.rs`（`app_metadata` `conv_handoffs.v1:<id>` 双向关联记录）、`src-tauri/src/commands/portable_handoff.rs`（约 16k token / 48k 字符预算精简打包：提取原始需求、已修改文件、最近报错与对话结论，剥离 `Thinking` 推理轨迹与冗长工具日志，链式交接自动展开避免嵌套标签）、`src/lib/portable-handoff-envelope.ts`、`src/components/message/portable-handoff-bubble.tsx`、`src/components/conversations/{portable-handoff-dialog.tsx,conversation-handoff-banner.tsx}`。在已锁定智能体的会话设置面板与顶栏 `⋯` 菜单提供跨智能体交接预览与模型/推理档位配置，在同一工作区创建顶层关联续接会话（保持 `parent_id = NULL` 不破坏侧栏层级不变量）并在新旧会话及会话详情中渲染双向一键跳转卡片。
- **独占 Worktree 回合级代码快照与 `< 1 / 2 >` 分支编辑文件恢复**：`src-tauri/crates/codeg-core/src/worktree_checkpoint.rs`、`src-tauri/crates/codeg-core/src/db/service/conversation_checkpoint_service.rs`（`app_metadata` `conv_checkpoints.v1:<id>` + `refs/codeg/checkpoints/<conv_id>/*`）、`src-tauri/crates/codeg-acp/src/acp/{manager.rs,lifecycle.rs,edit_branch.rs,rewind.rs}`、`src-tauri/src/commands/worktree_checkpoints.rs`、`src/lib/worktree-checkpoints-api.ts`、`src/components/message/message-list-view.tsx`。严格限制仅在无其他活跃会话共用的链接式 `git worktree` 中启用（主工作区与共用目录默认关闭以保护 SSD），通过每会话持久化复用 `<git_dir>/codeg-checkpoint-index-<conv_id>`（`GIT_INDEX_FILE` + `core.splitIndex=false`）命中 Git `stat` 缓存跳过未变文件重哈希，并在编辑历史消息时提供「仅分支对话（保留当前文件） / 分支对话并恢复当时文件」双轨切换。快照按工作树私有 Git 目录和本地标识区分。移动会话、重建工作树或缺少标识时不能套用旧快照。恢复时重新核对预览，目标或文件变化后需要重新确认。恢复前自动保存 `safety-latest` 备份快照且不触碰 `node_modules/`、`target/` 等 `.gitignore` 缓存，删除会话时一并清理临时索引与快照引用。若回滚未完成，先检查工作区、暂存区和 `refs/codeg/checkpoints/<conv_id>/safety-latest`，避免下次恢复覆盖备份。
- **模型指纹速测两段式批量探测、本地 Agent 隔离测试与脱敏历史**：`src-tauri/crates/codeg-acp/src/acp/one_shot.rs`（`run_observed`、`cleanup_ephemeral_session`）、`src-tauri/src/model_fingerprint/{probe.rs,agent.rs,history.rs}`、`src-tauri/src/commands/model_fingerprint.rs`、`src-tauri/src/web/handlers/model_fingerprint.rs`、`src/components/model-fingerprint/{model-fingerprint-dialog.tsx,batch-helpers.ts,batch-runner.ts,batch-results-table.tsx,history-panel.tsx,result-panel.tsx}`。支持 API 供应商/自定义接口接入 `/models` 下拉与两段式（轻量探活 → 可用模型 3 组指纹采样）批量测试；支持本地已安装 ACP Agent 通过一次性隔离 `one_shot` 会话发现模型、探活与指纹采样，明确选择的模型未获确认时停止。仅探活的失败项重试仍只探活。一次性会话不录入 Codeg 的正式对话，只尝试清理能确认归属的临时文件，第三方智能体可能保留记录。速测结果另存到脱敏历史 `<data_dir>/lmfpd/history.json`，支持回看详情、删除单条和清空。读写失败时应提示，不能用空列表覆盖不可读的历史。
- **Token 用量增量检查点、块存储、差量写入与 Codex 压缩/分支/子代理缓存**：`src-tauri/crates/codeg-db-schema/src/db/{entities/token_usage_checkpoint.rs,migration/m20261227_000001_token_usage_checkpoint.rs,migration/m20261228_000001_token_usage_checkpoint_block.rs}`、`src-tauri/crates/codeg-core/src/db/service/token_usage_service/{delta.rs,checkpoint_store.rs}`、`src-tauri/crates/codeg-core/src/commands/token_usage.rs`、`src-tauri/crates/codeg-core/src/commands/token_usage/checkpoint_tests.rs`、`src-tauri/crates/codeg-history/src/parsers/{usage_cursor.rs,usage_blocks.rs}`、`src-tauri/crates/codeg-history/src/parsers/codex/{usage.rs,archive.rs,fork_usage.rs,child_usage.rs,main_blocks.rs,worker_cache.rs}`、`src-tauri/crates/codeg-history/src/parsers/claude/usage.rs`、`src-tauri/crates/codeg-history/src/parsers/antigravity/usage_snapshot.rs`、`src/components/token-usage/token-usage-page.tsx`。为 Codex、Claude Code 和 Antigravity 建立脱敏增量检查点与多重集差量落库，支持 Codex `.jsonl.zst` 压缩归档、分支续读与子代理按块增量缓存；会话 `external_id` 就地切换时清理旧检查点与 `watch` 块，子代理按 rollout 身份匹配缓存层，Windows 目录缓存遵循 2 秒年龄保护。
- **输入框顶部图片附件条与发送/插话能力适配**：`src/lib/prompt-images.ts`、`src/components/chat/composer/{use-composer-attachments.ts,composer-image-thumbnails.tsx,attachment-files.ts,from-prompt-blocks.ts}`、`src/components/chat/message-input-attachments.ts`、`src/contexts/acp-connections-context.tsx`、`src/hooks/use-session-feedback.ts`、`src-tauri/src/commands/file_io.rs`、`src-tauri/crates/codeg-work/src/work_task/engine.rs`。图片附件统一展示在输入框顶部同时保留 `@` 行内引用，在正常发送、任务派发及回合中插话引导时按智能体实时能力统一适配图片块。
- **侧栏调宽 rAF 预览与分隔线光标隔离**：`src/hooks/use-panel-width-preview.ts`、`src/app/workspace/layout.tsx`、`src/components/ui/resizable.tsx`、`src/app/globals.css`。拖动侧栏/文件栏分隔线期间以 rAF 预览宽度减少会话重渲染，禁用全局 cursor 注入并隔离分隔线光标防止残留。

### 8.1 0.61.0 同步后的接入点和验证重点

本次以 0.60.0（f82f65ee0）为上次同步内容，个人端含 #161（49043e855）和 #163（55939306b），目标为 0.61.0（5f57781a5）。应用发布版本独立管理。从此版本到 0.62.0 的同步使用 0.61.0 的标签内容作为基线。

| 功能 | 两边行为与整合 | 回归重点 |
| --- | --- | --- |
| 原生驱动和 ACP | Claude Code、Codex、Pi、OpenCode、ZCode 走上游原生驱动，AGY 和其他 ACP 智能体保留协议路径。连接按实例选源，摄取层和前端状态分别见 `codeg-acp/src/driver/` 和 `src/contexts/acp/`。 | 真实驱动有单独的注册过程。用驱动测试替身和 ACP 分别测发送、拒绝、重连、限额和取消，不能仅测默认测试进程。 |
| CLI 升级 | Codeg 托管的原生副本遵循上游兼容清单与自动更新策略。用户安装的 CLI 仍须手动更新。AGY 继续在个人版 ACP 工作流巡检，版本变更须同时更新注册表、最新版本夹具和代理目录的 tested_version。旧 Npx 适配器只留在历史兼容测试里。 | 比较程序路径、来源和旧设置转换，确保使用中会话保持原版本。兼容清单由上游签名发布。个人版保留协议比对和真 CLI 端到端脚本，按需在隔离环境运行，见各自 README。 |
| 会话搜索 | Ctrl+K 先读上游共享索引。深入搜索保留个人版完整可见正文、子会话、角色与时间筛选和按需续查。中途说明只放进程内有界缓存。位置由 `conversation_search_locate` 统一解析，避免把旧回合编号当成消息 ID。 | 一个后台读者。旧记录补建空闲时每 8 条让出 2 秒，有活跃回合时每 2 条让出 5 秒。新结束的回合优先。检查旧正文迁移、没有新内容、原日志丢失、变更和读取失败。关闭上游搜索会清除已存索引，不能把关闭当作暂停。 |
| 历史与用量 | 多段会话采用逐轮智能体和缺段区间。个人版的分块检查点、账单时间、差量写入和外部同步仍需在来源正确时复用。ZCode 共享库按伴随文件指纹整批缓存摘要。 | 切回原账号、回合 ID 重名、子代理补写、同时间戳替换、WAL 轮换、只更新 SHM、无变化零业务写入。额度按实例区分，行归属和公告排期分别验证。 |
| 交接、编辑和恢复 | 上游切换智能体在下一次发送时继续同一会话。个人版独立交接仍生成可预览的续聊并保留双向跳转。编辑目标用 transcript 的 itemId。文件恢复保留独占工作树、预览与过期保护，不能重复执行驱动恢复。 | 原会话不被覆盖、缺段不误恢复、预览后编辑、共享目录、失败回滚、未选暂存文件保持不变。 |
| 审批、委派与监听 | 上游负责请求生命周期。电脑授权仍按连接独立应答。AGY 保留规则建议、用户核对和高危保护。Forge Watch 接回 MCP 和会话完成路径。 | 多卡并发、撤卡、换来源、已答不重发、主动取消、后台唤醒、权限过期和重连。 |
| 界面和性能 | 会话 ID 跨智能体保持稳定。保留休眠例外与等待草稿、活动树、独立交接、输入法与附件、移动焦点、文件查找、三栏合并以及官方托管中继禁用。 | 切换 agent 不卸载原行、重定向草稿不误发、审批唤醒、首发、流式块复用、长历史、手机键盘、触控和中继断线恢复。 |

首次启动新版本会执行数据库迁移，并转换旧版接入设置、程序路径和部分 CLI 配置。升级演练应同时隔离应用数据和测试用户目录，保留旧库和 CLI 配置的可恢复副本。只换回旧可执行文件无法回退这些变化。

#### 0.61 同步后专项复核

- 新建和委派 Codex 会话未选择模式时，允许的情况下沿用 #63，交由自动审核器处理符合条件的审批。不得为此扩大沙盒、覆盖已保存选择、管理员限制或调用方显式模式。测试配置读取失败、原会话续接和一次性生成。
- 应用数据目录的数据库快照不验证 WebView 里的待发消息。旧队列接管、草稿转会话、大图降级、空间不足、重开窗口和后端切换都要测。原图只有一份时，单凭文字落盘成功不能删除原副本。
- 已计费用量在切换会话段后仍需核对子日志。分支切换维持原活动时间，搜索用外部会话 ID 判断重读，并拒绝旧的在途读取结果。避免每次打开时无条件写库。
- Codex 唤醒按会员和时间窗口预约，按当前来源重新确认权限。只传允许的网络配置，带认证信息或歧义的代理设置应明确报错。只有确定限流才允许一次延迟重试。验证用合成账号和测试进程，禁止为测试发送真实唤醒。
- Web、手机和远端带消息 ID 的发送与旧接口使用相同的 16 MiB JSON 上限。常规已上传图片只传引用，另测历史内联图、断连和编辑重发。旧远端未读记录仅按编号保存，不能自动归给当前同号地址。

### 8.2 0.62.0 同步后的接入点和验证重点

此次三方比较使用上游 0.61.0（5f57781a5）、个人版候选（e9e202f2f）和上游 0.62.0（d328f70c3）。下一轮以上游 **0.62.0 标签内容**为基线。同步只前进上游标识。0.61.0-1 的构建候选固定为 `e9e202f2f299d2656e1e29a188f5a24507992d23`，其非发布彩排是 [53028463202](https://github.com/BillZhucn/codeg/actions/runs/53028463202)。同步后的主线即使产品版本仍为 0.61.0-1，文件、迁移和构建产物也已不同，不要拿主线最新提交替代该候选。

| 入口 | 保留的行为和回归场景 |
| --- | --- |
| 会话提问与子智能体 | `ask-conversation-store.ts`、`ask-conversation-panel.tsx`、`kept-ask-tabs.tsx` 统一协调分栏、固定到文件区、拆分和手机显示。沿用旧草稿键。区分显示、已挂载和可后台发送。检查无行首发失败后的手动恢复、多处共享时关闭或休眠一个视图、隐藏时不抢焦点不清未读、深入搜索定位、可逆解除关联和重新挂回。原生子智能体和 Codeg 委派仍分别显示。 |
| 设置和发送 | `held-picks-store.ts`、`use-composer-settings.ts`、`acp/provider.tsx` 共用会话设置和回执。按供应商、模型、依赖选项排序。窗口间只有一个执行者。回合未结束时保留待应用的选择。单次显式覆盖无法应用时，`acp/session_options.rs` 拒发并由调用方回滚。检查新旧回执交错、账号变更、设置失败、图片和输入法。 |
| 消息及交接 | `completed-turn-content.tsx` 和 `build-activity.ts` 支持中断折叠，自动折叠仍显示中途说明、最终回答或答案卡，长历史按需构造步骤。保留手动折叠、Forge Watch 唤醒、跨会话消息、独立交接和助手派发各自的解析与跳转。 |
| 历史、用量和搜索 | `codex_async_questions.rs` 与 `codex/usage.rs` 共享回答匹配规则。只含旧题数、无法核对标题的检查点需要回读，普通检查点仍复用。搜索读取版本 2 处理 Codex、Kimi、ACP 压缩和混合历史。已索引且无已提交切换的 Claude Code、Pi、OpenCode 和 ZCode 会话沿用版本 1 的有效记录。沿用现有节流、失败重试和旧正文保护，禁止先清空再重建。 |
| 连接和更新 | 保留 1.6.7 的 AGY 六平台包和校验值，接入无模型时的重试与拒发、助手后台插话。压缩记录仍按 `TranscriptTarget` 隔离。保留原生提问卡、附加账号登录和 Codex 继承建议开关。CLI 检测优先用户指定的版本命令，再看实际解析到的包。保留 npm 列表 5 秒上限、前缀失败冷却和 Windows Claude 更新目标核对。 |
| 文件和窗口 | `diff-view-mode-prefs.ts` 优先已有共享偏好，缺失时读旧完整对比偏好，不在挂载时写盘。没有偏好时完整视图默认双栏、轻量预览默认内联。保留三栏合并、行号定位和编辑器查找。Windows 保留激活和调整大小的焦点处理，另禁用 WebView2 自带查找栏快捷键。 |

数据库新增第 88 项迁移，旧自定义智能体的 `client_capabilities` 为空，沿用自动能力选择。用 `before_migration.rs` 的两个文件库用例验证 77 → 88 和 77 → 87 → 88、再次启动、备份校验与独立恢复。回退依然要恢复旧数据和对应 CLI 文件。保留第 8.1 节及第 3.1 节的升级、回滚和历史保护约定。

### 8.3 0.62.1 同步后的接入点和验证重点

此次三方比较使用上游 0.62.0（d328f70c3）、个人版主线 0.62.0-1（8460733f7）和上游 0.62.1（014106018）。下一轮以上游 **0.62.1 标签内容**为基线。同步只前进上游标识（`upstreamVersion` / `FORK_UPSTREAM_BASE_VERSION = 0.62.1`），产品版本号维持 `0.62.0-1` 待独立发版。

| 入口 | 保留的行为和回归场景 |
| --- | --- |
| Antigravity 登录、握手与权限规则 | 随上游移除旧 `acp_antigravity_login_*` / `acp_antigravity_sign_out` 端点，接入统一 `agent_auth` 应用内登录与登出流；完整保留个人版 Antigravity 权限规则 / 策略 / 会话规则 6 个 Tauri 命令与 Web 路由、高危守护单测（同步补齐 `resolve_permission_locked` 的 `reason` 参数），以及网关免交互切换 `15s` 超时、服务端 `8s` 缓存刷新上限与 `GOOGLE_SIGN_IN_NOTICE`。 |
| 接入方式、后台登录与保留完整对话 | 接入 `agent_auth` 后台登录托管、`SignInNotices` 通知、添加账号自选配置目录、`sources/own.rs` 登录状态探测，以及 Codex 同目录续接原会话与跨目录「保留完整对话」（`moves/copy.rs`）。`ConnectionManager::DrainingChild` 保留 `instance` 与 `session_id` 以维持 `local_acp_writer` 检测，`disconnect_source` 按 `instance == *source` 精确清扫。 |
| 审批标记、回复连贯与重启恢复 | 接入 Codex 自动审查与扩展批准内联步骤标记（`AnswerOrigin::AutoReview`、`recorded_approval`）、回复中途通知不拆分回复，以及重启中断回合单一恢复提示（`mayHaveBegunTurn`、`historyShowsPrompt`），同时保留画布卡片的 `forgetPrompts` 清理路径。 |
| 智能体版本与工具探测 | Antigravity `1.6.7` 与上游对齐；同步升级 Cursor `2026.12.29-c9d2c23`（含 `request_secret` 工具解析与重试补丁）、Qoder `1.2.9`（Windows 排除 Qoder IDE 的 `qoder.cmd` 误判）、Command Code `1.100.4`（留意其回复末尾可能自带广告）。 |

数据库新增第 89 项迁移（`m20261231_000001_next_keep_all`，为 `conversation_source` 增加 `next_keep_all` 非空布尔列，默认 `false`）。`before_migration.rs` 继续校验从个人版 0.60（77 项）直升与经 0.61（87 项）步进至全部 89 项迁移、再次启动、备份校验与独立恢复，并核对 `next_keep_all` 列就位。回退仍需恢复旧数据与对应 CLI 文件。

## 9. 上游同步防回归与去重检查清单

压缩合入不会保留上游合并提交。先核对 `package.json` 的 `upstreamVersion`、`FORK_UPSTREAM_BASE_VERSION` 和上次同步 PR，对照该上游标签至目标标签的增量，并检查与个人版定制重叠的路径。不要只用共同祖先推断上次同步版本。

每次同步上游版本（如 `fork/sync-upstream-vX.Y.0`）并在合并冲突解决完成后，必须逐项执行以下核查：

- **推送前核对 Actions**。个人仓库的 `.github/workflows/` 只保留 `fork-test.yml`、`fork-release.yml`、`fork-acp-verify.yml` 和 `fork-acp-autopromote.yml`。逐个检查上游新增或变更的工作流，将需要的步骤迁入个人版。只给任务加仓库条件仍会留下跳过记录。运行 `node scripts/verify-fork-metadata.mjs` 核对清单，Fork CI 也会复查。
- **保留发布测试**。把目标上游标签的 `.github/workflows/release.yml` 原样更新到 [upstream-release.yml](../src-tauri/tests/fixtures/upstream-release.yml)，核对两者的 Git blob 一致。该文件只供服务器签名和桌面打包测试读取。个人版语音引擎由 `fork-release.yml` 的 `build-speech` 任务构建，运行 `node src-tauri/scripts/build-speech.mjs --cache-key` 检查缓存输入。

1. **同类能力双实现核查（Overlap / Shadowing Audit）**：当上游以新函数/新结构体实现了与个人版定制语义重叠的能力（例如个人版 `parse_transient_retry_error` vs 上游 `model_call_retry`）时，禁止简单把调用点切到上游实现后保留死代码；必须逐项比对边界场景（格式变体、去重/限长、状态码提取、容错兜底），将个人版更强的逻辑并入上游单一入口，并清理已孤立的旧实现与重复判断。
2. **个人版测试迁入主路径**：同步中若删除或替换了旧字段/旧函数上的个人版单测，必须把其覆盖的真实场景（如 `agy` 的 `transport error (Unavailable, HTTP 503)` 重复文案）迁入新入口的单元与集成单测，避免旧单测测死代码制造“测试全绿但线上退化”的假象。
3. **合并后孤立代码与调用链复核**：冲突解决完成后，针对第 8 节登记的所有定制模块以及本次合并冲突文件，核查个人版新增的 `pub` 符号、分支与守卫是否仍挂在真实主路径上（而非仅被历史分支或自身单测引用）。
4. **定制模块索引同步维护**：每次新增、并入上游入口或退役个人版定制后，同步更新第 8 节速查表，确保下次同步账本准确。
5. **推送前压平同步提交并隔离上游引用**：本地完成三方合并与冲突消解后，使用 `git reset --soft origin/fork/personal` 将同步结果压平为**单条干净的自有提交**再推送建 PR（不要把上游数百个 commit 及其正文中的 `Fixes #NNN`、上游 Issue/PR 链接或 `@mention` 带入 PR 与 Squash 提交；`fork-pr-workflow.mjs push` 默认拦截未压平的 `fork/sync-upstream-*` 合并提交及本地提交中的上游引用，`merge` 始终显式传干净 `--subject`/`--body`）。

## 10. 上游检查命令参考

以下为上游覆盖范围。个人版的重型测试、构建和完整矩阵仅在远程 CI 运行。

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
cargo test --workspace --exclude codeg --exclude codeg-core --exclude codeg-acp --exclude codeg-work --exclude codeg-harness --exclude codeg-personal-agent --exclude codeg-mobile --exclude tauri-plugin-codeg-native --exclude tauri-plugin-codeg-secrets --features codeg-history/test-utils,codeg-extension/test-utils
cargo clippy --workspace --exclude codeg --exclude codeg-core --exclude codeg-acp --exclude codeg-work --exclude codeg-harness --exclude codeg-personal-agent --exclude codeg-mobile --exclude tauri-plugin-codeg-native --exclude tauri-plugin-codeg-secrets --all-targets --features codeg-history/test-utils,codeg-extension/test-utils -- -D warnings
cargo check -p codeg-mcp                       # 单个包：codeg-mcp / codeg-cli / codeg-computer-helper / codeg-history / codeg-extension …
cargo clippy -p codeg-mcp --all-targets -- -D warnings
bash scripts/check-crate-boundaries.sh         # 依赖方向（见下文）与服务器构建不含 tauri
python3 scripts/check_tracing_targets.py       # crates/、apps/ 里的 tracing 宏必须写明原 target（codeg_lib::…）

# 解析器快照评审（输出变化时）
cargo insta review
INSTA_UPDATE=auto cargo test -p codeg-history --features test-utils    # 解析器快照（crates/codeg-history/tests）
INSTA_UPDATE=auto cargo test --features test-utils                     # 根包里的快照
```
