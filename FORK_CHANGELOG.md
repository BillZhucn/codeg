# Codeg Personal Fork Changelog

## Versioning Policy

- Upstream releases track `spacering-net/codeg` (`vX.Y.0`).
- Personal fork builds always increment the patch version (`vX.Y.1`, `vX.Y.2`, ...) on top of the synced upstream release (for example: upstream `v0.54.0` -> fork `v0.54.1`; the next fork release on this base -> `v0.54.2`; next upstream `v0.55.0` -> fork `v0.55.1`).
- Every fork release updates `package.json`, `src-tauri/tauri.conf.json`, `src-tauri/Cargo.toml`, all 15 workspace member entries in `src-tauri/Cargo.lock`, and this changelog, then publishes a GitHub Release under `BillZhucn/codeg`.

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
