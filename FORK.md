# Fork notes (Jack's merged local+remote build)

This repository is a hard fork of [`ds-harness-remote`](https://github.com/liguobao/ds-harness-remote).
It keeps the upstream plugin contract (same plugin id `com.r2049.ds-harness-remote`, same
`/ds-harness-remote` control prefix), so installing it replaces the upstream plugin on a machine.

Baseline: upstream `0.6.11`. Current fork version: `0.6.11-fork.2`.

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
| `ds-harness-remote-0.6.11-fork.2-host.tgz` | Linux Host (`CLIENT_ONLY_BUILD=false`) |
| `ds-harness-remote-0.6.11-fork.2-client.tgz` | Windows / macOS / other Remote clients (`CLIENT_ONLY_BUILD=true`) |

Install on Windows / macOS with DSH 0.3.0:

```powershell
dsh plugin --profile <profile> add "D:\path\ds-harness-remote-0.6.11-fork.2-client.tgz"
```

```bash
dsh plugin --profile <profile> add /path/ds-harness-remote-0.6.11-fork.2-client.tgz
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
