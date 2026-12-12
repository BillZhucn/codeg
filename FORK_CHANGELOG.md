# Codeg Personal Fork Changelog

## Versioning Policy

- Upstream releases track `spacering-net/codeg` (`vX.Y.0`).
- Personal fork builds always increment the patch version (`vX.Y.1`, `vX.Y.2`, ...) on top of the synced upstream release (for example: upstream `v0.54.0` -> fork `v0.54.1`; the next fork release on this base -> `v0.54.2`; next upstream `v0.55.0` -> fork `v0.55.1`).
- Every fork release updates `package.json`, `src-tauri/tauri.conf.json`, `src-tauri/Cargo.toml`, all 15 workspace member entries in `src-tauri/Cargo.lock`, and this changelog, then publishes a GitHub Release under `BillZhucn/codeg`.

---

## v0.54.2 (2026-12-11)

Base: `v0.54.1` (`33139c8`).

### Changes
1. **Codex Subscription Usage Fix (`ownership.rs`)**
   - Updated `codex_ownership` in `src-tauri/crates/codeg-acp/src/usage_limits/ownership.rs` so `model_provider = "custom"` (written by OpenAI Codex Desktop) with `[model_providers.custom]` `requires_openai_auth = true`, no `env_key`, and a default/OpenAI `base_url` resolves to `Ownership::Subscription(UsageSource::Codex)` instead of `NotApplicable::ApiKey`.
   - Added unit tests covering `requires_openai_auth = true` custom provider lookup and rejection when custom proxy `base_url` or `env_key` is configured.
2. **Clear `5h` vs `All week` (`7d`) Quota Window Distinction**
   - Updated bottom status bar capsules (`status-bar-summary.tsx`) to display both the 5-hour session window (`5h`) and weekly window (`7d` / `周`) with distinct color-coded period badges instead of collapsing to a single unlabeled percentage.
   - Added distinct `5h` / `All week` (`全周`) / `30d` period badges on `WindowBar` rows inside the usage popover and Limits page (`usage-limit-card.tsx`), plus full 10-locale translations and unit test coverage.
3. **File Workspace Session Grouping & Quick-Close (`file-workspace-tab-bar.tsx`, `workspace-context.tsx`)**
   - Attributed opened files, diffs, and browser tabs to the conversation session (`openedByTabId`, `openedByConversationId`, `openedByAgentType`, `openedBySessionTitle`) that opened or activated them.
   - Added batch-close `closeFileTabsByIds` (supporting both global and per-folder tab scopes with single dirty confirmation and reopen history).
   - Added a session-grouped Open Files (`Layers [N]`) popover in `FileWorkspaceTabBar` to close all files from a specific session or keep only the current session's files, a one-click Close All (`X`) button on the strip, and context menu actions ("Close session files" / "Close other sessions' files").
4. **Codex-Style Folder Session Preview (`sidebar-conversation-grouping.ts`, `sidebar-conversation-list.tsx`)**
   - Capped expanded folders in the sidebar to `FOLDER_PREVIEW_SIZE = 5` most recent conversations by default (while keeping any active tail conversation visible).
   - Added a virtualized `"Show more (N)"` / `"Show less"` row (`kind: "folder-more"`) per capped folder, automatic reveal in `scrollToActive`, reset in `collapseAll`, 10-locale translations, and unit tests.
5. **Legacy Overlay Removal**
   - Stopped and removed the standalone `CodegQuotaBar` overlay (`C:\Users\billz\.codeg-quota-bar` and `HKCU\...\Run\CodegQuotaBar`) now that quota pills and auto-sync are native to Codeg.
6. **Fork CI/CD Workflow (`fork/*` -> `fork/personal` + Tag Releases) & Dual GitHub Update Notifier**
   - Added `.github/workflows/fork-test.yml` to run Linux frontend/Rust CI automatically on pushes and PRs from feature branches into `fork/personal`.
   - Replaced `fork-windows.yml` with tag-triggered `.github/workflows/fork-release.yml` (`push` tags `v*.*.*` plus `workflow_dispatch`) that extracts changelog release notes, builds Windows x64 NSIS (`codeg_<ver>_x64-setup.exe`), generates `SHA256SUMS.txt`, and publishes directly to `BillZhucn/codeg` Releases.
   - Replaced signed `latest.json` polling with dual GitHub Releases checks (`check_fork_updates` / `check_app_update` in `src-tauri/src/update/version.rs`): notifies when `spacering-net/codeg` publishes an upstream release newer than the synced fork base (`0.54.0`) with full changelog notes, and offers direct GitHub `.exe` download links when `BillZhucn/codeg` publishes a newer fork release.

