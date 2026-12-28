# Changelog

All notable changes to this project are documented in this file.
Format based on [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/lang/zh-CN/).
While the major version is `0`, breaking changes may land in minor releases.

## [Unreleased]

### Fixed
- `auto-release` now explicitly dispatches `publish.yml` with the created tag; tags pushed with `GITHUB_TOKEN` do not fire `push` workflows. `publish` accepts `workflow_dispatch` with an existing tag input for this path.
- post-publish verification now polls the exact npm version for up to 20 minutes instead of failing after 25 seconds; npm accepts uploads before the version becomes readable.

## [0.7.0-rc.1] - 2026-12-28

### Added
- DSH compatibility automation: `compatibility.json` verified matrix, cloud-side `dsh-watch` workflow (GitHub Releases + npm dist-tags, every 6 hours), isolated real-DSH L1 smoke (`scripts/compat-smoke.mjs`), automatic compatibility issue/report/PR flow, auto-tagging for merged release PRs, and post-publish npm/GitHub Release verification. See `docs/COMPATIBILITY.md`.
- `ci.yml` now runs the real-DSH L1 smoke on Linux and Windows against the latest verified DSH version.
- DSH `0.4.0-rc.1` L1 verification for the `0.7.x` compatibility line; `engines.dsh` widened to `^0.3.0-rc.3 || ^0.4.0-rc.1` so the 0.3.x line remains installable during the support window.

### Changed
- Compatibility policy: permissive `engines.dsh` plus an exact verified matrix; DSH 0.3.x maps to plugin 0.6.x, DSH 0.4.x to plugin 0.7.x, and DSH 1.0+ to plugin 1.0+. Alpha releases are research-only; follow-up target is 24–48 hours.
- No runtime code changes: the relevant DSH 0.4 upgrade guides (Cordis event options, service-key separator, workspace identity, client commands) do not require changes to the bridge's existing host/client surfaces.

## [0.6.5] - 2026-12-19

### Added (documentation only)
- **[USER-MANUAL.md](USER-MANUAL.md) — Chinese user manual** focused on using each DSH workspace after installation:
  - two Feishu bots per group (app bot for inbound/events vs custom webhook bot for outbound notifications), what each enables;
  - post-install checks, safe defaults and the exact permission gates for prompts/list/use vs question answers vs approvals;
  - workspace ↔ group ↔ webhook ↔ docs-folder mapping and cwd longest-prefix isolation;
  - step-by-step per-workspace onboarding: `sync` to seed registered DSH workspaces, `route --create` or existing/custom group via `workspace set --group-name`, adding bots, writing webhook URL/secret only in the panel, testing;
  - explicit warning not to run `route --create` before the workspace mapping exists (pathless synthetic mapping cannot see real workspace sessions);
  - daily commands (`list`, `use N`, `#code`, `N content`, plain text fallback), text answers/approvals and timeout rules, per-workspace document archiving (`doc-push`, `doc-backfill`, `doc-list`, `doc-smoke`);
  - multi-workspace example, change/removal management, upgrade workflow, troubleshooting table, security/backups and 0.6.x limitations, plus CLI/config/panel quick reference.

### Changed
- README links the user manual, documents the Host-vs-standalone-CLI `Config.cliPath` / `LARK_CLI_PATH` behavior and expands update guidance (registry UI Versions, CLI exact-version add, tarball/link reinstall, official plugin matching DSH).
- `INSTALL-WITH-AI.md` prompts now target 0.6.5, link the per-workspace manual and explain the Host-vs-CLI CLI-path resolution when verifying.
- `package.json` / `check-pack` include and require `USER-MANUAL.md` (25 files in the tarball). No runtime code, Config schema or test logic changes.

## [0.6.4] - 2026-12-19

### Changed (documentation only)
- **Install prerequisites made explicit**: `dsh-lark-bridge` does not bundle, install or download `lark-cli`. README now explains both supported ways to make it available — install the official `@deepseek-ai/dsh-feishu` matching the DSH version (recommended; reuses its pinned `@larksuite/cli`, CLI binary, account UI and `feishu` skill), or bring a manual `lark-cli` and set `Config.cliPath`/`LARK_CLI_PATH` to the absolute executable path. It documents the resolver order (no `PATH` scan), webhook-only fail-soft behavior, verification commands and "one lark-cli only" guidance.
- Added [`INSTALL-WITH-AI.md`](INSTALL-WITH-AI.md): copy-ready Chinese and English prompts for an AI agent to inspect/back up the target profile, install prerequisites and the bridge, configure safe defaults, verify, and report manual steps without handling secrets.

