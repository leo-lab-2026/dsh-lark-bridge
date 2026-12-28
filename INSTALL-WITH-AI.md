# Install `dsh-lark-bridge` with an AI agent / 让 AI 助手安装

This guide gives a copy-paste prompt an AI agent (with shell access to your DSH machine) can follow.
The agent should inspect the machine, back up the target profile, install the plugin and its
`lark-cli` prerequisite in the right order, configure safely, and report what it did.

After installation, connecting each DSH workspace to its own Feishu group is covered step by step in
[`USER-MANUAL.md`](USER-MANUAL.md). Point the agent there when you want workspace bindings configured too.

**You still do the sensitive/UI steps yourself:** confirm the target profile and backups, approve
package/CLI downloads, log in / connect Feishu on the DSH plugin page, add a custom bot to a
Feishu group, and type webhook URL/secret **directly into the plugin settings panel**. Never paste
webhook URLs, secrets, API keys, or `.credentials.yaml` contents into an AI chat.

Current stable target: `dsh-lark-bridge@0.6.5` for DSH 0.3.x. DSH `0.4.0-rc.1` preview: `dsh-lark-bridge@0.7.0-rc.1` (npm `next`). Check GitHub Releases / npm for the latest.
Repository: https://github.com/leo-lab-2026/dsh-lark-bridge

---

## 中文提示词（可复制给 AI 助手）