---

## v0.54.1 (2026-12-11) — First Personal Fork Release

Base: upstream `spacering-net/codeg` `v0.54.0` (`83bce04`).

### Synced Upstream `v0.54.0` Changes
- **Codeg Extensions** (enabled by default in Harness -> Discover & Extensions), including extension authoring templates (`frame` React 19 UI kit template, `codeg-cli extension unlink`) and no-op status bar / panel delta broadcast deduplication.
- **Antigravity CLI 1.5.28**: fork a conversation from any selected historical assistant turn (`#1477`).
- **Claude Code adapter 0.117.0**: improved subscription limits auto-refresh and overlap handling (`#1476`).
- **OpenCode 2.5.1**, **Kimi Code 2.10.0**, and full-width MCP server detail layout.

### Personal Fork Customizations
1. **Orca-Style Bottom Status Bar Usage Pills & Antigravity Auto-Refresh**
   - Enabled background auto-refresh for `UsageSource::Antigravity` (`RefreshMode::Auto`, `>= 15` min interval) and set credential home fingerprint (`Some(location.report_id())`) so transient errors preserve cached figures instead of clearing them.
   - Upgraded the bottom status bar usage capsule with status indicator dot, agent icon, short name (`Codex` / `Claude` / `AGY` / ...), mini progress bar, compact credit fallback (`55.4k cr` when remaining hits `0%`), cached stale fallback, wider popover (`24rem`), up to `4` windows per account, inline Used/Left toggle, manual Refresh button, and `reset_credits`/balance display.
2. **Ask Drawer Resize, Expand, Split-Tab (Keep Linked) & Re-Link (`attach_ask_conversation`)**
   - Added left-edge drag-to-resize (`localStorage` persisted under `codeg.askDrawer.width`, default `720px`) and full-width expand toggle inside the Ask drawer.
   - Added "Open in split tab (keep linked)" (`splitTab(..., "right", { move: true })`) without converting the ask into an unrelated root conversation.
   - Added full-stack `attach_ask` DB/RPC/HTTP API and UI actions (Ask drawer header + sidebar conversation context menu) to re-link previously unlinked conversations back under a parent conversation, with live root/subtree store convergence and 10-locale translations.
3. **Antigravity Edit-Earlier-Message Fallback (Edit-via-Fork)**
   - Preserved native `_session/rewind` editing on Claude/Codex/DeepSeek and enabled editing user turns after the first on fork-capable agents without rewind (such as Antigravity) by forking from the nearest preceding assistant turn (`acpFork`), refreshing the forked timeline, and resending the edited text and images.
4. **Built-In External CLI Auto-Sync Task**
   - Added background Tokio task (`src-tauri/src/auto_sync.rs`, default `120s` interval after `25s` startup delay, configurable or disabled via `CODEG_AUTO_SYNC_INTERVAL_SECS=0`) scanning non-chat folders with `import_local_conversations_core` (`DeletedPolicy::Skip`) so sessions continued in external CLIs appear automatically without resurrecting deleted rows.
5. **Claude Duplicate Reply Guard**
   - Added `filterDuplicateBackgroundTurns` in `conversation-runtime-store.ts` to suppress duplicate assistant turns arriving across both live `localTurns` and watcher `backgroundTurns` within a `120s` window.
6. **Updater Safety & Fork CI**
   - Pointed `src-tauri/tauri.conf.json` updater endpoints to `BillZhucn/codeg` and set `createUpdaterArtifacts: false` so upstream releases cannot overwrite custom builds.
   - Added `.github/workflows/fork-windows.yml` running Linux frontend/Rust verification gates in parallel before building the Windows x64 NSIS installer.
