import { LoopbackPreview } from './loopback-preview.js'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import type { ApiProxy, RpcResult } from '@deepseek-ai/dsh-host-apiproxy/api'
import type { CodexAppFrameData, CodexAppStreamClosedData } from '@dsh-remote/protocol'
import { CodexRemoteClient, RemoteClientCore } from '@dsh-remote/client-core'
import {
  AdaptiveTransport,
  stunOnlyIceServers,
  type RtcConnectionDiagnostics,
  type RtcIceServer,
  type RtcPeerConnectionFactory,
} from '@dsh-remote/webrtc'
import { ApiProxySwitch, type HarnessMode } from './api-proxy-switch.js'
import { ClientSecureTransport } from './client-secure-transport.js'
import type { ResolvedConfig } from './config.js'
import { registerControlRoute, type HostWebServerLike } from './control-route.js'
import type { HostIdentity, IdentityStore, TrustedPeer } from './identity-store.js'
import type { TypertGatewayLike } from './typert-gateway-contract.js'
import { uuidV7 } from './ids.js'
import type { SafeLogger } from './logging.js'
import { harnessSessionGeneration } from './harness-version.js'
import { RemoteHarnessApiProxy } from './remote-api-proxy.js'
import { RemoteTypertGateway } from './remote-typert-gateway.js'
import { MergedHarnessTarget } from './merged-harness.js'
import {
  codexProjectWorkspaceId,
  CodexVirtualHarness,
  discoverCodexVirtualWorkspaces,
  type CodexVirtualWorkspaceView,
} from './codex/virtual-harness.js'
import {
  ClientServerApi,
  ServerApiError,
  type AuthorizedPeerDevice,
  type OAuthProvider,
  type ServerHostDevice,
} from './server-api.js'
import { TypertGatewaySwitch } from './typert-gateway-switch.js'
import type { RemoteFileViewerEndpoint } from './file-viewer-contract.js'
import { loadNodeRtcFactory, type WeriftFactoryOptions } from './werift-rtc.js'
import { safeErrorCode } from './safe-error.js'

interface ConnectedRemote {
  client: RemoteClientCore
  target: TrustedPeer
  transport: AdaptiveTransport
  features: RemoteHostFeatures
  progressRunId: number
  clientVersion?: string
  harnessVersion?: string
}

export interface RemoteHostFeatures {
  commandList: boolean
  fileViewer: boolean
  terminal: boolean
  apiProxy: boolean
  remoteGateway: boolean
  sessionFormat?: 3
  codex: boolean
}

interface CodexLoopbackStream {
  target: { kind: 'remote'; client: RemoteClientCore } | { kind: 'local' }
  frames: Array<{ method: string; params: unknown }>
  closed?: string
  unsubscribe: () => void
  close: () => Promise<void>
  wake: () => void
}

const REMOTE_COMMAND_LIST_MIN_VERSION = [0, 3, 16] as const
const REMOTE_FILE_VIEWER_MIN_VERSION = [0, 3, 17] as const
const DIRECT_WEBRTC_NEGOTIATE_TIMEOUT_MS = 12_000
const DIRECT_LAN_PROGRESS_DISPLAY_MS = 1_400
/**
 * Fork S5 liveness: a laptop that slept leaves a half-open tunnel whose close
 * never arrives, so the runtime probes the tunnel and declares it dead.
 */
const TUNNEL_HEARTBEAT_INTERVAL_MS = 20_000
const TUNNEL_PROBE_TIMEOUT_MS = 8_000
/** Reconnect backoff after an unexpected loss (was connected, then lost it). */
const RECONNECT_DELAYS_MS = [2_000, 5_000, 10_000, 20_000, 30_000]

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => { const timer = setTimeout(resolve, ms); timer.unref?.() })
}

async function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('probe timed out')), ms)
        timer.unref?.()
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}
const HOST_AUTHORIZATION_ERRORS = new Set([
  'ACCOUNT_AUTH_REQUIRED',
  'AUTH_INVALID',
  'DEVICE_OWNERSHIP_REQUIRED',
  'DEVICE_REVOKED',
  'TOKEN_EXPIRED',
])

type TransportAttempt = 'direct' | 'turn' | 'relay'

interface ConnectionProgressState {
  runId: number
  targetDeviceId: string
  phase: 'checking-host' | 'authorizing-peer' | 'probing' | 'connected'
  activeTransports?: Array<'lan' | 'p2p' | 'turn' | 'relay'>
}

export interface RemoteDirectoryEntry {
  name: string
  path: string
  hidden: boolean
}

export interface RemoteDirectoryListing {
  path: string
  home: string
  crumbs: RemoteDirectoryEntry[]
  entries: RemoteDirectoryEntry[]
  truncated: boolean
}

export interface RemoteWorkspaceView {
  workspaceId: string
  path: string
  title: string
}

interface RemoteWorkspaceSelection {
  targetDeviceId: string
  workspaceId: string
  backend?: 'harness' | 'codex'
  sessionId?: string
}

type HarnessRemoteTransport = 'remoteGateway' | 'apiProxy'

export interface RemoteDeviceView {
  deviceId: string
  name: string
  platform: string
  membershipId: string
  online: boolean
  lastSeenAt?: number
  clientVersion?: string
  harnessVersion?: string
}

export interface HostConnectionRpc {
  handle(
    channel: string,
    handler: (endpoint: string, payload: unknown, signal: AbortSignal) => Promise<RpcResult<unknown>>,
    options: { authority: 'loopback' | 'trusted-host' },
  ): () => Promise<void>
}

export interface HostConnectionHandle {
  requestRejection?(request: { headers: Record<string, string | string[] | undefined> }): number | undefined
  rpc: HostConnectionRpc
}

export interface HostAuthorizationControl {
  setTerminalEnabled?(enabled: boolean): void
  setLoopbackPorts?(ports: readonly number[]): void
  hostStatus(): {
    deviceId?: string
    configured: boolean
    online: boolean
    reconnecting: boolean
    lastActiveAt?: number
    error?: string
    account?: string
    authorized: boolean
    accountRequired: boolean
    connectedClients?: Array<{
      deviceId: string
      name: string
      platform?: string
      mode?: 'LAN' | 'P2P' | 'TURN' | 'Relay'
    }>
  }
  hasStoredAuthorization?(): Promise<boolean>
  reconnectHost(): void
  clearHostAuthorization(): Promise<void>
  localHarnessVersion?(): string | undefined
  authorizeHostAsOwned(accessToken: string, account?: string): Promise<unknown>
  authorizeHostWithAccount(email: string, password: string): Promise<unknown>
  authorizeHostWithCode(code: string): Promise<unknown>
  codexStatus?(): { available: boolean }
  codexCall?(input: unknown, signal?: AbortSignal): Promise<unknown>
  codexRespond?(input: unknown, signal?: AbortSignal): Promise<{ resolved: true }>
  codexOpenStream?(
    input: unknown,
    publish: (event: 'codex.app.frame' | 'codex.app.stream.closed', data: CodexAppFrameData | CodexAppStreamClosedData) => Promise<void>,
    signal?: AbortSignal,
  ): Promise<unknown>
  codexCloseStream?(input: unknown): Promise<unknown>
}

/** The slice of the local dsh-sync service this plugin calls (fork S4). */
export interface SyncBindServiceLike {
  bind(args: { remotePath: string; localPath: string; title?: string; slug?: string; workspacePath?: string }): Promise<{ ok?: boolean; slug?: string; text?: string }>
  /** Every binding in the shared registry (used to classify + order workspaces). */
  list?(): Promise<Array<{ slug: string; remotePath: string; nodes?: string[] }>>
  /** Force an immediate sync cycle so staged uploads leave within seconds. */
  now?(): Promise<unknown>
}

/** The slice of the Host directory-picker seam this plugin calls (fork S6). */
export interface DirectoryPickServiceLike {
  capability(): { kind: string; pick?(signal: AbortSignal): Promise<string | null> }
}

export class ClientModeRuntime {
  private preview?: LoopbackPreview
  private identity?: HostIdentity
  private connected?: ConnectedRemote
  private pendingWorkspaceSelection?: RemoteWorkspaceSelection
  private codexVirtual?: CodexVirtualHarness
  private readonly proxySwitch?: ApiProxySwitch
  private readonly gatewaySwitch: TypertGatewaySwitch
  private readonly codexStreams = new Map<string, CodexLoopbackStream>()
  private connectionProgress?: ConnectionProgressState
  private connectionProgressRun = 0
  private closed = false
  /** Fork S3: merged (local+remote) gateway target, kept for diagnostics. */
  private mergedTarget?: MergedHarnessTarget
  private autoConnectTimer?: ReturnType<typeof setTimeout>
  private autoConnectInFlight = false
  /** Fork S5: tunnel liveness. A slept laptop leaves a half-open TCP whose close never fires. */
  private heartbeatTimer?: ReturnType<typeof setInterval>
  private heartbeatInFlight = false
  private heartbeatFailures = 0
  private reconnectTimer?: ReturnType<typeof setTimeout>
  private reconnectAttempts = 0
  private lastTargetDeviceId?: string
  private readonly connectionDiagPath: string

  constructor(
    private readonly config: ResolvedConfig,
    private readonly identities: IdentityStore,
    private readonly server: ClientServerApi,
    apiProxy: ApiProxy | undefined,
    typertGateway: TypertGatewayLike,
    private readonly logger: SafeLogger,
    private readonly host?: HostAuthorizationControl,
    /** Fork S4: the local dsh-sync service, resolved lazily so plugin order never matters. */
    private readonly syncService?: () => SyncBindServiceLike | undefined,
    /** Fork S6: the Host's native folder chooser, so a local folder is picked, not typed. */
    private readonly pickerService?: () => DirectoryPickServiceLike | undefined,
    private readonly rtcFactoryProvider: (options?: WeriftFactoryOptions) => Promise<RtcPeerConnectionFactory | undefined> = loadNodeRtcFactory,
    /** Client-only builds have no Host runtime; this resolves the local Harness version instead. */
    private readonly localHarnessVersionProvider?: () => string | undefined,
  ) {
    this.proxySwitch = apiProxy === undefined ? undefined : new ApiProxySwitch(apiProxy)
    this.gatewaySwitch = new TypertGatewaySwitch(typertGateway)
    this.connectionDiagPath = join(identities.directory, 'connection-diag.json')
  }

  /** Local Harness version used for session-format negotiation. */
  private currentLocalHarnessVersion(): string | undefined {
    return this.host?.localHarnessVersion?.() ?? this.localHarnessVersionProvider?.()
  }