```text
你是一个帮我在这台电脑上安装 DeepSeek Harness（DSH）插件 dsh-lark-bridge 的 AI 助手。请先阅读仓库
https://github.com/leo-lab-2026/dsh-lark-bridge 的 README.md 和 INSTALL-WITH-AI.md，然后按下面步骤操作。
遇到不确定、需要账号/权限或破坏性操作时先停下来问我；不要猜。

目标：在 DSH 的 profile <由你与我确认> 中安装 dsh-lark-bridge 对应版本（DSH 0.3.x 用 0.6.5 稳定版；
DSH 0.4.0-rc.1 用 0.7.0-rc.1 预览版；先核对 GitHub Release/npm），按需让 lark-cli 可用，并做只读/安全冒烟。不要修改或删除我已有的
技能、会话、凭据或无关数据，除非我明确同意。

一、先确认环境（只读）
1. 运行 `dsh --version`，确认 DSH 为 0.3.0-rc.3/rc.4/rc.5（0.6.x）或 0.4.0-rc.1（0.7.x 预览）。
   0.6.x 的 engines.dsh 为 ^0.3.0-rc.3；0.7.0-rc.1 为 ^0.3.0-rc.3 || ^0.4.0-rc.1。
   如果超出该范围，停止并告诉我需要对应版本的插件，不要强行安装/绕过检查。
2. 确认目标 profile 名和 DSH_HOME。若我没有指定 profile，请列出可用 profile 并问我用哪一个；
   如果我要动的是正在使用的真实 profile，先说明影响并征求我明确同意。
3. 在修改前备份目标 profile：至少复制 $DSH_HOME/profiles/<profile> 以及 $DSH_HOME/lark-bridge
   （若存在）；如我同意可备份整个 $DSH_HOME（含 .credentials.yaml 和 sessions）。告诉我备份路径和大小。
   不要打印或粘贴备份里的凭据/内容。

二、理解依赖关系
- dsh-lark-bridge 自己不会安装或下载 lark-cli。它的依赖只有 @deepseek-ai/schemastery，没有 @larksuite/cli。
- 需要事件入站、route/群目录匹配、原生飞书文档等功能时，必须先有一份可用的 lark-cli；仅 webhook 通知
  可以在没有 lark-cli 的情况下降到“webhook-only”。
- 推荐优先复用官方插件安装的 lark-cli；也可以手动提供 lark-cli 并用 cliPath / LARK_CLI_PATH 指定。
  两者不需要、也不应该各装一份 lark-cli。

三、让 lark-cli 可用（二选一；默认先确认我同意）
方案 A（推荐）：安装与 DSH 版本匹配的官方插件 @deepseek-ai/dsh-feishu。
- 例如 DSH 0.3.0-rc.4 对应 @deepseek-ai/dsh-feishu@0.3.0-rc.4；不要盲目使用 npm 的 latest 标签
  （它可能指向旧版本）；用插件页更新/安装，或明确的版本/@next 安装。
- 官方插件会安装固定版本 @larksuite/cli、下载并校验 lark-cli 可执行文件，并提供账号连接界面和 feishu skill。
  如果安装脚本被拦截，请告诉我需要在插件页/终端允许哪个包的脚本来下载 lark-cli。
- 账号连接（关联应用、登录飞书）由我在官方插件页手动完成；不要代我填写凭据，也不要读取或打印配置内容。
- 安装/更新后按 DSH 要求重启或重新加载 Host/插件，这样 dsh-lark-bridge 才能重新检测到 CLI。
方案 B（手动）：由我提供或确认一个 lark-cli 可执行文件。
- 可安装 @larksuite/cli（允许其 install 脚本来下载二进制）或使用官方 lark-cli release；将
  Config.cliPath（供 Host）和环境变量 LARK_CLI_PATH（供终端命令与独立 CLI）设为该可执行文件的绝对路径
  （必须是文件且可执行，不要指向目录，不要只填命令名）。插件不会盲目从 PATH 搜索 lark-cli。
  Config.cliPath 只由 Host 使用；独立 CLI 的 status/route/sync/doc-* 只解析 LARK_CLI_PATH 或
  @larksuite/cli 包。若用官方插件提供 CLI，一般不需要手动设路径。
- 配置后重启/重新加载；用 `/lark-notify status` 确认 Host 的 lark-cli 状态（尤其 Config.cliPath），
  用 `dsh-feishu status --json` 确认独立 CLI 解析（env/package）。若仍失败，请如实报告，不要假装成功。
- 如果 lark-cli 暂时不可用，可以继续仅安装桥接插件并向已配置的 webhook 发送通知，但必须告诉我
  event consumption、route、原生文档等功能尚不可用。

四、安装/升级 dsh-lark-bridge
1. 先检查是否已安装及当前版本。优先通过 DSH 插件页安装/升级；若用 CLI：
   `dsh plugin --profile <profile> add dsh-lark-bridge@<version>`（仅在已确认 profile 后）。
   如需在同一 profile 升降级，按 DSH 插件管理器提示操作（必要时先 remove_bundle 再 install_bundle）。
2. 等待加载并确认没有 incompatible-version、skipped、disabled 等错误；需要重启时请重启/重新加载。
3. 不需要安装第二份 lark-cli；不要同时设置多余的 CLI 覆盖项。

五、配置（安全默认，先问我）
1. 运行或请我运行 `/lark-notify status`，确认版本、cli 配置状态、categories 和 bindings。
   若输出 skillConflict（旧同名文件系统技能遮蔽 bundle 的 dsh-lark-bridge skill），把提示里的路径和
   移除/改名建议告诉我，先不要自行删除或改名任何技能文件；也不要改动其他 lark-* 技能。
2. 如果我要配置飞书群通知/会话桥接：
   - 向我索要目标工作区、飞书群名称/ID、我的 open_id。不要向我索要 webhook URL 或 secret。
   - 自定义机器人必须在飞书客户端/群设置里由我添加；webhook URL/secret 由我直接填入 DSH 插件设置面板
     （write-only）。不要把它们写进提示词、聊天、脚本、仓库、日志或普通配置文件，也不要读取/打印
     DSH 的 `.credentials.yaml`。
   - 可以按 README 用 `dsh-feishu route <group> [folder] [--create]` 匹配/创建群与云盘目录，但 `--create`
     会在飞书记录中真实创建资源；必须在我明确确认目标名称和操作后执行；执行后等 Host 应用 mapping。
     如果缺少 im:chat:delete 导致失败回滚只能部分完成，如实报告残留，不要尝试绕开权限。
   - 保持安全默认：allowedSenderIds 只填我确认的 open_id，不要用空名单或通配开权限；
     allowPromptInjection 与 answerApprovals 默认关闭，只有我明确要求才打开；inboundMode: mentions 下，
     每条入站消息（包括 list、use N、#码、1、允许、拒绝）都必须 @ 应用机器人；提醒我回答需在
     answerTimeoutMs（默认 10 分钟）内完成。
3. 不需要在真实工作区/会话上做任何破坏性测试。

六、验证与报告
- 只读验证：插件页/列表显示 dsh-lark-bridge 启用且版本正确；`/lark-notify status` 正常输出并反映
  Host 的 lark-cli 状态（尤其 Config.cliPath）；`dsh-feishu status --json` 反映独立 CLI 解析的
  env/package 状态（若安装了 lark-cli）；在插件面板点配置的
  “测试”发一条测试通知（如果有已配置 webhook 且我确认发送），确认我收到；需要时用 scratch 工作区的
  真实 `@bot list` / `#会话码 请只回复 ok` 做最小冒烟。不要在真实会话做故障注入、拒绝审批或中断测试。
