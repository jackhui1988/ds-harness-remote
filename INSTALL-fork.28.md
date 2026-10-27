# ds-harness-remote 0.4.27-fork.28（修 DSH Desktop 0.2.1 启动崩溃）

## 病因（已在本机用 0.2.1-rc.2 复现并验证）

DSH 0.2.1 给 typert gateway 的 `dispatchRpc` 增加了第 4 个参数（调用方 Peer）。
0.4.27（包括基于它的 fork.23）的转发 shim 只传 3 个：

```js
this.runtime.dispatchRpc = (endpoint, payload, signal) =>
  ... ? this.localDispatch(endpoint, payload, signal) : ...
```

于是本地 gateway 的 `assertPeerLive(peer)` 读到 `undefined.signal`，抛
`TypeError: Cannot read properties of undefined (reading 'signal')`，
被包成 `gateway/internal`。结果是**所有本地 /api RPC 都失败**，桌面端启动时
`settings/describe` 拿不到 `ok:true`，`openInitialWindow` 抛
`desktop welcome: Web RPC failed`，App 直接崩。远端那条链路是好的（宿主 allowlist 已另行修好）。

上游 0.5.11 已用 `(...args)` 透传修掉。fork.28 = fork.27 + 同样的一行式透传修复
（本地分支把全部参数转给 localDispatch，远端分支不变）。

## 验证

本机 0.2.1-rc.2 临时实例实测：
- 0.4.27（原版 / fork.23）→ `settings/describe` = `gateway/internal`（可稳定复现）
- 0.5.11 → ok
- fork.28 → ok（22 个 settings namespace，含 `ds-harness-remote`；插件身份正常注册）

## 安装（Windows）

1. 完全退出 DSH Desktop（含托盘图标）。
2. 终端里确认 `dsh` 可用（`dsh --version`），然后：

```bat
dsh plugin --profile dsh add "D:\路径\ds-harness-remote-0.4.27-fork.28.tgz"
```

   如果提示 profile 名不对，先看 `%USERPROFILE%\.dsh\profiles\` 下的目录名，用它替换 `dsh`。
   也可以走桌面端「设置 → 插件 → 从文件安装」，选这个 tgz。

3. 重新打开 App。上次崩溃时点过「禁用第三方插件」，所以到「设置 → 插件」把
   `ds-harness-remote` 重新启用（其它插件若也需要，一起启用）。

4. 远端连接应恢复到这台宿主（`ds-harness-remote` 已支持 0.2.1 客户端请求的新 endpoint）。

## 回滚

重新安装 `ds-harness-remote-0.4.27-fork.23.tgz`（或 `ds-harness-remote@0.5.11`）。

## 备注

- 若不想用 fork：`dsh plugin --profile dsh add ds-harness-remote@0.5.11` 也能启动，
  但没有合并工作区 / 自动重连这些 fork 功能。
- 宿主（Linux）那台仍是 0.2.0-rc.2 + 0.4.27 + allowlist 补丁，不受这个 bug 影响；
  将来宿主升到 0.2.1 时同样要打这个 peer 透传补丁。