  /** Append one connection-lifecycle event for headless verification. */
  private diag(event: string, data: Record<string, unknown> = {}): void {
    try {
      const previous = existsSync(this.connectionDiagPath)
        ? (JSON.parse(readFileSync(this.connectionDiagPath, 'utf8')) as unknown[])
        : []
      const entries = [...(Array.isArray(previous) ? previous : []), { at: new Date().toISOString(), event, ...data }].slice(-300)
      writeFileSync(this.connectionDiagPath, JSON.stringify(entries, null, 2))
    } catch { /* diagnostics never break the connection */ }
  }

  async start(): Promise<void> {
    if (this.closed) throw new Error('client remote-mode runtime is closed')
    this.identity = await this.identities.loadOrCreate(this.config.deviceName)
    this.server.bindIdentity(this.identity)
    this.proxySwitch?.install()
    this.gatewaySwitch.install()
    this.logger.info('client remote-mode identity ready', {
      deviceId: shortId(this.identity.deviceId),
      fingerprint: this.identity.fingerprint,
    })
    // A previously authorized Client should make the local Host controllable
    // on startup as well. Do not register an anonymous Client just to probe:
    // only persisted Client credentials opt into this default.
    if (this.config.hostControl?.enabled !== false
      && this.host !== undefined
      && this.server.hasStoredAuthorization !== undefined) {
      try {
        if (await this.server.hasStoredAuthorization()
          && (this.host.hasStoredAuthorization === undefined || !await this.host.hasStoredAuthorization())) {
          await this.authorizeHostByDefault()
        }
      } catch (error) {
        this.logger.warn('automatic Host authorization failed', { code: safeErrorCode(error) })
      }
    }
    // Fork S3: silently reconnect to the remote Host on startup so the user
    // never re-enters credentials. The first attempt is time-boxed so a dead
    // network cannot stall Desktop boot; the retry loop keeps trying after.
    if (this.config.autoConnect) {
      await Promise.race([
        this.tryAutoConnect(true),
        new Promise<void>((resolve) => { const t = setTimeout(resolve, 8000); t.unref?.() }),
      ])
      this.scheduleAutoConnect()
    }
  }

  private async tryAutoConnect(initial = false): Promise<boolean> {
    if (this.closed || this.connected || this.autoConnectInFlight) return this.connected !== undefined
    this.autoConnectInFlight = true
    try {
      const targetDeviceId = await this.resolveAutoConnectTarget()
      if (targetDeviceId === undefined) {
        if (initial) this.logger.info('auto-connect: no single online foreign Host yet; will retry')
        return false
      }
      await this.setMode('remote', targetDeviceId)
      this.logger.info('auto-connected to remote Host', { targetDeviceId: shortId(targetDeviceId) })
      await this.applyDefaultWorkspace(targetDeviceId)
      return true
    } catch (error) {
      this.logger.warn('auto-connect attempt failed', { code: safeErrorCode(error) })
      return false
    } finally {
      this.autoConnectInFlight = false
    }
  }

  private scheduleAutoConnect(): void {
    if (this.closed || this.connected || this.autoConnectTimer !== undefined) return
    this.autoConnectTimer = setTimeout(() => {
      this.autoConnectTimer = undefined
      void this.tryAutoConnect().then((done) => { if (!done) this.scheduleAutoConnect() })
    }, 15000)
    this.autoConnectTimer.unref?.()
  }

  /**
   * Pick the auto-connect target: the pinned `autoConnectTarget` device, else
   * the single online Host that is not this machine's own Host/Client identity.
   * Ambiguity (0 or 2+ online foreign Hosts) refuses to guess.
   */
  private async resolveAutoConnectTarget(): Promise<string | undefined> {
    const pinned = this.config.autoConnectTarget?.trim()
    const devices = await this.server.listDevices()
    const ownHostId = this.host?.hostStatus().deviceId
    const ownClientId = this.identity?.deviceId
    if (pinned !== undefined && pinned.length > 0) {
      if (!devices.some((d) => d.deviceId === pinned)) {
        this.logger.warn('autoConnectTarget is not a member device; check the id')
        return undefined
      }
      const presence = await this.server.presenceFor(pinned).catch(() => ({ online: false }))
      return presence.online ? pinned : undefined
    }
    const candidates = devices.filter(
      (d) => (d as { role?: string }).role === 'host' && d.deviceId !== ownHostId && d.deviceId !== ownClientId,
    )
    const online: string[] = []
    for (const candidate of candidates) {
      const presence = await this.server.presenceFor(candidate.deviceId).catch(() => ({ online: false }))
      if (presence.online) online.push(candidate.deviceId)
    }
    if (online.length === 1) return online[0]
    if (online.length > 1) this.logger.warn('auto-connect: multiple online Hosts; set autoConnectTarget to choose one')
    return undefined
  }

  /** Pre-select the configured default workspace so the booted page lands in it directly. */
  private async applyDefaultWorkspace(targetDeviceId: string): Promise<void> {
    const spec = this.config.defaultWorkspace?.trim()
    if (spec === undefined || spec.length === 0) return
    try {
      const workspaces = await this.listRemoteWorkspaces(targetDeviceId)
      const match = workspaces.find((w) => w.title === spec)
        ?? workspaces.find((w) => w.path === spec)
        ?? workspaces.find((w) => w.workspaceId === spec)
        ?? workspaces.find((w) => (w.title ?? '').includes(spec) || (w.path ?? '').includes(spec))
      if (match === undefined) {
        this.logger.warn('defaultWorkspace matched no remote workspace', { spec })
        return
      }
      this.pendingWorkspaceSelection = { targetDeviceId, workspaceId: match.workspaceId }
      this.logger.info('default workspace pre-selected', { title: match.title })
    } catch (error) {
      this.logger.warn('defaultWorkspace resolution failed', { code: safeErrorCode(error) })
    }
  }

  async authorizeHostByDefault(): Promise<void> {
    try {
      if (this.host === undefined) return
      if (this.config.hostControl?.enabled === false) return
      if (this.host.hostStatus().authorized) return
      if (this.host.hasStoredAuthorization !== undefined && await this.host.hasStoredAuthorization()) return
      const credentials = await this.server.authenticate(this.requireIdentity())
      await this.host.authorizeHostAsOwned(credentials.accessToken, credentials.account)
    } catch (error) {
      this.logger.warn('automatic Host authorization failed', { code: safeErrorCode(error) })
    }
  }

  registerControl(connection: HostConnectionHandle, webServer?: HostWebServerLike): () => Promise<void> {
    return registerControlRoute(connection, (endpoint, payload, signal) => this.handleControl(endpoint, payload, signal), webServer)
  }

  status(): Record<string, unknown> {
    const targetStatus = this.gatewaySwitch.supportsCarrier()
      ? this.gatewaySwitch.status()
      : this.proxySwitch?.status() ?? this.gatewaySwitch.status()
    return {
      available: this.config.serverUrl !== undefined,
      identityReady: this.identity !== undefined,
      deviceId: this.identity?.deviceId,
      deviceName: this.identity?.name,
      serverUrl: this.config.serverUrl,
      ...targetStatus,
      connected: this.connected !== undefined,
      transport: this.connected?.client.getStats().mode ?? 'Disconnected',
      connectedTargetDeviceId: this.connected?.target.deviceId,
      preferredTransports: this.config.forceRelay ? ['relay'] : ['lan', 'p2p', 'turn', 'relay'],
      ...(this.connectionProgress === undefined ? {} : {
        connectionProgress: {
          targetDeviceId: this.connectionProgress.targetDeviceId,
          phase: this.connectionProgress.phase,
          ...(this.connectionProgress.activeTransports === undefined
            ? {}
            : { activeTransports: [...this.connectionProgress.activeTransports] }),
        },
      }),
      remoteFeatures: this.connected?.features ?? remoteHostFeatures(),
      ...(this.pendingWorkspaceSelection === undefined
        ? {}
        : { workspaceSelection: { ...this.pendingWorkspaceSelection } }),
      backend: this.codexVirtual === undefined ? 'harness' : 'codex',
      hostAuthorizationAvailable: this.host !== undefined,
      ...(this.host === undefined ? {} : { host: this.host.hostStatus() }),
    }
  }

  private async closePreview(): Promise<void> {
    const preview = this.preview; this.preview = undefined
    await preview?.close()
  }

  private async detailedStatus(): Promise<Record<string, unknown>> {
    const connected = this.connected
    if (connected === undefined || this.identity === undefined) return this.status()
    const details = await connected.transport.connectionDetails()
    if (this.connected !== connected) return this.status()
    return {
      ...this.status(),
      network: {
        ...details,
        local: {
          deviceId: this.identity.deviceId,
          name: this.identity.name,
          platform: process.platform,
        },
        remote: {
          deviceId: connected.target.deviceId,
          name: connected.target.name,
          platform: connected.target.platform,
        },
      },
    }
  }

  async devices(): Promise<RemoteDeviceView[]> {
    this.assertHostAuthorizationForDeviceDiscovery()
    this.requireIdentity()
    const serverDevices = await this.server.listDevices()
    const remoteDevices = serverDevices.filter(device => device.deviceId !== this.host?.hostStatus().deviceId)
    return Promise.all(remoteDevices.map(async device => {
      await this.authorizeHostPeer(device)
      const presence = await this.server.presenceFor(device.deviceId).catch(() => ({ online: false }))
      return { ...device, ...presence }
    }))
  }

  /**
   * Device discovery is exposed through the local app control route. When this
   * installation also runs a Host, keep that route closed after the Host's
   * Server credential has become terminally invalid. The Client credential can
   * remain usable for a short time after a revoke, so checking only
   * `ClientServerApi.listDevices()` would otherwise leak the device directory
   * from a Host that the user has already been told to re-authorize.
   */
  private assertHostAuthorizationForDeviceDiscovery(): void {
    const status = this.host?.hostStatus()
    if (status === undefined || status.error === undefined || !HOST_AUTHORIZATION_ERRORS.has(status.error)) return
    const message = status.error === 'DEVICE_REVOKED'
      ? 'The local Host was revoked on the Server. Sign out and authorize this Host again.'
      : 'The local Host authorization is no longer valid. Sign out and authorize this Host again.'
    throw new ClientModeError(status.error, message)
  }

