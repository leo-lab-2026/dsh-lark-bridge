# DSH 兼容性策略与自动化

> 状态：2026-12-25 拍板并落地第一版。  
> 目标：DSH 发布后 **24–48 小时内**给出有证据的兼容性结论；只在结论需要时发插件新版。  
> 本文件是策略说明；机器可读的已验证矩阵在仓库根目录的 `compatibility.json`。

## 1. 已拍板的策略

| 项 | 决定 |
|---|---|
| `engines.dsh` | **宽松可安装 + 已验证矩阵**。`engines.dsh` 是可安装门禁，不是“已验证清单”。当前保持 `^0.3.0-rc.3`，覆盖 DSH 0.3.x。 |
| 已验证矩阵 | `compatibility.json` 记录精确验证过的 DSH 版本、插件版本、验证级别、日期和证据。 |
| 自动化上限 | 自动探测、测试、开 PR、自动发 `next` 预发布和 stable；只有必须人工判断的环节才停。 |
| 支持窗口 | 当前稳定线 + 上一条稳定线，至少 30 天。 |
| alpha | 只做研究和影响评估，不承诺发版。 |
| 跟进节奏 | 24–48 小时跟上即可，不追求贴着 DSH 发版时间。 |
| 探测位置 | **云端 GitHub Actions**，不依赖用户工作电脑上的 DSH 是否打开。 |
| 版本规则 | 插件 minor 跟随 DSH minor 线：`0.6.x ↔ DSH 0.3.x`，`0.7.x ↔ DSH 0.4.x`，依此类推；DSH 1.0 起插件进入 `1.0.x`。具体映射见 `compatibility.json` 的 `versionLines`。 |

## 2. 什么时候探查

- **云端定时监听**：`dsh-watch` 每 6 小时运行一次，同时看 GitHub Releases（`dsh-v*`）和 npm `@deepseek-ai/dsh` 的 `latest` / `next` / `alpha` dist-tag。
- **预发布不等同 stable**：`rc`/`beta` 即使被 npm `latest` 指向也按 `next` 处理，`alpha` 按 `alpha` 处理；只有无预发布后缀的版本才会成为 stable。
- **不依赖本机 DSH 打开**：用户的工作电脑可以随时开关；监听在 GitHub 上完成。
- **新版本去重**：已在 `compatibility.json` 的 `verified` / `research` / `knownIncompatible` / `ignored` 中的版本不会重复建 issue。
- **自动触发检查**：每个新版本建一个兼容性 issue，并自动派发 `compat` workflow。
- **插件 PR / push**：`ci.yml` 会用“最新已验证 DSH”跑一次真实 DSH smoke，防止插件自身回归。
- **用户侧**：本机 DSH 启动不是探测主渠道；后续可在插件状态页显示当前 DSH 版本和矩阵提示，但不作为自动化前提。

## 3. 调研与分级

每次 DSH release 自动收集 release notes、compare diff、upgrade guide、包清单和 Node engines 变化，并映射到插件的契约面：

- 安装与清单：`engines.dsh`、`engines.node`、`dsh.bundle.patch`、`dsh.client.inject`、exports、`@deepseek-ai/schemastery`。
- Host / Cordis：`apply`/`inject`、`ctx.inject`、`ctx.effect`、`ctx.on` 事件选项、`ctx.get` 服务键、`ctx.fiber`。
- 服务与事件：`agents`、`sessionController`、`workspaceRegistry`、`sessionTitle`、`credentials`、`configEditor`、`skills`、`commands`、`subprocess`、`connection`/`webServer`、`user-questions/request`、`approval/request`、`session/event`、`agent/status`。
- Client：`plugins.bundle.config` slot、`connection.rpc.call`、locale。
- 外部依赖：官方 `@deepseek-ai/dsh-feishu`、`lark-cli`、Node 运行时。

分级：

| 级别 | 含义 | 动作 |
|---|---|---|
| 绿 | 未触及契约面，L1 通过 | 只更新已验证矩阵，不发版 |
| 黄 | 触及但可兼容，或小改/依赖升级 | 先 `next` 预发布，L1+L2 后 stable |
| 红 | 契约破坏 | 开适配分支/PR，先预发布；必要时开新兼容线 |
| 未知 | 证据不足 | 不宣称兼容；已知坏则收紧 `engines.dsh` 或 deprecate |

LLM/agent 可以读 release notes、diff、upgrade guide 并写报告或 PR，但**通过与否由可复现测试决定**。

## 4. 测试级别

- **L0**：包清单、`engines`、exports、接口/类型 diff、模块导入。
- **L1**：隔离运行时 smoke。使用全新 `DSH_HOME`，安装精确 DSH 版本和插件 tarball，启动真实 DSH Host，检查：
  - 安装门禁和插件行；
  - Host 启动、Web UI 可访问；
  - 插件实际运行并创建数据目录；
  - `dsh-feishu status --json` 可用。
