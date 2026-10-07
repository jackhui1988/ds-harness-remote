# Fork notes (Jack's merged local+remote build)

This repository is a hard fork of [`ds-harness-remote`](https://github.com/liguobao/ds-harness-remote).
It keeps the upstream plugin contract (same plugin id `com.r2049.ds-harness-remote`, same
`/ds-harness-remote` control prefix), so installing it replaces the upstream plugin on a machine.

Baseline: upstream `0.4.27`. Current fork version: `0.4.27-fork.12`.

## What this fork adds

| Slice | Feature |
| --- | --- |
| S1 | **Merged workspace list.** One sidebar shows the LOCAL host's workspaces *and* the connected remote Host's workspaces (remote ones titled `[远端] …`). Calls are routed by id ownership: `remote:<deviceId>:<id>` goes to the remote carrier with the tag stripped, raw ids stay local. |
| S2 | **Whole-stream id tagging.** Every remote-sourced stream (`$events`, `session/control`, `session/follow`, …) is rewritten on the way in: values *and object keys* shaped like `session-<uuid>` get tagged, so the client's session table and the workspace rosters agree. |
| S3 | **Startup auto-connect + default workspace.** `autoConnect` reconnects silently with stored credentials; `defaultWorkspace` pre-selects a workspace; a page that booted in local mode reloads itself once when the Host switches to remote (loop-proof: it must first have observed local mode, at most one reload per minute). |
| S4 | **Workspace surface extras + local sync binding.** An explicit "添加本地工作区 / 添加远端工作区" pair, a "设定本地同步目录" entry on remote workspace menus, and the `sync.bind` / `ui.diag` control endpoints. |

## Configuration

The settings service rewrites this plugin's entry in `cordis.patch.yml` from its own snapshot, so
manually inserted keys can be dropped. These therefore also read environment variables on the Host:

| Env var | Meaning |
| --- | --- |
| `DSH_REMOTE_AUTOCONNECT=true` | reconnect to the remote Host on startup |
| `DSH_REMOTE_AUTOCONNECT_TARGET=<deviceId>` | pin which Host to auto-connect to |
| `DSH_REMOTE_DEFAULT_WORKSPACE=<title or path>` | workspace to land in after auto-connect |

## Diagnostics (headless)

Written next to this plugin's client identity directory (`$DSH_HOME/remote/servers/<hash>/client/`):

- `merged-debug.json` — what the merge layer actually saw: follow baselines (local/remote item
  counts, tagged samples), stream/dispatch counters, errors.
- `ui-diag.json` — what the browser page injected and clicked (`extras.installed`,
  `addButtons.injected`, `addMenu.probe` label lists, `sync.bind` results).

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

## Build / test

```bash
pnpm install
pnpm --filter './packages/**' -r --workspace-concurrency=1 build   # NODE_ENV=production
pnpm --filter ds-harness-remote exec vitest run tests/merged-harness.test.ts
```

`scripts/verify-version-sync.mjs` requires the version to match in every `package.json`,
`packages/plugin/src/version.ts` and `dsh-plugin.json`.