  async authorizeClientWithAccount(email: string, password: string): Promise<unknown> {
    let authorization
    try {
      authorization = await this.server.authorizeWithAccount(this.requireIdentity(), email, password)
    } catch (error) {
      if (!(error instanceof ServerApiError) || error.code !== 'DEVICE_REVOKED') throw error
      this.identity = await this.identities.reset(this.config.deviceName)
      this.server.bindIdentity(this.identity)
      authorization = await this.server.authorizeWithAccount(this.identity, email, password)
    }
    await this.authorizeHostByDefault()
    this.logger.info('Client account authorized')
    return authorization
  }

  async startClientOAuthQrLogin(provider: OAuthProvider): Promise<unknown> {
    return this.server.startOAuthQrLogin(provider)
  }

  async pollClientOAuthQrLogin(qrId: string): Promise<unknown> {
    const result = await this.server.pollOAuthQrLogin(this.requireIdentity(), qrId, async () => {
      this.identity = await this.identities.reset(this.config.deviceName)
      this.server.bindIdentity(this.identity)
      this.logger.info('Rotated revoked Client identity before QR authorization retry')
      return this.identity
    })
    if (result.status === 'complete') this.logger.info('Client account authorized with QR login')
    if (result.status === 'complete') await this.authorizeHostByDefault()
    return result
  }

  async clearClientAuthorization(): Promise<void> {
    const previous = this.connected
    this.connected = undefined
    this.connectionProgress = undefined
    this.pendingWorkspaceSelection = undefined
    await this.closeCodexVirtual()
    this.proxySwitch?.selectLocal()
    await this.closePreview()
    this.gatewaySwitch.selectLocal()
    await this.closeCodexStreams(previous?.client)
    await previous?.client.close().catch(() => undefined)
    await this.server.revokeCurrentDevice()
    this.identity = await this.identities.reset(this.config.deviceName)
    this.server.bindIdentity(this.identity)
  }

  async setHostAuthorization(enabled: boolean): Promise<unknown> {
    if (this.host === undefined) throw new ClientModeError('METHOD_NOT_ALLOWED', 'This plugin is not running as a Host.')
    if (!enabled) {
      await this.host.clearHostAuthorization()
      return this.status()
    }
    const credentials = await this.server.authenticate(this.requireIdentity())
    await this.host.authorizeHostAsOwned(credentials.accessToken, credentials.account)
    return this.status()
  }

  /**
   * All mode changes (startup autoConnect, the reconnect watchdog, manual panel
   * clicks) share one device identity: concurrent connects REPLACE each other at
   * the relay (WebSocket 4003 CONNECTION_REPLACED) and can leave the modal and
   * the link dead. Serialize them through one promise chain.
   */
  private modeLock: Promise<unknown> = Promise.resolve()
  async setMode(mode: HarnessMode, targetDeviceId?: string, signal?: AbortSignal): Promise<Record<string, unknown>> {
    const run = this.modeLock.then(() => this.setModeInner(mode, targetDeviceId, signal))
    this.modeLock = run.catch(() => undefined)
    return run
  }

  private async setModeInner(mode: HarnessMode, targetDeviceId?: string, signal?: AbortSignal): Promise<Record<string, unknown>> {
    if (mode === 'local') {
      // A deliberate switch to local must not be undone by the liveness watchdog.
      this.stopHeartbeat()
      this.clearReconnect()
      this.lastTargetDeviceId = undefined
      await this.closeCodexVirtual()
      this.proxySwitch?.selectLocal()
      await this.closePreview()
      this.gatewaySwitch.selectLocal()
      const previous = this.connected
      this.connected = undefined
      this.connectionProgress = undefined
      this.pendingWorkspaceSelection = undefined
      this.mergedTarget = undefined
      await this.closeCodexStreams(previous?.client)
      await previous?.client.close().catch(() => undefined)
      this.logger.info('Harness target switched', { mode: 'local' })
      return this.status()
    }
    if (targetDeviceId === undefined || targetDeviceId.length === 0) {
      throw new ClientModeError('INVALID_MESSAGE', 'A targetDeviceId is required for remote mode.')
    }
    const next = await this.connect(targetDeviceId, signal)
    try {
      this.assertRemoteCompatible(next)
    } catch (error) {
      this.clearConnectionProgress(next.progressRunId)
      await next.client.close().catch(() => undefined)
      throw error
    }
    const previous = this.connected
    await this.closePreview()
    this.connected = next
    this.clearConnectionProgress(next.progressRunId)
    this.pendingWorkspaceSelection = undefined
    await this.closeCodexVirtual()
    this.selectRemoteTarget(next)
    await this.closeCodexStreams(previous?.client)
    await previous?.client.close().catch(() => undefined)
    this.logger.info('Harness target switched', { mode: 'remote', targetDeviceId: shortId(next.target.deviceId) })
    return this.status()
  }

  async listRemoteDirectory(targetDeviceId: string, path?: string, signal?: AbortSignal): Promise<RemoteDirectoryListing> {
    const remote = await this.ensureConnected(targetDeviceId, signal)
    if (remote.features.remoteGateway) {
      const value = await new RemoteTypertGateway(remote.client).invoke({
        namespace: 'directoryPicker',
        method: 'list',
        args: path === undefined ? {} : { path },
        ...(signal === undefined ? {} : { signal }),
      })
      return value as RemoteDirectoryListing
    }
    const api = new RemoteHarnessApiProxy(remote.client).api
    const response = await api.host.listDirectory({
      rpcId: `remote-directory-${Date.now()}` as never,
      payload: path === undefined ? {} : { path },
    }, signal ?? new AbortController().signal)
    return unwrapNativeResult<RemoteDirectoryListing>(response)
  }

  async listRemoteWorkspaces(targetDeviceId: string, signal?: AbortSignal): Promise<RemoteWorkspaceView[]> {
    const remote = await this.ensureConnected(targetDeviceId, signal)
    if (remote.features.remoteGateway) {
      return readRemoteWorkspaceBaseline(new RemoteTypertGateway(remote.client), signal)
    }
    const api = new RemoteHarnessApiProxy(remote.client).api
    const response = await api.workspace.list({
      rpcId: `remote-workspaces-${Date.now()}` as never,
      payload: {},
    })
    const value = unwrapNativeResult<{ items: RemoteWorkspaceView[] }>(response)
    return value.items
  }

  async openRemoteWorkspace(targetDeviceId: string, path: string, signal?: AbortSignal): Promise<Record<string, unknown>> {
    if (path.trim() === '') throw new ClientModeError('INVALID_MESSAGE', 'A remote working directory is required.')
    const remote = await this.ensureConnected(targetDeviceId, signal)
    const transport = this.selectHarnessRemoteTransport(remote)
    let workspace: { workspace: unknown; created: boolean }
    if (transport === 'remoteGateway') {
      workspace = await new RemoteTypertGateway(remote.client).invoke({
        namespace: 'workspace',
        method: 'create',
        args: { request: { path } },
        ...(signal === undefined ? {} : { signal }),
      }) as { workspace: unknown; created: boolean }
    } else {
      const api = new RemoteHarnessApiProxy(remote.client).api
      const response = await api.workspace.create({
        rpcId: `remote-workspace-${Date.now()}` as never,
        payload: { path },
      })
      workspace = unwrapNativeResult<{ workspace: unknown; created: boolean }>(response)
    }
    await this.closeCodexVirtual()
    this.selectRemoteTarget(remote, transport)
    const workspaceId = workspaceRecordId(workspace.workspace)
    this.pendingWorkspaceSelection = { targetDeviceId: remote.target.deviceId, workspaceId }
    this.logger.info('Remote workspace opened', { targetDeviceId: shortId(remote.target.deviceId) })
    return { ...this.status(), workspace }
  }

  async listCodexWorkspaces(targetDeviceId: string, signal?: AbortSignal): Promise<CodexVirtualWorkspaceView[]> {
    const remote = await this.ensureConnected(targetDeviceId, signal)
    remote.features = await probeRemoteHostFeatures(remote.client, remote.clientVersion)
    if (!remote.features.codex) {
      throw new ClientModeError('FEATURE_NOT_SUPPORTED', 'The selected Host does not provide CodeX workspaces.')
    }
    return discoverCodexVirtualWorkspaces(new CodexRemoteClient(remote.client), signal)
  }

  async openCodexWorkspace(
    targetDeviceId: string,
    workspaceId: string,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const remote = await this.ensureConnected(targetDeviceId, signal)
    remote.features = await probeRemoteHostFeatures(remote.client, remote.clientVersion)
    if (!remote.features.codex) {
      throw new ClientModeError('FEATURE_NOT_SUPPORTED', 'The selected Host does not provide CodeX workspaces.')
    }
    this.assertLocalHarnessCarrierAvailable()
    const virtual = CodexVirtualHarness.remote(remote.client, {
      deviceId: remote.target.deviceId,
      name: remote.target.name,
    }, harnessSessionGeneration(this.currentLocalHarnessVersion()), new RemoteTypertGateway(remote.client))
    let workspace: CodexVirtualWorkspaceView
    try {
      workspace = await virtual.selectWorkspace(workspaceId, signal)
    } catch {
      await virtual.close()
      throw new ClientModeError('WORKSPACE_NOT_FOUND', 'The selected CodeX workspace is no longer available.')
    }
    await this.closeCodexVirtual()
    this.codexVirtual = virtual
    this.selectCodexTarget(virtual, remote)
    const preferredSessionId = await virtual.preferredSessionId(signal)
    this.pendingWorkspaceSelection = {
      targetDeviceId: remote.target.deviceId,
      workspaceId,
      backend: 'codex',
      ...(preferredSessionId === undefined ? {} : { sessionId: preferredSessionId }),
    }
    this.logger.info('CodeX virtual workspace opened', { targetDeviceId: shortId(remote.target.deviceId) })
    return { ...this.status(), workspace }
  }

  async createCodexWorkspace(
    targetDeviceId: string,
    path: string,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const trimmedPath = path.trim()
    if (trimmedPath === '') throw new ClientModeError('INVALID_MESSAGE', 'A CodeX project directory is required.')
    const remote = await this.ensureConnected(targetDeviceId, signal)
    remote.features = await probeRemoteHostFeatures(remote.client, remote.clientVersion)
    if (!remote.features.codex) {
      throw new ClientModeError('FEATURE_NOT_SUPPORTED', 'The selected Host does not provide CodeX workspaces.')
    }
    this.assertLocalHarnessCarrierAvailable()
    const result = record(await new CodexRemoteClient(remote.client).request('project/create', {
      name: remoteWorkspaceTitle(trimmedPath),
      roots: [{ path: trimmedPath }],
      idempotencyKey: uuidV7(),
    }, signal))
    const project = record(result.project)
    if (typeof project.id !== 'string' || project.id.length === 0) {
      throw new ClientModeError('INVALID_MESSAGE', 'The Host returned an invalid CodeX project.')
    }
    return this.openCodexWorkspace(targetDeviceId, codexProjectWorkspaceId(project.id), signal)
  }

