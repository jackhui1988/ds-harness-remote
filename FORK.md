# Fork notes (Jack's merged local+remote build)

This repository is a hard fork of [`ds-harness-remote`](https://github.com/liguobao/ds-harness-remote).
It keeps the upstream plugin contract (same plugin id `com.r2049.ds-harness-remote`, same
`/ds-harness-remote` control prefix), so installing it replaces the upstream plugin on a machine.

Baseline: upstream `0.6.11`. Current fork version: `0.6.11-fork.7`.

Upstream `0.5.20 → 0.6.11` added DSH 0.3 compatibility (peer ranges accepting
`>=0.3.0-alpha.1`, Session V3 retained for later Harness versions, the DSH 0.3
endpoint allowlist incl. `deviceHub/*` / `subagents/interruptByUser`, and the
DSH 0.3 `session/list` subagent projections). This fork rebases the local
features on that baseline, so it supports DSH 0.3 host AND client builds
(verified on DSH `0.3.0-rc.2` source runtime). The merged model picker also
handles DSH 0.3's `models/catalog` endpoint in addition to the older
`session/modelCatalog`.

## What this fork adds

| Slice | Feature |
| --- | --- |
| S1 | **Merged workspace list.** One sidebar shows the LOCAL host's workspaces *and* the connected remote Host's workspaces (remote ones titled `[云端] …`, local ones `[本地] …`). Calls are routed by id ownership: `remote:<deviceId>:<id>` goes to the remote carrier with the tag stripped, raw ids stay local. |
| S2 | **Whole-stream id tagging.** Every remote-sourced stream (`$events`, `session/control`, `session/follow`, …) is rewritten on the way in: values *and object keys* shaped like `session-<uuid>` get tagged, so the client's session table and the workspace rosters agree. |
| S3 | **Startup auto-connect + default workspace.** `autoConnect` reconnects silently with stored credentials; `defaultWorkspace` pre-selects a workspace; a page that booted in local mode reloads itself once when the Host switches to remote (loop-proof: it must first have observed local mode, at most one reload per minute). |
| S4 | **Workspace surface extras + local sync binding.** An explicit "添加本地工作区 / 添加远端工作区" pair, a "设定本地同步目录" entry on remote workspace menus, the `sync.bind` / `sync.binding` / `directory.pick` / `ui.diag` control endpoints, and the native folder chooser prefill. |
| S5 | **Tunnel liveness + reconnect.** A periodic liveness probe catches the half-open tunnel left by sleep/network moves and hands it to the runtime's close/recovery path. |
| S6–S11 | Native folder picker (`directory.pick`), binding lookup (`sync.binding`), per-machine merged-view order (`workspace/insertBefore` captured locally), hidden local twin for bound workspaces, file staging (`file.stage` / local-path rewriting in remote prompts), and the merged model catalog. |

## Configuration

The settings service rewrites this plugin's entry in `cordis.patch.yml` from its own snapshot, so
manually inserted keys can be dropped. These therefore also read environment variables on the Host:

| Env var | Meaning |
| --- | --- |
| `DSH_REMOTE_AUTOCONNECT=true` | reconnect to the remote Host on startup |
| `DSH_REMOTE_AUTOCONNECT_TARGET=<deviceId>` | pin which Host to auto-connect to |
| `DSH_REMOTE_DEFAULT_WORKSPACE=<title or path>` | workspace to land in after auto-connect |
| `DSH_REMOTE_PEER_TOOLS=true` | opt in to cross-device peer tools (`peerTools.enabled`, off by default) |

## Diagnostics (headless)

Written under `$DSH_HOME/remote-diagnostics/<server-hash>/` (never inside the strictly validated identity directory):

- `merged-debug.json` — what the merge layer actually saw: follow baselines (local/remote item
  counts, tagged samples), stream/dispatch counters, errors.
- `ui-diag.json` — what the browser page injected and clicked (`extras.installed`,
  `addButtons.injected`, `addMenu.probe` label lists, `sync.bind` results).
- `connection-diag.json` — connection lifecycle events (heartbeat start/failure, reconnect).

Both are plain JSON so `node_exec` / `cat` can read them without the GUI.

## Local sync integration

`sync.bind` resolves a remote workspace by title through the *connected* Host and asks the local
`dsh-sync` service (if installed) to bind that remote path to a folder on this machine. Bindings
live in the shared object-store registry as `{slug: {remotePath, nodes: {<nodeId>: {localPath}}}}`:
one workspace may be bound on several machines, the remote side publishes for any workspace with at
least one subscriber and does not own a single binding.

## Install

Built entries are committed (`packages/plugin/dist/index.js`, `packages/plugin/dist/client.github.js`),
so a checkout installs without building:

```bash
dsh plugin --profile <profile> add <path-or-github-url-or-tgz>
```

Prebuilt artifacts for this version (after `npm pack`):

| Artifact | Use |
| --- | --- |
| `ds-harness-remote-0.6.11-fork.7-host.tgz` | Linux Host (`CLIENT_ONLY_BUILD=false`) |
| `ds-harness-remote-0.6.11-fork.7-client.tgz` | Windows / macOS / other Remote clients (`CLIENT_ONLY_BUILD=true`) |

Install on Windows / macOS with DSH 0.3.0:

```powershell
dsh plugin --profile <profile> add "D:\path\ds-harness-remote-0.6.11-fork.7-client.tgz"
```

```bash
dsh plugin --profile <profile> add /path/ds-harness-remote-0.6.11-fork.7-client.tgz
```

The client build logs `client-only build: local Harness session generation`
with the detected DSH version/generation and never logs `host identity ready`.

## Build / test

```bash
pnpm install
pnpm --filter './packages/**' -r --workspace-concurrency=1 build   # NODE_ENV=production
pnpm --filter './packages/plugin' exec vitest run tests/merged-harness.test.ts
```

`scripts/verify-version-sync.mjs` requires the version to match in every `package.json`,
`packages/plugin/src/version.ts` and `dsh-plugin.json`.

## Client-only builds (Windows / macOS clients)

`packages/plugin/src/build-flags.ts` 的 `CLIENT_ONLY_BUILD` 控制产物形态：

- `activate()` 不构造、不启动 `HostPluginRuntime`（无 host 身份、无 host 控制连接、无 host 授权）；
- 解析后的 `role` 强制为 `client`，`hostControl.enabled` 强制 false（profile 里残留 `role: host` 也不会生效）；
- `settings.role.set` 拒绝 `host`，报 `METHOD_NOT_ALLOWED`；
- 状态里 `hostAuthorizationAvailable=false`、没有 `host` 字段，客户端 UI 的 Host 区块因此全部隐藏。

理由：Windows / macOS 机器只做 Remote client。此前 `role: client` 仍然启动 host runtime，relay 上残留的
Host 凭据失效后，设备发现会被 `assertHostAuthorizationForDeviceDiscovery` 直接拒绝
（"The local Host authorization is no longer valid"）。

Host 侧构建必须把该常量保持为 `false`。本仓库提交的 `packages/plugin/dist/index.js` 是
host 构建；客户端 tgz 是临时把常量改为 `true` 重新构建后打出的。

同时修复（fork.28 起）：`typert-gateway-switch.ts` 的 `dispatchRpc` 转发改为可变参数，
把 DSH 0.2.1 新增的第 4 个参数（本地 Peer）透传给 `localDispatch`，否则 `assertPeerLive`
读 `undefined.signal`，本地 `/api/*` 全部 `gateway/internal`。这项修复的上游等价物
（owner peer / fallback peer）已进入 0.6.11 基线，0.6.11-fork.1 改用上游实现。

## 0.6.11-fork.7 变更

- **修复合并模式下本地 session 的权限/提问弹窗不出现**：`$events` 现在除本地外壳
  事件外，还转发本地的 `waterfall` 帧（`approval/request`、`user-questions/request`）
  与 `cancel` 帧；浏览器 Remote Event 消费者只接受一个 `ready` 帧，合并层对外只暴露
  一个 ready（优先远端），并记录每个 waterfall `eventId` 的来源 Host 与原始
  `clientId`。`$events/result` 回到合并层时按来源改写 `clientId` 并投递到 local 或
  remote 网关，因此本地与远端 session 的审批/问答都能在各自 Host 上正确落地。
- **去掉错误的「升级到 0.6.11」提示**：fork 版本（`x.y.z-fork.N`）从 GitHub tag
  分发，npm registry 的 upstream `latest` 不是 fork 的升级包。
  `PluginUpdateChecker` 对 fork 版本跳过 registry 检查（不请求、不发布 update
  snapshot），侧栏 `⬆ 0.6.11` 后缀、更新徽标和自升级探测一并消失。
- 账号行 Compact 入口继续使用 fork.6 的布局修复；隐藏更新后缀的规则保留。

## 0.6.11-fork.6 变更

- Compact 账号行入口布局修正（承接 fork.5）：把账号行覆盖样式放进最后注入的
  `shell.ts`（此前 workspace-extras 先注入，等优先级规则被 shell 样式覆盖）；
  账号行入口高度改为 32px 与原生账号按钮对齐；隐藏更新后缀 `⬆ version` 避免挤占
  空间；「刷新」「退出」按 刷新→退出 的顺序在流内排列（标签可收缩省略）。

## 0.6.11-fork.5 变更

- 修复 Compact 侧栏入口（portalled 到账号/设置行）中「刷新」与「退出」错位/重叠：
  - `.dshRemoteSidebarEntry` 增加 `position: relative`，注入的「刷新」按钮不再相对
    整条 triggerRow 绝对定位。
  - 账号行内的入口改为流式 flex 布局：模式按钮让出固定右侧留白，label 可收缩省略；
    「刷新」「退出」成为行内固定宽度按钮，高度 32px 与账号行对齐；入口 wrapper 的
    对话宽度上限从 50% 调到 60%，仍给原生「更多/设置」入口留出空间。

## 0.6.11-fork.4 变更

- **本地外壳统一归本地（合并模式）**：左侧栏面板（插件 / 自动化 / 更多）及其
  client UI 模块本来就由本地 DSH 加载，因此这些面板的管理/配置接口固定路由到
  local，而不再默认走远端：
  `pluginManager/*`、`pluginInventory/*`、`pluginRegistryProbe/*`、
  `pluginMarket/*`、`schedule/*`、`settings/*`、`llm/*`、`credentials/*`、
  `models/initializeDefaultModel`。
  - 修复远端模式下「插件 → 添加插件」报
    `METHOD_NOT_ALLOWED: The requested Harness Remote endpoint is not allowed.`：
    `pluginManager/inspect` 属于本地插件管理（`installBundle`/`removeBundle`
    等本来就是 owner-only），现在整个插件管理页操作本地 DSH。
  - 插件页显示的插件列表、插件配置表单（settings）、自动化任务、模型/凭据设置
    与本地侧边栏条目归属一致；workspace/session 数据仍按 id 归属走 local 或
    remote 合并路由，模型目录 `models/catalog` 仍保持两端合并。
  - `$events` 在保持远端事件原样打标转发的同时，额外转发本地外壳事件
    （`plugin-manager/*`、`settings/*`、`schedule/*`、`credentials/*`、`llm/*`），
    使本地外壳修改后能及时刷新；其他本地事件（如本地 session 事件）仍不转发。
  - 远端 Host 的插件面板/管理仍应通过远端 Host 自己的 DSH Web UI；插件面板
    的 client JS 不会被下载到本地执行（安全与版本边界）。本地 RDP 等 OS 动作
    需要本地安装对应插件（如 `dsh-aliyun-desk`），不能靠远端面板触发。
- 注意：`settings/*` 等设置页数据现在读取本地 DSH；如需修改远端 Host 的模型/
  凭据/插件配置，请打开远端 Host 的 DSH Web UI。`agentPresets/*`、
  `permissionPresets/*`、`skills/*` 等仍维持原有远端/合并路由（会话与工作区
  创建时按远端 Host 能力使用）。

## 0.6.11-fork.3 变更

- **跨设备工具（默认关闭，两端都要开启）**：新增配置 `peerTools.enabled`（或环境变量
  `DSH_REMOTE_PEER_TOOLS=true`），并在 `harness.transport.describe` 宣告
  `remote.peer.tools.v1` capability（`capability` 只在启用时出现）。
  - Client -> Host（`remote_*` 工具套件，启用后随既有 14 个工具一起在 @Host 提及/发现后注入）：
    `remote_run_command` 在 Remote Host 上执行 shell 命令；`remote_spawn_subagent`
    在 Host 的指定 workspace 新建独立 Harness 会话并排队任务，返回 `sessionId`。
  - Host -> Client（Host 进程内的工具，启用后对 Host 侧 Agent 可见）：
    `client_list_connected`、`client_list_workspaces`、`client_run_command`、
    `client_spawn_subagent`。
  - 传输：Client -> Host 走认证 RPC `peer.tools.call`；Host -> Client 走
    `peer.tool.request` / `peer.tool.cancel` 事件 + Client 回传的 `peer.tools.result`
    RPC；Client 连接后以 `peer.tools.hello` 宣告，Host 只在收到宣告后才发送客户端请求。
  - 边界：命令用目标机 `ctx.shell` 的默认 sandbox 策略（无目标端交互审批），输出每流截断
    64,000 字符；参数严格校验，`timeoutMs` 1,000–600,000；Host 侧最多 32 个在途请求、
    Client 侧最多 16 个并发，单请求超时 660s；连接断开/替换时在途请求 fail-closed，
    不自动重放。`spawn_subagent` 不是当前会话的子 agent，只是目标机上的新独立会话。
- 注意：`peerTools.enabled` / `remoteTools.enabled` 在插件启动时读取，改配置后重启 DSH 生效。
- 协议与工具文档同步更新：`docs/protocol.md` §16.5 / §20、`docs/remote-tools.md`、
  `docs/design/plugin/functional-design.md`。

## 0.6.11-fork.2 变更

- 诊断文件从 `$DSH_HOME/remote/servers/<hash>/client/` 迁到
  `$DSH_HOME/remote-diagnostics/<hash>/`：0.6.x 的存储归属校验会把身份目录里的
  未知文件（旧的 `ui-diag.json`）判成 `STORAGE_CONFLICT` 并拒绝启动 Remote 插件。
  升级时删除/移走旧身份目录里的 `ui-diag.json` 即可。

## 0.6.11-fork.1 变更（上游 0.6.11 + fork 功能）

- 基线从 0.5.20 升到 0.6.11，获得上游的 DSH 0.3 运行时兼容；fork 重新适配到上游的
  owner-peer / 连接池 / ClientReconnect 架构（不再保留旧的 peer 借用 shim）。
- 合并视图（S1/S2/S8/S9）继续生效：本地+远端工作区合并、id 打标/解标、
  本机工作区顺序、已绑定远端工作区的本地双胞胎隐藏。
- 自动连接/默认工作区/切远程后单次刷新、工作区扩展菜单、原生目录选择、
  同步绑定、本地文件暂存、隧道心跳都按 0.6.11 的新接口重接。
- 合并模型目录同时处理 DSH 0.3 的 `models/catalog` 与旧 `session/modelCatalog`。
- 上游 0.6.11 已移除旧的 remote file viewer，fork 的 Save As 放行补丁随之退役。