No runtime code, configuration schema, test or tarball-functionality changes in this release.

## [0.6.3] - 2026-12-18

### Added
- **Timeout UX for Feishu answers/approvals**: when `answerTimeoutMs` elapses, the bridge posts a clear `等待回答/授权超时` notice in the group and returns to the DSH Web wait. A late bare reply (`1`, `允许`, plain text) within the following 10 minutes is answered with a timeout notice and is **not** forwarded as a prompt or session-selection command; explicit `list`, `use N`, and `#<session-code> …` targets still work. Default `answerTimeoutMs` remains 600000 ms (10 min).
- `/lark-notify status` and the startup log now surface a `skillConflict` hint when a pre-0.6 filesystem skill named `dsh-lark-bridge` shadows the bundled guide (with source/provider/locator). The plugin only reports the conflict and never modifies or deletes user skill files.

### Changed
- README documents answer timeouts/late replies, the old-skill collision cleanup, and DSH `0.3.0-rc.4` compatibility (rc.3 and rc.4 both verified; `engines.dsh: ^0.3.0-rc.3` accepts both).

## [0.6.2] - 2026-12-18

### Fixed
- **Real Feishu Q&A and approval interception on DSH 0.3.0-rc.3**: `user-questions/request` and `approval/request` are agent-scoped waterfalls whose shipped Web answerer is an earlier listener that does not call `next()` once it accepts a request. The bridge now registers both listeners with `{ global: true, prepend: true }` so Feishu gets the first chance while the handler still races `next()` for Web answers. Previously a Feishu reply such as `@bot 1`, `@bot 允许` or `@bot 拒绝` was never treated as a pending answer and could be reported as an empty instruction/prompt.
- **Farewell notification (`goodbye`)**: reading the root state via `ctx.root` is rejected by Cordis 0.3 without an inject declaration, so `rootActiveState` was always undefined and the goodbye template never fired on shutdown. The plugin now walks the `ctx.fiber.parent` chain (`rootFiberStateOf`) and sends `👋 DSH 已正常退出` on graceful Host unload.
- **Status version**: `buildStatus()` / `/lark-notify status` now report the installed package version instead of the hard-coded `0.6.0`.

## [0.6.1] - 2026-12-18

### Fixed
- **Real-session continuation on DSH 0.3.0-rc.3**: optional services (`agents`, `sessionController`, `sessionTitle`, `workspaceRegistry`, etc.) are now captured through per-service `ctx.inject` scopes instead of direct Cordis context reads, which DSH 0.3 rejects with `cannot get property "…" without inject`. `BridgeService.install()` no longer replaces its service-access facade with the raw context. This restores active-session `list`, `use`, `#会话码` prompt injection, `fallbackToLiveSession`, session titles and workspace lookups in a real Host; previously `list` always reported no active sessions. Adds a strict-Cordis regression test.

### Changed
- README clarifies that in `inboundMode: mentions`, **every** inbound message (including `list`, `use N` and `#会话码 …`) must mention the app bot.

## [0.6.0] - 2026-12-17

### Changed
- Rewritten as a pure-JavaScript, no-build DSH bundle targeting **DSH 0.3.0-rc.3** and Node `^24.22.3 || >=26.13.1` (`engines.dsh: ^0.3.0-rc.3`).
- `Config` now holds the v0.6 schema: 30 top-level fields (27 non-deprecated + 3 deprecated `channels`/`cards`/`cardRecheckMs`), with a volatile `categories` object of 12 notification categories (11 enabled; `watchdog` deferred to 0.7).
- Webhook URL/signing secret moved out of `workspaces.json` and `Config.channels[]` into DSH credentials (`lark-bridge` scope, SHA-256-derived binding keys); the settings panel is the only secret entry point and is write-only.
- Settings UI is a pure-JS client page registered at `plugins.bundle.config` key `dsh-lark-bridge`, backed by the owner-only `/lark-bridge` Connection RPC channel.
- Safe defaults: `inboundMode: mentions`, empty `allowedSenderIds` fail-closed, `allowPromptInjection: false`, `answerApprovals: false`, `includeFinalAnswer: false`; `cards` is deprecated and ignored.
- CLI: removed `webhook set`, `route --webhook`, and `workspace set --webhook-url/--webhook-secret`; added outbox-backed `workspace set`/`route`/`init`/`sync`, redacted `--json`, real `doc-smoke`, manual `doc-backfill`, and `migrate-capture`.