  private consumeWorkspaceSelection(selection: RemoteWorkspaceSelection): Record<string, unknown> {
    const pending = this.pendingWorkspaceSelection
    if (pending?.targetDeviceId === selection.targetDeviceId
      && pending.workspaceId === selection.workspaceId
      && (pending.backend ?? 'harness') === (selection.backend ?? 'harness')) {
      this.pendingWorkspaceSelection = undefined
    }
    return this.status()
  }

  /**
   * Fork S5: probe the tunnel periodically. Sleep/network-move leaves a
   * half-open connection that never emits `close`, so the runtime would keep
   * claiming "connected" while every call hangs.
   */
  private startHeartbeat(client: RemoteClientCore, targetDeviceId: string): void {
    this.stopHeartbeat()
    this.heartbeatFailures = 0
    const timer = setInterval(() => { void this.checkTunnel(client) }, TUNNEL_HEARTBEAT_INTERVAL_MS)
    timer.unref?.()
    this.heartbeatTimer = timer
    this.diag('heartbeat.start', { targetDeviceId: shortId(targetDeviceId) })
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer !== undefined) {
      clearInterval(this.heartbeatTimer)
      this.heartbeatTimer = undefined
    }
    this.heartbeatInFlight = false
    this.heartbeatFailures = 0
  }

  private async probeTunnel(client: RemoteClientCore): Promise<boolean> {
    try {
      await withTimeout(client.rpc('harness.transport.describe', {}), TUNNEL_PROBE_TIMEOUT_MS)
      return true
    } catch {
      return false
    }
  }

  private async checkTunnel(client: RemoteClientCore): Promise<void> {
    if (this.closed || this.connected?.client !== client || this.heartbeatInFlight) return
    this.heartbeatInFlight = true
    try {
      let alive = await this.probeTunnel(client)
      // One retry inside the same tick separates a slow moment from a dead tunnel.
      if (!alive) {
        await delay(2_000)
        if (this.connected?.client !== client) return
        alive = await this.probeTunnel(client)
      }
      if (alive) { this.heartbeatFailures = 0; return }
      this.heartbeatFailures++
      this.diag('heartbeat.failed', { failures: this.heartbeatFailures })
      this.logger.warn('remote Harness tunnel did not answer the liveness probe', { failures: this.heartbeatFailures })
      this.handleConnectionLost(client, 'heartbeat-timeout')
    } finally {
      this.heartbeatInFlight = false
    }
  }

  /** Shared teardown for both a real close and a watchdog verdict. */
  private handleConnectionLost(client: RemoteClientCore, reason: string): void {
    if (this.connected?.client !== client) return
    const deviceId = this.connected.target.deviceId
    this.stopHeartbeat()
    void this.closePreview()
    this.connected = undefined
    this.connectionProgress = undefined
    this.pendingWorkspaceSelection = undefined
    this.mergedTarget = undefined
    void this.closeCodexVirtual()
    this.proxySwitch?.selectLocal()
    this.gatewaySwitch.selectLocal()
    void client.close().catch(() => undefined)
    this.diag('connection.lost', { reason, targetDeviceId: shortId(deviceId) })
    this.logger.warn('remote Harness connection lost; falling back to local mode and reconnecting', {
      reason,
      targetDeviceId: shortId(deviceId),
    })
    this.scheduleReconnect()
  }

  private clearReconnect(): void {
    if (this.reconnectTimer !== undefined) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = undefined
    }
    this.reconnectAttempts = 0
  }

  /** Restore a lost connection regardless of the startup autoConnect setting. */
  private scheduleReconnect(): void {
    if (this.closed || this.reconnectTimer !== undefined || this.connected !== undefined) return
    const delayMs = RECONNECT_DELAYS_MS[Math.min(this.reconnectAttempts, RECONNECT_DELAYS_MS.length - 1)]!
    this.reconnectAttempts++
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined
      void this.runReconnect()
    }, delayMs)
    this.reconnectTimer.unref?.()
    this.diag('reconnect.scheduled', { attempt: this.reconnectAttempts, delayMs })
  }

  private async runReconnect(): Promise<void> {
    if (this.closed || this.connected !== undefined) return
    const target = this.lastTargetDeviceId ?? this.config.autoConnectTarget
    if (target === undefined || target.length === 0) {
      this.scheduleAutoConnect()
      return
    }
    try {
      await this.setMode('remote', target)
      this.reconnectAttempts = 0
      this.diag('reconnect.done', { targetDeviceId: shortId(target) })
      this.logger.info('remote Harness reconnected after a connection loss', { targetDeviceId: shortId(target) })
    } catch (error) {
      const raw = (error as { raw?: unknown })?.raw
      this.diag('reconnect.failed', {
        code: safeErrorCode(error),
        message: String((error as Error)?.message ?? error).slice(0, 300),
        // The transport's raw handshake failure is where the truth lives
        // (Noise rejection, relay frame error), and it is credential-free.
        raw: typeof raw === 'string' ? raw.slice(0, 300) : (raw === undefined ? undefined : String(raw).slice(0, 300)),
      })
      this.scheduleReconnect()
    }
  }

  /** Bindings on this machine: the service when reachable, else dsh-sync's file mirror. */
  private async readBoundPaths(): Promise<Array<{ title?: string; remotePath: string; localPath: string }>> {
    // The file mirror wins: it carries each node's localPath (the service list()
    // on older dsh-sync builds does not, and may be absent across fibers).
    try {
      const home = process.env.DSH_HOME ?? join(homedir(), '.dsh')
      const rows = JSON.parse(readFileSync(join(home, 'dsh-sync', 'bindings.json'), 'utf8')) as Array<{ title?: string; remotePath?: string; nodes?: Record<string, { localPath?: string } | string> }>
      const mapped = rows
        .filter((row) => Object.keys(row.nodes ?? {}).length > 0 && String(row.remotePath ?? '').length > 0)
        .map((row) => {
          const first = Object.values(row.nodes ?? {})[0]
          const localPath = typeof first === 'string' ? first : first?.localPath ?? ''
          return { title: row.title, remotePath: String(row.remotePath), localPath }
        })
      if (mapped.length > 0) return mapped
    } catch { /* fall through to the service */ }
    const service = this.syncService?.()
    if (service?.list !== undefined) {
      try {
        const rows = await service.list()
        return rows
          .filter((row) => (row.nodes?.length ?? 0) > 0)
          .map((row) => ({ title: row.slug, remotePath: row.remotePath, localPath: '' }))
      } catch { return [] }
    }
    return []
  }

  async close(): Promise<void> {
    await this.closePreview()
    if (this.closed) return
    this.closed = true
    this.stopHeartbeat()
    this.clearReconnect()
    if (this.autoConnectTimer !== undefined) {
      clearTimeout(this.autoConnectTimer)
      this.autoConnectTimer = undefined
    }
    this.proxySwitch?.selectLocal()
    await this.closePreview()
    this.gatewaySwitch.selectLocal()
    this.pendingWorkspaceSelection = undefined
    await this.closeCodexVirtual()
    await this.closeCodexStreams(this.connected?.client)
    await this.connected?.client.close().catch(() => undefined)
    this.connected = undefined
    this.connectionProgress = undefined
    this.proxySwitch?.restore()
    this.gatewaySwitch.restore()
  }

  private async callRemoteFileViewer(
    endpoint: RemoteFileViewerEndpoint,
    payload: unknown,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const remote = this.connected
    if (remote === undefined || this.status().mode !== 'remote') {
      throw new ClientModeError('REMOTE_NOT_CONNECTED', 'No Remote Host is selected.', true)
    }
    if (!remote.features.fileViewer) {
      throw new ClientModeError('FEATURE_NOT_SUPPORTED', 'The selected Remote Host does not support remote file viewing.')
    }
    return remote.client.rpc('fileviewer.call', { endpoint, payload }, signal)
  }

  private activeRemote(): ConnectedRemote | undefined {
    return this.connected
  }

  private activeCodexRemote(): ConnectedRemote | undefined {
    const remote = this.activeRemote()
    if (remote === undefined) return undefined
    if (!remote.features.codex) {
      return undefined
    }
    return remote
  }

  private async openCodexStream(payload: unknown, signal?: AbortSignal): Promise<unknown> {
    const remote = this.activeCodexRemote()
    const value = record(payload)
    if (typeof value.streamId !== 'string' || value.streamId.length === 0 || value.streamId.length > 128
      || typeof value.threadId !== 'string' || value.threadId.length === 0) {
      throw new ClientModeError('INVALID_MESSAGE', 'A Codex stream and thread are required.')
    }
    if (this.codexStreams.has(value.streamId)) throw new ClientModeError('REQUEST_CONFLICT', 'The Codex stream is already open.')
    let wake = () => undefined
    const stream: CodexLoopbackStream = {
      target: remote === undefined ? { kind: 'local' } : { kind: 'remote', client: remote.client },
      frames: [],
      unsubscribe: () => undefined,
      close: async () => {
        if (remote === undefined) {
          await this.host?.codexCloseStream?.({ streamId: value.streamId }).catch(() => undefined)
          return
        }
        await remote.client.rpc('codex.app.stream.close', { streamId: value.streamId }).catch(() => undefined)
      },
      wake: () => wake(),
    }
    if (remote === undefined) {
      const host = this.requireLocalCodex()
      this.codexStreams.set(value.streamId, stream)
      try {
        const result = await host.codexOpenStream({ streamId: value.streamId, threadId: value.threadId }, this.publishLocalCodexFrame, signal)
        return result
      } catch (error) {
        this.codexStreams.delete(value.streamId)
        stream.wake()
        throw error
      }
    }
    stream.unsubscribe = remote.client.onEvent(event => {
      if (event.event === 'codex.app.frame' && isRecord(event.data) && event.data.streamId === value.streamId) {
        this.appendCodexFrame(stream, event.data)
      }
      if (event.event === 'codex.app.stream.closed' && isRecord(event.data) && event.data.streamId === value.streamId) {
        stream.closed = typeof event.data.reason === 'string' ? event.data.reason : 'closed'
        stream.wake()
      }
    })
    try {
      // Subscribe before opening the Host stream so the first App Server
      // notification cannot race past the loopback listener.
      await remote.client.rpc('codex.app.stream.open', { streamId: value.streamId, threadId: value.threadId }, signal)
    } catch (error) {
      stream.unsubscribe()
      throw error
    }
    this.codexStreams.set(value.streamId, stream)
    return { opened: true, streamId: value.streamId, threadId: value.threadId }
  }

  private readonly publishLocalCodexFrame = async (
    event: 'codex.app.frame' | 'codex.app.stream.closed',
    data: CodexAppFrameData | CodexAppStreamClosedData,
  ): Promise<void> => {
    const streamId = data.streamId
    const stream = this.codexStreams.get(streamId)
    if (stream === undefined || stream.target.kind !== 'local') return
    if (event === 'codex.app.frame') {
      this.appendCodexFrame(stream, data)
      return
    }
    const closed = data as CodexAppStreamClosedData
    stream.closed = typeof closed.reason === 'string' ? closed.reason : 'closed'
    stream.wake()
  }

  private appendCodexFrame(stream: CodexLoopbackStream, data: unknown): void {
    if (!isRecord(data) || !isRecord(data.frame) || typeof data.frame.method !== 'string') return
    if (stream.frames.length >= 256) {
      stream.closed = 'overflow'
    } else {
      stream.frames.push({ method: data.frame.method, params: data.frame.params })
    }
    stream.wake()
  }

  private localCodexAvailable(): boolean {
    return this.host?.codexStatus?.().available === true
  }

  private requireLocalCodex(): Required<Pick<HostAuthorizationControl,
    'codexCall' | 'codexRespond' | 'codexOpenStream' | 'codexCloseStream'
  >> {
    if (!this.localCodexAvailable()
      || this.host?.codexCall === undefined
      || this.host.codexRespond === undefined
      || this.host.codexOpenStream === undefined
      || this.host.codexCloseStream === undefined) {
      throw new ClientModeError('FEATURE_NOT_SUPPORTED', 'Local CodeX is disabled or unavailable on this Host.')
    }
    return {
      codexCall: this.host.codexCall.bind(this.host),
      codexRespond: this.host.codexRespond.bind(this.host),
      codexOpenStream: this.host.codexOpenStream.bind(this.host),
      codexCloseStream: this.host.codexCloseStream.bind(this.host),
    }
  }

  private async nextCodexFrames(payload: unknown, signal?: AbortSignal): Promise<unknown> {
    const value = record(payload)
    if (typeof value.streamId !== 'string') throw new ClientModeError('INVALID_MESSAGE', 'A Codex stream is required.')
    const stream = this.codexStreams.get(value.streamId)
    if (stream === undefined) throw new ClientModeError('STREAM_NOT_FOUND', 'The Codex stream is not open.')
    if (stream.frames.length === 0 && stream.closed === undefined) await waitForCodexFrames(stream, signal)
    const frames = stream.frames.splice(0, 100)
    return {
      streamId: value.streamId,
      frames,
      closed: stream.closed !== undefined,
      ...(stream.closed === undefined ? {} : { reason: stream.closed }),
    }
  }

  private async closeCodexStream(payload: unknown): Promise<unknown> {
    const value = record(payload)
    if (typeof value.streamId !== 'string') throw new ClientModeError('INVALID_MESSAGE', 'A Codex stream is required.')
    const stream = this.codexStreams.get(value.streamId)
    if (stream === undefined) return { closed: false, streamId: value.streamId }
    this.codexStreams.delete(value.streamId)
    stream.unsubscribe()
    stream.wake()
    await stream.close()
    return { closed: true, streamId: value.streamId }
  }

  private async closeCodexStreams(client?: RemoteClientCore): Promise<void> {
    const targets = [...this.codexStreams.entries()].filter(([, stream]) => (
      client === undefined || (stream.target.kind === 'remote' && stream.target.client === client)
    ))
    await Promise.all(targets.map(async ([streamId, stream]) => {
      this.codexStreams.delete(streamId)
      stream.unsubscribe()
      stream.closed = 'peer-disconnected'
      stream.wake()
      await stream.close()
    }))
  }

  private selectRemoteTarget(remote: ConnectedRemote, transport = this.selectHarnessRemoteTransport(remote)): void {
    const target = { deviceId: remote.target.deviceId, name: remote.target.name }
    if (transport === 'remoteGateway') {
      // Fork S1: present local + remote hosts as ONE merged workspace list.
      // Remote entries carry `remote:<deviceId>:` id tags and a [远端] title
      // marker; every call is routed by id ownership. Local entries stay raw,
      // so local workspaces/sessions run on this machine even while the UI is
      // connected to the remote host.
      const merged = new MergedHarnessTarget(
        this.remoteTypertGateway(remote),
        this.gatewaySwitch.local(),
        remote.target.deviceId,
        join(this.identities.directory, 'merged-debug.json'),
        async () => (await this.readBoundPaths())
          .map((row) => ({ remotePath: row.remotePath, localPath: row.localPath }))
          .filter((row) => row.remotePath.length > 0),
        join(this.identities.directory, 'workspace-order.json'),
        {
          rows: async () => (await this.readBoundPaths())
            .filter((row) => row.remotePath.length > 0 && row.localPath.length > 0)
            .map((row) => ({ remotePath: row.remotePath, localPath: row.localPath, title: row.title })),
          forceCycle: async () => { await this.syncService?.()?.now?.() },
        },
      )
      this.mergedTarget = merged
      this.gatewaySwitch.selectRemote(merged, undefined, target)
      return
    }
    this.proxySwitch?.selectRemote(new RemoteHarnessApiProxy(remote.client, remote.harnessVersion).api, target)
    this.gatewaySwitch.selectRemote(request => invokeRemoteCommand(remote.client, request), {
      execute: true,
      list: remote.features.commandList,
    }, target)
  }

  private remoteTypertGateway(remote: ConnectedRemote): RemoteTypertGateway {
    const localSessionGeneration = harnessSessionGeneration(this.currentLocalHarnessVersion())
    return new RemoteTypertGateway(
      remote.client,
      localSessionGeneration === 'v3' && remote.features.sessionFormat !== 3 ? 'legacy-to-v3' : undefined,
      remote.harnessVersion,
    )
  }

  private selectCodexTarget(virtual: CodexVirtualHarness, remote: ConnectedRemote): void {
    const target = { deviceId: remote.target.deviceId, name: remote.target.name }
    if (this.gatewaySwitch.supportsCarrier()) {
      this.gatewaySwitch.selectRemote(virtual, undefined, target)
      return
    }
    this.proxySwitch!.selectRemote(virtual.api, target)
    this.gatewaySwitch.selectRemote(request => virtual.invoke(request), { execute: true, list: true }, target)
  }

  private async closeCodexVirtual(): Promise<void> {
    const virtual = this.codexVirtual
    this.codexVirtual = undefined
    await virtual?.close()
  }

  private assertRemoteCompatible(remote: ConnectedRemote): void {
    this.selectHarnessRemoteTransport(remote)
  }

  private selectHarnessRemoteTransport(remote: ConnectedRemote): HarnessRemoteTransport {
    const localRemoteGateway = this.gatewaySwitch.supportsCarrier()
    const localSessionGeneration = harnessSessionGeneration(this.currentLocalHarnessVersion())
    if (localRemoteGateway && remote.features.remoteGateway) {
      if (localSessionGeneration === 'v3' || remote.features.sessionFormat !== 3) return 'remoteGateway'
      throw new ClientModeError(
        'HARNESS_VERSION_INCOMPATIBLE',
        'The selected Host uses Harness Session V3, but this Client uses the legacy Typert Remote session format.',
      )
    }
    if (this.proxySwitch !== undefined && remote.features.apiProxy) return 'apiProxy'
    throw new ClientModeError(
      'HARNESS_VERSION_INCOMPATIBLE',
      localRemoteGateway
        ? 'The selected Host does not provide a compatible Harness Typert Remote Gateway transport.'
        : 'The selected Host does not provide the legacy Harness ApiProxy transport.',
    )
  }

  private assertLocalHarnessCarrierAvailable(): void {
    if (this.gatewaySwitch.supportsCarrier() || this.proxySwitch !== undefined) return
    throw new ClientModeError(
      'HARNESS_VERSION_INCOMPATIBLE',
      'This Client does not provide a compatible Harness carrier for the selected remote workspace.',
    )
  }

  private async connect(targetDeviceId: string, signal?: AbortSignal): Promise<ConnectedRemote> {
    signal?.throwIfAborted()
    const progressRunId = this.connectionProgressRun + 1
    this.connectionProgressRun = progressRunId
    this.connectionProgress = { runId: progressRunId, targetDeviceId, phase: 'checking-host' }
    const identity = this.requireIdentity()
    let client: RemoteClientCore | undefined
    try {
      const serverDevice = (await this.server.listDevices()).find(device => device.deviceId === targetDeviceId)
      if (serverDevice === undefined) {
        throw new ClientModeError('MEMBERSHIP_REQUIRED', 'The selected Host is not authorized for this account.')
      }
      this.updateConnectionProgress(progressRunId, 'authorizing-peer')
      const target = await this.authorizeHostPeer(serverDevice)
      const presence = await this.server.presenceFor(targetDeviceId)
      if (!presence.online) throw new ClientModeError('HOST_OFFLINE', 'The selected Host is offline.', true)
      const credentials = await this.server.authenticate(identity)
      const rtcFactory = this.config.forceRelay
        ? undefined
        : await this.rtcFactoryProvider({ routeTargets: [this.server.baseUrl] }).catch(() => undefined)
      if (!this.config.forceRelay && rtcFactory === undefined) {
        this.logger.warn('remote Harness WebRTC backend unavailable; using relay', {
          targetDeviceId: shortId(target.deviceId),
        })
      }
      let webRtcFallback = false
      const createTransport = (attempt: TransportAttempt): AdaptiveTransport => new AdaptiveTransport(
        websocketUrl(this.server.baseUrl),
        {
          role: 'client',
          deviceId: identity.deviceId,
          accessToken: credentials.accessToken,
          targetDeviceId,
          forceRelay: this.config.forceRelay || attempt === 'relay',
          preferredTransports: preferredTransportsForAttempt(attempt),
          negotiateTimeoutMs: attempt === 'direct' ? DIRECT_WEBRTC_NEGOTIATE_TIMEOUT_MS : undefined,
          ...(rtcFactory === undefined || attempt === 'relay' ? {} : { rtcFactory }),
          fetchIceServers: async connectionId => iceServersForAttempt(attempt, await this.server.turnCredentials(connectionId)),
          onWebRtcFallback: (error, diagnostics) => {
            webRtcFallback = true
            this.logger.warn(attempt === 'direct'
              ? 'remote Harness direct WebRTC failed; trying TURN'
              : 'remote Harness TURN WebRTC failed; using relay', {
              targetDeviceId: shortId(target.deviceId),
              attempt,
              reason: diagnosticReason(error),
            })
            if (diagnostics !== undefined) {
              this.logger.debug('remote Harness WebRTC fallback diagnostics', {
                targetDeviceId: shortId(target.deviceId),
                attempt,
                ...webrtcDiagnosticsLogFields(diagnostics),
              })
            }
          },
        },
      )
      const attempts: TransportAttempt[] = this.config.forceRelay || rtcFactory === undefined
        ? ['relay']
        : ['direct', 'turn', 'relay']
      let transport: AdaptiveTransport | undefined
      for (const attempt of attempts) {
        webRtcFallback = false
        const stopProgressTimer = this.beginAttemptProgress(progressRunId, attempt)
        try {
          transport = createTransport(attempt)
          client = new RemoteClientCore(new ClientSecureTransport(transport, identity, target), 60_000)
          await client.connect()
          signal?.throwIfAborted()
        } finally {
          stopProgressTimer()
        }
        if (attempt === 'relay' || !webRtcFallback) break
        await client.close()
        client = undefined
        transport = undefined
        if (attempt === 'turn') {
          this.logger.info('remote Harness relay fallback re-established', {
            targetDeviceId: shortId(target.deviceId),
          })
        }
      }
      if (client === undefined || transport === undefined) {
        throw new ClientModeError('CONNECTION_FAILED', 'Unable to establish a remote transport.', true)
      }
      const connectedClient = client
      const connectedTransport = transport
      const connectedPreference = transportPreferenceForMode(connectedClient.getStats().mode)
      this.updateConnectionProgress(
        progressRunId,
        'connected',
        connectedPreference === undefined ? undefined : [connectedPreference],
      )
      this.lastTargetDeviceId = target.deviceId
      this.reconnectAttempts = 0
      connectedClient.onClose(() => { this.handleConnectionLost(connectedClient, 'transport-closed') })
      this.startHeartbeat(connectedClient, target.deviceId)
      const connectionDetails = await connectedTransport.connectionDetails().catch(() => undefined)
      this.logger.info('remote Harness transport ready', {
        targetDeviceId: shortId(target.deviceId),
        transport: connectedClient.getStats().mode,
        ...(connectionDetails === undefined ? {} : {
          preferredTransports: connectionDetails.preferredTransports,
          negotiatedCapabilities: connectionDetails.negotiatedCapabilities,
          webRtcEnabled: connectionDetails.webRtcEnabled,
        }),
      })
      if (connectionDetails?.webRtc?.diagnostics !== undefined) {
        this.logger.debug('remote Harness transport diagnostics', {
          targetDeviceId: shortId(target.deviceId),
          ...webrtcDiagnosticsLogFields(connectionDetails.webRtc.diagnostics),
        })
      }
      const features = await probeRemoteHostFeatures(connectedClient, serverDevice.clientVersion)
      return {
        client: connectedClient,
        target,
        transport: connectedTransport,
        features,
        progressRunId,
        ...(serverDevice.clientVersion === undefined ? {} : { clientVersion: serverDevice.clientVersion }),
        ...(serverDevice.harnessVersion === undefined ? {} : { harnessVersion: serverDevice.harnessVersion }),
      }
    } catch (error) {
      this.clearConnectionProgress(progressRunId)
      await client?.close().catch(() => undefined)
      throw error
    }
  }

  /**
   * Manually reconnect the Remote client to its current or last target.
   *
   * The UI's Reconnect control is the host reconnect path in a Host build. A
   * client-only build has no Host runtime, so the same control has to drive the
   * client connection instead of throwing METHOD_NOT_ALLOWED.
   */
  async reconnectClient(): Promise<Record<string, unknown>> {
    const target = this.connected?.target.deviceId ?? this.lastTargetDeviceId
    if (target === undefined) {
      throw new ClientModeError('INVALID_MESSAGE', 'No Remote Host has been selected yet.')
    }
    // Exactly the startup path: switch the Harness target to this Host. The
    // auto-connect at startup goes through the same call, so a manual reconnect
    // behaves identically instead of taking a separate code path.
    return this.setMode('remote', target)
  }

  private async ensureConnected(targetDeviceId: string, signal?: AbortSignal): Promise<ConnectedRemote> {
    if (this.connected?.target.deviceId === targetDeviceId) return this.connected
    const next = await this.connect(targetDeviceId, signal)
    const previous = this.connected
    await this.closePreview()
    this.connected = next
    this.clearConnectionProgress(next.progressRunId)
    await previous?.client.close().catch(() => undefined)
    return next
  }

  private beginAttemptProgress(runId: number, attempt: TransportAttempt): () => void {
    if (attempt !== 'direct') {
      this.updateConnectionProgress(runId, 'probing', [attempt])
      return () => undefined
    }
    this.updateConnectionProgress(runId, 'probing', ['lan'])
    // LAN and public P2P candidates are gathered inside one ICE attempt. The
    // linear Remote UI still needs a single active route, so advance the
    // visible cue if direct negotiation takes longer than a local probe.
    const timer = setTimeout(() => {
      if (this.connectionProgress?.runId === runId && this.connectionProgress.phase === 'probing') {
        this.updateConnectionProgress(runId, 'probing', ['p2p'])
      }
    }, DIRECT_LAN_PROGRESS_DISPLAY_MS)
    return () => clearTimeout(timer)
  }

  private updateConnectionProgress(
    runId: number,
    phase: ConnectionProgressState['phase'],
    activeTransports?: ConnectionProgressState['activeTransports'],
  ): void {
    if (this.connectionProgress?.runId !== runId) return
    this.connectionProgress = {
      runId,
      targetDeviceId: this.connectionProgress.targetDeviceId,
      phase,
      ...(activeTransports === undefined ? {} : { activeTransports }),
    }
  }

  private clearConnectionProgress(runId: number): void {
    if (this.connectionProgress?.runId === runId) this.connectionProgress = undefined
  }

  async handleControl(endpoint: string, payload: unknown, signal: AbortSignal): Promise<RpcResult<unknown>> {
    try {
      if (endpoint === 'status') return ok(await this.detailedStatus())
      if (endpoint === 'reconnect') return ok(await this.reconnectClient())
      if (endpoint === 'devices') return ok(await this.devices())
      if (endpoint === 'client.account.login') {
        const value = record(payload)
        if (typeof value.email !== 'string' || typeof value.password !== 'string') {
          throw new ClientModeError('INVALID_MESSAGE', 'Email and password are required.')
        }
        return ok(await this.authorizeClientWithAccount(value.email, value.password))
      }
      if (endpoint === 'client.account.qr.start') {
        const value = record(payload)
        const provider = value.provider ?? 'zhihu'
        if (provider !== 'zhihu' && provider !== 'github') {
          throw new ClientModeError('INVALID_MESSAGE', 'A supported OAuth provider is required.')
        }
        return ok(await this.startClientOAuthQrLogin(provider))
      }
      if (endpoint === 'client.account.qr.poll') {
        const value = record(payload)
        if (typeof value.qrId !== 'string' || value.qrId.length < 20) {
          throw new ClientModeError('INVALID_MESSAGE', 'A QR login session is required.')
        }
        return ok(await this.pollClientOAuthQrLogin(value.qrId))
      }
      if (endpoint === 'preview.open') {
        const remote = this.activeRemote()
        if (remote === undefined) throw new ClientModeError('TRANSPORT_CLOSED', 'Connect to a Remote Host first.')
        this.preview ??= new LoopbackPreview(remote.client)
        return ok(await this.preview.open(record(payload).port as number))
      }
      if (endpoint === 'directory.list') {
        const value = record(payload)
        if (typeof value.targetDeviceId !== 'string') throw new ClientModeError('INVALID_MESSAGE', 'A Host is required.')
        return ok(await this.listRemoteDirectory(
          value.targetDeviceId,
          typeof value.path === 'string' ? value.path : undefined,
          signal,
        ))
      }
      if (endpoint === 'workspaces.list') {
        const value = record(payload)
        if (typeof value.targetDeviceId !== 'string') throw new ClientModeError('INVALID_MESSAGE', 'A Host is required.')
        return ok(await this.listRemoteWorkspaces(value.targetDeviceId, signal))
      }
      if (endpoint === 'codex.workspaces.list') {
        const value = record(payload)
        if (typeof value.targetDeviceId !== 'string') throw new ClientModeError('INVALID_MESSAGE', 'A Host is required.')
        return ok(await this.listCodexWorkspaces(value.targetDeviceId, signal))
      }
      if (endpoint === 'workspace.open') {
        const value = record(payload)
        if (typeof value.targetDeviceId !== 'string' || typeof value.path !== 'string') {
          throw new ClientModeError('INVALID_MESSAGE', 'A Host and working directory are required.')
        }
        return ok(await this.openRemoteWorkspace(value.targetDeviceId, value.path, signal))
      }
      if (endpoint === 'merged.debug') {
        // Fork S3 diagnostics: what the merged gateway target actually saw.
        return ok({
          mode: this.connected === undefined ? 'local' : 'remote',
          targetDeviceId: this.connected?.target.deviceId,
          autoConnect: this.config.autoConnect,
          defaultWorkspace: this.config.defaultWorkspace,
          pendingSelection: this.pendingWorkspaceSelection,
          merged: this.mergedTarget?.debugSnapshot() ?? null,
        })
      }
      if (endpoint === 'ui.diag') {
        // The page reports what it actually injected / clicked; written next to
        // the merged diagnostics so a headless `node_exec` can read it.
        try {
          const value = record(payload)
          const path = join(this.identities.directory, 'ui-diag.json')
          const previous = existsSync(path) ? (JSON.parse(readFileSync(path, 'utf8')) as unknown[]) : []
          const entries = [...(Array.isArray(previous) ? previous : []), { at: new Date().toISOString(), ...value }].slice(-300)
          writeFileSync(path, JSON.stringify(entries, null, 2))
        } catch { /* diagnostics must never break the UI */ }
        return ok({ written: true })
      }
      if (endpoint === 'sync.binding') {
        // Fork S7: what is this workspace already bound to on THIS machine?
        const value = record(payload)
        const wanted = typeof value.workspaceTitle === 'string' ? value.workspaceTitle.trim() : ''
        if (wanted.length === 0) throw new ClientModeError('INVALID_MESSAGE', 'A workspace title is required.')
        const rows = await this.readBoundPaths()
        const stripped = (text: string | undefined): string => (text ?? '').replace(/(?:\[云端\]|\[远端\])\s*/, '')
        const match = rows.find((row) => stripped(String(row.title ?? '')) === wanted)
          ?? rows.find((row) => String(row.title ?? '') === wanted)
          ?? rows.find((row) => String(row.remotePath ?? '').endsWith(wanted))
        return ok({ bound: match !== undefined, remotePath: match?.remotePath, localPath: match?.localPath })
      }
      if (endpoint === 'directory.pick') {
        // Fork S6: open the LOCAL Host's OS folder chooser for the sync dialog.
        const capability = this.pickerService?.()?.capability()
        if (capability?.kind !== 'native' || capability.pick === undefined) {
          throw new ClientModeError('UNSUPPORTED', 'This Host has no native folder chooser; type the path instead.')
        }
        const picked = await capability.pick(new AbortController().signal)
        return ok({ path: picked })
      }
      if (endpoint === 'file.stage') {
        // Fork S10: chat attachments in merged mode hit the LOCAL web server
        // (apiProxy is not switched on the remoteGateway carrier), so the remote
        // session never sees the bytes. Stage the upload into the bound sync
        // folder's uploads/ dir, force a cycle, and hand back the REMOTE path.
        const value = record(payload)
        const name = typeof value.name === 'string' ? value.name.replace(/[\\/:*?"<>|]/g, '_') : ''
        const b64 = typeof value.base64 === 'string' ? value.base64 : ''
        if (name.length === 0 || b64.length === 0) throw new ClientModeError('INVALID_MESSAGE', 'name and base64 are required.')
        const bytes = Buffer.from(b64, 'base64')
        if (bytes.length === 0 || bytes.length > 16 * 1024 * 1024) throw new ClientModeError('INVALID_MESSAGE', 'File must be between 1 byte and 16 MB.')
        const rows = await this.readBoundPaths()
        const wanted = typeof value.title === 'string' ? value.title.replace(/^\s*\[[^\]]*\]\s*/, '').replace(/^\s*云端Harness\s*/i, '').trim() : ''
        const row = (wanted.length > 0 ? rows.find((r) => String(r.title ?? '').replace(/^\s*\[[^\]]*\]\s*/, '').trim() === wanted) : undefined)
          ?? rows.find((r) => String(r.localPath ?? '').length > 0 && String(r.remotePath ?? '').length > 0 && !/bible/i.test(String(r.title ?? '')))
        if (row === undefined || String(row.localPath).length === 0) throw new ClientModeError('NOT_FOUND', 'No synced workspace is bound for staging.')
        const dir = join(String(row.localPath), 'uploads')
        mkdirSync(dir, { recursive: true })
        writeFileSync(join(dir, name), bytes)
        void this.syncService?.()?.now?.().catch?.(() => undefined)
        return ok({ staged: true, remotePath: `${String(row.remotePath).replace(/\/+$/, '')}/uploads/${name}`, localPath: join(dir, name), size: bytes.length })
      }
      if (endpoint === 'sync.bind') {
        // Fork S4: a workspace menu entry asks THIS machine to bind one of the
        // connected Host's workspaces to a local folder.
        const value = record(payload)
        const wanted = typeof value.workspaceTitle === 'string' ? value.workspaceTitle.trim() : ''
        const localPath = typeof value.localPath === 'string' ? value.localPath.trim() : ''
        if (wanted.length === 0 || localPath.length === 0) {
          throw new ClientModeError('INVALID_MESSAGE', 'A workspace title and a local path are required.')
        }
        const connected = this.connected
        if (connected === undefined) throw new ClientModeError('HOST_OFFLINE', 'Not connected to a Host; connect first.')
        const service = this.syncService?.()
        if (service === undefined) {
          throw new ClientModeError('UNSUPPORTED', 'dsh-sync is not installed in this Host, so nothing can be bound.')
        }
        const workspaces = await this.listRemoteWorkspaces(connected.target.deviceId)
        const stripped = (text: string | undefined): string => (text ?? '').replace(/(?:\[云端\]|\[远端\])\s*/, '')
        const match = workspaces.find((w) => w.title === wanted)
          ?? workspaces.find((w) => stripped(w.title) === wanted)
          ?? workspaces.find((w) => (w.title ?? '').includes(wanted) || (w.path ?? '').includes(wanted))
        if (match === undefined) {
          throw new ClientModeError('NOT_FOUND', `No workspace on the connected Host matches “${wanted}”.`)
        }
        const result = await service.bind({ remotePath: match.path, workspacePath: match.path, localPath, title: stripped(match.title) })
        return ok(result)
      }
      if (endpoint === 'codex.workspace.open') {
        const value = record(payload)
        if (typeof value.targetDeviceId !== 'string' || typeof value.workspaceId !== 'string') {
          throw new ClientModeError('INVALID_MESSAGE', 'A Host and CodeX Workspace are required.')
        }
        return ok(await this.openCodexWorkspace(value.targetDeviceId, value.workspaceId, signal))
      }
      if (endpoint === 'codex.workspace.create') {
        const value = record(payload)
        if (typeof value.targetDeviceId !== 'string' || typeof value.path !== 'string') {
          throw new ClientModeError('INVALID_MESSAGE', 'A Host and CodeX project directory are required.')
        }
        return ok(await this.createCodexWorkspace(value.targetDeviceId, value.path, signal))
      }
      if (endpoint === 'workspace.selection.consume') {
        const value = record(payload)
        if (typeof value.targetDeviceId !== 'string' || typeof value.workspaceId !== 'string') {
          throw new ClientModeError('INVALID_MESSAGE', 'A Host and Workspace are required.')
        }
        return ok(this.consumeWorkspaceSelection({
          targetDeviceId: value.targetDeviceId,
          workspaceId: value.workspaceId,
          ...(value.backend === 'codex' ? { backend: 'codex' } : {}),
          ...(typeof value.sessionId === 'string' ? { sessionId: value.sessionId } : {}),
        }))
      }
      if (endpoint === 'fileviewer.stat' || endpoint === 'fileviewer.readRange' || endpoint === 'fileviewer.list') {
        const method = endpoint === 'fileviewer.stat'
          ? 'stat'
          : endpoint === 'fileviewer.readRange' ? 'readRange' : 'list'
        return ok(await this.callRemoteFileViewer(method, payload, signal))
      }
      if (endpoint === 'codex.call') {
        const value = record(payload)
        if (typeof value.method !== 'string' || !('params' in value)) {
          throw new ClientModeError('INVALID_MESSAGE', 'A Codex method and params are required.')
        }
        const remote = this.activeCodexRemote()
        if (remote !== undefined) return ok(await new CodexRemoteClient(remote.client).request(value.method, value.params, signal))
        const host = this.requireLocalCodex()
        return ok(await host.codexCall(value, signal))
      }
      if (endpoint === 'codex.probe') {
        const local = this.localCodexAvailable()
        let remoteSupported = false
        const remote = this.activeRemote()
        if (remote !== undefined) {
          try {
            remote.features = await probeRemoteHostFeatures(remote.client, remote.clientVersion)
            remoteSupported = remote.features.codex
          } catch (error) {
            if (!local) throw error
          }
        }
        return ok({ supported: local || remoteSupported, local, remote: remoteSupported })
      }
      if (endpoint === 'codex.respond') {
        const value = record(payload)
        const remote = this.activeCodexRemote()
        if (remote !== undefined) return ok(await remote.client.rpc('codex.app.respond', value, signal))
        const host = this.requireLocalCodex()
        return ok(await host.codexRespond(value, signal))
      }
      if (endpoint === 'codex.stream.open') return ok(await this.openCodexStream(payload, signal))
      if (endpoint === 'codex.stream.next') return ok(await this.nextCodexFrames(payload, signal))
      if (endpoint === 'codex.stream.close') return ok(await this.closeCodexStream(payload))
      if (endpoint === 'host.account.login') {
        if (this.host === undefined) throw new ClientModeError('METHOD_NOT_ALLOWED', 'This plugin is not running as a Host.')
        const value = record(payload)
        if (typeof value.email !== 'string' || typeof value.password !== 'string') {
          throw new ClientModeError('INVALID_MESSAGE', 'Email and password are required.')
        }
        return ok(await this.host.authorizeHostWithAccount(value.email, value.password))
      }
      if (endpoint === 'host.authorization.set') {
        const value = record(payload)
        if (typeof value.enabled !== 'boolean') {
          throw new ClientModeError('INVALID_MESSAGE', 'Host authorization state is required.')
        }
        return ok(await this.setHostAuthorization(value.enabled))
      }
      if (endpoint === 'host.registration-code.submit') {
        if (this.host === undefined) throw new ClientModeError('METHOD_NOT_ALLOWED', 'This plugin is not running as a Host.')
        const value = record(payload)
        if (typeof value.code !== 'string' || value.code.trim() === '') {
          throw new ClientModeError('INVALID_MESSAGE', 'A Host registration code is required.')
        }
        return ok(await this.host.authorizeHostWithCode(value.code))
      }
      if (endpoint === 'mode.set') {
        const value = record(payload)
        if (value.mode !== 'local' && value.mode !== 'remote') throw new ClientModeError('INVALID_MESSAGE', 'Mode must be local or remote.')
        return ok(await this.setMode(value.mode, typeof value.targetDeviceId === 'string' ? value.targetDeviceId : undefined, signal))
      }
      this.diag('control.unknown', { endpoint, plane: 'client' })
      throw new ClientModeError('METHOD_NOT_FOUND', 'The remote-mode control method does not exist.')
    } catch (error) {
      return fail(error)
    }
  }

  private requireIdentity(): HostIdentity {
    if (this.identity === undefined) throw new ClientModeError('IDENTITY_INVALID', 'The client identity is not ready.')
    return this.identity
  }

  private async authorizeHostPeer(serverDevice: ServerHostDevice): Promise<TrustedPeer> {
    const descriptor = await this.server.deviceFor(serverDevice.deviceId)
    assertAuthorizedHost(serverDevice, descriptor)
    const existing = this.identities.trustedPeer(descriptor.deviceId)
    if (existing !== undefined && existing.publicKey !== descriptor.identityKey) {
      throw new ClientModeError('PEER_IDENTITY_MISMATCH', 'The authorized Host identity key changed unexpectedly.')
    }
    if (existing !== undefined
      && existing.membershipId === descriptor.membershipId
      && existing.name === descriptor.name
      && existing.platform === descriptor.platform) {
      return existing
    }
    return this.identities.trustPeer({
      deviceId: descriptor.deviceId,
      name: descriptor.name,
      platform: descriptor.platform,
      publicKey: descriptor.identityKey,
      membershipId: descriptor.membershipId,
    })
  }
}