- **L2**：真实飞书测试群 + 真实模型 canary；只对 stable/rc 做，凭据放受保护环境，不进日志。

当前 L1 由 `scripts/compat-smoke.mjs` 实现，使用 mock/无飞书凭据，不接触用户 profile。真实飞书/模型 canary 仍需要专用测试环境和人工/受保护 runner。

## 5. 自动化流水线

```text
dsh-watch（每 6 小时，云端）
  -> 新 DSH 版本
  -> 建 issue + 派发 compat
  -> 安装精确 DSH 版本 + 打包插件
  -> L1 隔离 smoke
  -> 评论报告
     ├─ 失败：标 compat:failed / needs-adaptation，等待适配
     ├─ alpha 通过：只记录 research，不承诺发版
     └─ stable/next 通过：更新 compatibility.json，开 PR 并自动合并（仅矩阵 PR）
  -> 版本 PR 合并（chore(release): ...）
  -> auto-release 自动打 tag
  -> publish.yml 自动发 npm + GitHub Release
```

相关文件：

- `compatibility.json`：已验证矩阵和策略。
- `scripts/dsh-watch.mjs`：抓取上游 release / dist-tag，输出候选版本。
- `scripts/dsh-watch-apply.mjs`：建 issue、派发 `compat`。
- `scripts/compat-smoke.mjs`：L1 真实 DSH 隔离 smoke。
- `scripts/compat-record.mjs`：把通过的 L1 报告写入矩阵。
- `scripts/release-tag.mjs`：识别合并后的 release PR 并自动打 tag。
- `.github/workflows/dsh-watch.yml`：云端定时监听。
- `.github/workflows/compat.yml`：单版本兼容性检查、报告、矩阵 PR。
- `.github/workflows/auto-release.yml`：release PR 合并后自动打 tag。
- `.github/workflows/publish.yml`：现有 tag → npm/GitHub Release 发布（OIDC、provenance、同一 tarball）。
- `.github/workflows/ci.yml`：单元测试 + 真实 DSH smoke（Linux/Windows）。

## 6. 什么时候发插件新版

- **绿且 `engines.dsh` 已覆盖**：只更新矩阵，不发版。
- **绿但需要放宽 `engines.dsh` 或修元数据**：patch。
- **黄**：先 `next` 预发布，L1+L2 后 stable。
- **红**：适配分支/PR；0.x 阶段升 minor，或升 major；必要时开新兼容线。
- **未知/无法验证**：不宣称兼容；已知坏则收紧 `engines.dsh` 或 deprecate。

版本号不镜像 DSH 版本号；按上面的 `versionLines` 映射。`engines.dsh` 保持宽松，未验证版本可加载，但矩阵和报告明确标为未验证；只有已知不兼容才收紧。

## 7. 自动化边界

**自动完成：**

- 云端探测、去重、建 issue、派发检查；
- 安装精确 DSH、打包插件、跑 L1、上传报告、评论 issue；
- 通过后更新矩阵、开 PR 并自动合并（仅矩阵 PR；若分支保护要求检查则留 PR 待审）；
- release PR 合并后自动打 tag，由现有 `publish.yml` 自动发布 `next`/`latest`；
- 发布后由现有 workflow 校验 npm 版本可见性和 GitHub Release。

**必须人工/agent 参与：**

- 红/黄变更的代码适配和 PR 合并；
- 真实飞书/模型 L2 canary 的凭据与测试群；
- 收紧 `engines.dsh`、deprecate 已发布版本；
- 需要判断是否开新兼容线、是否调整支持窗口。

## 8. 当前矩阵（2026-12-28）

| DSH | 插件 | 级别 | 证据 |
|---|---|---|---|
| 0.3.0-rc.3 | 0.6.2 | L2 | 既有 WSL2 兼容性验证 |
| 0.3.0-rc.4 | 0.6.2 | L2 | 既有 WSL2 兼容性验证 |
| 0.3.0-rc.5 | 0.6.5 | L1 | 本机 Windows 隔离 smoke，2026-12-25 |
| 0.4.0-rc.1 | 0.7.0-rc.1 | L1 | 本机 Windows 隔离 smoke，2026-12-28 |

`0.4.0-alpha.1`–`alpha.3` 只做研究，不进入 `verified`；它们的 L1 研究在安装门禁被 0.6.5 的 `engines.dsh` 拒绝，符合“alpha 不承诺、先研究”的策略。`0.4.0-rc.1` 的 L1 在插件 `0.7.0-rc.1`（`engines.dsh: ^0.3.0-rc.3 || ^0.4.0-rc.1`）上通过；这是 `0.7.x` 预览线，正式 `0.7.0` 等待 DSH 0.4 stable 和后续验证。