- 如果未安装 webhook/绑定，明确说“只完成了安装/CLI 验证，通知绑定待用户配置”，不要声称已收到通知。
- 最后向我报告：DSH 版本和 profile、备份路径、安装/升级方式与最终版本、lark-cli 来源（官方插件或手动
  绝对路径）、CLI/问答/审批开关、已验证项、未验证项，以及需要我手动完成的步骤（登录、添加机器人、
  填入 webhook、授权、移除旧技能/测试群等）。不要输出任何秘密。

禁止事项：
- 不要用 --yes、danger-full-access、删除/重写 .credentials.yaml 或修改 DSH 安装文件来绕过检查。
- 不要在公开日志或聊天中输出 webhook URL/secret、API key、token 或 .credentials.yaml 内容。
- 不要删除/改名我的技能、会话、群或数据（除非我在明确知道具体目标后授权；旧技能/测试群的清理需单独确认）。
- 不要为 dsh-lark-bridge 再安装第二份 lark-cli；不要绕过 DSH 的插件兼容性/版本检查。
```

---

## English prompt (copy-paste)

```text
You are an AI assistant helping me install the DeepSeek Harness (DSH) plugin dsh-lark-bridge on this
machine. First read README.md and INSTALL-WITH-AI.md at
https://github.com/leo-lab-2026/dsh-lark-bridge, then follow these steps. Stop and ask me whenever
you are unsure, need account/permission, or are about to perform a destructive action. Do not guess.

Goal: install the dsh-lark-bridge version matching the DSH line (0.6.5 stable for DSH 0.3.x; 0.7.0-rc.1
preview for DSH 0.4.0-rc.1; verify GitHub Release/npm) into a DSH profile <confirm with me>, make lark-cli available where
needed, configure safely, and run read-only/smoke verification. Do not modify or delete my existing
skills, sessions, credentials or unrelated data without my explicit consent.

1. Inspect read-only: run `dsh --version` (supported: DSH 0.3.0-rc.3/rc.4/rc.5 for 0.6.x, or
   DSH 0.4.0-rc.1 for the 0.7.0-rc.1 preview; engines.dsh is ^0.3.0-rc.3 or
   ^0.3.0-rc.3 || ^0.4.0-rc.1). Stop if outside that range. Confirm the target profile name and
   DSH_HOME; if unspecified, list profiles and ask me. Before changing a real/in-use profile, explain
   the impact and ask. Back up at least $DSH_HOME/profiles/<profile> and $DSH_HOME/lark-bridge (or the
   whole $DSH_HOME with my consent); report the backup path/size and never print credentials.
2. Dependency facts: dsh-lark-bridge does NOT install/download lark-cli (its only dependency is
   @deepseek-ai/schemastery). Without lark-cli, webhook-only notifications can work, but event
   consumption, routing, native docs and other CLI features are unavailable. Prefer reusing one
   lark-cli provided by the official plugin; do not install a second lark-cli for the bridge.