export class ClientModeError extends Error {
  constructor(readonly code: string, message: string, readonly retryable = false) { super(message) }
}

function assertAuthorizedHost(listed: ServerHostDevice, descriptor: AuthorizedPeerDevice): void {
  if (descriptor.role !== 'host' || descriptor.deviceId !== listed.deviceId
    || descriptor.membershipId !== listed.membershipId) {
    throw new ClientModeError('PEER_IDENTITY_MISMATCH', 'Server Host details do not match the authorized device list.')
  }
}

function websocketUrl(baseUrl: string): string {
  const url = new URL(baseUrl)
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
  url.pathname = `${url.pathname.replace(/\/$/, '')}/ws/v1/connect`
  return url.toString()
}

function webrtcDiagnosticsLogFields(diagnostics: RtcConnectionDiagnostics | undefined): Record<string, unknown> {
  if (diagnostics === undefined) return {}
  return {
    rtcConnectionState: diagnostics.connectionState,
    rtcIceConnectionState: diagnostics.iceConnectionState,
    rtcIceGatheringState: diagnostics.iceGatheringState,
    rtcLocalCandidates: diagnostics.localCandidates,
    rtcRemoteCandidates: diagnostics.remoteCandidates,
    rtcCandidatePairs: diagnostics.candidatePairs,
    rtcFilteredLocalCandidates: diagnostics.filteredLocalCandidates,
    rtcFilteredCandidatePairs: diagnostics.filteredCandidatePairs,
    ...(diagnostics.selectedPath === undefined ? {} : { rtcSelectedPath: diagnostics.selectedPath }),
  }
}