### Added
- Notification engine: permission, question, error, complete, stop:blocked, stop:max-tokens, stop:aborted, stop:interrupted, retry, stall, goodbye, per-category templates/timings, grace/debounce/idle-grace/throttle denoise, `forked` and subagent filtering.
- Outbox v2.2: immutable CLI requests, generation-fenced claims with atomic exclusive creation, generation-aware terminal writes/cleanup, owner-lock takeover, TTL/attempt limits, replaceable latest-wins, bounded result GC.
- Migration from v0.5: `install.sh --migrate` capture (bundle/profile/home/overlay), plaintext-to-credentials migration preserving `docFolderToken` and route fields, per-key restart-safe migration state, security fail-closed while pending, residual backup reporting.
- Document archive helpers and embedded bundled skill provider (no global skill writes).
- `route --create` provisioning: match/create the private Feishu group (inviting the app bot), ensure the `DSH-<serverLabel>` Drive root and workspace folder chain (nested paths supported), queue the Host binding for synthetic route-created workspaces, and roll back newly created resources on failure (`--keep-partial` skips rollback). Native document creation now runs against a real per-workspace `docFolderToken`. Failed group rollback depends on the user identity carrying `im:chat:delete`, which the current official lark-cli login may lack; the CLI reports any leftover group explicitly.
- `sync` now performs read-only lark-cli discovery (exact-name group search + Drive root/workspace-folder lookup) for mapped workspaces and queues discovered non-secret fields as one Host-applied `sync` request (`--dry-run` reports only). `doc-smoke` now exercises the real `docs +create` chain against a mapped workspace folder (`--dry-run` previews without creating) and queues its notification through the outbox.
- New release pipeline docs/workflows: read-only gate + privileged publish job split, PR provenance scoped to `main` with pagination, strict SemVer dist-tags, prerelease-aware GitHub Releases, same-tarball reuse on rerun, relative-path sha256, tarball smoke test and `check-pack` assertions.

### Removed
- TypeScript/vitest build and old `src/` implementation (v0.3 notifier architecture).
- CLI polling, user-identity message polling, app-bot fallback/p2p targets, interactive card callbacks, and the `~/.agents/skills` / `~/.local/bin` install-time writes.

## [0.3.0-beta.0] - 2026-08-17

### Added
- Workspace/project info in every notification. The default templates now
  carry a `工作区: {workspace}` line (dropped when the workspace cannot be
  resolved, so no empty-label noise).
- New common template variables: `{workspace}`/`{workspaceTitle}`
  (workspace registry title, falling back to the session `header.cwd`
  basename), `{workspacePath}` (workspace path, falling back to `cwd`), and
  `{cwd}` (session working directory).
- `WorkspaceIndex` (`src/workspace.ts`): an optional, best-effort
  session → workspace index rebuilt from `ctx.workspaceRegistry.list()` on
  install and on the periodic engine tick (60s). When the registry is absent
  (minimal custom profiles), the plugin falls back to `header.cwd`; when both
  are missing the workspace line is omitted.
