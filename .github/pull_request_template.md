## 用户可见变更（中文摘要）

<!-- 用普通用户能看懂的中文简要说明本次改动对使用体验的影响；发版时将汇总进 FORK_CHANGELOG.md 并附带 PR 号 -->
-

## 技术改动明细

-

## 验证与测试

- [ ] 本地轻量检查：`node scripts/verify-fork-metadata.mjs`
- [ ] 本地轻量检查：`node scripts/verify-disk-io-guardrails.mjs` & `node --test scripts/verify-disk-io-guardrails.test.mjs`
- [ ] 本地轻量检查：`node --test scripts/generate-fork-updater-manifest.test.mjs` & `node --test scripts/with-fork-gh.test.mjs`
- [ ] 前端检查（本地 `pnpm lint .` / 定向单测，完整 `pnpm test` & `pnpm build` 交由远程 CI，如涉及）
- [ ] 后端检查（本地静态脚本，完整 Linux + Windows `cargo test` / `cargo clippy` 交由远程 CI，如涉及）

## AI 协作信息

- **Agent 工具**：<!-- 如 Antigravity / Claude Code / Codex -->
- **使用模型**：<!-- 如 Gemini / Claude / GPT -->