function record(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new ClientModeError('INVALID_MESSAGE', 'The control request payload is invalid.')
  }
  return value as Record<string, unknown>
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function ok(value: unknown): RpcResult<unknown> { return { ok: true, value } }

async function invokeRemoteCommand(
  client: RemoteClientCore,
  request: Parameters<TypertGatewayLike['invoke']>[0],
): Promise<unknown> {
  const rpcId = uuidV7()
  const response = await client.rpc<{ rpcId: string; result: unknown }>('harness.api.call', {
    method: `${request.namespace}.${request.method}`,
    rpcId,
    payload: request.args,
  }, request.signal)
  if (response.rpcId !== rpcId) {
    throw new ClientModeError('INVALID_MESSAGE', 'The remote Host returned an invalid command response.')
  }
  return unwrapNativeResult(response)
}

async function readRemoteWorkspaceBaseline(
  gateway: RemoteTypertGateway,
  signal?: AbortSignal,
): Promise<RemoteWorkspaceView[]> {
  const lifetime = new AbortController()
  const activeSignal = signal === undefined
    ? lifetime.signal
    : AbortSignal.any([signal, lifetime.signal])
  const source = await gateway.open('workspace/follow', { args: {} }, activeSignal)
  const iterator = source[Symbol.asyncIterator]()
  try {
    const first = await iterator.next()
    if (first.done || !isRecord(first.value) || first.value.type !== 'baseline'
      || !isRecord(first.value.value) || !Array.isArray(first.value.value.items)) {
      throw new ClientModeError('INVALID_MESSAGE', 'The remote Host returned an invalid Workspace baseline.')
    }
    return first.value.value.items.map((item: unknown) => {
      if (!isRecord(item) || typeof item.workspaceId !== 'string'
        || typeof item.path !== 'string' || typeof item.title !== 'string') {
        throw new ClientModeError('INVALID_MESSAGE', 'The remote Host returned an invalid Workspace row.')
      }
      return { workspaceId: item.workspaceId, path: item.path, title: item.title }
    })
  } finally {
    lifetime.abort('workspace-baseline-read')
    await iterator.return?.()
  }
}

