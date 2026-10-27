import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { ControlResult } from './control-result.js'
import { AgentAcpClient, CodexRemoteClient, type RemoteClientCore } from '@dsh-remote/client-core'
import type { PluginRouteCallResult } from '@dsh-remote/protocol'
import type { RtcPeerConnectionFactory } from '@dsh-remote/webrtc'
import type { AcpVirtualWorkspaceView } from './acp/virtual-harness.js'
import { acpCwdWorkspaceId, AcpVirtualHarness, discoverAcpVirtualWorkspaces } from './acp/virtual-harness.js'
import type { HarnessMode } from './harness-target.js'
import { probeRemoteHostFeatures, remoteHostFeatures } from './client-capabilities.js'
import { ClientCodexStreams } from './client-codex-streams.js'
import { ClientConnection } from './client-connection.js'
import { ClientReconnect } from './client-reconnect.js'
import { ClientControl } from './client-control.js'
import type {
  CodexLoopbackStream,
  ConnectedRemote,
  ConnectionProgressState,
  HostAuthorizationControl,
  HostConnectionHandle,
  RemoteDeviceView,
  RemoteDirectoryListing,
  RemoteWorkspaceSelection,
  RemoteWorkspaceView,
} from './client-runtime-contract.js'
import { ClientModeError, fail, HOST_AUTHORIZATION_ERRORS, ok, record, shortId } from './client-runtime-contract.js'
import {
  readRemoteWorkspaceBaseline,
  remoteWorkspaceTitle,
  workspaceRecordId,
} from './client-workspace-queries.js'
import type { CodexVirtualWorkspaceView } from './codex/virtual-harness.js'
import {
  codexProjectWorkspaceId,
  CodexVirtualHarness,
  discoverCodexVirtualWorkspaces,
} from './codex/virtual-harness.js'
import type { ResolvedConfig } from './config.js'
import type { HostWebServerLike } from './control-route.js'
import { registerControlRoute } from './control-route.js'
import type { RemoteFileViewerEndpoint } from './file-viewer-contract.js'
import { harnessSessionGeneration } from './harness-version.js'
import type { HostIdentity, IdentityStore } from './identity-store.js'
import { uuidV7 } from './ids.js'
import type { SafeLogger } from './logging.js'
import { LoopbackPreview } from './loopback-preview.js'
import { MergedHarnessTarget } from './merged-harness.js'
import { RemoteTypertGateway } from './remote-typert-gateway.js'
import { safeErrorCode } from './safe-error.js'
import { RemoteSessionTools, type SessionToolOperation } from './remote-session-tools.js'
import type { OAuthProvider } from './server-api.js'
import { ClientServerApi, ServerApiError } from './server-api.js'
import type { TypertGatewayLike } from './typert-gateway-contract.js'
import { TypertGatewaySwitch } from './typert-gateway-switch.js'
import type { WeriftFactoryOptions } from './werift-rtc.js'
import { loadNodeRtcFactory } from './werift-rtc.js'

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
  private async connect(targetDeviceId: string, signal?: AbortSignal): Promise<ConnectedRemote> {
    const lifetime = this.remoteLifetime.signal
    const connectionSignal = signal === undefined ? lifetime : AbortSignal.any([lifetime, signal])
    connectionSignal.throwIfAborted()
    const remote = await this.connection.connect(targetDeviceId, connectionSignal)
    if (connectionSignal.aborted || this.closed) {
      await remote.client.close().catch(() => undefined)
      throw new ClientModeError('CANCELLED', 'The Remote connection request was superseded or closed.')
    }
    if (!remote.client.getStats().connected) {
      await remote.client.close().catch(() => undefined)
      throw new ClientModeError('TRANSPORT_CLOSED', 'The Remote connection closed before it became ready.', true)
    }
    remote.client.onClose(error => this.handleRemoteClose(remote, error))
    // Fork S5: remember the target for the reconnect watchdog and arm the
    // tunnel liveness probe on the carrier that just became ready.
    this.lastTargetDeviceId = targetDeviceId
    this.clearReconnect()
    this.startHeartbeat(remote.client, targetDeviceId)
    return remote
  }

  /**
   * Control entry point: the fork-only endpoints below run first, everything
   * else keeps flowing through upstream's ClientControl untouched.
   */
  async handleControl(endpoint: string, payload: unknown, signal: AbortSignal): Promise<ControlResult<unknown>> {
    const extras = await this.handleClientExtras(endpoint, payload, signal)
    if (extras !== undefined) return extras
    const result = await this.control.handleControl(endpoint, payload, signal)
    if (!result.ok && result.error.code === 'METHOD_NOT_FOUND') this.diag('control.unknown', { endpoint, plane: 'client' })
    return result
  }

  /** Returns `undefined` for endpoints owned by ClientControl. */
  private async handleClientExtras(
    endpoint: string,
    payload: unknown,
    signal: AbortSignal,
  ): Promise<ControlResult<unknown> | undefined> {
    try {
      if (endpoint === 'reconnect') return ok(await this.reconnectClient())
      if (endpoint === 'merged.debug') {
        // Fork S1/S3 diagnostics: what the merged gateway target actually saw.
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
        // the merged diagnostics so a headless run can read it back.
        try {
          const value = record(payload)
          const path = this.diagPath('ui-diag.json')
          if (path === undefined) return ok({ written: false })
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
      return undefined
    } catch (error) {
      return fail(error)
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
  private readonly connection: ClientConnection
  private readonly control: ClientControl
  private readonly codexStreamBridge: ClientCodexStreams

  private preview?: LoopbackPreview
  private identity?: HostIdentity
  private connected?: ConnectedRemote
  private pendingWorkspaceSelection?: RemoteWorkspaceSelection
  private codexVirtual?: CodexVirtualHarness
  private codexVirtualSelection?: { targetDeviceId: string; workspaceId: string }
  private readonly codexOpenedSessions = new Map<string, string>()
  private codexOpenGeneration = 0
  private cursorVirtual?: AcpVirtualHarness
  private acpVirtualBackend: 'cursor' | 'antigravity' | 'pi' | 'opencode' | 'claude' = 'cursor'
  private readonly gatewaySwitch: TypertGatewaySwitch
  private readonly codexStreams = new Map<string, CodexLoopbackStream>()
  private connectionProgress?: ConnectionProgressState
  private connectionProgressRun = 0
  private closed = false
  private remoteLifetime = new AbortController()
  private selectionLifetime = new AbortController()
  private readonly reconnect: ClientReconnect
  private recoverable?: ConnectedRemote
  private recoveryGeneration = 0
  /** Fork S1/S2: merged (local+remote) gateway target, kept for diagnostics. */
  private mergedTarget?: MergedHarnessTarget
  /** Fork S3: startup auto-connect timers. */
  private autoConnectTimer?: ReturnType<typeof setTimeout>
  private autoConnectInFlight = false
  /** Fork S5: tunnel liveness. A slept laptop leaves a half-open carrier whose close never fires. */
  private heartbeatTimer?: ReturnType<typeof setInterval>
  private heartbeatInFlight = false
  private heartbeatFailures = 0
  private reconnectTimer?: ReturnType<typeof setTimeout>
  private reconnectAttempts = 0
  private lastTargetDeviceId?: string
  /** Fork: connection-lifecycle log for headless verification. */
  private readonly connectionDiagPath?: string
  private readonly sessionTools = new RemoteSessionTools((hostId, signal, query) => this.withToolRemote(hostId, signal, query))

  runSessionTool(operation: SessionToolOperation, args: unknown, signal: AbortSignal): Promise<unknown> {
    this.assertHostAuthorizationForDeviceDiscovery()
    if (this.closed) throw new ClientModeError('CANCELLED', 'The Remote runtime is closed.')
    return this.sessionTools.run(operation, args, signal)
  }

  constructor(
    private readonly config: ResolvedConfig,
    private readonly identities: IdentityStore,
    private readonly server: ClientServerApi,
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
    const owner = this
    this.reconnect = new ClientReconnect(config.reconnect)
    this.connection = new ClientConnection({
      get connectionProgressRun() { return owner.connectionProgressRun },
      set connectionProgressRun(value) { owner.connectionProgressRun = value },
      get connectionProgress() { return owner.connectionProgress },
      set connectionProgress(value) { owner.connectionProgress = value },
      requireIdentity: (...args) => owner.requireIdentity(...args),
      get server() { return owner.server },
      get config() { return owner.config },
      get rtcFactoryProvider() { return owner.rtcFactoryProvider },
      get logger() { return owner.logger },
      get identities() { return owner.identities },
    })
    this.control = new ClientControl({
      detailedStatus: (...args) => owner.detailedStatus(...args),
      devices: (...args) => owner.devices(...args),
      get server() { return owner.server },
      authorizeClientWithAccount: (...args) => owner.authorizeClientWithAccount(...args),
      startClientOAuthQrLogin: (...args) => owner.startClientOAuthQrLogin(...args),
      pollClientOAuthQrLogin: (...args) => owner.pollClientOAuthQrLogin(...args),
      activeRemote: (...args) => owner.activeRemote(...args),
      get preview() { return owner.preview },
      set preview(value) { owner.preview = value },
      listRemoteDirectory: (...args) => owner.listRemoteDirectory(...args),
      listRemoteWorkspaces: (...args) => owner.listRemoteWorkspaces(...args),
      listCodexWorkspaces: (...args) => owner.listCodexWorkspaces(...args),
      openRemoteWorkspace: (...args) => owner.openRemoteWorkspace(...args),
      openCodexWorkspace: (...args) => owner.openCodexWorkspace(...args),
      createCodexWorkspace: (...args) => owner.createCodexWorkspace(...args),
      listCursorWorkspaces: (...args) => owner.listCursorWorkspaces(...args),
      openCursorWorkspace: (...args) => owner.openCursorWorkspace(...args),
      createCursorWorkspace: (...args) => owner.createCursorWorkspace(...args),
      consumeWorkspaceSelection: (...args) => owner.consumeWorkspaceSelection(...args),
      callRemoteFileViewer: (...args) => owner.callRemoteFileViewer(...args),
      activeCodexRemote: (...args) => owner.codexStreamBridge.activeCodexRemote(...args),
      requireLocalCodex: (...args) => owner.codexStreamBridge.requireLocalCodex(...args),
      localCodexAvailable: (...args) => owner.codexStreamBridge.localCodexAvailable(...args),
      pluginRoute: (...args) => owner.pluginRoute(...args),
      openCodexStream: (...args) => owner.codexStreamBridge.openCodexStream(...args),
      nextCodexFrames: (...args) => owner.codexStreamBridge.nextCodexFrames(...args),
      closeCodexStream: (...args) => owner.codexStreamBridge.closeCodexStream(...args),
      get host() { return owner.host },
      setHostAuthorization: (...args) => owner.setHostAuthorization(...args),
      setMode: (...args) => owner.setMode(...args),
    })
    this.codexStreamBridge = new ClientCodexStreams({
      activeRemote: (...args) => owner.activeRemote(...args),
      get codexStreams() { return owner.codexStreams },
      get host() { return owner.host },
    })

    this.gatewaySwitch = new TypertGatewaySwitch(typertGateway)
    this.connectionDiagPath = this.diagPath('connection-diag.json')
  }

  /**
   * Fork diagnostics file under the identity directory. A client-only or test
   * identity store may carry no directory; diagnostics are then simply skipped.
   */
  private diagPath(file: string): string | undefined {
    const directory = this.identities.directory as string | undefined
    return directory === undefined || directory.length === 0 ? undefined : join(directory, file)
  }

  /** Local Harness version used for session-format negotiation. */
  private currentLocalHarnessVersion(): string | undefined {
    return this.host?.localHarnessVersion?.() ?? this.localHarnessVersionProvider?.()
  }

  /** Append one connection-lifecycle event for headless verification. */
  private diag(event: string, data: Record<string, unknown> = {}): void {
    const path = this.connectionDiagPath
    if (path === undefined) return
    try {
      const previous = existsSync(path) ? (JSON.parse(readFileSync(path, 'utf8')) as unknown[]) : []
      const entries = [...(Array.isArray(previous) ? previous : []), { at: new Date().toISOString(), event, ...data }].slice(-300)
      writeFileSync(path, JSON.stringify(entries, null, 2))
    } catch { /* diagnostics never break the connection */ }
  }

  async start(): Promise<void> {
    if (this.closed) throw new Error('client remote-mode runtime is closed')
    this.identity = await this.identities.loadOrCreate(this.config.deviceName)
    this.server.bindIdentity(this.identity)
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
    // Route through this.handleControl so the fork extras (reconnect, sync.*,
    // directory.pick, file.stage, diagnostics) reach the local control route.
    return registerControlRoute(connection, (endpoint, payload, signal) => this.handleControl(endpoint, payload, signal), webServer)
  }

  status(): Record<string, unknown> {
    const targetStatus = this.gatewaySwitch.status()
    return {
      available: this.config.serverUrl !== undefined,
      identityReady: this.identity !== undefined,
      deviceId: this.identity?.deviceId,
      deviceName: this.identity?.name,
      serverUrl: this.config.serverUrl,
      ...targetStatus,
      connected: this.connected !== undefined,
      recoveryGeneration: this.recoveryGeneration,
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
      backend: this.cursorVirtual !== undefined
        ? this.acpVirtualBackend
        : this.codexVirtual === undefined ? 'harness' : 'codex',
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

  async devices(signal?: AbortSignal): Promise<RemoteDeviceView[]> {
    signal = signal === undefined ? this.remoteLifetime.signal : AbortSignal.any([signal, this.remoteLifetime.signal])
    signal?.throwIfAborted()
    if (this.closed) throw new ClientModeError('CANCELLED', 'The Remote runtime is closed.')
    this.assertHostAuthorizationForDeviceDiscovery()
    this.requireIdentity()
    const serverDevices = await this.server.listDevices(signal)
    signal?.throwIfAborted()
    const remoteDevices = serverDevices.filter(device => device.deviceId !== this.host?.hostStatus().deviceId)
    const results = await Promise.allSettled(remoteDevices.map(async device => {
      signal?.throwIfAborted()
      await this.connection.authorizeHostPeer(device, signal)
      const presence = await this.server.presenceFor(device.deviceId, signal).catch(() => ({ online: false }))
      signal?.throwIfAborted()
      this.assertHostAuthorizationForDeviceDiscovery()
      return { ...device, ...presence }
    }))
    signal.throwIfAborted()
    this.assertHostAuthorizationForDeviceDiscovery()
    const failure = results.find(result => result.status === 'rejected')
    if (failure?.status === 'rejected') throw failure.reason
    return results.flatMap(result => result.status === 'fulfilled' ? [result.value] : [])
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
    const cleanup = this.leaveRemote()
    this.codexOpenedSessions.clear()
    const results = await Promise.allSettled([cleanup, this.server.revokeCurrentDevice()])
    // Local identity rotation also completes when Server revocation fails.
    this.identity = await this.identities.reset(this.config.deviceName)
    this.server.bindIdentity(this.identity)
    const failure = results.find(result => result.status === 'rejected')
    if (failure?.status === 'rejected') throw failure.reason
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

  async setMode(mode: HarnessMode, targetDeviceId?: string, signal?: AbortSignal): Promise<Record<string, unknown>> {
    if (mode === 'local') {
      // A deliberate switch to local must not be undone by the liveness watchdog.
      this.stopHeartbeat()
      this.clearReconnect()
      this.lastTargetDeviceId = undefined
      this.mergedTarget = undefined
      await this.leaveRemote()
      this.logger.info('Harness target switched', { mode: 'local' })
      return this.status()
    }
    if (targetDeviceId === undefined || targetDeviceId.length === 0) {
      throw new ClientModeError('INVALID_MESSAGE', 'A targetDeviceId is required for remote mode.')
    }
    signal = this.beginSelection(signal)
    const lifetime = this.remoteLifetime.signal
    const next = await this.connect(targetDeviceId, signal)
    try {
      this.assertRemoteCompatible(next)
    } catch (error) {
      this.connection.clearConnectionProgress(next.progressRunId)
      await next.client.close().catch(() => undefined)
      throw error
    }
    const previous = this.connected
    await this.closePreview()
    if (signal.aborted || lifetime.aborted || this.closed) {
      await next.client.close().catch(() => undefined)
      throw new ClientModeError('CANCELLED', 'The Remote connection request was superseded or closed.')
    }
    this.connected = next
    this.connection.clearConnectionProgress(next.progressRunId)
    this.pendingWorkspaceSelection = undefined
    await this.closeCodexVirtual()
    this.assertRemoteCurrent(next, signal)
    await this.closeCursorVirtual()
    this.assertRemoteCurrent(next, signal)
    this.selectRemoteTarget(next)
    await this.codexStreamBridge.closeCodexStreams(previous?.client)
    await previous?.client.close().catch(() => undefined)
    this.logger.info('Harness target switched', { mode: 'remote', targetDeviceId: shortId(next.target.deviceId) })
    this.reconnectAttempts = 0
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

  /**
   * A watchdog verdict on the current carrier. Upstream 0.5.20 owns the
   * teardown: closing the client makes RemoteClientCore fire `onClose`, and
   * handleRemoteClose() detaches the merged/local authority, drops previews and
   * virtual harnesses, and (when `recoverable` is set) runs ClientReconnect.
   * A watchdog verdict clears that marker first so the fork backoff below is the
   * single reconnect engine for a dead tunnel; a real close keeps upstream's.
   */
  private handleConnectionLost(client: RemoteClientCore, reason: string): void {
    if (this.connected?.client !== client) return
    const deviceId = this.connected.target.deviceId
    this.stopHeartbeat()
    this.diag('connection.lost', { reason, targetDeviceId: shortId(deviceId) })
    this.logger.warn('remote Harness connection lost; falling back to local mode and reconnecting', {
      reason,
      targetDeviceId: shortId(deviceId),
    })
    this.recoverable = undefined
    void client.close().catch(() => undefined)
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

  async listRemoteDirectory(targetDeviceId: string, path?: string, signal?: AbortSignal): Promise<RemoteDirectoryListing> {
    const remote = await this.ensureConnected(targetDeviceId, signal)
    const value = await new RemoteTypertGateway(remote.client).invoke({
      namespace: 'directoryPicker', method: 'list',
      args: path === undefined ? {} : { path },
      ...(signal === undefined ? {} : { signal }),
    })
    return value as RemoteDirectoryListing
  }

  async listRemoteWorkspaces(targetDeviceId: string, signal?: AbortSignal): Promise<RemoteWorkspaceView[]> {
    const remote = await this.ensureConnected(targetDeviceId, signal)
    return readRemoteWorkspaceBaseline(new RemoteTypertGateway(remote.client), signal)
  }

  /** Read-only Agent discovery owns a temporary carrier, never the UI selection. */
  async discoverToolWorkspaces(targetDeviceId: string, signal: AbortSignal): Promise<{
    workspaces: Array<RemoteWorkspaceView & { backend: string }>
    unavailable: Array<{ backend: string; code: string }>
  }> {
    return this.withToolRemote(targetDeviceId, signal, async (remote, activeSignal) => {
      const workspaces: Array<RemoteWorkspaceView & { backend: string }> = []
      const unavailable: Array<{ backend: string; code: string }> = []
      const read = async (backend: string, query: () => Promise<RemoteWorkspaceView[]>) => {
        activeSignal.throwIfAborted()
        try {
          for (const row of await query()) {
            workspaces.push({ backend, workspaceId: row.workspaceId, path: row.path, title: row.title })
          }
        } catch {
          activeSignal.throwIfAborted()
          unavailable.push({ backend, code: 'BACKEND_UNAVAILABLE' })
        }
      }
      if (remote.features.remoteGateway) {
        await read('harness', () => readRemoteWorkspaceBaseline(new RemoteTypertGateway(remote.client), activeSignal))
      }
      if (remote.features.codex) {
        await read('codex', () => discoverCodexVirtualWorkspaces(new CodexRemoteClient(remote.client), activeSignal))
      }
      for (const backend of ['cursor', 'antigravity', 'pi', 'opencode', 'claude'] as const) {
        if (!remote.features[backend]) continue
        // Use the existing ACP catalog RPC directly: optional UI discovery swallows
        // backend errors, whereas a tool must distinguish unavailable from empty.
        await read(backend, async () => {
          const rows = await new AgentAcpClient(remote.client).call('dsh/workspaceList', { backend }, activeSignal)
          if (!Array.isArray(rows)) throw new ClientModeError('INVALID_MESSAGE', 'Invalid workspace catalog.')
          return rows.map(row => {
            if (typeof row?.path !== 'string' || !row.path.trim()
              || (row.title !== undefined && typeof row.title !== 'string')) {
              throw new ClientModeError('INVALID_MESSAGE', 'Invalid workspace catalog row.')
            }
            return { workspaceId: acpCwdWorkspaceId(row.path, backend), path: row.path, title: row.title ?? remoteWorkspaceTitle(row.path) }
          })
        })
      }
      return { workspaces, unavailable }
    })
  }

  private async withToolRemote<T>(
    targetDeviceId: string,
    signal: AbortSignal,
    query: (remote: ConnectedRemote, signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    this.assertHostAuthorizationForDeviceDiscovery()
    if (this.closed) throw new ClientModeError('CANCELLED', 'The Remote runtime is closed.')
    const activeSignal = AbortSignal.any([signal, this.remoteLifetime.signal])
    // A device has one Control connection. Opening a second connection with
    // the same identity replaces the warm UI connection on the Server.
    const shared = this.connected
    if (shared?.target.deviceId === targetDeviceId) {
      this.assertRemoteCurrent(shared, activeSignal)
      const result = await query(shared, activeSignal)
      this.assertRemoteCurrent(shared, activeSignal)
      this.assertHostAuthorizationForDeviceDiscovery()
      return result
    }
    const remote = await this.connection.connect(targetDeviceId, activeSignal, { background: true })
    let closing: Promise<void> | undefined
    const close = () => closing ??= remote.client.close()
    const onAbort = () => { void close().catch(() => undefined) }
    activeSignal.addEventListener('abort', onAbort, { once: true })
    try {
      activeSignal.throwIfAborted()
      const result = await query(remote, activeSignal)
      activeSignal.throwIfAborted()
      this.assertHostAuthorizationForDeviceDiscovery()
      return result
    } finally {
      activeSignal.removeEventListener('abort', onAbort)
      await close()
    }
  }

  async openRemoteWorkspace(targetDeviceId: string, path: string, signal?: AbortSignal): Promise<Record<string, unknown>> {
    if (path.trim() === '') throw new ClientModeError('INVALID_MESSAGE', 'A remote working directory is required.')
    const remote = await this.ensureConnected(targetDeviceId, signal)
    this.assertRemoteCompatible(remote)
    const workspace = await new RemoteTypertGateway(remote.client).invoke({
      namespace: 'workspace', method: 'create',
      args: { request: { path } },
      ...(signal === undefined ? {} : { signal }),
    }) as { workspace: unknown; created: boolean }
    this.assertRemoteCurrent(remote, signal)
    await this.closeCodexVirtual()
    this.assertRemoteCurrent(remote, signal)
    await this.closeCursorVirtual()
    this.assertRemoteCurrent(remote, signal)
    this.selectRemoteTarget(remote)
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
    const generation = ++this.codexOpenGeneration
    const remote = await this.ensureConnected(targetDeviceId, signal, () => this.codexOpenGeneration === generation)
    const assertCurrent = (): void => {
      signal?.throwIfAborted()
      if (this.closed || this.connected !== remote || this.codexOpenGeneration !== generation) {
        throw new ClientModeError('CANCELLED', 'The CodeX workspace selection was superseded or disconnected.')
      }
    }
    assertCurrent()
    remote.features = await probeRemoteHostFeatures(remote.client, remote.clientVersion)
    assertCurrent()
    if (!remote.features.codex) {
      throw new ClientModeError('FEATURE_NOT_SUPPORTED', 'The selected Host does not provide CodeX workspaces.')
    }
    this.assertLocalHarnessCarrierAvailable()
    const virtual = CodexVirtualHarness.remote(remote.client, {
      deviceId: remote.target.deviceId,
      name: remote.target.name,
    }, harnessSessionGeneration(this.currentLocalHarnessVersion()), new RemoteTypertGateway(remote.client))
    try {
      let workspace: CodexVirtualWorkspaceView
      try {
        workspace = await virtual.selectWorkspace(workspaceId, signal)
      } catch {
        assertCurrent()
        throw new ClientModeError('WORKSPACE_NOT_FOUND', 'The selected CodeX workspace is no longer available.')
      }
      assertCurrent()
      await this.closeCodexVirtual(false)
      assertCurrent()
      await this.closeCursorVirtual()
      assertCurrent()
      const selectionKey = JSON.stringify([remote.target.deviceId, workspaceId])
      const preferredSessionId = await virtual.preferredSessionId(signal, this.codexOpenedSessions.get(selectionKey))
      assertCurrent()
      this.codexVirtual = virtual
      this.codexVirtualSelection = { targetDeviceId: remote.target.deviceId, workspaceId }
      this.selectCodexTarget(virtual, remote)
      this.pendingWorkspaceSelection = {
        targetDeviceId: remote.target.deviceId,
        workspaceId,
        backend: 'codex',
        ...(preferredSessionId === undefined ? {} : { sessionId: preferredSessionId }),
      }
      this.logger.info('CodeX virtual workspace opened', { targetDeviceId: shortId(remote.target.deviceId) })
      return { ...this.status(), workspace }
    } catch (error) {
      await virtual.close()
      throw error
    }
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
    this.assertRemoteCurrent(remote, signal)
    if (typeof project.id !== 'string' || project.id.length === 0) {
      throw new ClientModeError('INVALID_MESSAGE', 'The Host returned an invalid CodeX project.')
    }
    return this.openCodexWorkspace(targetDeviceId, codexProjectWorkspaceId(project.id), signal)
  }

  async listCursorWorkspaces(targetDeviceId: string, signal?: AbortSignal, backend: 'cursor' | 'antigravity' | 'pi' | 'opencode' | 'claude' = 'cursor'): Promise<AcpVirtualWorkspaceView[]> {
    const remote = await this.ensureConnected(targetDeviceId, signal)
    remote.features = await probeRemoteHostFeatures(remote.client, remote.clientVersion)
    if (!remote.features[backend]) {
      throw new ClientModeError('FEATURE_NOT_SUPPORTED', `The selected Host does not provide ${backend} workspaces.`)
    }
    if (this.cursorVirtual !== undefined && this.connected?.target.deviceId === targetDeviceId && this.acpVirtualBackend === backend) {
      return this.cursorVirtual.workspaces()
    }
    const acpClient = new AgentAcpClient(remote.client)
    const workspaces = await discoverAcpVirtualWorkspaces(acpClient, backend, signal)
    return workspaces
  }

  async openCursorWorkspace(
    targetDeviceId: string,
    workspaceId: string,
    signal?: AbortSignal,
    backend: 'cursor' | 'antigravity' | 'pi' | 'opencode' | 'claude' = 'cursor',
  ): Promise<Record<string, unknown>> {
    const remote = await this.ensureConnected(targetDeviceId, signal)
    remote.features = await probeRemoteHostFeatures(remote.client, remote.clientVersion)
    if (!remote.features[backend]) {
      throw new ClientModeError('FEATURE_NOT_SUPPORTED', `The selected Host does not provide ${backend} workspaces.`)
    }
    this.assertLocalHarnessCarrierAvailable()
    const virtual = AcpVirtualHarness.remote(remote.client, {
      deviceId: remote.target.deviceId,
      name: remote.target.name,
    }, backend, remote.features.acpModelLoadsSession ? ['agent.acp.antigravity.model-load.v1'] : [], new RemoteTypertGateway(remote.client))
    let workspace: AcpVirtualWorkspaceView
    try {
      try {
        workspace = await virtual.selectWorkspace(workspaceId)
      } catch {
        this.assertRemoteCurrent(remote, signal)
        throw new ClientModeError('WORKSPACE_NOT_FOUND', `The selected ${backend} workspace is no longer available.`)
      }
      this.assertRemoteCurrent(remote, signal)
      await this.closeCodexVirtual()
      this.assertRemoteCurrent(remote, signal)
      await this.closeCursorVirtual()
      this.assertRemoteCurrent(remote, signal)
      const preferredSessionId = await virtual.preferredSessionId()
      this.assertRemoteCurrent(remote, signal)
      this.cursorVirtual = virtual
      this.acpVirtualBackend = backend
      this.selectCursorTarget(virtual, remote)
      this.pendingWorkspaceSelection = {
        targetDeviceId: remote.target.deviceId,
        workspaceId: workspace.workspaceId,
        backend,
        ...(preferredSessionId === undefined ? {} : { sessionId: preferredSessionId }),
      }
    } catch (error) {
      await virtual.close()
      throw error
    }
    this.logger.info(`${backend} virtual workspace opened`, { targetDeviceId: shortId(remote.target.deviceId) })
    return { ...this.status(), workspace }
  }

  async createCursorWorkspace(
    targetDeviceId: string,
    path: string,
    signal?: AbortSignal,
    backend: 'cursor' | 'antigravity' | 'pi' | 'opencode' | 'claude' = 'cursor',
  ): Promise<Record<string, unknown>> {
    const trimmedPath = path.trim()
    if (trimmedPath === '') throw new ClientModeError('INVALID_MESSAGE', `A ${backend} project directory is required.`)
    const remote = await this.ensureConnected(targetDeviceId, signal)
    remote.features = await probeRemoteHostFeatures(remote.client, remote.clientVersion)
    if (!remote.features[backend]) {
      throw new ClientModeError('FEATURE_NOT_SUPPORTED', `The selected Host does not provide ${backend} workspaces.`)
    }
    this.assertLocalHarnessCarrierAvailable()
    const virtual = AcpVirtualHarness.remote(remote.client, {
      deviceId: remote.target.deviceId,
      name: remote.target.name,
    }, backend, remote.features.acpModelLoadsSession ? ['agent.acp.antigravity.model-load.v1'] : [], new RemoteTypertGateway(remote.client))
    try {
      const workspace = await virtual.selectOrCreateWorkspace(trimmedPath)
      this.assertRemoteCurrent(remote, signal)
      await this.closeCodexVirtual()
      this.assertRemoteCurrent(remote, signal)
      await this.closeCursorVirtual()
      this.assertRemoteCurrent(remote, signal)
      this.cursorVirtual = virtual
      this.acpVirtualBackend = backend
      this.selectCursorTarget(virtual, remote)
      this.pendingWorkspaceSelection = {
        targetDeviceId: remote.target.deviceId,
        workspaceId: workspace.workspaceId,
        backend,
      }
      this.logger.info(`${backend} virtual workspace created`, { targetDeviceId: shortId(remote.target.deviceId) })
      return { ...this.status(), workspace }
    } catch (error) {
      await virtual.close()
      throw error
    }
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

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    this.stopHeartbeat()
    this.clearReconnect()
    if (this.autoConnectTimer !== undefined) {
      clearTimeout(this.autoConnectTimer)
      this.autoConnectTimer = undefined
    }
    this.server.close?.()
    try {
      await this.leaveRemote()
    } finally {
      this.gatewaySwitch.restore()
    }
  }

  private async leaveRemote(): Promise<void> {
    this.stopHeartbeat()
    this.mergedTarget = undefined
    this.beginSelection()
    this.sessionTools.invalidate()
    this.remoteLifetime.abort(new ClientModeError('CANCELLED', 'The Remote connection was closed.'))
    this.remoteLifetime = new AbortController()
    const previous = this.connected
    this.connected = undefined
    this.connectionProgress = undefined
    this.pendingWorkspaceSelection = undefined
    this.gatewaySwitch.selectLocal()
    // Detach authority synchronously. Closing the carrier also releases pending
    // stream RPCs; one failed stream/preview must never skip carrier cleanup.
    const results = await Promise.allSettled([
      this.closeCodexVirtual(),
      this.closeCursorVirtual(),
      this.closePreview(),
      this.codexStreamBridge.closeCodexStreams(previous?.client),
      previous?.client.close(),
    ])
    const failure = results.find(result => result.status === 'rejected')
    if (failure?.status === 'rejected') throw failure.reason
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

  private async pluginRoute(route: string, body: unknown, signal: AbortSignal): Promise<PluginRouteCallResult> {
    const remote = this.connected
    if (remote === undefined || this.status().mode !== 'remote') {
      throw new ClientModeError('REMOTE_NOT_CONNECTED', 'No Remote Host is selected.', true)
    }
    if (!remote.features.pluginRoute) {
      throw new ClientModeError('FEATURE_NOT_SUPPORTED', 'The connected Host cannot forward plugin routes.')
    }
    return remote.client.rpc('plugin.route.call', { route, body }, signal)
  }

  private activeRemote(): ConnectedRemote | undefined {
    return this.connected
  }

  private selectRemoteTarget(remote: ConnectedRemote): void {
    this.assertRemoteCompatible(remote)
    const target = { deviceId: remote.target.deviceId, name: remote.target.name }
    // Fork S1: present local + remote hosts as ONE merged workspace list.
    // Remote entries carry `remote:<deviceId>:` id tags and a [远端] title
    // marker; every call is routed by id ownership. Local entries stay raw,
    // so local workspaces/sessions run on this machine even while the UI is
    // connected to the remote host.
    const merged = new MergedHarnessTarget(
      this.remoteTypertGateway(remote),
      this.gatewaySwitch.local(),
      remote.target.deviceId,
      this.diagPath('merged-debug.json'),
      async () => (await this.readBoundPaths())
        .map((row) => ({ remotePath: row.remotePath, localPath: row.localPath }))
        .filter((row) => row.remotePath.length > 0),
      this.diagPath('workspace-order.json'),
      {
        rows: async () => (await this.readBoundPaths())
          .filter((row) => row.remotePath.length > 0 && row.localPath.length > 0)
          .map((row) => ({ remotePath: row.remotePath, localPath: row.localPath, title: row.title })),
        forceCycle: async () => { await this.syncService?.()?.now?.() },
      },
    )
    this.mergedTarget = merged
    this.gatewaySwitch.selectRemote(merged, undefined, target)
    this.recoverable = remote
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
    this.recoverable = undefined
    const target = { deviceId: remote.target.deviceId, name: remote.target.name }
    this.gatewaySwitch.selectRemote(virtual, undefined, target)
  }

  private async closeCodexVirtual(invalidatePending = true): Promise<void> {
    if (invalidatePending) this.codexOpenGeneration += 1
    const virtual = this.codexVirtual
    const selection = this.codexVirtualSelection
    this.codexVirtual = undefined
    this.codexVirtualSelection = undefined
    // Keep only navigation IDs in memory, scoped to the Host and Workspace.
    // Capture before the first await: transport close clears `connected` first.
    if (selection !== undefined && virtual !== undefined) {
      for (const [workspaceId, sessionId] of virtual.openedSessions) {
        const key = JSON.stringify([selection.targetDeviceId, workspaceId])
        this.codexOpenedSessions.delete(key)
        this.codexOpenedSessions.set(key, sessionId)
        if (this.codexOpenedSessions.size > 64) {
          this.codexOpenedSessions.delete(this.codexOpenedSessions.keys().next().value!)
        }
      }
    }
    await virtual?.close()
  }

  private async closeCursorVirtual(): Promise<void> {
    const virtual = this.cursorVirtual
    this.cursorVirtual = undefined
    await virtual?.close()
  }

  private selectCursorTarget(virtual: AcpVirtualHarness, remote: ConnectedRemote): void {
    this.recoverable = undefined
    const target = { deviceId: remote.target.deviceId, name: remote.target.name }
    this.gatewaySwitch.selectRemote(virtual, undefined, target)
  }

  private assertRemoteCompatible(remote: ConnectedRemote): void {
    const localRemoteGateway = this.gatewaySwitch.supportsCarrier()
    const localSessionGeneration = harnessSessionGeneration(this.currentLocalHarnessVersion())
    if (localRemoteGateway && remote.features.remoteGateway) {
      if (localSessionGeneration === 'v3' || remote.features.sessionFormat !== 3) return
      throw new ClientModeError(
        'HARNESS_VERSION_INCOMPATIBLE',
        'The selected Host uses Harness Session V3, but this Client uses the legacy Typert Remote session format.',
      )
    }
    throw new ClientModeError(
      'HARNESS_VERSION_INCOMPATIBLE',
      'Both this Client and the selected Host must provide a compatible Harness Typert Remote Gateway transport.',
    )
  }

  private assertLocalHarnessCarrierAvailable(): void {
    if (this.gatewaySwitch.supportsCarrier()) return
    throw new ClientModeError(
      'HARNESS_VERSION_INCOMPATIBLE',
      'This Client does not provide a compatible Harness carrier for the selected remote workspace.',
    )
  }

  private async ensureConnected(
    targetDeviceId: string,
    signal?: AbortSignal,
    isCurrent?: () => boolean,
  ): Promise<ConnectedRemote> {
    const lifetime = this.remoteLifetime.signal
    if (this.connected?.target.deviceId === targetDeviceId) return this.connected
    signal = this.beginSelection(signal)
    const next = await this.connect(targetDeviceId, signal)
    const assertCurrent = (): void => {
      signal?.throwIfAborted()
      if (this.closed || lifetime.aborted || isCurrent?.() === false) {
        throw new ClientModeError('CANCELLED', 'The Remote connection request was superseded or closed.')
      }
    }
    try {
      // Reject a stale connection before it can detach a newer Host or restore
      // authority after sign-out. Also fence the preview-close await below.
      assertCurrent()
      await this.closePreview()
      assertCurrent()
    } catch (error) {
      this.connection.clearConnectionProgress(next.progressRunId)
      await next.client.close().catch(() => undefined)
      throw error
    }
    const previous = this.connected
    this.connected = next
    this.connection.clearConnectionProgress(next.progressRunId)
    await previous?.client.close().catch(() => undefined)
    return next
  }

  private assertRemoteCurrent(remote: ConnectedRemote, signal?: AbortSignal): void {
    signal?.throwIfAborted()
    if (this.closed || this.connected !== remote) {
      throw new ClientModeError('CANCELLED', 'The Remote workspace request was superseded or closed.')
    }
  }

  private requireIdentity(): HostIdentity {
    if (this.identity === undefined) throw new ClientModeError('IDENTITY_INVALID', 'The client identity is not ready.')
    return this.identity
  }

  private beginSelection(signal?: AbortSignal): AbortSignal {
    this.reconnect.cancel()
    this.recoverable = undefined
    this.selectionLifetime.abort(new ClientModeError('CANCELLED', 'The Remote connection request was superseded or closed.'))
    this.selectionLifetime = new AbortController()
    return AbortSignal.any([this.selectionLifetime.signal, this.remoteLifetime.signal, ...(signal === undefined ? [] : [signal])])
  }

  private handleRemoteClose(remote: ConnectedRemote, error?: Error): void {
    if (this.connected !== remote) return
    const recover = this.recoverable === remote
    this.recoverable = undefined
    this.stopHeartbeat()
    this.mergedTarget = undefined
    this.connected = undefined
    this.connectionProgress = undefined
    this.pendingWorkspaceSelection = undefined
    this.gatewaySwitch.disconnectRemote()
    const cleanup = Promise.allSettled([
      this.closePreview(), this.closeCodexVirtual(), this.closeCursorVirtual(),
      this.codexStreamBridge.closeCodexStreams(remote.client), remote.client.close(),
    ])
    this.logger.warn('remote Harness transport closed', { targetDeviceId: shortId(remote.target.deviceId) })
    // CodeX/ACP have separate virtual workspace lifetimes; never replace them
    // with Harness authority after a disconnect.
    if (!recover || this.closed) return
    this.reconnect.start(async signal => {
      await cleanup
      signal.throwIfAborted()
      const next = await this.connect(remote.target.deviceId, signal)
      try {
        signal.throwIfAborted()
        this.selectRemoteTarget(next)
        this.connected = next
        this.connection.clearConnectionProgress(next.progressRunId)
        this.recoveryGeneration += 1
      } catch (error) {
        await next.client.close().catch(() => undefined)
        throw error
      }
    }, error)
  }
}

export { probeRemoteHostFeatures, remoteHostFeatures } from './client-capabilities.js'
export { ClientModeError } from './client-runtime-contract.js'
export type { HostAuthorizationControl, HostConnectionHandle, HostConnectionRpc, RemoteDeviceView, RemoteDirectoryEntry, RemoteDirectoryListing, RemoteHostFeatures, RemoteWorkspaceView } from './client-runtime-contract.js'
