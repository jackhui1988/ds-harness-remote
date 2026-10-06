# dsh-remote-fork 实施计划：合并工作区列表（本地+远端混排，会话按归属路由）

基线：upstream ds-harness-remote 0.4.27（git 首提交）。目标 harness：0.2.0-rc.2（两端一致）。

## 需求（用户原话语义）

1. remote 连接后，工作区列表同时显示本地和远端工作区（混排一个列表）
2. 选本地工作区 → 会话在本地跑；选远端 → 在远端跑
3. 背后两台主机保持完全分离（只改呈现+分发层，不动存储/会话/凭据）
4. 后续：自动重连免登录、跳过"选落点工作区"步骤

## 架构（侦察已验证，file:line 见侦察报告）

插件在本地 host 进程内 monkey-patch `typertGateway`（TypertGatewaySwitch），远端模式下把原生 UI 的调用整体转发到远端。fork 方案：

**新增 `MergedHarnessTarget implements RemoteTypertGatewayTarget`**（照抄 CodexVirtualHarness 模式，virtual-harness.ts:245）：
- 持有两个 carrier：`local = gatewaySwitch.local()`（进程内直通本地 host，typert-gateway-switch.ts:75-96）+ `remote = RemoteTypertGateway(client)`（现有加密桥）
- 注入点：`selectRemoteTarget()`（client-runtime.ts:770-781）里把裸 remote 包成 MergedHarnessTarget
- **workspace/follow**：合并两路 follow 流 → 单基线（本地条目原样 + 远端条目 id 加前缀、title 加 `[远端] `）+ 转发双方增量
- **dispatch 路由**：session/create 看 `args.request.workspaceId` 前缀；session/prompt|cancel|history|follow 看 sessionId 前缀 → 本地或远端
- **id 方案**：`remote:<deviceId>:<原id>`（模仿 codex: 前缀约定，session-id.ts）；本地条目不加前缀（默认宿主=本地）
- 其余 endpoint：默认转发远端（保持现有 remote 模式行为），本地专属的（dynamicCordisRunner 等 LOCAL_ONLY_NAMESPACES）走本地

## 切片

- **S1 合并列表 + 会话路由**（本次交付）：上述 (a)+(b)+session/follow 按前缀路由。
  已知限制：`$events`（跨会话状态流）暂只接远端源——本地侧栏的实时活动徽标在合并模式下可能滞后，刷新即准。聊天本身走 session/follow，不受影响。
- **S2 $events 双源合并**：单 clientId/generation 下并两路事件流、重写远端 sessionId 为前缀形式（侦察评级：深手术，单独做）。
- **S3 UX 两连修**：持久凭据自动重连（免每次登录）+ 连接后直接进合并列表（跳过选落点）。都在 client-runtime/client.ts 层。

## 构建与交付链

1. fork 内构建：`pnpm install`（仓库 pin pnpm@9.15.4；本机 pnpm12 有 engine-store 锁坑，备选 corepack 拉 9.15.4 或 npm+软链，参照 relay server 的成功先例）→ `pnpm --filter './packages/**' -r build` → 根包即插件本体
2. 打包根包 tgz → OSS fleet/pkg/ → 预签名 → Windows `dsh.cmd plugin --profile desktop add <tgz>`（覆盖 upstream 0.4.27）
3. 每轮验证需用户在 Windows 实测（我无法操作其 Desktop）

## 验证

- 单元：merged target 的 follow 合并（基线去重/增量转发/前缀往返）、dispatch 路由表（create/prompt/follow 各归其主）——仿 codex 测试写法
- 集成：ECS 上双实例模拟（本机起两个 harness 不现实；退而在 Windows 实测清单验收）：
  □ 连远端后列表同时出现本地+远端工作区（远端带 [远端] 前缀）
  □ 点本地工作区开会话 → 跑在 Windows（任务管理器可见 node 活动/文件落本地）
  □ 点远端工作区开会话 → 跑在 ECS（远端 sessions 目录出现新会话）
  □ 断桥（关 Tailscale）→ 本地条目仍可用

## 红线

- 不改 harness 核心（/data/lib 两棵树只读）
- 不动 upstream 的 codex 域与 legacy apiProxy 路径（合并只做 remoteGateway/Typert 路径）
- 升级 upstream 时：git merge，冲突集中在 client-runtime.ts 注入点与新增文件（独立文件为主，冲突面小）