function unwrapNativeResult<T>(response: { result: unknown }): T {
  const result = response.result
  if (typeof result !== 'object' || result === null || !('ok' in result)) {
    throw new ClientModeError('INVALID_MESSAGE', 'The remote Host returned an invalid response.')
  }
  if (result.ok !== true || !('value' in result)) {
    const message = 'error' in result && typeof result.error === 'object' && result.error !== null
      && 'message' in result.error && typeof result.error.message === 'string'
      ? result.error.message
      : 'The remote Host rejected the request.'
    throw new ClientModeError('REMOTE_API_ERROR', message)
  }
  return result.value as T
}

function workspaceRecordId(value: unknown): string {
  if (typeof value !== 'object' || value === null || !('workspaceId' in value)
    || typeof value.workspaceId !== 'string' || value.workspaceId.length === 0) {
    throw new ClientModeError('INVALID_MESSAGE', 'The remote Host returned an invalid Workspace.')
  }
  return value.workspaceId
}

function remoteWorkspaceTitle(path: string): string {
  const normalized = path.replace(/[\\/]+$/u, '')
  return normalized.split(/[\\/]+/u).filter(Boolean).at(-1) ?? path
}

function fail(error: unknown): RpcResult<unknown> {
  const source = error instanceof Error ? error : undefined
  const remoteCode = source !== undefined && 'code' in source && typeof source.code === 'string'
    ? source.code
    : source instanceof ClientModeError ? source.code : undefined
  const retryable = source !== undefined && 'retryable' in source && typeof source.retryable === 'boolean'
    ? source.retryable
    : source instanceof ClientModeError ? source.retryable : false
  return {
    ok: false,
    error: {
      code: 'internal',
      message: source?.message ?? 'The remote-mode operation failed.',
      details: remoteCode === undefined ? {} : { remoteCode, retryable },
    },
  }
}

