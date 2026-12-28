# dsh-lark-bridge

Feishu/Lark bridge for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (DSH): receive real-time notifications in Feishu groups, continue DSH sessions from a group, answer questions/approvals, and archive documents into Feishu Drive.

This is the 0.6/0.7 compatibility line: **plugin 0.6.x targets DSH 0.3.x**, and **plugin 0.7.x targets DSH 0.4.x**. Verified: DSH `0.3.0-rc.3`/`rc.4` at L2, `0.3.0-rc.5` at L1, and `0.4.0-rc.1` at L1. Node.js 24.22.3+.

**After installation:** see the **[中文用户手册 / Chinese user manual](USER-MANUAL.md)** for step-by-step per-workspace setup (`sync` → `route` → Feishu bot/webhook → permissions → verification), daily use, multi-workspace rules and troubleshooting.

## Features

- **Notifications (12-category model, 11 enabled in 0.6)**: permission asks, questions, errors, completion, target blocked, max tokens, aborted turns, interrupted turns, model retries, stalls, and whole-tree goodbye. The process-death watchdog is deferred to 0.7.
- **Denoise**: grace windows for questions/approvals, idle grace for completion/stop attribution, per-category debounce and throttle, `forked` suppression, subagent filtering.
- **Templates**: per-category templates with documented variables; all default templates are in the plugin Config and editable.
- **Continue sessions**: mention the bot in a bound group and send a message, `list` sessions, pick `use N`, or address `#<session-code>`. In `inboundMode: mentions`, **every** inbound message — including `list`, `use N` and `#会话码 …` — must mention the app bot. Messages are injected through DSH's `sessionController.prompt`.
- **Answer from Feishu**: pending `ask_user_question` prompts can be answered in the group; approvals can be enabled explicitly (default is to approve in DSH Web). Answer within `answerTimeoutMs` (default 10 minutes); timeout and late-reply behavior is described under [Answer timeouts and late replies](#answer-timeouts-and-late-replies).
- **Per-binding webhook credentials**: workspace and legacy channel bindings have separate write-only webhook URL/signing secret stored in DSH credentials, never in Config, `workspaces.json`, logs or CLI output.
- **Settings panel**: pure-JS client page in **Plugins → dsh-lark-bridge** for behavior/template toggles and per-binding webhook set/test/clear.
- **CLI and documents**: local Markdown archive, native Feishu document creation via lark-cli, pending-ops outbox for Host-side delivery, read-only status/diagnostics.

## Requirements

- DeepSeek Harness `0.3.x` or `0.4.0-rc.x` (`engines.dsh: ^0.3.0-rc.3 || ^0.4.0-rc.1`). Use plugin `0.6.x` for DSH `0.3.x`, or the `0.7.x` preview for DSH `0.4.x`. Exact verified versions and evidence: [compatibility matrix](https://github.com/leo-lab-2026/dsh-lark-bridge/blob/main/docs/COMPATIBILITY.md).
- Node.js `^24.22.3 || >=26.13.1`.
- **`lark-cli` is not bundled or installed by this plugin.** For event intake, group/folder routing (`route`), native Feishu documents and other CLI-backed features, first make `lark-cli` available via either the official Feishu plugin (`@deepseek-ai/dsh-feishu`) matching your DSH version or a manual `lark-cli` + `Config.cliPath`/`LARK_CLI_PATH`. See [lark-cli prerequisite](#lark-cli-prerequisite-official-plugin-or-manual). Webhook notifications can work without lark-cli once bindings/credentials exist.

## Install

Recommended order:

1. Confirm the target DSH profile and back up its profile/DSH data before changing a real or in-use profile.
2. Make `lark-cli` available (optional for webhook-only use): install the official `@deepseek-ai/dsh-feishu` matching your DSH version, or install `lark-cli` manually and configure `cliPath`/`LARK_CLI_PATH`.
3. Install the version for your DSH line:
   - DSH `0.3.x`: **`dsh-lark-bridge@0.6.5`** (npm `latest`).
   - DSH `0.4.0-rc.1`: **`dsh-lark-bridge@0.7.0-rc.1`** (npm `next` preview).
4. Restart/reload if needed and verify with `dsh-feishu status --json` and `/lark-notify status`.
5. Configure webhook URL/secret in the plugin panel (write-only), set `allowedSenderIds`, add bindings, and send a test notification.

From the plugin manager UI: **Plugins → Add plugin → `dsh-lark-bridge@0.6.5`** for DSH 0.3.x, or `dsh-lark-bridge@0.7.0-rc.1` for DSH 0.4.0-rc.1.

```sh
dsh plugin --profile <name> add dsh-lark-bridge@0.6.5
# DSH 0.4.0-rc.1 preview:
dsh plugin --profile <name> add dsh-lark-bridge@0.7.0-rc.1
# offline tarball (after verifying its sha256):
dsh plugin --profile <name> add /abs/path/dsh-lark-bridge-0.6.5.tgz
dsh plugin --profile <name> add /abs/path/dsh-lark-bridge-0.7.0-rc.1.tgz
```

The bundle inserts the Host row `id: lark-bridge` (`dsh-lark-bridge`) with the safe default `inboundMode: mentions`. Its client entry is exported as `./client` and registers `plugins.bundle.config` for key `dsh-lark-bridge`.

### lark-cli prerequisite (official plugin or manual)

`dsh-lark-bridge`'s package has no `@larksuite/cli` dependency and runs no install/download script. It looks for `lark-cli` in this order: `Config.cliPath` → `LARK_CLI_PATH` → an already installed `@larksuite/cli` package visible to Node module resolution → unavailable. It does **not** scan `PATH` and does **not** run `npm install`/download lark-cli for you.

Choose one:

1. **Recommended — official Feishu plugin.** Install `@deepseek-ai/dsh-feishu` matching your DSH version through the DSH plugin page (for DSH `0.3.0-rc.4`, use `@deepseek-ai/dsh-feishu@0.3.0-rc.4`; for `0.3.0-rc.3`, use `0.3.0-rc.3`; for `0.4.0-rc.1`, use `@deepseek-ai/dsh-feishu@0.4.0-rc.1`). The official package installs a pinned `@larksuite/cli`, downloads/validates the `lark-cli` executable, supplies the account-connection UI and the `feishu` skill. Approve its install script/binary download when prompted (plugin page **allow scripts and retry**, or the plugin-manager equivalent) and connect your Feishu account in its plugin page. Then install `dsh-lark-bridge` and restart/reload the Host or plugin so the bridge can detect the CLI. The official package's npm `latest` tag may lag behind; prefer the plugin-page update or an explicit version/`next` tag rather than `latest`.
2. **Manual — bring your own lark-cli.** Install `@larksuite/cli` (allowing its install script to download the native binary) or obtain an official `lark-cli` release, then set `Config.cliPath` or `LARK_CLI_PATH` to the **absolute path of the executable** (not a directory or bare command name). Restart/reload the plugin/Host after setting it. Note: `Config.cliPath` is used by the Host; standalone maintenance commands (`dsh-feishu status/route/sync/doc-*`) resolve `LARK_CLI_PATH` or the `@larksuite/cli` package, so also export `LARK_CLI_PATH` in the terminal running those commands when you use a manual CLI.

Do not install a second `lark-cli` "for the bridge": one CLI installed by the official plugin is reused by both plugins. Verify:

```text
dsh-feishu status --json    # standalone CLI resolver: expect cli.configured: true (env/package; Config.cliPath is Host-side)
/lark-notify status         # DSH slash command: expect lark-cli: ... (use this to confirm Config.cliPath / Host-side CLI)
```

If neither prerequisite is available, the plugin still loads and can deliver notifications to already-configured webhook bindings, but `route`, event consumption, native document creation/backfill and other CLI-backed features fail soft (`cli.configured: false`).

### Install with an AI agent

[`INSTALL-WITH-AI.md`](INSTALL-WITH-AI.md) contains copy-ready prompts (Chinese and English) for an AI agent with shell access. The agent is instructed to check the DSH version, confirm and back up the target profile, make `lark-cli` available (official plugin first, or manual absolute path), install/update `dsh-lark-bridge`, configure safe defaults, verify with read-only checks, and report manual steps. You still confirm the real profile and enter webhook URL/secret only in the write-only plugin panel; never paste secrets into the AI chat. For connecting each workspace after installation, point the agent to [`USER-MANUAL.md`](USER-MANUAL.md) (or ask it to follow that manual's workspace section).

Raw prompt on `main`: <https://raw.githubusercontent.com/leo-lab-2026/dsh-lark-bridge/main/INSTALL-WITH-AI.md>

## Configure

Open **Plugins → dsh-lark-bridge** or run `/lark-notify status`.

Safe defaults out of the box:

- `inboundMode: mentions` (only messages locally verified as mentioning the bot are accepted);
- `allowedSenderIds: []` — **fail-closed**: no Feishu user can drive a session or answer until you add their `open_id`;
- `allowPromptInjection: false` — must be enabled together with a non-empty allowlist;
- `answerApprovals: false` — approvals return to DSH Web unless you explicitly enable them;
- `includeFinalAnswer: false` — complete/stop notifications contain no final answer or user/assistant conversation text.

Behavior and notification settings are stored in the plugin's `Config` (profile patch / config editor). Webhook URL and signing secret are entered **only** in the plugin settings panel and stored as `lark-bridge`-scoped `grant` records in DSH credentials (keys derived from binding IDs with a SHA-256 digest). They are write-only and never returned by the panel, CLI, logs or errors.

For each group you want to reach:

1. Match or create the group, docs root and workspace folder with `dsh-feishu route <group> [folder] [--create]`, or write a non-secret mapping with `workspace set`. `route` alone only matches existing groups/folders; `--create` creates the private group (inviting the app bot) and ensures the Drive folder chain under `DSH-<serverLabel>` using the user's lark-cli identity. With one argument, group and workspace folder share the name; with two, the second argument is a folder path and may be nested with `/`. The Host then applies the queued binding. A folder can also be created first in Feishu Drive and passed as `docFolderToken`; documents require this per-workspace folder.
2. Add a custom bot to the Feishu group (Feishu has no API to create/read custom bot webhooks).
3. Open the plugin settings page, enter that binding's webhook URL/secret, save, and use **Test**.

### Answer timeouts and late replies

`answerTimeoutMs` defaults to **600000 ms (10 minutes)** and bounds how long the bridge waits for a Feishu reply to a question or approval. When it elapses:

- the bridge posts a `⏰ 等待回答/授权超时` notice in the group and stops treating the request as pending for Feishu; the question/approval remains on the DSH side (fallback to DSH Web), so answer it there or start a new turn/request;
- for the next **10 minutes**, a late non-command message in that group (for example a bare `1`, `允许`, `拒绝`, or plain answer text) receives a `飞书等待…已超时，刚才的消息未转发` notice and is **not** forwarded as a prompt or numeric session selection;
- explicit routes — `list`, `use N`, and `#<session-code> …` — remain usable and clear the expired state.

In `inboundMode: mentions`, every reply, including `1`, `允许`, and `拒绝`, must mention the app bot. Raise `answerTimeoutMs` if you need a longer reply window; do not rely on late Feishu replies after the timeout notice.

## CLI

Run with an absolute bundle path and an interpreter satisfying `engines.node`:

```sh
<node-24.22+> /abs/path/to/node_modules/dsh-lark-bridge/bin/dsh-feishu.mjs status --json
```

Commands: `status`, `webhook status`, `workspaces`, `workspace set`, `route [--create]`, `init`, `sync`, `doc-push`, `doc-backfill`, `doc-list`, `doc-smoke`, `migrate-capture`, `health`.

- The CLI never reads credentials and never accepts webhook URL/secret arguments (`webhook set`, `route --webhook`, `workspace set --webhook-url/--webhook-secret` are removed and fail explicitly).
- `--json` output is redacted; it never prints webhook URLs or secrets.
- `workspace set`, `route`, `init`, `sync` and document fallbacks write immutable requests into `<dataDir>/pending-ops/requests/`; the Host consumes them within a few seconds.
- `route --create` rolls back newly created folders and groups if a later step fails; pass `--keep-partial` to keep them. Folder rollback uses `drive +delete`; group rollback needs the user identity to carry `im:chat` / `im:chat:delete` OAuth scopes, which the current official lark-cli login may not include — in that case the CLI reports the leftover group for manual deletion.
- `sync [--dry-run]` performs **read-only** lark-cli discovery for already-mapped workspaces: exact-name group search (`im +chat-search`), plus `drive files list` lookup of the `DSH-<serverLabel>` root and each workspace folder; discovered non-secret fields are queued as one `sync` request for the Host to persist (`--dry-run` only reports). On a fresh Host with no mapping yet, it first queues the Host registry seed and waits briefly so the same invocation can discover; if the Host is not running, run it again after the Host is up.
- `doc-smoke [workspace] [--dry-run]` is a real document-chain check: it invokes lark-cli `docs +create` (with `--dry-run` for a preview) against the mapped workspace's `docFolderToken`; the real run creates a disposable smoke document and queues a `send-text` notification into the outbox. It never reads webhook credentials/secrets and does not modify the local docs index.
- `doc-backfill` is manual in 0.6.

### Upgrade from v0.5 local link

`install.sh` is repository-only (not in the npm package):

```sh
# while the old v0.5 link/bundle is still installed:
bash install.sh --migrate --profile-dir "$DSH_PROFILE_DIR"
# then remove the old v0.5 link and install 0.6 via the plugin manager
```

`--migrate` captures legacy bundle/profile/home/overlay data into `migration-input/`. On first activation the new plugin migrates plaintext webhook fields from `workspaces.json` and `Config.channels[]` into credentials, preserves route/doc fields (`docFolderToken`, `cwdPrefixes`, `groupName`, etc.), writes the secure defaults (`includeFinalAnswer=false`, `answerApprovals=false`, `allowPromptInjection` by allowlist rule), verifies effective Config after restart-safe state tracking, and deletes `migration-input/` on success. If a higher-priority patch/overlay blocks a write, the affected key stays `pending`/`manual`, the runtime keeps security keys fail-closed, and `status` shows the reason. Residual legacy plaintext backups (for example `*.bak-*`) are reported by path only; POSIX mode bits are not an ACL boundary on Windows.

Upgrading from 0.1–0.3 (the old TypeScript notifier) is a breaking migration: remove the old bundle/row, install 0.6, and reconfigure. Old keys such as `target`, `routing`, `watchdog` do not apply.

### Skill name collision (old filesystem skill)

Some v0.5 setups left a user-level skill at `~/.agents/skills/dsh-lark-bridge/SKILL.md` (or a project `.agents/skills/dsh-lark-bridge/`). A filesystem skill with the same name can win the DSH skill merge over the bundle's built-in `dsh-lark-bridge` guide in the slash menu. `/lark-notify status` then prints a `skillConflict:` line naming the shadowing source/provider/locator, and the Host log contains a `skill conflict` warning. To use the bundled guide:

1. Remove or rename **only** that old `dsh-lark-bridge` skill directory (leave other `lark-*` and unrelated skills untouched); the plugin itself never deletes user skill files.
2. Refresh the skill catalog / restart DSH and run `/lark-notify status` again; the `skillConflict:` line should be gone and the bundled guide is used.

## Update and uninstall

- **Registry-installed bundle (normal npm install):** open **Plugins → `dsh-lark-bridge` detail → Versions / 版本**; opening the page checks once, **Check again / 重新检查** rechecks, and the list toolbar **Refresh / 刷新** checks installed registry bundles (cards show **Update available / 可更新**). Choose **Update to … / 更新到 …** / **Update**, confirm, and follow any restart or **Allow these scripts and retry** prompt. On CLI/headless profiles: `dsh plugin --profile <name> add dsh-lark-bridge@<exact-version>` updates the dependency directly (tested 0.6.3 → 0.6.4 in an isolated profile). Existing config/mapping/webhook credentials and `$DSH_HOME/lark-bridge` data are retained; back up before major jumps.
- **Tarball / local path / link installs:** these do not show the registry Versions block. Update by removing/reinstalling or re-running `dsh plugin --profile <name> add /abs/path/dsh-lark-bridge-<version>.tgz` with the new tarball (the CLI records it as a local dependency, so later UI auto-updates won't apply).
- **Official `@deepseek-ai/dsh-feishu`:** update it to the version matching DSH (for DSH `0.3.0-rc.4`, `@deepseek-ai/dsh-feishu@0.3.0-rc.4`; for `0.4.0-rc.1`, `@deepseek-ai/dsh-feishu@0.4.0-rc.1`; its npm `latest` tag may lag — use plugin page/explicit version/`next`). It updates its own pinned `@larksuite/cli`; do not install a second lark-cli for the bridge. Reload/restart so the bridge detects it.
- **Per-workspace checklist, upgrade notes and troubleshooting:** see [USER-MANUAL.md](USER-MANUAL.md).
- Uninstall with the plugin manager / `remove_bundle`; data under `$DSH_HOME/lark-bridge` is retained so you can inspect or archive documents. The embedded skill is removed with the plugin; no global skill or `~/.local/bin` link is written.
- To remove data explicitly, check the `dataDir` shown by `status` and delete only that directory. For the default location: `$DSH_HOME/lark-bridge`.

## Limitations (0.6)

- Interactive cards are not supported: `cards` / `cardRecheckMs` are deprecated and ignored (`cards: true` only warns); no card callback consumer is registered.
- No app-bot transport, no p2p targets; notifications use each group's custom-bot webhook.
- Process-death watchdog is deferred to 0.7 (no external secret source yet).
- Inbound unknown chats never auto-discover or auto-map; `autoDiscover` applies only to known workspace/outbound CWD paths.
- Document backfill is manual. Large documents are archived locally and fall back to webhook text; native creation requires lark-cli with user authorization and a `docFolderToken`.
- Events are consumed through lark-cli. Without the official Feishu plugin/lark-cli (see [lark-cli prerequisite](#lark-cli-prerequisite-official-plugin-or-manual)), bridge/prompt features fail soft; notifications via already-configured webhooks still work.

## Development

```sh
npm ci
npm test                    # node --test
npm pack --pack-destination dist
node scripts/check-pack.mjs dist/dsh-lark-bridge-*.tgz
```

Source layout: `index.js` (Host entry/Config orchestration), `client.js` (client panel), `config.js`, `util.js`, `lark.js`, `bridge.js`, `outbox.js`, `migration.js`, `panel.js`, `notify/` (engine, delivery, templates, render), `bin/dsh-feishu.mjs`, `skills/`. Internal design/acceptance notes are maintained privately and are not part of this repository or npm package.

License: MIT. See [CHANGELOG.md](CHANGELOG.md) for release history.