- `/lark-notify status` diagnostics gained the resolved-workspace count.
- Per-workspace routing (`src/routing.ts`): each workspace can bind its own
  notification target (one Feishu group per project) via `/lark-notify route`
  (guided capture: message the bot from the target group) or the `routing`
  list in the Web settings panel / `config.routing` YAML. Matching prefers the
  workspace title, then falls back to the path (renames don't break routing);
  unbound workspaces fall back to the global default target.

## [0.2.0-beta.1] - 2026-08-17

### Added
- Phase 2A: complete "DSH stopped working = always notified" coverage
  (roadmap docs/09 §7.1).
  - `complete` category: notifies when the agent goes idle after a
    `completed` turn, with an idle grace window (default 5s) that filters
    goal auto-continuation and `/loop` followups; throttled per session
    (default 30 min).
  - `stop` category family via the same idle model: `stop:blocked` (detail
    from the latest `update_goal` `blocked_reason`), `stop:max-tokens`,
    `stop:aborted` (`user`/`parent` causes suppressed), and
    `stop:interrupted`.
  - `retry` category: backoff notifications from `llm/retry` events with an
    attempt threshold (default 2) and per-session interval throttle.
  - `stall` category: periodic scan that notifies when a running agent
    produces no events for `stallMs` (default 10 min), with repeat reminders
    (default 60 min).
  - `goodbye` farewell notification on normal exit, sent only when the whole
    application tree unloads (plugin HMR/reload stays silent).
  - Process-death watchdog: in-process heartbeat file
    (`watchdog.heartbeatFile`) plus the external supervisor
    `scripts/lark-watchdog.mjs` (loop or `--once` cron mode) that alerts
    through lark-cli when the heartbeat goes stale.
- Engine now observes the second data source `agent/status` (idle grace race
  per session) and runs a periodic category tick; `notifyNow` throttle keys
  are namespaced per category.
- `/lark-notify status` now lists enabled notification categories and the
  idle/tracked-session diagnostics.
- New per-category config and templates for complete/stop/retry/stall plus
  `goodbye`/`watchdog` sections (all defaulted by the Schemastery schema).

### Changed
- `Category` seam extended with optional `agentStatus`/`onIdleSettle`/`tick`
  callbacks (V1 contract unchanged); stall/stop categories are factories so
  plugin reloads never share stale session state.
- The idle-model categories (complete/stop family) skip subagent child
  sessions (`header.origin === 'subagent'`): a subagent finishing is not
  "DSH stopped working".
- devDependencies: added `@deepseek-ai/dsh-agent`, `dsh-scope`,
  `dsh-llm-retry` and their type-only transitive links (all harness sources,
  type-level usage only).

## [0.1.1-beta.1] - 2026-08-14

### Changed
- Release pipeline only: npm trusted publishing (GitHub OIDC + SLSA
  provenance) and automatic `next` dist-tag for prerelease tags. No
  user-visible changes.

## [0.1.0] - 2026-08-14

### Added
- First release: real-time Feishu/Lark notifications when a DSH session pauses
  for user interaction.
- Three notification categories with per-category templates: permission asks
  (`permission`), model questions (`question`, including plan-mode reviews),
  and fatal turn errors (`error`, throttled to once per 5 minutes per session).
- Notification channels: p2p chat (`chatId`) and direct user (`userId`).
- `/lark-notify` command family: `setup` (interactive first-run capture of the
  bot's p2p chat), `test`, and `status` (one-shot diagnostics).
- DSH Web settings section `lark-notify` (chatId/userId/dryRun, live apply).
- `dryRun` mode and full template-variable support; fail-soft behavior when
  `lark-cli` is missing or delivery fails.

### Changed
- Declared no runtime dependency on `@deepseek-ai/dsh-settings`: the settings
  namespace brander is now an inlined parity copy of the upstream helper
  (the package remains a dev/type-only dependency).
- Added npm publish metadata (`keywords`, `repository`, `publishConfig`,
  `packageManager`), LICENSE, and release gates (`prepublishOnly`).

[Unreleased]: https://github.com/leo-lab-2026/dsh-lark-bridge/compare/v0.3.0-beta.0...main
[0.3.0-beta.0]: https://github.com/leo-lab-2026/dsh-lark-bridge/releases/tag/v0.3.0-beta.0
[0.2.0-beta.1]: https://github.com/leo-lab-2026/dsh-lark-bridge/releases/tag/v0.2.0-beta.1
[0.1.1-beta.1]: https://github.com/leo-lab-2026/dsh-lark-bridge/releases/tag/v0.1.1-beta.1
[0.1.0]: https://github.com/leo-lab-2026/dsh-lark-bridge/releases/tag/v0.1.0