function shortId(value: string): string { return value.length <= 12 ? value : `${value.slice(0, 8)}…${value.slice(-4)}` }

/** Conservative feature profile for Hosts that predate fine-grained capability discovery. */
export function remoteHostFeatures(clientVersion?: string): RemoteHostFeatures {
  return {
    commandList: isVersionAtLeast(clientVersion, REMOTE_COMMAND_LIST_MIN_VERSION),
    fileViewer: isVersionAtLeast(clientVersion, REMOTE_FILE_VIEWER_MIN_VERSION),
    terminal: false,
    apiProxy: true,
    remoteGateway: false,
    codex: false,
  }
}

export async function probeRemoteHostFeatures(
  client: RemoteClientCore,
  clientVersion?: string,
): Promise<RemoteHostFeatures> {
  const fallback = remoteHostFeatures(clientVersion)
  let value: unknown
  try {
    value = await client.rpc('harness.transport.describe', {})
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'METHOD_NOT_FOUND') return fallback
    throw error
  }
  if (!isRecord(value) || !Array.isArray(value.capabilities)
    || value.capabilities.some(capability => typeof capability !== 'string')) {
    throw new ClientModeError('INVALID_MESSAGE', 'The remote Host returned invalid transport capabilities.')
  }
  const capabilities = new Set(value.capabilities as string[])
  const apiProxy = capabilities.has('harness.api.v1')
  const remoteV1 = capabilities.has('harness.remote.v1')
  const remoteV3 = capabilities.has('harness.remote.v3')
  const terminal = capabilities.has('harness.terminal.v1')
  const codex = capabilities.has('codex.appserver.v1')
  if (remoteV1 && remoteV3) {
    throw new ClientModeError('INVALID_MESSAGE', 'The remote Host advertised conflicting Harness Session formats.')
  }
  const sessionFormat = remoteV3 ? 3 as const : undefined
  const remoteGateway = remoteV3 || remoteV1
  if (!apiProxy && !remoteGateway && !codex) {
    throw new ClientModeError('FEATURE_NOT_SUPPORTED', 'The remote Host exposes no supported Harness transport.')
  }
  return {
    commandList: remoteGateway || (apiProxy && fallback.commandList),
    fileViewer: capabilities.has('fileviewer.read.v1'),
    terminal,
    apiProxy,
    remoteGateway,
    ...(sessionFormat === undefined ? {} : { sessionFormat }),
    codex,
  }
}

async function waitForCodexFrames(stream: CodexLoopbackStream, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) throw new ClientModeError('RPC_ABORTED', 'The Codex event poll was cancelled.')
  await new Promise<void>((resolve, reject) => {
    const previousWake = stream.wake
    const timer = setTimeout(done, 25_000)
    const onAbort = () => {
      cleanup()
      reject(new ClientModeError('RPC_ABORTED', 'The Codex event poll was cancelled.'))
    }
    function cleanup() {
      clearTimeout(timer)
      stream.wake = previousWake
      signal?.removeEventListener('abort', onAbort)
    }
    function done() {
      cleanup()
      resolve()
    }
    stream.wake = () => {
      previousWake()
      done()
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function isVersionAtLeast(value: string | undefined, minimum: readonly [number, number, number]): boolean {
  const match = value?.match(/^v?(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/)
  if (match === undefined || match === null) return false
  const version = match.slice(1, 4).map(part => Number(part))
  for (let index = 0; index < minimum.length; index += 1) {
    const part = version[index] ?? 0
    const expected = minimum[index] ?? 0
    if (part > expected) return true
    if (part < expected) return false
  }
  return true
}

function diagnosticReason(error: Error): string {
  const code = 'code' in error && typeof error.code === 'string' ? error.code : undefined
  const message = error.message.replace(/[\r\n\t]+/g, ' ').slice(0, 240)
  return code === undefined ? message : `${code}: ${message}`
}

function preferredTransportsForAttempt(attempt: TransportAttempt): Array<'lan' | 'p2p' | 'turn' | 'relay'> {
  if (attempt === 'direct') return ['lan', 'p2p', 'relay']
  if (attempt === 'turn') return ['turn', 'relay']
  return ['relay']
}

function transportPreferenceForMode(
  mode: 'LAN' | 'P2P' | 'TURN' | 'Relay' | 'Disconnected',
): 'lan' | 'p2p' | 'turn' | 'relay' | undefined {
  if (mode === 'LAN') return 'lan'
  if (mode === 'P2P') return 'p2p'
  if (mode === 'TURN') return 'turn'
  if (mode === 'Relay') return 'relay'
  return undefined
}

function iceServersForAttempt(attempt: TransportAttempt, iceServers: RtcIceServer[]): RtcIceServer[] {
  return attempt === 'direct' ? stunOnlyIceServers(iceServers) : iceServers
}
