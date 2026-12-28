# dsh-lark-bridge 用户手册

适用版本：**0.7.0-rc.1**（0.7.x 预览；功能与 0.6.5 相同）及 **0.6.5**（DSH 0.3.x 稳定版）
适用环境：DeepSeek Harness（DSH）`0.3.0-rc.3` / `rc.4` / `rc.5`（0.6.x）或 `0.4.0-rc.1`（0.7.x 预览），Node.js `^24.22.3 || >=26.13.1`

本手册面向**已经安装好插件之后的日常使用**，重点说明：怎样把 DSH 里的**每一个工作区**各自接到一个飞书群，以及接入后在每个工作区怎么用。

安装、lark-cli 前置条件（官方插件或手动安装）与 AI 安装提示词见：

- [README.md](README.md)
- [INSTALL-WITH-AI.md](INSTALL-WITH-AI.md)

> 安全提醒：`webhook URL` / `签名 Secret` 只填在 DSH 插件设置面板（只写），不要发到聊天、命令参数、脚本、日志或提交到仓库；不要读取或粘贴 `$DSH_HOME/.credentials.yaml`。

---

## 目录

1. [先理解：一个群里的两种机器人](#1-先理解一个群里的两种机器人)
2. [安装完成后的第一次检查](#2-安装完成后的第一次检查)
3. [工作区、群、会话的对应关系](#3-工作区群会话的对应关系)
4. [给各个工作区接入飞书群（核心）](#4-给各个工作区接入飞书群核心)
5. [在每个工作区里日常使用](#5-在每个工作区里日常使用)
6. [多工作区的管理与变更](#6-多工作区的管理与变更)
7. [更新升级](#7-更新升级)
8. [故障排查](#8-故障排查)
9. [安全、数据与备份](#9-安全数据与备份)
10. [已知限制（0.6.x）](#10-已知限制06x)
11. [命令与配置速查](#11-命令与配置速查)

---

## 1. 先理解：一个群里的两种机器人

`dsh-lark-bridge` 用的是**每个飞书群自己的自定义机器人 webhook 发通知**，同时用 **lark-cli 对应的应用机器人**接收群消息。一个群要实现完整双向能力，通常需要**两个**机器人成员：

| 角色 | 外观/位置 | 负责什么 | 怎么加入群 |
|---|---|---|---|
| **应用机器人** | lark-cli 所绑定飞书应用的机器人（例如你安装的官方/自建应用机器人） | **接收**群里 @它的消息和事件；`list` / `use` / `#会话码` / 回答问题 / 审批都靠它 | 用 `route --create` 自动创建群时会邀请；已有群需要在「群设置 → 群机器人」里手动添加该应用机器人 |
| **自定义机器人** | 群设置里添加的「自定义机器人」（Webhook） | 只负责**发送**：插件把通知、问题、审批提示、测试消息发到本群 webhook | **必须由你在飞书群里手动添加**；飞书没有 API 创建或读取自定义机器人 webhook |

结论：

- **只接收通知（单向）**：至少要「工作区映射 + 本工作区的自定义机器人 webhook」。
- **想在群里继续会话、回答问题、审批**：还需要应用机器人在群里、lark-cli 可用并消费事件，以及配置好发送者白名单等入站权限。
- 插件**不会**通过飞书自动新建 DSH 会话，也不支持应用机器人私聊（p2p）或交互卡片按钮。

---

## 2. 安装完成后的第一次检查

### 2.1 先约定 `dsh-feishu` CLI 怎么运行

本手册中的 `dsh-feishu` 指桥接插件自带的 CLI。它**不一定在系统 PATH 里**，请用当前 profile 安装目录下的入口（下文的 `<profile>` 换成你的 DSH profile 名，桌面版通常是 `desktop`）：

- Windows：`%USERPROFILE%\.dsh\profiles\<profile>\node_modules\.bin\dsh-feishu.cmd`
- macOS / Linux：`~/.dsh/profiles/<profile>/node_modules/.bin/dsh-feishu`
- 或者用满足 `engines.node` 的 Node 直接执行：`<profile>/node_modules/dsh-lark-bridge/bin/dsh-feishu.mjs`

为便于阅读，下文统一写成 `dsh-feishu ...`。

### 2.2 检查 DSH、插件与 lark-cli

1. 打开 DSH 的 **插件 / Plugins** 页面，确认 `dsh-lark-bridge` 已安装并启用，版本应为 `0.6.x`。
2. 在 DSH 里运行斜杠命令 `/lark-notify status`。关注：
   - `dsh-lark-bridge <版本>` 与 `dataDir`；
   - `lark-cli: ...` 是否可用（Host 使用的 CLI）；
   - `bindings:` 当前有无工作区/群绑定（刚安装时为空是正常的）。
3. 在终端运行：

   ```sh
   dsh-feishu status --json
   ```

   关注 `cli.configured`、`workspaces`、`serverLabel`、`docsRootName`。

**lark-cli 的两个注意点：**

- `dsh-lark-bridge` 本身**不安装也不下载 lark-cli**。请优先安装匹配 DSH 版本的官方 `@deepseek-ai/dsh-feishu`，或手动提供 lark-cli 并配置路径（见 README 的 **lark-cli prerequisite**）。
- `Config.cliPath` 主要供**插件 Host**（事件消费、通知、模拟操作）使用；独立 `dsh-feishu` CLI 里的 `status`/`route`/`sync`/`doc-*` 查找 lark-cli 时只读取 `LARK_CLI_PATH` 或已安装的 `@larksuite/cli` 包。**手动安装 lark-cli 时，建议在运行 CLI 的终端也设置 `LARK_CLI_PATH` 指向可执行文件绝对路径**；官方插件安装的 CLI 通常能被两侧同时找到。

### 2.3 先不要急着找“绑定”按钮

映射工作区、创建飞书群、设置文档目录都在插件设置面板之外完成：

- **终端 CLI**：同步工作区、建立群/文档目录映射；
- **插件设置面板**（Plugins → `dsh-lark-bridge`，标题为「飞书桥接」）：
  - **行为与通知**：入站模式、发送者白名单、提问/审批、通知开关等（保存行为参数）；
  - **群 webhook 凭据**：每个工作区一张卡片，填该群的 webhook URL/可选 Secret，保存/测试/清除；
  - **模板与阈值**：通知类别启停、模板和延迟/节流参数；
  - 迁移状态、lark-cli 状态。
- **DSH 斜杠命令**：`/lark-notify status`、`/lark-notify test [文本]`、`/lark-notify route`（只给出 route 用法提示，不直接建绑定）。

### 2.4 默认安全值

| 配置 | 默认值 | 含义 |
|---|---|---|
| `inboundMode` | `mentions`（A） | 只接受 **@应用机器人** 的消息；`all`（A+）才接受群内全部消息（仍需非空白名单） |
| `allowedSenderIds` | `[]` | 允许驱动会话/回答问题的飞书用户 `open_id`；**空 = 全部拒绝（fail-closed）** |
| `allowPromptInjection` | `false` | 是否允许把飞书消息注入会话；`list`/`use` 也要求它为 `true` |
| `answerQuestions` | `true` | 允许白名单用户回答提问（仍需白名单 + @） |
| `answerApprovals` | `false` | 默认只在 DSH Web 审批；打开才允许从飞书回复审批 |
| `includeFinalAnswer` | `false` | 完成/停止通知默认不带最终回答正文 |
| `includeSubagents` | `false` | 默认不为子代理发非停止类通知 |
| `fallbackToLiveSession` | `true` | 群内只有唯一活跃会话时，未指定目标的文本可发给它 |
| `consumeBotEvents` | `true` | 用 lark-cli 消费 bot 长连接事件；**多台 Host 共享同一应用时只能一台开** |
| `answerTimeoutMs` | `600000` | 飞书等待回答/审批的超时（10 分钟） |
| `serverLabel` / `docsRootName` | 空 = 主机名首段 / `DSH-<serverLabel>` | 建议群名前缀、云文档根目录标签 |

### 2.5 入站动作到底需要哪些开关

一条群消息要通过所有适用的门禁后才会生效：

| 动作 | 必须满足 |
|---|---|
| 继续/驱动会话（普通内容、`list`、`use N`） | 已绑定群 + 发送者在非空 `allowedSenderIds` + `allowedSenderIds` 非空 + `allowPromptInjection: true` +（A 模式下）@应用机器人 |
| 回答提问 | 已绑定群 + 发送者在白名单 + `answerQuestions: true` +（A 模式下）@应用机器人 |
| 回复审批 | 已绑定群 + 发送者在白名单 + `answerApprovals: true` +（A 模式下）@应用机器人 |
| 接收通知 | 对应工作区已绑定 `chatId` + 已配置该绑定的 webhook；不需要白名单或 `allowPromptInjection` |

未通过门禁的消息会被静默忽略（不回复），这是防误触发设计。**A 模式下，连 `1`、`允许`、`拒绝`、`list`、`use 1`、`#码 内容` 也必须 @应用机器人**。

---

## 3. 工作区、群、会话的对应关系

### 3.1 一个工作区 = 一条映射 + 一个群

每个 DSH 工作区在桥接里有一条映射（保存在 `$DSH_HOME/lark-bridge/workspaces.json`，由插件维护），主要字段：

| 字段 | 作用 |
|---|---|
| `id` / `name` / `path` | DSH 工作区标识/标题/本地代码路径 |
| `groupName` | 建议/使用的飞书群名 |
| `chatId` | 实际绑定的飞书群 ID；为空时不会发送通知，也不接收该群消息 |
| `docFolderToken` | 该工作区在飞书的云文档文件夹 token；原生文档归档需要 |
| webhook 凭据 | 不存放在映射里；按工作区独立存入 DSH credentials，只在插件面板写入/清除 |

**推荐：一个工作区绑定一个独立的飞书群，一个群只绑定一个工作区。** 不要把同一个群同时分配给多个工作区（映射只有一个 `chatId`，查找时先命中的生效）。

### 3.2 消息/通知按什么找群

- **出站通知**：取会话的 `cwd`，找**路径前缀最长匹配**的工作区映射（只考虑 `chatId` 非空的工作区），发到它的群 webhook。
  - 例如工作区 A 路径 `/work/app`，其子目录工作区 B 路径 `/work/app/mobile`，B 里的会话匹配 B（更长前缀），其余 `/work/app` 下的匹配 A。
- **入站消息**：按消息所在 `chatId` 找到绑定工作区，再只列出/操作该工作区路径下的活跃根会话。
- **隔离结果**：A 群只能看到 A 工作区的会话；B 群的会话码在 A 群查不到；不会跨工作区转发。子代理（subagent）会话不出现在 `list`，也不接受飞书继续。

### 3.3 哪些是“每个工作区独立”，哪些是“全局”

| 范围 | 配置/资源 |
|---|---|
| **每个工作区独立** | 工作区路径、建议群名、`chatId`、飞书群、自定义机器人 webhook URL/Secret、`docFolderToken`、该工作区的本地文档归档、会话列表与会话码 |
| **整个 Host 全局** | `allowedSenderIds`、`inboundMode`、`allowPromptInjection`、`answerQuestions`、`answerApprovals`、`answerTimeoutMs`、通知类别/模板/阈值、`includeFinalAnswer`、`includeSubagents`、`consumeBotEvents`、`serverLabel`、`docsRootName`、`cliPath` |

也就是说：**每个工作区有独立的群、webhook、文档目录和会话；白名单、通知类别、超时等行为设置是所有工作区共用一套。**

---

## 4. 给各个工作区接入飞书群（核心）

下面以「工作区标题」= `前端项目`、`serverLabel` = `myhost` 为例。实际操作时把标题和群名换成你的。

### 4.1 每个工作区的接入清单

每个工作区依次完成：

1. 在 DSH 里有这个工作区（已有或新建），记住它的标题；
2. 让桥接生成映射骨架（`dsh-feishu sync` 或 `workspace set`）；
3. 绑定飞书群和云文档目录（`route`）；
4. 群里加入**应用机器人**，并手动添加**自定义机器人**；
5. 在插件设置面板填该工作区的 webhook URL/Secret，保存并测试；
6. 配好全局白名单/入站开关后，在该工作区建会话并在群里验证。

### 4.2 第一步：把 DSH 工作区同步成映射

保持 DSH 正在运行（Host 会消费 pending 操作），在终端执行：

```sh
dsh-feishu sync
```

- 若当前没有任何映射，`sync` 会先让 Host 把 DSH 中已注册的所有工作区生成为映射**骨架**（建议群名为 `<serverLabel>-<工作区标题>`），再尝试只读发现同名群和同工作区名的云文档文件夹。
- `sync` 本身**不会创建群、文件夹或 webhook**；它只生成/补全非敏感映射字段。
- 首次运行若提示 `no mapped workspaces yet`，等 3–5 秒后重跑一次（Host 正在应用种子；确认 Host/插件在运行）。
- 也可以用 `dsh-feishu sync --dry-run` 只看发现结果，不写入。

查看映射：

```sh
dsh-feishu workspaces
```

示例输出：

```text
- 前端项目: group=myhost-前端项目 chat=- folder=✗ webhook=✗ status=needs_group
- 后端项目: group=myhost-后端项目 chat=- folder=✗ webhook=✗ status=needs_group
```

这里：

- `group=` 是映射的建议群名（后续 `route` 可以直接用它作为选择器）；
- `folder=✗` 表示还没有云文档文件夹 token；
- `workspaces` 列表里的 webhook 列只作概览，**实际是否配置以 `dsh-feishu status --json`、`dsh-feishu webhook status` 或插件面板为准**。

**只想给一个工作区建映射、不想跑 `sync` 时**，也可以用：

```sh
dsh-feishu workspace set "前端项目"
```

Host 会按名称/路径在 DSH 工作区注册表中找到它并建立映射（等待不超过约 5 秒）。

> **重要：不要在映射为空时直接运行 `dsh-feishu route "<群名>" --create`。**
> 这时 `route` 找不到现有工作区，会创建一个**没有本地路径的合成映射**（占位工作区），建出来的群无法关联真实 DSH 工作区里的会话，也看不到那些会话。
> 正确顺序永远是：**先让目标工作区出现在 `dsh-feishu workspaces`（有非空 `path`），再 `route`。**
> 如果不小心这样做了：先停止在该群配置/测试，备份 `$DSH_HOME/lark-bridge/workspaces.json`，移除那个无路径的错误映射后重新按正确顺序绑定（或请维护者协助处理 `workspaces.json`）。

### 4.3 第二步：把工作区绑定到飞书群和云文档目录

#### 方式 A（推荐，新建群）：由桥接创建私有群

在映射已经存在（`workspaces` 能看到）的前提下：

```sh
dsh-feishu route "myhost-前端项目" --create
```

`route` 的第一参数是**工作区选择器**（也可以是群名）：匹配映射的 `name`、`id`、`groupName` 或路径末段。使用 `workspaces` 里 `group=` 的值最稳妥。

它会做这些事（需要 lark-cli 可用且用户身份有建群/云盘权限）：

1. 按群名查找已有群；找不到就创建**私有群**，并尽量邀请 lark-cli 对应的应用机器人进群；
2. 在飞书云盘确保文档根目录 `DSH-<serverLabel>` 和本工作区的文件夹（默认用工作区名，如 `前端项目`）存在；
3. 把 `chatId`、`docFolderToken`、`groupName` 等非敏感字段排队给 Host，几秒内写入映射。

执行成功后大致会看到：

```text
route queued: workspace 前端项目 (<workspace-id>) -> group myhost-前端项目 (<chat-id>)
folder: 前端项目 (<folder-token>) under docs root DSH-myhost (<root-token>) [created]
group created: myhost-前端项目 [created]
下一步：在本群设置 → 群机器人 添加自定义机器人，然后打开 DSH 插件设置页（Plugins → dsh-lark-bridge）填入 webhook URL/secret（只写、不回显）。
```

可选参数：

```sh
# 群仍叫 myhost-前端项目，但文档放到根目录下的「项目/前端项目」子路径
dsh-feishu route "myhost-前端项目" "项目/前端项目" --create

# 中途失败时保留已创建的群/文件夹（默认会尽量回滚新创建的资源）
dsh-feishu route "myhost-前端项目" --create --keep-partial
```

注意：

- `--create` 会在飞书真实创建群/文件夹；创建前确认群名、目录名和目标账号正确。
- 群若已存在同名群，会直接复用；**复用的已有群不会自动补充应用机器人**，请手动把应用机器人加进群。
- 回滚群需要 lark-cli 用户身份具备 `im:chat:delete` 权限；当前官方登录可能没有，失败时会提示残留的群名，请手动删除。

#### 方式 B：复用已有群，或使用自定义群名

如果你已经建好了飞书群，或者不想用 `<serverLabel>-<工作区标题>` 命名：

1. 先在飞书群设置里把**应用机器人**和**自定义机器人**都加入群；
2. 告诉桥接该工作区的群名：

   ```sh
   dsh-feishu workspace set "前端项目" --group-name "前端通知群"
   ```

   等 3–5 秒让 Host 应用（可 `dsh-feishu workspaces` 确认 `group=前端通知群`）。

3. 绑定群与文档文件夹：

   ```sh
   # 群「前端通知群」已存在；--create 只会在云文档根/工作区文件夹缺失时补建
   dsh-feishu route "前端通知群" --create
   ```

   如果群和 `DSH-<serverLabel>/前端项目` 文件夹都已经在飞书准备好，可以不带 `--create`：

   ```sh
   dsh-feishu route "前端通知群"
   ```

   也可以显式指定云文档子路径（第二个参数）：

   ```sh
   dsh-feishu route "前端通知群" "前端/前端项目" --create
   ```

4. 如果工作区已经映射过、群名也不变，也可以只运行 `dsh-feishu sync` 让它只读发现名为 `groupName` 的群和 `DSH-<serverLabel>` 下名为工作区名的文件夹并补全 `chatId` / `docFolderToken`（不会创建资源）。

#### 方式 C：已有 `chatId` / 文件夹 token（进阶）

如果你已经从飞书或 lark-cli 取得了群 `chat_id`（`oc_...`）和/或云文档 `folder token`，可以直接给单个工作区写入非敏感映射，不依赖 `route` 建资源：

```sh
dsh-feishu workspace set "前端项目" \
  --group-name "前端通知群" \
  --chat-id "<chat_id>" \
  --folder-token "<folder_token>"
```

只需要 webhook 通知（不使用 lark-cli 建群/建目录）时，这条路径也能用；把 `--folder-token` 换成你已有的飞书文件夹 token 即可。等待 Host 应用后，在面板配置 webhook。

> `workspace set` / `route` 都不会接收 webhook URL/secret（旧参数会被明确拒绝）；不要在命令行里传密钥。

#### 确认绑定完成

```sh
dsh-feishu workspaces
dsh-feishu status --json
```

应看到目标工作区的 `group=` 是期望群名、`chat=` 已是 `oc_...`、`folder=✓`。然后回到 DSH 插件页点 **刷新**，卡片应出现。

### 4.4 第三步：添加机器人并配置 webhook 凭据

每个工作区的群都要单独做一次：

1. **确认应用机器人在群**：用方式 A 创建的群通常已经有；已有群请到「群设置 → 群机器人 → 添加机器人」添加 lark-cli 所绑定的应用机器人。没有它，群里 @机器人 的消息不会进入桥接，`list`/问答/审批都无法从飞书使用。
2. **添加自定义机器人**：在飞书群「设置 → 群机器人 → 添加机器人 → 自定义机器人」中创建；推荐使用**签名校验**，复制它的 **Webhook URL** 和 **签名 Secret**。这一步只能由你在飞书客户端完成（飞书不提供创建/读取自定义机器人的 API）。如果机器人改为用「关键词/IP 白名单」等其它安全方式而不是签名校验，飞书可能拒绝桥接发出的通知（桥接模板末尾不带任意自定义关键词）；请使用签名校验，或自行确保消息满足该机器人的安全规则。
3. 回到 DSH：**插件 / Plugins → dsh-lark-bridge（飞书桥接）**，找到 **群 webhook 凭据** 区块。
4. 找到对应工作区的卡片（标题是工作区名，带工作区 ID），把该群的：
   - **Webhook URL（write-only）**
   - **签名 Secret（可选，write-only）**
   粘贴进去，点 **保存**。面板不回显 URL/Secret；如群未配置签名，可留空 Secret。
5. 点 **测试**。应看到「测试发送成功」，且对应飞书群收到测试消息。失败的常见原因见[故障排查](#8-故障排查)。

说明：

- 每个工作区卡片互相独立；保存时会校验并写入 `lark-bridge` 作用域的 credentials。
- 如果卡片显示 **未生效 / effective: false** 且提示被旧 channel 遮蔽，说明还存在已弃用的 `channels` 配置占用了同一个 `chatId`；请处理旧 channel 配置（0.6 新用户通常不会遇到）。
- 想换 webhook 时重新粘贴保存即可；**清除**会删除该卡片的工作区凭据，之后该群不再发通知。
- 面板的 **测试**只测当前卡片绑定的群；DSH 里的 `/lark-notify test 文本` 会向所有已配置且生效的 webhook 绑定广播测试消息。

### 4.5 第四步：配置全局入站权限（所有工作区共用）

打开插件设置页的 **行为与通知**，按需要设置并点 **保存行为参数**：

1. **入站模式**：保持 `A：仅 @ 机器人`（推荐）。除非你明确要接受群内全部消息，否则不要切到 `A+`。
2. **允许驱动会话的发送者 open_id**：每行一个；先填 `[]` 会拒绝所有人，务必填写授权用户：
   - 在运行桥接 lark-cli 的同一账号/应用下，运行 `lark-cli auth status --json`（或查看插件页账号信息），把当前飞书用户的 `openId`（`identities.user.openId`）填入；用户身份要与消费事件的应用一致，**`open_id` 是应用相关的**。
   - 只添加你信任的人；每个人都要单独列出。
3. **允许从飞书注入会话**（`allowPromptInjection`）：如果要让群内 `list` / `use` / 普通内容 / `#码 内容` 真正驱动 DSH 会话，必须开启；它与非空白名单同时满足才生效。只接收通知或只回答问题时可保持关闭。
4. **允许在飞书回答问题**（`answerQuestions`）：默认开启（仍受白名单与 @ 限制）。
5. **允许在飞书批准授权**（`answerApprovals`）：默认关闭，审批回 DSH Web。只有确实需要从群里点允许/拒绝时才打开；这是权限提升，请谨慎。以上字段请确认每个开关含义。
6. 可选：`includeFinalAnswer`（默认关；打开会将最终回答文本发到群）、`includeSubagents`（默认关）、`consumeBotEvents`（默认开；多台 Host 共用同一飞书应用时，只保留一台为 true，其余关掉避免重复消费）。
7. 保存后如果面板/状态没有立即更新，按提示重启或重新加载 DSH Host/插件；之后用 `/lark-notify status` 确认 `promptInjection: on` 等状态。

> 提醒：A 模式下，用户后续在群里发任何命令或回答，都必须 **@应用机器人**。例如 `@应用机器人 list`、`@应用机器人 #a1b2c3 请继续`、`@应用机器人 1`、`@应用机器人 允许`。

### 4.6 第五步：逐个工作区验收

对每个已接入的工作区做一次最小验收：

1. 在 DSH 里打开该工作区，**开始或保持一个根会话处于活跃状态**（在 DSH Web 发送一条消息即可；桥接不会自己新建会话）。
2. 在对应飞书群发送：`@应用机器人 list`。
   - 期望收到 `当前活跃会话：` 列表，带 `序号` 和 6 位 `#会话码`。
   - 若回复 `当前群里没有活跃会话。`：确认发消息的群绑定的是这个工作区、DSH 中该工作区确实有活跃根会话、会话 `cwd` 在该工作区路径下。
3. 用会话码或序号做最小测试（真实模型/真实群会执行，请用无害内容）：
   - `@应用机器人 #<6位会话码> 请只回复 ok`
   - 或 `@应用机器人 use 1`，再发 `@应用机器人 请只回复 ok`。
4. 确认另一个工作区的群看不到这个会话；`/lark-notify status`、面板卡片状态正常。
5. 不要用真实工作区做故障注入（杀进程、断网、拒绝审批测试等）；需要测试请用草稿/临时工作区和无害问题。

### 4.7 多个工作区的完整示例

假设 DSH 有 `前端项目` 和 `后端项目` 两个工作区，`serverLabel=myhost`：

```sh
# 1) 生成/更新所有工作区的映射骨架
dsh-feishu sync
dsh-feishu workspaces
# 预期：
# - 前端项目: group=myhost-前端项目 chat=- folder=✗ ... status=needs_group
# - 后端项目: group=myhost-后端项目 chat=- folder=✗ ... status=needs_group

# 2) 分别为两个工作区建群/建文档目录并排队绑定
dsh-feishu route "myhost-前端项目" --create
dsh-feishu route "myhost-后端项目" --create

# 3) 等待 Host 应用后核对
dsh-feishu workspaces
dsh-feishu status --json
```

接下来：

- 在「myhost-前端项目」群添加自定义机器人，在插件面板「群 webhook 凭据」的前端项目卡片填入 URL/Secret → 保存 → 测试；
- 在「myhost-后端项目」群添加自定义机器人，在后端项目卡片填入 URL/Secret → 保存 → 测试；
- 配置一次全局 `allowedSenderIds` / `allowPromptInjection` / 回答与通知开关（对两个群都生效）；
- 在 DSH 的 `前端项目` 工作区创建会话，只在 `myhost-前端项目` 群 `list`/继续；`后端项目` 同理。

以后每新增一个 DSH 工作区：重复第 1–3 步（`sync` → `route "<建议群名>" --create` → 面板配置 webhook/测试）；白名单和通知偏好是全局的，无需为新工作区重复设置（除非要调整）。

---

## 5. 在每个工作区里日常使用

### 5.1 自动接收通知

会话工作时，桥接按通知类别向该会话所属工作区的群发送消息（通过该工作区自己的 webhook）。默认启用 0.6 的 11 个通知类别：

| 类别（面板显示） | 说明 |
|---|---|
| 权限申请 | 需要授权/审批时 |
| 等待提问 | DSH 向用户提问时（Feishu 上可回答，见 5.3） |
| 出错停止 | 出错导致轮次/任务停止 |
| 任务完成 | 任务完成 |
| 目标阻塞 | `stop:blocked`（0.6 真实覆盖有限，见已知限制） |
| 令牌上限 | `stop:max-tokens`（真实覆盖有限） |
| 轮次中止 | `stop:aborted`；用户/父上下文主动中止默认抑制 |
| 异常中断闭合 | `stop:interrupted`（真实覆盖有限） |
| 模型重试 | 模型请求退避重试达到阈值 |
| 无进展停滞 | 长时间无进展 |
| 正常退出告别 | 仅整树卸载/正常退出时 |
| 进程看门狗（0.7） | 0.6 占位，未启用 |

- 通知的**类别启停、模板、阈值/防抖/节流**在插件设置页 **模板与阈值** 里调整；这些设置也是**全局**的，不分工作区。
- `includeFinalAnswer` 默认关闭；需要时在「行为与通知」打开（或把完成模板自定义成不包含/包含答案）。
- 通知为纯文本（无交互按钮）。要回复通知/继续会话，请 @应用机器人，见下节。

### 5.2 继续/驱动会话

所有命令都在**该工作区绑定的群**里发，并由 `allowedSenderIds` 中的用户发出；A 模式下每条都必须 @应用机器人。

| 你想做什么 | 群消息示例 | 说明 |
|---|---|---|
| 查看活跃会话 | `@应用机器人 list` | 返回该工作区当前活跃**根会话**（不含子代理），格式：`1. 标题 (#abcdef)`；同时记住本次列表快照，供 `N 内容`/`use N` 使用 |
| 设为默认会话 | `@应用机器人 use 1` | 把列表第 1 个会话设为**你本人**在该群的默认会话；之后可直接发内容（仍需 @机器人） |
| 直接指定会话（最稳） | `@应用机器人 #abcdef 请继续执行` | `#` + 6 位十六进制会话码 + 内容；不依赖之前的 list，不受 10 分钟序号窗口影响 |
| 按序号发内容 | `@应用机器人 1 请继续执行` | 使用最近一次 `list` 的第 1 项；`list` 后 10 分钟内有效；支持 `1 内容`、`1. 内容`、`1、内容`、`1，内容`、`1-内容` 等写法 |
| 只发内容（无目标） | `@应用机器人 请只回复 ok` | 见下方“省略目标时的规则” |

**省略目标时的规则：**

1. 如果该群里只有一个会话正在等待提问/审批，内容会发给它（但注意：**有 pending 提问/审批时，消息会优先被当作回答**，见 5.3/5.4）；
2. 否则若你之前用 `use N` 设了默认会话且它仍活跃，内容发给默认会话；
3. 否则若该工作区只有一个活跃根会话（`fallbackToLiveSession: true` 默认），内容发给它；
4. 否则（多个活跃会话、无法判断）会提示你先 `list`，并用 `#会话码 内容` 或 `序号 内容` 指定。

**重要规则：**

- `list`、`use N` 都要求 `allowPromptInjection: true` + 你在 `allowedSenderIds` 中；否则无响应（fail-closed）。
- 列表/序号/`use` 状态是**按「用户 + 群」私人保存**的：每个人都要自己 `list`；`list` 会刷新你的列表快照；`use` 不改变别人的默认会话。
- 用于 `N 内容` 的序号快照在 **10 分钟**后失效，过期后请重新 `list`；`use N` 也是取最近一次 `list` 的快照（不检查 10 分钟窗口），为避免选错会话，列表旧了也请重新 `list`；`#会话码` 不依赖这个快照。
- `#码` 和序号都只在该群绑定的工作区内查找；无法操作其他工作区的会话。
- 会话必须仍在 DSH 中活跃（例如在 DSH 里保持/创建根会话，哪怕暂时空闲）；归档/释放的会话、子代理会话不会出现在列表里。桥接**不会**凭空创建新会话。
- 发送成功提示形如 `已转给会话 <会话 ID 前 12 位>，继续执行中。`；如果目标不明确、会话码不存在或 `use` 没有先 `list`，会收到对应提示。

### 5.3 回答提问（ask_user_question）

当 DSH 需要用户回答时，桥接会向该工作区群发一条类似：

```text
[DSH <session>] ❓ 需要你回复
<问题文本>
1. 选项 A
2. 选项 B
直接文字回复序号/选项/答案即可
```

启用并可回复的条件：群已绑定、发送者在 `allowedSenderIds`、`answerQuestions: true`（默认开）、A 模式下 **@应用机器人**。

回答方式（回复时带上 @）：

- **选项序号**：`@应用机器人 1`；支持多个序号（如 `1,2`、`1、2`，仅第一个问题含选项时按选项解析）；
- **选项文字**：`@应用机器人 选项 A`（精确匹配选项标签）；
- **自定义回答**：任意非空文本，例如 `@应用机器人 用方案 C`。

注意：

- 该群有等待中的提问/审批时，**下一条消息优先当作回答**，不会当作普通会话内容；先回答再继续发指令。
- 当前实现中，**多问题/复杂选项**的飞书回答有限制（选项序号/文字匹配主要针对第一个问题；其他问题会把整段文本作为自定义回答）。遇到多个问题或复杂选择，建议直接在 **DSH Web** 回答。
- 同一群同时有多个 pending 请求时，飞书回复只交给**最新**的那个；其余请到 DSH Web 处理。
- **超时**：`answerTimeoutMs` 默认 10 分钟。超时后群内会收到 `⏰ 等待回答超时（N 秒）…`，请求回退到 DSH Web 继续等待；之后 10 分钟内迟到的非命令回复会收到「飞书等待回答已超时，刚才的消息未转发」提示，**不会**被误转发成普通消息或序号路由。`list` / `use N` / `#会话码 …` 仍可用并清除过期状态。需要更长窗口可调大 `answerTimeoutMs`。
- 回答提问本身不要求 `allowPromptInjection`（但需要白名单、`answerQuestions`、群绑定和 @）。

### 5.4 回复审批（permission）

默认 `answerApprovals: false`：审批只在 DSH Web 处理，群内只接收通知（若权限申请类别开启）。确认需要后，在「行为与通知」打开 **允许在飞书批准授权** 并保存。

可回复词（**允许为本次允许一次，不是永久放行**）：

- 允许：`允许`、`同意`、`批准`、`allow`、`yes`、`y`、`1`
- 拒绝：`拒绝`、`不同意`、`deny`、`no`、`n`、`2`

回复示例：`@应用机器人 允许` / `@应用机器人 拒绝`。同样受白名单和 A 模式 @ 要求约束，并与提问共享“最新 pending 优先”和 `answerTimeoutMs` 超时规则（超时回退 Web；迟到消息不转发）。

审批权限较高：只把 `allowedSenderIds` 给你信任的人；不使用时保持 `answerApprovals: false`。

### 5.5 为每个工作区归档文档

每个工作区有自己的 `docFolderToken`（`workspaces` 中 `folder=✓`）。没有 folder token 时只能本地归档并用文本备查，无法创建原生飞书文档。

命令（在终端运行；`<工作区>` 可用工作区标题、ID 或完整路径）：

```sh
# 归档一段内容/文件到指定工作区
dsh-feishu doc-push "前端项目" --title "发布说明" --file ./notes.md
dsh-feishu doc-push "前端项目" --title "快速记录" --content "内容文本"
cat notes.md | dsh-feishu doc-push "前端项目" --title "发布说明" --file -

# 查看归档记录（本地 + 飞书 URL/状态）
dsh-feishu doc-list
dsh-feishu doc-list --json

# 对未成功创建原生文档的记录重试（manual，0.6 不会后台自动回填）
dsh-feishu doc-backfill
dsh-feishu doc-backfill --limit 10

# 真实创建一篇一次性测试文档验证链路（会真的在飞书创建，用完请删除）
dsh-feishu doc-smoke "前端项目"
dsh-feishu doc-smoke "前端项目" --dry-run   # 只预览，不创建
```

行为：

- `doc-push` 总是先在 `$DSH_HOME/lark-bridge/docs/<工作区名>/` 写本地 Markdown 归档，并记录到 `docs/index.json`；
- 若该工作区有 `docFolderToken` 且 lark-cli 用户身份可用，会尝试在**该工作区的飞书文件夹**创建原生文档；成功后状态 `published`，并排队在群里发一条带文档链接的 `[文档] …` 消息；
- 若创建失败（缺 lark-cli 权限、无 folder token、网络等），状态保留 `pending_feishu_doc`，并向该工作区群发送**文本备查**（大文档会截断并提示本地归档）；稍后修复后用 `doc-backfill` 重试；
- `doc-smoke` 需要 lark-cli 用户身份及该工作区 folder token，会创建一篇临时文档并通知群；`--dry-run` 只做预览不创建；
- 归档不会自动抓取所有对话内容，需要你/脚本显式调用 `doc-push`。大文档、复杂格式和回填属于手动/降级路径（见已知限制）。

### 5.6 状态与测试命令

| 命令 | 位置 | 作用 |
|---|---|---|
| `/lark-notify status` | DSH 会话斜杠命令 | 查看版本、dataDir、serverLabel、入站模式、lark-cli 状态、Q&A 开关、类别、绑定列表、`skillConflict`、迁移状态 |
| `/lark-notify test [文本]` | DSH 会话斜杠命令 | 向**所有已配置且生效**的 webhook 绑定广播测试消息 |
| `/lark-notify route` | DSH 会话斜杠命令 | 给出 CLI `route` 用法提示（不创建绑定） |
| 面板「测试」 | 插件设置 → 群 webhook 凭据 | 只测试该工作区卡片对应群的 webhook；建议逐个工作区验收时使用 |
| `dsh-feishu status [--json]` | 终端 | 只读诊断：数据目录、映射、CLI 可用性（env/package 解析）等 |
| `dsh-feishu webhook status [--json]` | 终端 | 各绑定 webhook 是否已配置（不回显 URL） |
| `dsh-feishu workspaces [--json]` | 终端 | 查看工作区映射 |
| `dsh-feishu health [--json]` | 终端 | 检查 dataDir、Node、lark-cli 解析尝试等 |

---

## 6. 多工作区的管理与变更

- **新增工作区**：在 DSH 添加工作区 → `dsh-feishu sync` → 按第 4 节为新工作区建群/绑定并配置 webhook。全局白名单和通知设置会直接生效。
- **修改工作区标题/路径**：重新运行 `dsh-feishu sync`。Host 会把注册表中该工作区的新标题/路径同步到已有映射骨架，同时保留已有 `chatId`、`docFolderToken`、webhook 凭据等（以 Host 实际应用为准）；随后 `workspaces`/`status` 核对。若路径变了，旧会话的 cwd 与新路径不匹配是预期现象，请在新路径下开/继续会话。
- **换一个飞书群**：先把新群建好并加入应用机器人、添加自定义机器人；建议先在面板清除该工作区的旧 webhook 凭据（避免新 `chatId` 已生效时仍用旧群 webhook 发消息）→ `dsh-feishu workspace set "<工作区标题>" --group-name "<新群名>"` → 等 Host 应用 → `dsh-feishu route "<新群名>" --create`（或直接带 `--chat-id` / `--folder-token`）→ 刷新面板并立即保存新群 webhook URL/Secret → 测试；旧群里的自定义机器人可以移除。
- **一个群不要绑多个工作区**：桥接按 `chatId` 反查工作区，一个群只有一个有效映射；如需多个工作区，请分别建群。
- **停止使用某工作区**：在面板对应卡片点 **清除** 可删除 webhook 凭据；按需从飞书群移除机器人/删除自定义机器人。仅移除 DSH 工作区不会自动删除已有映射（`sync` 从不删除映射）；残留但未配置 webhook 的映射一般不会发通知，但 `route --create` 仍可能看到它，建议在确认不再使用后手动整理映射（先备份 `workspaces.json`）。
- **备份**：在做批量接入、换群或升级前，备份 `$DSH_HOME/profiles/<profile>` 和 `$DSH_HOME/lark-bridge`（含映射、本地文档、pending-ops）；`$DSH_HOME/.credentials.yaml` 是敏感凭据存储，备份也要妥善保管。

---

## 7. 更新升级

### 7.1 更新 `dsh-lark-bridge`

**插件页（推荐，尤其是正在运行的 Desktop）：**

1. 打开 **插件 / Plugins → `dsh-lark-bridge` → 详情页**；
2. 页面打开时会检查一次新版本；下方 **版本 / Versions** 区块会显示结果。可点 **重新检查 / Check again**；列表页的 **刷新** 会逐个检查从注册表安装的第三方插件，卡片会显示 **可更新 / Update available**；
3. 选择新版本点 **更新到 … / Update to …** 或 **更新 / Update**，在确认框确认；
4. 按结果提示使用；需要重启时重启 DSH。若新版本要求构建脚本批准，会出现 **允许这些脚本并重试 / Allow these scripts and retry**（本插件当前无安装脚本，不需要）。

**CLI（终端 / headless profile）：**

```sh
dsh plugin --profile <profile名> add dsh-lark-bridge@<目标版本>
# 例如：
dsh plugin --profile desktop add dsh-lark-bridge@0.6.5
# DSH 0.4.0-rc.1 预览：
dsh plugin --profile desktop add dsh-lark-bridge@0.7.0-rc.1
```

该命令会直接把 profile 中的依赖更新到指定版本（已实测 0.6.3 → 0.6.4：无需先卸载，依赖变为精确版本，bundle 选择保留）。升级后核对插件页版本、`/lark-notify status` 或 `dsh-feishu status --json`。

**离线 tarball / 本地路径安装：** 通常没有自动“版本”区块；用新 tarball 重新 `dsh plugin --profile <profile> add /abs/path/dsh-lark-bridge-<版本>.tgz` 或卸载后再从插件页安装。tarball 安装不会变成注册表自动更新来源。

**数据保留：** 更新只替换插件包；`$DSH_HOME/lark-bridge` 下的映射、文档归档、通知数据与 DSH credentials 中的 webhook 凭据会保留。升级前仍建议备份。若更新失败，插件页会尽量保留/恢复原版本；不要删数据目录。

### 7.2 官方 `@deepseek-ai/dsh-feishu` 与 DSH

- 官方飞书插件要与当前 DSH 版本匹配（例如 DSH `0.3.0-rc.4` → `@deepseek-ai/dsh-feishu@0.3.0-rc.4`）。官方包的 npm `latest` 标签可能落后，优先用插件页更新或显式版本/`next`。
- 更新官方插件时只替换它自己的固定版 `@larksuite/cli`，不需要、也不会因为桥接再装第二份 lark-cli。
- `dsh-lark-bridge` 0.6.x 支持 DSH `0.3.0-rc.3` / `rc.4` / `rc.5`；0.7.0-rc.1 预览支持 DSH `0.4.0-rc.1`，并继续兼容 0.3.x。升级 DSH 到新版本前，先确认桥接和官方插件有兼容版本。
- 升级/重启后如果面板提示缺少 lark-cli，先确认官方插件状态或 `LARK_CLI_PATH` / `Config.cliPath`，再重新加载插件。

> 0.6.4、0.6.5 是纯文档版本（无运行时代码变更）；是否升级不影响运行功能。

---

## 8. 故障排查

| 现象 | 常见原因 | 处理 |
|---|---|---|
| 插件页「群 webhook 凭据」显示暂无绑定 | 还没有工作区映射或映射没有 `chatId` | 先 `dsh-feishu sync` / `workspace set`，再 `route`；等待 Host 应用后点面板 **刷新** |
| 面板卡片「未配置」 | 没保存过该工作区 webhook | 在该卡片粘贴该群 Webhook URL（需要签名则填 Secret）→ 保存 |
| 面板「测试」失败 | URL 错误/机器人被删；Secret 与群设置不一致（签名校验失败）；网络/代理；群被限制 | 在飞书群重新复制 webhook URL/Secret 并保存；检查飞书群自定义机器人开关；重试 |
| 群里收不到任何通知 | 该工作区路径没有匹配的 `chatId`；webhook 未配置；通知类别未启用；会话 cwd 不在映射路径下；`includeFinalAnswer` 没有打开但期待正文 | `dsh-feishu status --json` 看 `chat=`/`webhookConfigured`；面板 **模板与阈值** 看类别；用面板 **测试** 确认链路；核对工作区路径与会话 cwd |
| 在群里发 `list`/`#码`/内容一直没反应 | A 模式下没 @应用机器人；发送者不在 `allowedSenderIds`；`allowPromptInjection` 没开；应用机器人不在群；群没有 `chatId` 绑定；Host/lark-cli 不可用或事件消费者未运行 | 逐项检查：@应用机器人；白名单 open_id；打开允许注入；将应用机器人加入群；`dsh-feishu status --json`/`/lark-notify status`；`consumeBotEvents` 为 true；多 Host 共应用时只留一个消费者 |
| `list` 回复「当前群里没有活跃会话」 | 该工作区没有活跃根会话；会话在别的工区；只有子代理在跑；群绑定错工作区 | 在 DSH 中打开对应工作区并开始/继续一个根会话；核对群→映射路径；重新 `list` |
| 多个会话时发普通内容被提示无法判断 | 没指定目标且该工作区有多个活跃会话 | 先 `list`，再用 `#会话码 内容`（最稳）或 `N 内容` / `use N` 后发送 |
| `#会话码` 说找不到 | 会话码抄错/过期；该会话不属于本群工作区；会话已结束 | 重新 `list`，核对群和会话码；确认会话仍活跃 |
| `list` 后过一会发序号不生效 | 序号快照超过 10 分钟 | 重新 `list`，或直接用 `#会话码 内容` |
| 回答 `1` 被当成了别的/没生效 | 有 pending 提问/审批时消息优先作为答案；A 模式没 @；发送者不在白名单；`answerQuestions` 关闭 | @应用机器人回复；检查白名单/`answerQuestions`；若已超时会收到超时提示，请去 DSH Web 回答或重新发起 |
| 审批回复「允许」被忽略 | `answerApprovals` 默认关闭；未 @；不在白名单；超时 | 在「行为与通知」打开允许在飞书批准授权；@应用机器人回复；超时则 DSH Web 处理 |
| 超时后回复被提示「已超时，刚才的消息未转发」 | `answerTimeoutMs` 到期，问题/审批已回退 DSH Web | 在 DSH Web 回答或重新发起；如需更长等待，调大 `answerTimeoutMs` |
| `cli.configured=false` / `/lark-notify status` 显示 lark-cli unavailable | 未安装官方插件或手动 lark-cli；`Config.cliPath`/`LARK_CLI_PATH` 不对；独立 CLI 不读取 `Config.cliPath` | 按 README 安装匹配 DSH 的官方 `@deepseek-ai/dsh-feishu`，或手动提供 lark-cli；手动方式给终端设置 `LARK_CLI_PATH`，面板给 Host 设置 `cliPath`；重新加载；`lark-cli auth status` 确认登录 |
| `route` 报 lark-cli unavailable / 权限错误 / 找不到群 | CLI 没解析到 lark-cli（用 `LARK_CLI_PATH`/官方包）；lark-cli 用户缺建群、云盘或搜索权限；同名群不在可见范围；名称为空 | 先 `dsh-feishu status --json` 看 CLI；在终端设置 `LARK_CLI_PATH`；确认 lark-cli 用户登录/权限；改用已存在群 + `workspace set --group-name` + `route`，或 `workspace set --chat-id --folder-token` 手动绑定 |
| `route --create` 后群建了但不工作 / 看不到会话 | 映射是**无 path 的合成映射**（在 `sync`/映射前就 `route --create`） | 按 4.2 警告处理：备份映射，移除错误映射，先 `sync` 再 `route`；不要继续用该错误绑定 |
| 文档 `doc-push` 只有本地归档/文本，没生成飞书文档 | 缺 `docFolderToken`；lark-cli 缺失或用户未授权；无云盘/文档权限；网络 | `dsh-feishu workspaces` 看 `folder=✓`；缺则 `route --create` 或 `workspace set --folder-token`；检查 lark-cli 用户登录；修复后 `dsh-feishu doc-backfill` |
| 面板卡片显示「被 channel 遮蔽 / effective: false」 | 旧的 deprecated `channels` 配置有同一 `chatId` | 清理/迁移旧 channel 配置，避免一个群同时有 channel 和 workspace 凭据；刷新后重新配置工作区 webhook |
| `/lark-notify status` 出现 `skillConflict` | 存在旧的同名 `dsh-lark-bridge` 文件系统技能遮蔽了内置技能（常见于旧 v0.5 残留） | 只移除或改名提示中的旧 `dsh-lark-bridge` 技能目录（不要动其他 `lark-*` 技能）；刷新技能目录/重启后复查；插件不会替你删文件 |
| 群里出现重复响应/重复消息 | 多台 Host/多个 profile 同时用同一飞书应用并都 `consumeBotEvents: true`；一个群被多个映射使用 | 同一应用只保留一台 Host 消费事件（其余 `consumeBotEvents: false`）；确保一个群只绑定一个工作区 |

---

## 9. 安全、数据与备份

- **默认 fail-closed**：`allowedSenderIds: []` + `allowPromptInjection: false` + `inboundMode: mentions`。不要用空名单或 `A+` 模式敞开群权限；`allowedSenderIds` 只填可信用户的 `open_id`。
- **两种权限开关分开**：让飞书继续会话需要 `allowPromptInjection`；允许审批需要 `answerApprovals`（默认关）。按最小权限开启。
- **webhook 凭据只写**：URL/Secret 只在插件面板输入，保存到 DSH credentials；不会回显，CLI 不接收，不要写入命令行、脚本、仓库、聊天或日志。本手册不要求也不展示任何真实 URL/Secret。
- **不要把 `.credentials.yaml` 内容发给 AI 或粘贴到任何地方**；备份 `$DSH_HOME` 时妥善保护。
- **数据位置**：
  - 插件配置：DSH profile 的 Config/patch（由 DSH 管理）；
  - 映射与队列：`$DSH_HOME/lark-bridge/workspaces.json`、`pending-ops/`；
  - 文档归档：`$DSH_HOME/lark-bridge/docs/` 与 `docs/index.json`；
  - 飞书 webhook 凭据：DSH credentials（键按工作区派生），不要手工编辑。
- 不要把测试群/测试机器人长期留在生产飞书租户；测试结束及时删群或移除自定义机器人、清理测试凭据。
- 群消息是**不可信输入**：即使发送者在白名单，被注入的会话也会执行真实操作；只把驱动会话/审批权限授予你信任的人，重要操作在 DSH Web 复核。
- 备份建议：重大变更/升级前备份 `$DSH_HOME/profiles/<profile>` 与 `$DSH_HOME/lark-bridge`；不要只依赖 `.dsh` 的某个单文件。恢复时先停 DSH/插件。

---

## 10. 已知限制（0.6.x）

- **非交互卡片**：不支持问题/审批的可点击卡片按钮，`cards`/`cardRecheckMs` 已弃用；回复用文本。
- **只用自定义机器人 webhook**：没有应用机器人 p2p/私聊传输；只能发到群；飞书不提供 API 创建/读取自定义机器人，必须手动添加并填 panel。
- **不自动新建会话**：必须先有活跃根会话；子代理不参与 `list`/继续。
- **进程死亡 watchdog 未实现**：0.6 仅占位，0.7 计划；DSH 异常崩溃时无法依赖告别通知。
- **部分停止类通知的真实覆盖有限**：目标阻塞（`stop:blocked`）、令牌上限（`stop:max-tokens`）、异常中断闭合（`stop:interrupted`）目前主要由事件形状/单元覆盖；真实模型下可能不总是按预期送达。用户/父上下文主动中止的 `stop:aborted` 默认按设计抑制。请以 DSH Web 状态为准。
- **回答提问为文本解析**：选项/序号主要在第一个问题且选项来自 `options` 时匹配；多个问题/复杂选择建议在 DSH Web 回答；同一群多个 pending 时仅最新一个可由飞书回答。
- **超时后回退 Web**：`answerTimeoutMs` 到期后飞书不再接收该请求的回答；迟到 10 分钟内的非命令回复不会被转发；不能依赖超时后在飞书补答。
- **文档回填是手动的**：`doc-push` 失败后需 `doc-backfill`；大文档可能只发文本备查；原生创建需要 lark-cli 用户授权和 folder token。
- **未知群不会自动发现/绑定**：入站只处理已映射群；`autoDiscover` 仅对已知工作区出站/cwd 生效。
- **一个映射只有一个 `chatId`**：一个工作区同时只指向一个群；一个群不要绑多个工作区。
- **全局配置不按工作区隔离**：白名单、通知类别、模板、超时等全局共用；只有群/webhook/文档目录/会话按工作区独立。
- **旧 v0.5 迁移/旧技能**：升级自 v0.5 需按 README 迁移；旧 `dsh-lark-bridge` 文件系统技能可能触发 `skillConflict`，需手动移除/改名该旧目录。

---

## 11. 命令与配置速查

### 11.1 CLI 命令（`dsh-feishu`）

| 命令 | 说明 |
|---|---|
| `status [--json]` | 只读诊断（映射、CLI 解析、serverLabel、迁移） |
| `webhook status [--json]` | webhook 配置概览，不含 URL/Secret |
| `workspaces [--json]` | 查看工作区映射 |
| `workspace set <name\|path\|id> [--chat-id ID] [--folder-token TOKEN] [--group-name NAME]` | 排队更新非敏感工作区映射；`--folder-token` 设置云文档文件夹 |
| `route <group> [folder] [--create] [--keep-partial]` | 匹配/创建群与云文档目录并绑定工作区；`--create` 会真实创建资源；`--keep-partial` 失败时保留已建资源 |
| `sync [--dry-run]` | 同步 DSH 工作区骨架并只读发现已有群/文件夹；`--dry-run` 只报告 |
| `doc-push <workspace> --title T (--file PATH\|-\|--content TEXT)` | 本地归档并尝试发布到该工作区飞书文件夹 |
| `doc-backfill [--limit N]` | 重试未完成的原生文档创建 |
| `doc-list [--json]` | 列出文档归档状态/链接 |
| `doc-smoke [workspace] [--dry-run]` | 创建一篇一次性测试飞书文档（真实执行；`--dry-run` 预览） |
| `health [--json]` | dataDir、Node、lark-cli 解析尝试等 |
| `init` | 准备 pending-ops 并排队 init（一般 `sync` 即可） |
| `migrate-capture ...` | v0.5 迁移捕获（配合仓库 `install.sh --migrate`） |

全局选项：`--dsh-home DIR`、`--data-dir DIR`、`--json`。`<dsh-feishu>` 的调用入口见 2.1。

### 11.2 群内命令（必须满足入站权限；A 模式下每条 @应用机器人）

| 消息 | 作用 |
|---|---|
| `list`（也支持 `ls`/`sessions`/`会话`/`会话列表`/`列表`） | 列出当前工作区活跃根会话与 `#会话码`（记住 10 分钟） |
| `use N`（也支持 `switch N`/`choose N`/`选 N`/`用 N`） | 将列表第 N 项设为本人默认会话 |
| `#<6位会话码> <内容>` | 向指定会话发内容（最稳，直接指定） |
| `<序号> <内容>` | 用最近一次 `list` 的序号发内容（10 分钟内） |
| 普通内容 | 按默认会话/唯一活跃会话/等待会话规则路由 |
| 提问回复：序号、选项文字或自定义文本 | 回答最新 pending 提问 |
| 审批回复：`允许`/`同意`/`批准`/`allow`/`yes`/`y`/`1` 或 `拒绝`/`不同意`/`deny`/`no`/`n`/`2` | 回复最新 pending 审批（需开启 `answerApprovals`） |

### 11.3 关键配置项

| 配置 | 默认 | 建议 |
|---|---|---|
| `inboundMode` | `mentions` | 保持 `mentions`；只有明确需要才改 `all`，且白名单必须非空 |
| `allowedSenderIds` | `[]` | 必填可信用户 `open_id`（每行一个）；空 = 全部拒绝 |
| `allowPromptInjection` | `false` | 需要群内继续会话时打开；只收通知保持关 |
| `answerQuestions` | `true` | 允许白名单用户在群里回答提问 |
| `answerApprovals` | `false` | 非必要不打开；打开了才能群内审批 |
| `answerTimeoutMs` | `600000` | 按需调大；超时后回退 Web |
| `includeFinalAnswer` | `false` | 需要通知带最终回答时打开（注意敏感内容外发） |
| `includeSubagents` | `false` | 一般保持关 |
| `fallbackToLiveSession` | `true` | 一般保持开；多会话时建议用 `#码` |
| `consumeBotEvents` | `true` | 单 Host 保持开；多 Host 共享同一应用只留一台 |
| `serverLabel` / `docsRootName` | 空（主机名首段 / `DSH-<serverLabel>`） | 自定义群名/文档根时设置；修改后新骨架/目录会跟随，旧绑定需重新核对 |
| `cliPath` | 空 | Host 手动 lark-cli 时设为可执行文件绝对路径；CLI 命令另用 `LARK_CLI_PATH`/官方包 |
| `categories.*.enabled` / `template` 及阈值 | 见 5.1 | 全局通知类别/模板控制 |
| `workspaceSync` / `autoDiscover` | `true` / `true` | 一般保持默认 |
| `smokeTest` | `false` | 仅在需要加载时自动发测试文本时开启（会发到所有已配置绑定） |

### 11.4 面板区块速查

- **行为与通知**：入站模式、发送者白名单、注入/回答问题/审批开关、最终回答、子代理通知、事件消费、通知类别开关；底部 **保存行为参数**。
- **群 webhook 凭据**：每个工作区/绑定一张卡片，卡片显示工作区名与 ID、配置状态；输入 Webhook URL、可选签名 Secret，**保存 / 测试 / 清除**；**刷新** 重新读取。
- **模板与阈值**：各通知类别模板、延迟/防抖/节流等高级参数。
- **迁移状态**：v0.5 迁移状态（新装用户通常为 none）。
- **lark-cli**：Host 解析到的 CLI 来源与可用性。

---

*文档随 0.6.5 发布；如果实际界面文字与这里略有差异，以「插件 → dsh-lark-bridge（飞书桥接）」和 `dsh-feishu --help` 为准。*