3. Make lark-cli available — choose with me, official plugin first:
   A. Install the official @deepseek-ai/dsh-feishu version matching DSH (e.g. DSH 0.3.0-rc.4 →
      @deepseek-ai/dsh-feishu@0.3.0-rc.4; do not blindly use npm `latest`, use the plugin page/update or
      explicit version/@next). It installs pinned @larksuite/cli, downloads/validates the lark-cli
      binary and provides the account UI + feishu skill. If install scripts are blocked, ask me to
      allow them. I will complete Feishu login/account connection on its plugin page; do not enter
      credentials for me. Restart/reload as required after install.
   B. Or use a lark-cli I provide: install @larksuite/cli (allow its script to download the binary) or
      an official lark-cli release, then set Config.cliPath (for the Host) and LARK_CLI_PATH (for
      terminal maintenance commands / the standalone CLI) to the absolute path of the executable
      (a file, not a directory or bare command; the plugin does not search PATH). Config.cliPath is
      read by the Host only; standalone `dsh-feishu status/route/sync/doc-*` resolve LARK_CLI_PATH or
      the @larksuite/cli package. With the official plugin-provided CLI, no manual path is normally needed.
      Restart/reload and check `/lark-notify status` for the Host CLI and `dsh-feishu status --json`
      for the standalone CLI resolver (env/package).
4. Install/update dsh-lark-bridge via the DSH plugin page preferred, or
   `dsh plugin --profile <profile> add dsh-lark-bridge@<version>` after confirming the profile. If a
   remove/reinstall is needed for a version change, follow plugin-manager instructions. Verify no
   incompatible-version/skipped/disabled errors and restart/reload if needed.
5. Configure safely: run `/lark-notify status`; if it reports `skillConflict`, show me the path and
   suggestion but do not delete/rename any skill file without my confirmation. For group bindings ask
   me for workspace/group/open_id, but never ask for webhook URLs/secrets in chat — I enter those
   directly in the plugin's write-only settings panel and add the custom bot in Feishu myself. You may
   run `dsh-feishu route <group> [folder] [--create]` only after I confirm the exact target; report
   partial/rollback leftovers honestly. Keep allowPromptInjection/answerApprovals off unless I ask;
   set allowedSenderIds to only my confirmed open_id; in mentions mode every message (list/use/#code/
   1/允许/拒绝) must mention the bot; note answerTimeoutMs defaults to 10 minutes.
6. Verify and report: plugin enabled with expected version; `/lark-notify status` (Host CLI/config);
   `dsh-feishu status --json` (standalone CLI resolver); panel Test notification only if a webhook is configured and I confirm; minimal smoke on a
   scratch workspace/session if needed. Never run fault injection, approval rejection or abort tests
   on real sessions. If no webhook/binding is configured, say so explicitly instead of claiming
   notifications work. Report DSH version/profile, backup path, install method/version, lark-cli
   source, switches, verified/unverified items and manual steps left. Never output secrets.

Never use --yes/danger-full-access, modify .credentials.yaml or DSH installation files to bypass
checks, print webhook URLs/secrets/tokens/API keys, delete/rename my data without explicit consent,
or install a second lark-cli.
```

---

## What to expect

- A capable agent will inspect and back up, install packages, and run read-only status checks.
- You will still be asked to: choose/confirm the profile, approve DSH/CLI install scripts, complete
  Feishu account login or add a group custom bot, and type webhook URL/secret **only** into the plugin
  panel. The agent should never ask you to paste those secrets into the chat.
- If you only need local webhook notifications (no Feishu event intake / routes / native docs), you
  can defer the lark-cli prerequisite; the bridge reports `cli.configured: false` and fails soft for
  CLI-dependent features.

## Manual quick check

```sh
dsh --version
dsh plugin --profile <profile> add dsh-lark-bridge@0.6.5
# DSH 0.4.0-rc.1 preview:
dsh plugin --profile <profile> add dsh-lark-bridge@0.7.0-rc.1
# after optional official @deepseek-ai/dsh-feishu or manual lark-cli + cliPath/LARK_CLI_PATH:
dsh-feishu status --json          # standalone CLI resolver: cli.configured (env/package)
# in DSH: /lark-notify status      # Host CLI status (including Config.cliPath), bindings/...
```

`dsh-feishu` above is the bridge's management CLI, not the official Feishu plugin binary.
