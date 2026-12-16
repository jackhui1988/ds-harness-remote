/**
 * MergedHarnessTarget — fork slice S1: one gateway target presenting the LOCAL
 * host and the REMOTE host as a single merged workspace projection.
 *
 * Model:
 *   - Local ids stay raw; remote ids are tagged `remote:<deviceId>:<id>` at the
 *     boundary (same convention spirit as the upstream codex: prefix).
 *   - Every inbound UI call is routed by ownership of the ids it carries:
 *     tagged -> remote carrier (tag stripped), untagged -> local in-process
 *     gateway. Unknown/id-less calls default to REMOTE, preserving today's
 *     remote-mode behavior.
 *   - `workspace/follow` is synthesized: one merged baseline (local items +
 *     tagged remote items titled `[远端] …`), then both increment streams
 *     forwarded; registry-global arrays (order/archived/pinned) are merged
 *     because the native client treats them as full replacements.
 *
 * Slice S1 limitations (documented, fixed in S2):
 *   - `$events` forwards REMOTE stream frames plus LOCAL shell-topic events
 *     (plugin-manager / settings / schedule / credentials / llm); other local
 *     events are not forwarded, so live sidebar activity for LOCAL sessions
 *     still depends on the workspace/session streams. Chat itself uses
 *     session/follow, which is prefix-routed and fully works for both sides.
 *   - Legacy apiProxy transport is not merged (remoteGateway/Typert only).
 *
 * Local shell ownership (fork.4): sidebar panels (Plugins / Automation / More)
 * and the client modules rendering them are loaded by the LOCAL DSH process.
 * Their management/config endpoints (pluginManager, pluginInventory,
 * pluginRegistryProbe, pluginMarket, schedule, settings, llm, credentials,
 * models/initializeDefaultModel) therefore route to LOCAL so the shell stays
 * internally consistent; workspace/session data remains owner-routed/merged.
 */

import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type {
  LocalTypertGateway,
  RemoteTypertGatewayTarget,
  TypertGatewayRequest,
  TypertRpcResult,
} from './typert-gateway-contract.js'

const TAG = 'remote:'
export const REMOTE_TITLE_MARKER = '[云端] '
/** Local workspaces are labelled; a remote workspace BOUND to a local folder is not. */
export const LOCAL_TITLE_MARKER = '[本地] '

/**
 * Local shell surfaces: sidebar panels (Plugins / Automation / More) and the
 * client modules that render them are loaded by THIS DSH process. Their
 * management/configuration APIs must resolve against the same process so a
 * local plugin list is not paired with remote settings or remote installs.
 * Workspace/session data stays owner-routed/merged.
 */
const LOCAL_SHELL_ENDPOINT_PREFIXES = [
  'pluginManager/',
  'pluginInventory/',
  'pluginRegistryProbe/',
  'pluginMarket/',
  'schedule/',
  'settings/',
  'llm/',
  'credentials/',
] as const
const LOCAL_SHELL_ENDPOINTS = new Set(['models/initializeDefaultModel'])
/** Event names emitted by the local shell surfaces above (`$events`). */
const LOCAL_SHELL_EVENT_PREFIXES = [
  'plugin-manager/',
  'plugin-market/',
  'settings/',
  'schedule/',
  'credentials/',
  'llm/',
] as const

function isLocalShellEndpoint(endpoint: string): boolean {
  return LOCAL_SHELL_ENDPOINTS.has(endpoint)
    || LOCAL_SHELL_ENDPOINT_PREFIXES.some(prefix => endpoint.startsWith(prefix))
}

function isLocalShellEvent(frame: unknown): boolean {
  if (frame === null || typeof frame !== 'object' || Array.isArray(frame)) return false
  const record = frame as { type?: unknown; event?: unknown }
  if (record.type !== 'emit' || record.event === null || typeof record.event !== 'object') return false
  const name = (record.event as { name?: unknown }).name
  return typeof name === 'string' && LOCAL_SHELL_EVENT_PREFIXES.some(prefix => name.startsWith(prefix))
}

function withMarker(marker: string, title: unknown): string {
  const text = typeof title === 'string' ? title : String(title ?? '')
  return text.startsWith(marker) ? text : `${marker}${text}`
}

function localView(view: WorkspaceViewLike): WorkspaceViewLike {
  return { ...view, title: withMarker(LOCAL_TITLE_MARKER, view.title) }
}

// ---------------------------------------------------------------------------
// Id tagging (pure, unit-tested)
// ---------------------------------------------------------------------------

export function tagId(deviceId: string, id: string): string {
  return id.startsWith(TAG) ? id : `${TAG}${deviceId}:${id}`
}

export interface ParsedId {
  readonly remote: boolean
  readonly raw: string
}

export function parseId(deviceId: string, id: string): ParsedId {
  const prefix = `${TAG}${deviceId}:`
  return id.startsWith(prefix) ? { remote: true, raw: id.slice(prefix.length) } : { remote: false, raw: id }
}

export function isTagged(id: unknown): id is string {
  return typeof id === 'string' && id.startsWith(TAG)
}

/** Keys whose string values are workspace/session ids. */
const ID_KEYS = new Set(['workspaceId', 'sessionId'])
/** Keys whose values are arrays of workspace/session ids. */
const ID_LIST_KEYS = new Set(['sessionIds', 'workspaceIds', 'archivedSessionIds', 'pinnedSessionIds'])
/**
 * Harness session ids are self-describing: `session-<uuid>`. Event payloads and
 * list responses carry them under generic keys (`id`) or as positional args, so
 * inbound tagging must also match by VALUE shape, not only by key name.
 */
const SESSION_ID_RE = /^session-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * Deep-copy `value`, applying `mapId` to every id-shaped leaf. Depth-capped and
 * string-opaque below the cap. Used both directions (strip outbound, tag
 * inbound).
 */
export function rewriteIds(value: unknown, mapId: (id: string) => string, depth = 0): unknown {
  if (depth > 14 || value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) return value.map((v) => rewriteIds(v, mapId, depth + 1))
  const out: Record<string, unknown> = {}
  for (const [key, v] of Object.entries(value as Record<string, unknown>)) {
    if (ID_KEYS.has(key) && typeof v === 'string') out[key] = mapId(v)
    else if (ID_LIST_KEYS.has(key) && Array.isArray(v)) out[key] = v.map((x) => (typeof x === 'string' ? mapId(x) : x))
    else out[key] = rewriteIds(v, mapId, depth + 1)
  }
  return out
}

/**
 * Inbound (remote -> UI) tagging. Besides the id-named keys, ANY string that is
 * exactly a harness session id gets tagged: session summaries travel as
 * `{ id: 'session-…' }` objects and as positional event args, and the sidebar
 * groups by matching those against the tagged workspace rosters — miss one and
 * every session lands in "ungrouped".
 *
 * OBJECT KEYS are tagged too: the `session/control` baseline carries
 * `projections` as a map KEYED BY sessionId (harness manager.ts iterates
 * `Object.entries(baseline.projections)`), and the client seeds its byId table
 * from those keys — an untagged key poisons roster matching exactly like an
 * untagged value.
 */
export function tagRemoteValues(value: unknown, deviceId: string, depth = 0): unknown {
  if (depth > 14) return value
  if (typeof value === 'string') {
    if (value.startsWith(TAG)) return value
    if (SESSION_ID_RE.test(value)) return tagId(deviceId, value)
    return value
  }
  if (value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) return value.map((v) => tagRemoteValues(v, deviceId, depth + 1))
  const out: Record<string, unknown> = {}
  for (const [key, v] of Object.entries(value as Record<string, unknown>)) {
    const outKey = SESSION_ID_RE.test(key) ? tagId(deviceId, key) : key
    if (ID_KEYS.has(key) && typeof v === 'string') out[outKey] = v.startsWith(TAG) ? v : tagId(deviceId, v)
    else if (ID_LIST_KEYS.has(key) && Array.isArray(v)) out[outKey] = v.map((x) => (typeof x === 'string' && !x.startsWith(TAG) ? tagId(deviceId, x) : x))
    else out[outKey] = tagRemoteValues(v, deviceId, depth + 1)
  }
  return out
}

/** Outbound (UI -> remote) stripping: the tag prefix is unambiguous, so strip it from values AND object keys. */
export function stripRemoteValues(value: unknown, deviceId: string, depth = 0): unknown {
  if (depth > 14) return value
  if (typeof value === 'string') return parseId(deviceId, value).raw
  if (value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) return value.map((v) => stripRemoteValues(v, deviceId, depth + 1))
  const out: Record<string, unknown> = {}
  for (const [key, v] of Object.entries(value as Record<string, unknown>)) {
    out[parseId(deviceId, key).raw] = stripRemoteValues(v, deviceId, depth + 1)
  }
  return out
}

// ---------------------------------------------------------------------------
// workspace/follow frame merging (pure, unit-tested)
// ---------------------------------------------------------------------------

interface WorkspaceViewLike {
  workspaceId: string
  title?: string
  sessionIds?: readonly string[]
  [k: string]: unknown
}

function tagView(deviceId: string, view: WorkspaceViewLike, boundPaths?: ReadonlySet<string>): WorkspaceViewLike {
  const bound = view.path !== undefined && (boundPaths?.has(String(view.path)) ?? false)
  return {
    ...view,
    workspaceId: tagId(deviceId, String(view.workspaceId)),
    // A remote workspace with a local folder designated is no longer "remote" to
    // the operator: it keeps its plain title, and only pure remote ones are marked.
    title: bound ? (view.title ?? '') : withMarker(REMOTE_TITLE_MARKER, view.title),
    sessionIds: (view.sessionIds ?? []).map((s) => tagId(deviceId, s)),
  }
}

function tagList(deviceId: string, list: readonly string[] | undefined): string[] {
  return (list ?? []).map((s) => tagId(deviceId, s))
}

/**
 * Registry-global arrays arrive as FULL replacements from each side. The native
 * client replaces its whole array on each frame, so the merged stream must emit
 * the union: this side's fresh array (tagged if remote) concatenated with the
 * other side's last known array.
 */
export class MergedArrayState {
  local: string[] = []
  remote: string[] = []
  constructor(private readonly deviceId: string) {}
  setLocal(values: readonly string[]): string[] {
    this.local = [...values]
    return [...this.local, ...this.remote]
  }
  setRemote(values: readonly string[]): string[] {
    this.remote = tagList(this.deviceId, values)
    return [...this.local, ...this.remote]
  }
}

export function mergeBaseline(deviceId: string, local: any, remote: any, boundPaths?: ReadonlySet<string>): any {
  return {
    type: 'baseline',
    value: {
      items: [
        ...(local?.items ?? []).map((v: WorkspaceViewLike) => localView(v)),
        ...(remote?.items ?? []).map((v: WorkspaceViewLike) => tagView(deviceId, v, boundPaths)),
      ],
      archivedSessionIds: [...(local?.archivedSessionIds ?? []), ...tagList(deviceId, remote?.archivedSessionIds)],
      pinnedSessionIds: [...(local?.pinnedSessionIds ?? []), ...tagList(deviceId, remote?.pinnedSessionIds)],
    },
  }
}

/** Re-tag one remote increment frame; order/archived/pinned are merged by the pump instead. */
export function retagIncrement(deviceId: string, frame: any): any {
  switch (frame?.type) {
    case 'upsert':
      return { type: 'upsert', workspace: tagView(deviceId, frame.workspace) }
    case 'remove':
      return { type: 'remove', workspaceId: tagId(deviceId, frame.workspaceId) }
    default:
      // Unknown frame types still get value/key tagging rather than passing
      // through raw — an untagged id anywhere breaks roster matching.
      return tagRemoteValues(frame, deviceId)
  }
}

// ---------------------------------------------------------------------------
// Minimal signal-aware frame queue (self-contained; upstream's is private)
// ---------------------------------------------------------------------------

class FrameQueue {
  private items: unknown[] = []
  private waiter: ((v: void) => void) | null = null
  private closed = false
  push(frame: unknown): void {
    if (this.closed) return
    this.items.push(frame)
    this.waiter?.()
    this.waiter = null
  }
  close(): void {
    this.closed = true
    this.waiter?.()
    this.waiter = null
  }
  async *iterate(): AsyncGenerator<unknown> {
    while (true) {
      if (this.items.length > 0) {
        yield this.items.shift()
        continue
      }
      if (this.closed) return
      await new Promise<void>((resolve) => { this.waiter = resolve })
    }
  }
}

async function firstFrame(it: AsyncIterator<unknown>): Promise<any> {
  const r = await it.next()
  if (r.done) throw new Error('workspace/follow closed before baseline')
  return r.value
}

/** How long a side may stay silent before the merged baseline proceeds without it. */
const FOLLOW_BASELINE_TIMEOUT_MS = 4_000

/** First frame of a stream, or undefined when it takes longer than `ms`; the iterator stays usable. */
async function firstFrameWithin(it: AsyncIterator<unknown>, ms: number): Promise<any | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const raced = await Promise.race([
      it.next(),
      new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), ms); timer.unref?.() }),
    ])
    if (raced === undefined) return undefined
    if ((raced as IteratorResult<unknown>).done) return undefined
    return (raced as IteratorResult<unknown>).value
  } catch {
    return undefined
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

// ---------------------------------------------------------------------------
// Endpoint routing tables
// ---------------------------------------------------------------------------

/** Routed by args.request.workspaceId (untagged/create -> local for create). */
const WORKSPACE_SCOPED = new Set([
  'workspace/rename', 'workspace/delete', 'workspace/insertBefore',
  'workspace/insertSessionBefore', 'workspace/archiveSession', 'workspace/unarchiveSession',
  'workspace/pinSession', 'workspace/unpinSession',
])
/** Routed by args.request.sessionId. */
const SESSION_SCOPED = new Set([
  'session/prompt', 'session/cancel', 'session/history', 'session/page', 'session/fork',
  'session/rename', 'session/attachment', 'session/updateQueue', 'session/delete',
  'session/modelCatalog', 'session/systemPrompt',
])
/** Both-sides merge (unary lists). */
const MERGE_LISTS = new Set(['workspace/list', 'session/list', 'session/search'])

function requestArg(payload: unknown): Record<string, any> {
  const args = (payload as any)?.args
  const req = args?.request ?? args
  return (req && typeof req === 'object' ? req : {}) as Record<string, any>
}


/** Minimal structural view of the harness ModelCatalog for merging. */
interface CatalogShape {
  default?: unknown
  routableProviders?: string[]
  groups?: Array<{ id?: string; name?: string; models?: Array<Record<string, unknown>> }>
  failures?: unknown[]
  [k: string]: unknown
}

/**
 * Merge two ModelCatalogs (local first): provider groups union by id (models
 * deduped by model id inside a group), defaults keep the local one, routable
 * providers and failures concatenate. Pure + unit-tested.
 */
export function mergeModelCatalogs(local: CatalogShape, remote: CatalogShape): CatalogShape {
  const groups: CatalogShape['groups'] = []
  const byId = new Map<string, NonNullable<CatalogShape['groups']>[number]>()
  for (const group of [...(local?.groups ?? []), ...(remote?.groups ?? [])]) {
    const key = String(group.id ?? group.name ?? groups.length)
    const existing = byId.get(key)
    if (existing === undefined) {
      const clone = { ...group, models: [...(group.models ?? [])] }
      byId.set(key, clone)
      groups.push(clone)
    } else {
      const seen = new Set((existing.models ?? []).map((m) => m.id))
      for (const model of group.models ?? []) {
        if (!seen.has(model.id)) { existing.models = [...(existing.models ?? []), model]; seen.add(model.id) }
      }
    }
  }
  return {
    ...local,
    groups,
    routableProviders: [...new Set([...(local?.routableProviders ?? []), ...(remote?.routableProviders ?? [])])],
    failures: [...(local?.failures ?? []), ...(remote?.failures ?? [])],
  }
}

// ---------------------------------------------------------------------------
// The merged target
// ---------------------------------------------------------------------------

export class MergedHarnessTarget implements RemoteTypertGatewayTarget {
  /** Fork S3 diagnostics: what the merge layer actually saw, for headless debugging. */
  private stats = {
    installedAt: new Date().toISOString(),
    followsOpened: 0,
    /** Dedicated visibility for the merged workspace follow (the "ungrouped" path). */
    follow: { opened: 0, baselineLocal: 0, baselineRemote: 0, errors: [] as Array<{ at: string; where: string; message: string }> },
    baselines: [] as Array<{ at: string; localItems: number; remoteItems: number; sampleRemoteTagged: string[] }>,
    increments: { local: 0, remote: 0 },
    dispatch: { local: 0, remote: 0, byEndpoint: {} as Record<string, number> },
    streams: { local: 0, remote: 0 },
    streamsOpened: {} as Record<string, number>,
    errors: [] as Array<{ at: string; where: string; message: string }>,
    stagedRefs: 0,
  }
  private lastDebugWrite = 0
  /** Remote workspace paths with a local folder designated (from dsh-sync bindings). */
  private boundPaths = new Set<string>()
  /** Fork S9: remotePath -> designated local folder; the local twin workspace for that folder is hidden while merged. */
  private boundLocalByRemote = new Map<string, string>()
  private boundLocalPaths = new Set<string>()
  private readonly twinIds = new Set<string>()
  /** Display class per workspace id: 0 = bound remote, 1 = local, 2 = pure remote. */
  private readonly classOf = new Map<string, number>()
  /** Fork S8: this machine's own merged-view order. Overrides never forward. */
  private overrideOrder: string[] | undefined
  private readonly liveQueues = new Set<{ push: (frame: unknown) => void }>()
  /** Pending forwarded-event waterfall -> the gateway (local/remote) + clientId that owns it. */
  private readonly forwardedEventOrigins = new Map<string, { side: 'local' | 'remote'; clientId: string }>()
  private lastSeenOrder: readonly string[] = []
  private readonly lastSeenIds = new Set<string>()

  constructor(
    private readonly remote: RemoteTypertGatewayTarget,
    private readonly local: LocalTypertGateway,
    readonly deviceId: string,
    private readonly debugPath?: string,
    /** Resolves the remote workspace paths that currently have a local folder bound. */
    private readonly boundPathsProvider?: () => Promise<ReadonlyArray<{ remotePath: string; localPath: string }>>,
    /** Fork S8: per-machine display order file (this machine's own row order). */
    private readonly orderPath?: string,
    /** Fork S11: bindings + force-cycle hooks for auto-staging local file refs. */
    private readonly staging?: { rows: () => Promise<StageRow[]>; forceCycle?: () => Promise<unknown> },
  ) {
    // Dump at construction: proves the merged target was installed at all,
    // even if the UI never opens a single stream afterwards.
    this.writeDebug(true)
    if (this.orderPath !== undefined) {
      try {
        const raw = JSON.parse(readFileSync(this.orderPath, 'utf8')) as unknown
        if (Array.isArray(raw) && raw.every((x) => typeof x === 'string')) this.overrideOrder = raw as string[]
      } catch { /* first run: no order file yet */ }
    }
  }

  /** Fork S11: rewrite local file refs in a remote-bound prompt, staging copies as needed. */
  private async stageRefs(payload: unknown): Promise<unknown> {
    const staging = this.staging
    if (staging === undefined) return payload
    let stagedTotal = 0
    try {
      const rows = await staging.rows()
      if (rows.length === 0) return payload
      // rewriteLocalRefs / rewriteStrings live in this module (bottom).
      const probe = {
        isFile: (p: string) => { try { return statSync(p).isFile() } catch { return false } },
        size: (p: string) => { try { return statSync(p).size } catch { return 0 } },
        stageCopy: (src: string, name: string) => {
          const row = rows.find((r) => !/bible|dsh-dev/i.test(String(r.title ?? '') + r.remotePath)) ?? rows[0]
          if (row === undefined) return undefined
          const dir = join(row.localPath, 'uploads')
          mkdirSync(dir, { recursive: true })
          let target = name
          if (existsSync(join(dir, target))) target = `${Date.now()}-${name}`
          copyFileSync(src, join(dir, target))
          return target
        },
      }
      const out = rewriteStrings(payload as object, (text) => {
        const r = rewriteLocalRefs(text, rows, probe)
        stagedTotal += r.staged
        return r.text
      })
      if (stagedTotal > 0) {
        this.stats.stagedRefs = ((this.stats.stagedRefs as number | undefined) ?? 0) + stagedTotal
        this.writeDebug(true)
        void staging.forceCycle?.().catch(() => undefined)
      }
      return out
    } catch { return payload }
  }

  private saveOrder(): void {
    if (this.orderPath === undefined || this.overrideOrder === undefined) return
    try { writeFileSync(this.orderPath, JSON.stringify(this.overrideOrder)) } catch { /* best effort */ }
  }

  /** Live rows currently in the merged view, in last-seen order (class-sorted when no override). */
  private trackIds(ids: readonly string[]): void {
    const visible = ids.filter((id) => !this.twinIds.has(String(id)))
    this.lastSeenOrder = visible
    for (const id of visible) this.lastSeenIds.add(id)
  }

  private displayOrder(): string[] {
    if (this.overrideOrder === undefined) return this.sortByClass(this.lastSeenOrder)
    const live = this.lastSeenIds
    const kept = this.overrideOrder.filter((id) => live.has(id))
    const missing = this.sortByClass([...this.lastSeenOrder].filter((id) => !kept.includes(id)))
    return [...kept, ...missing]
  }

  /**
   * Fork S8: workspace ordering is per-machine. Capture insertBefore here
   * instead of forwarding it, so dragging on this machine changes only this
   * machine's merged view — never the shared store other machines read.
   */
  private applyOrderMove(request: Record<string, unknown>): { workspaceIds: string[] } {
    const id = String(request.workspaceId ?? '')
    const before = typeof request.beforeWorkspaceId === 'string' ? request.beforeWorkspaceId : ''
    if (id.length === 0) return { workspaceIds: this.displayOrder() }
    const base = this.overrideOrder ?? this.displayOrder()
    const list = base.filter((x) => x !== id)
    const at = before.length > 0 ? list.indexOf(before) : -1
    if (at < 0) list.push(id)
    else list.splice(at, 0, id)
    this.overrideOrder = list
    this.saveOrder()
    const frame = { type: 'order', workspaceIds: list }
    for (const queue of this.liveQueues) { try { queue.push(frame) } catch { /* closing */ } }
    return { workspaceIds: list }
  }

  debugSnapshot(): unknown {
    return { ...this.stats, deviceId: this.deviceId, dumpedAt: new Date().toISOString() }
  }

  /** Throttled (>=5s) best-effort dump so `node_exec cat` can read ground truth. */
  private writeDebug(force = false): void {
    if (!this.debugPath) return
    const now = Date.now()
    if (!force && now - this.lastDebugWrite < 5000) return
    this.lastDebugWrite = now
    try { writeFileSync(this.debugPath, JSON.stringify(this.debugSnapshot(), null, 2)) } catch { /* diagnostics never break sync */ }
  }

  /** Stable sort by display class: bound remote (0) -> local (1) -> pure remote (2). */
  private sortByClass(ids: readonly string[]): string[] {
    return [...ids]
      .map((id, index) => ({ id, index, rank: this.classOf.get(id) ?? 3 }))
      .sort((a, b) => (a.rank - b.rank) || (a.index - b.index))
      .map((entry) => entry.id)
  }

  private noteError(where: string, error: unknown): void {    this.stats.errors.push({ at: new Date().toISOString(), where, message: String((error as Error)?.message ?? error) })
    if (this.stats.errors.length > 20) this.stats.errors.shift()
    this.writeDebug()
  }

  /** Same, for the merged workspace follow (the "ungrouped" path), kept separately for visibility. */
  private noteFollowError(where: string, error: unknown): void {
    this.stats.follow.errors.push({ at: new Date().toISOString(), where, message: String((error as Error)?.message ?? error) })
    if (this.stats.follow.errors.length > 20) this.stats.follow.errors.shift()
    this.noteError(`follow:${where}`, error)
  }

  private strip = (id: string): string => parseId(this.deviceId, id).raw
  private stripPayload = (payload: unknown): unknown => stripRemoteValues(payload, this.deviceId)
  private tagPayload = (value: unknown): unknown => tagRemoteValues(value, this.deviceId)

  /** Which carrier owns this call: 'local' | 'remote' | 'both'. */
  private route(endpoint: string, payload: unknown): 'local' | 'remote' | 'both' {
    const req = requestArg(payload)
    if (endpoint === 'workspace/follow') return 'both'
    if (MERGE_LISTS.has(endpoint)) return 'both'
    // Local UI shell panels and their management/configuration APIs stay local.
    if (isLocalShellEndpoint(endpoint)) return 'local'
    // DSH 0.3 moved the global model catalog from `session/modelCatalog` to
    // `models/catalog`. Both are global reads; the composer picker must still
    // see BOTH hosts' models, so route them through the merged catalog below
    // (a session-scoped call still routes to its owning host).
    if (endpoint === 'models/catalog') {
      const sid = req.sessionId ?? req.address?.sessionId
      return isTagged(sid) ? 'remote' : 'local'
    }
    if (endpoint === 'workspace/create' || endpoint === 'workspace/initializeDefault') return 'local'
    if (endpoint === 'session/create') {
      const ws = req.workspaceId
      if (isTagged(ws)) return 'remote'
      const sid = req.sessionId
      if (isTagged(sid)) return 'remote'
      return 'local'
    }
    if (WORKSPACE_SCOPED.has(endpoint)) {
      const ws = req.workspaceId
      const sid = req.sessionId
      return isTagged(ws) || isTagged(sid) ? 'remote' : 'local'
    }
    if (SESSION_SCOPED.has(endpoint) || endpoint === 'session/follow') {
      const sid = req.sessionId ?? req.address?.sessionId
      return isTagged(sid) ? 'remote' : 'local'
    }
    return 'remote'
  }

  async dispatch(endpoint: string, payload: unknown, signal: AbortSignal): Promise<TypertRpcResult> {
    if (endpoint === '$events/result') {
      const answer = this.rewriteEventResult(payload)
      if (answer !== undefined) {
        return answer.side === 'local'
          ? this.local.dispatch(endpoint, answer.payload, signal)
          : this.remote.dispatch(endpoint, answer.payload, signal)
      }
    }
    const owner = this.route(endpoint, payload)
    if (owner === 'both') return this.dispatchMergedList(endpoint, payload, signal)
    if (endpoint === 'session/prompt' && owner === 'remote') payload = await this.stageRefs(payload)
    if (endpoint === 'workspace/insertBefore') {
      return { ok: true, value: this.applyOrderMove(requestArg(payload)) }
    }
    if ((endpoint === 'session/modelCatalog' || endpoint === 'models/catalog') && owner === 'local') {
      // No session tagged: this is the composer's picker. Show BOTH hosts'
      // models (remote ones are valid for sessions created in tagged workspaces;
      // local ones stay default). A tagged call still routes to its own host.
      return this.dispatchMergedCatalog(endpoint, payload, signal)
    }
    this.stats.dispatch[owner]++
    this.stats.dispatch.byEndpoint[`${owner}:${endpoint}`] = (this.stats.dispatch.byEndpoint[`${owner}:${endpoint}`] ?? 0) + 1
    this.writeDebug()
    if (owner === 'local') return this.local.dispatch(endpoint, payload, signal)
    const result = await this.remote.dispatch(endpoint, this.stripPayload(payload), signal)
    return result.ok ? { ok: true, value: this.tagPayload(result.value) } : result
  }

  private async dispatchMergedList(endpoint: string, payload: unknown, signal: AbortSignal): Promise<TypertRpcResult> {
    const [l, r] = await Promise.all([
      this.local.dispatch(endpoint, payload, signal),
      this.remote.dispatch(endpoint, this.stripPayload(payload), signal).catch((e) => ({ ok: false as const, error: { code: 'remote-unavailable', message: String(e?.message ?? e), details: {} } })),
    ])
    if (!r.ok && !l.ok) return l
    const lv: any = l.ok ? l.value : { items: [] }
    const rv: any = r.ok ? this.tagPayload(r.value) : { items: [] }
    const mergeArray = (key: string): unknown[] => [...(Array.isArray(lv?.[key]) ? lv[key] : []), ...(Array.isArray(rv?.[key]) ? rv[key] : [])]
    const value: Record<string, unknown> = { ...(l.ok ? lv : {}), ...(r.ok ? rv : {}) }
    for (const key of ['items', 'workspaces', 'sessions']) {
      if (Array.isArray(lv?.[key]) || Array.isArray(rv?.[key])) value[key] = mergeArray(key)
    }
    if (typeof rv?.hasMore === 'boolean' && typeof lv?.hasMore === 'boolean') value.hasMore = lv.hasMore || rv.hasMore
    return { ok: true, value }
  }

  async open(endpoint: string, payload: unknown, signal: AbortSignal): Promise<AsyncIterable<unknown>> {
    if (endpoint === 'workspace/follow') return this.mergedWorkspaceFollow(payload, signal)
    if (endpoint === '$events') return this.mergedEvents(payload, signal)
    const owner = this.route(endpoint, payload)
    this.stats.streams[owner === 'local' ? 'local' : 'remote']++
    this.stats.streamsOpened[endpoint] = (this.stats.streamsOpened[endpoint] ?? 0) + 1
    this.writeDebug()
    if (owner === 'local') return this.local.open(endpoint, payload, signal)
    const stream = await this.remote.open(endpoint, this.stripPayload(payload), signal)
    // EVERY remote-sourced stream is tagged, not just $events: session/control
    // carries a projections map keyed by raw sessionId, session/follow journals
    // reference ids in their frames — any untagged remote id that reaches the
    // client's byId tables breaks workspace-roster matching ("ungrouped").
    return this.tagStream(stream)
  }

  private async *tagStream(stream: AsyncIterable<unknown>): AsyncGenerator<unknown> {
    for await (const frame of stream) {
      yield tagRemoteValues(frame, this.deviceId)
    }
  }

  async invoke(request: TypertGatewayRequest): Promise<unknown> {
    const endpoint = `${request.namespace}/${request.method}`
    if (endpoint === 'workspace/insertBefore') return this.applyOrderMove(request.args as Record<string, unknown>)
    if (endpoint === 'session/prompt' && this.route(endpoint, request.args) === 'remote') request = { ...request, args: (await this.stageRefs(request.args)) as typeof request.args }
    const owner = this.route(endpoint, { args: request.args })
    if ((endpoint === 'models/catalog' || endpoint === 'session/modelCatalog') && owner === 'local') {
      const result = await this.dispatchMergedCatalog(endpoint, request.args, request.signal ?? new AbortController().signal)
      if (result.ok) return result.value
      throw Object.assign(new Error(result.error.message), { code: result.error.code, details: result.error.details })
    }
    if (owner === 'local') return this.local.invoke(request)
    const stripped = { ...request, args: this.stripPayload(request.args) as Readonly<Record<string, unknown>> }
    return this.tagPayload(await this.remote.invoke(stripped))
  }


  /** Local catalog + remote catalog, merged by provider group with model dedup. */
  private async dispatchMergedCatalog(endpoint: string, payload: unknown, signal: AbortSignal): Promise<TypertRpcResult> {
    const [l, r] = await Promise.allSettled([
      this.local.dispatch(endpoint, payload, signal),
      this.remote.dispatch(endpoint, this.stripPayload(payload), signal),
    ])
    const lv = l.status === 'fulfilled' && l.value.ok ? (l.value as { value?: CatalogShape }).value : undefined
    const rv = r.status === 'fulfilled' && r.value.ok ? (r.value as { value?: CatalogShape }).value : undefined
    if (lv === undefined && rv === undefined) return { ok: false, error: this.local.failure(new Error('model catalog unavailable on either host')) }
    if (rv === undefined) return { ok: true, value: lv }
    if (lv === undefined) return { ok: true, value: this.tagPayload(rv) }
    return { ok: true, value: mergeModelCatalogs(lv, this.tagPayload(rv) as CatalogShape) }
  }

  /**
   * Remote events keep the existing tagging and replay semantics. Local events
   * are forwarded only for local shell topics (plugin manager, settings,
   * schedule, credentials, llm) so the local shell refreshes after its own
   * changes without mixing local session/workspace events into the remote
   * event stream.
   */
  private async mergedEvents(payload: unknown, signal: AbortSignal): Promise<AsyncIterable<unknown>> {
    const failures: unknown[] = []
    const openSide = async (run: () => Promise<AsyncIterable<unknown>>): Promise<AsyncIterable<unknown> | undefined> => {
      try {
        return await run()
      } catch (error) {
        failures.push(error)
        return undefined
      }
    }
    const [localStream, remoteStream] = await Promise.all([
      openSide(() => this.local.open('$events', payload, signal)),
      openSide(() => this.remote.open('$events', this.stripPayload(payload), signal)),
    ])
    if (localStream === undefined && remoteStream === undefined) {
      throw failures[0] ?? new Error('$events is unavailable on both hosts')
    }
    const queue = new FrameQueue()
    const localIt = localStream === undefined ? undefined : localStream[Symbol.asyncIterator]()
    const remoteIt = remoteStream === undefined ? undefined : remoteStream[Symbol.asyncIterator]()
    const readOpening = async (
      iterator: AsyncIterator<unknown> | undefined,
      side: 'local' | 'remote',
    ): Promise<{ ready?: unknown; first?: unknown }> => {
      if (iterator === undefined) return {}
      try {
        const next = await iterator.next()
        if (next.done) return {}
        const value = next.value as { type?: unknown } | null
        if (value !== null && typeof value === 'object' && value.type === 'ready') return { ready: value }
        return { first: value }
      } catch (error) {
        if (!signal.aborted) this.noteError(`$events:${side}:open`, error)
        return {}
      }
    }
    const [localOpening, remoteOpening] = await Promise.all([
      readOpening(localIt, 'local'),
      readOpening(remoteIt, 'remote'),
    ])
    const localReady = localOpening.ready as { clientId?: unknown } | undefined
    const remoteReady = remoteOpening.ready as { clientId?: unknown } | undefined
    const localClientId = typeof localReady?.clientId === 'string' ? localReady.clientId : undefined
    const remoteClientId = typeof remoteReady?.clientId === 'string' ? remoteReady.clientId : undefined
    // The browser's Remote event consumer accepts exactly ONE ready frame and
    // uses its clientId for every `$events/result` callback. Prefer the Remote
    // Host's ready frame (existing behaviour), and rewrite callback clientIds
    // per event origin in `dispatch('$events/result')`.
    const exposedReady = remoteReady ?? localReady
    if (exposedReady === undefined) {
      queue.close()
      return queue.iterate()
    }
    queue.push(exposedReady)
    const remember = (frame: unknown, side: 'local' | 'remote', clientId: string | undefined): void => {
      if (frame === null || typeof frame !== 'object') return
      const record = frame as { type?: unknown; eventId?: unknown }
      if (typeof record.eventId !== 'string') return
      if (record.type === 'cancel') this.forwardedEventOrigins.delete(record.eventId)
      else if (record.type === 'waterfall' && clientId !== undefined) {
        this.forwardedEventOrigins.set(record.eventId, { side, clientId })
        if (this.forwardedEventOrigins.size > 512) {
          const oldest = this.forwardedEventOrigins.keys().next().value
          if (typeof oldest === 'string') this.forwardedEventOrigins.delete(oldest)
        }
      }
    }
    const forward = (value: unknown, side: 'local' | 'remote', clientId: string | undefined): void => {
      if (value !== null && typeof value === 'object' && (value as { type?: unknown }).type === 'ready') return
      if (side === 'remote') {
        remember(value, 'remote', clientId)
        queue.push(tagRemoteValues(value, this.deviceId))
        return
      }
      const record = value as { type?: unknown; event?: unknown } | null
      const type = record !== null && typeof record === 'object' ? record.type : undefined
      const eventName = record !== null && typeof record === 'object'
        && record.event !== null && typeof record.event === 'object'
        ? (record.event as { name?: unknown }).name
        : undefined
      // Local shell notifications plus agent-scoped waterfalls
      // (approval/request, user-questions/request) and their cancellation.
      const shellEmit = type === 'emit' && typeof eventName === 'string'
        && LOCAL_SHELL_EVENT_PREFIXES.some(prefix => eventName.startsWith(prefix))
      if (!shellEmit && type !== 'waterfall' && type !== 'cancel') return
      remember(value, 'local', clientId)
      queue.push(value)
    }
    if (localOpening.first !== undefined) forward(localOpening.first, 'local', localClientId)
    if (remoteOpening.first !== undefined) forward(remoteOpening.first, 'remote', remoteClientId)
    let active = (localIt === undefined ? 0 : 1) + (remoteIt === undefined ? 0 : 1)
    const pump = async (
      iterator: AsyncIterator<unknown>,
      side: 'local' | 'remote',
      clientId: string | undefined,
    ): Promise<void> => {
      try {
        while (!signal.aborted) {
          const next = await iterator.next()
          if (next.done) break
          forward(next.value, side, clientId)
        }
      } catch (error) {
        if (!signal.aborted) this.noteError(side === 'remote' ? '$events:remote' : '$events:local', error)
      } finally {
        if (--active === 0) queue.close()
      }
    }
    signal.addEventListener('abort', () => {
      queue.close()
      void localIt?.return?.()
      void remoteIt?.return?.()
    }, { once: true })
    if (localIt !== undefined) void pump(localIt, 'local', localClientId)
    if (remoteIt !== undefined) void pump(remoteIt, 'remote', remoteClientId)
    if (active === 0) queue.close()
    return queue.iterate()
  }

  /**
   * `$events/result` carries the ready frame's clientId; the waterfall may have
   * come from either Host. Rewrite clientId to the originating gateway and send
   * the answer to that gateway so local approvals and remote approvals both
   * settle on the Host that asked.
   */
  private rewriteEventResult(payload: unknown): { side: 'local' | 'remote'; payload: unknown } | undefined {
    if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) return undefined
    const args = (payload as { args?: unknown }).args
    if (args === null || typeof args !== 'object' || Array.isArray(args)) return undefined
    const fields = args as Record<string, unknown>
    const eventId = fields.eventId
    if (typeof eventId !== 'string') return undefined
    const origin = this.forwardedEventOrigins.get(eventId)
    if (origin === undefined) return undefined
    this.forwardedEventOrigins.delete(eventId)
    return { side: origin.side, payload: { ...(payload as Record<string, unknown>), args: { ...fields, clientId: origin.clientId } } }
  }

  private async mergedWorkspaceFollow(payload: unknown, signal: AbortSignal): Promise<AsyncIterable<unknown>> {
    // This merged follow is the ONLY source of workspace rosters for the sidebar:
    // without it every session renders as "ungrouped". It returns before the
    // generic stream counters, so instrument it here — a failure used to be
    // completely invisible (followsOpened stayed 0 while the UI silently got no
    // rosters at all).
    this.stats.follow.opened++
    this.writeDebug(true)
    // Refresh the bound-path set first: it decides which remote workspaces show a
    // plain title instead of the [远端] marker, and the display order below.
    if (this.boundPathsProvider !== undefined) {
      const pairs = await this.boundPathsProvider().catch(() => [])
      this.boundPaths = new Set(pairs.map((p) => p.remotePath))
      this.boundLocalByRemote = new Map(pairs.map((p) => [p.remotePath, p.localPath]))
      this.boundLocalPaths = new Set(pairs.map((p) => p.localPath))
      // Fork S9: designate = promote. Ensure each bound local folder exists as a
      // REAL local workspace so it survives disconnects (pure local view shows it).
      for (const p of pairs) {
        if (p.localPath.length === 0) continue
        void this.local.dispatch('workspace/create', { args: { request: { path: p.localPath } } }, signal).catch(() => undefined)
      }
      this.writeDebug(true)
    }
    // Pass the caller's payload through unchanged: the real gateway validates it
    // (`{ args: … }`) and rejects an empty object with `gateway/arguments-invalid`,
    // which aborted the whole merged stream before it produced a single frame.
    const remotePayload = this.stripPayload(payload)
    const [localStream, remoteStream] = await Promise.all([
      this.local.open('workspace/follow', payload, signal)
        .catch((error) => { this.noteFollowError('local-open', error); return undefined }),
      this.remote.open('workspace/follow', remotePayload, signal)
        .catch((error) => { this.noteFollowError('remote-open', error); return undefined }),
    ])
    const localIt = localStream === undefined ? undefined : localStream[Symbol.asyncIterator]()
    const remoteIt = remoteStream === undefined ? undefined : remoteStream[Symbol.asyncIterator]()
    const lb = localIt === undefined ? undefined : await firstFrameWithin(localIt, FOLLOW_BASELINE_TIMEOUT_MS)
    const rb = remoteIt === undefined ? undefined : await firstFrameWithin(remoteIt, FOLLOW_BASELINE_TIMEOUT_MS)
    if (lb === undefined) this.noteFollowError('local-baseline', new Error('no baseline (open failed or timed out)'))
    else this.stats.follow.baselineLocal++
    if (rb === undefined) this.noteFollowError('remote-baseline', new Error('no baseline (open failed or timed out)'))
    else this.stats.follow.baselineRemote++

    const queue = new FrameQueue()
    const order = new MergedArrayState(this.deviceId)
    const archived = new MergedArrayState(this.deviceId)
    const pinned = new MergedArrayState(this.deviceId)

    // Seed the union state from both baselines so the first increment from
    // either side already merges against the other side's full array.
    order.local = (lb?.value?.items ?? []).map((v: WorkspaceViewLike) => v.workspaceId)
    order.remote = tagList(this.deviceId, (rb?.value?.items ?? []).map((v: WorkspaceViewLike) => v.workspaceId))
    archived.local = [...(lb?.value?.archivedSessionIds ?? [])]
    archived.remote = tagList(this.deviceId, rb?.value?.archivedSessionIds)
    pinned.local = [...(lb?.value?.pinnedSessionIds ?? [])]
    pinned.remote = tagList(this.deviceId, rb?.value?.pinnedSessionIds)

    const baseline = mergeBaseline(this.deviceId, lb?.value, rb?.value, this.boundPaths)
    // Fork S9: hide the local twin of a bound workspace (the cloud row represents
    // it while connected) and fold the twin's local sessions into the cloud roster
    // so they never fall into "ungrouped".
    {
      const items: WorkspaceViewLike[] = baseline?.value?.items ?? []
      const twins = new Map<string, WorkspaceViewLike>()
      const kept = items.filter((v) => {
        const path = String(v.path ?? '')
        if (this.boundLocalPaths.has(path)) { twins.set(path, v); this.twinIds.add(String(v.workspaceId)); return false }
        return true
      })
      for (const v of kept) {
        const localPath = this.boundLocalByRemote.get(String(v.path ?? ''))
        const twin = localPath === undefined ? undefined : twins.get(localPath)
        if (twin !== undefined) v.sessionIds = [...(v.sessionIds ?? []), ...(twin.sessionIds ?? [])]
      }
      baseline.value = { ...baseline.value, items: kept }
    }
    queue.push(baseline)
    // Classify every workspace for the display order: bound remote first, then
    // local, then pure remote (the operator's stated preference).
    for (const view of (lb?.value?.items ?? []) as WorkspaceViewLike[]) this.classOf.set(String(view.workspaceId), 1)
    // Fork S8: seed the live id set / classes from the merged baseline, register this
    // stream for local order moves, and emit our own order frame last so the client
    // shows this machine's order regardless of what either host store says.
    const seedIds = ((lb?.value?.items ?? []).map((v: WorkspaceViewLike) => String(v.workspaceId)))
      .concat((rb?.value?.items ?? []).map((v: WorkspaceViewLike) => tagId(this.deviceId, String(v.workspaceId))))
    this.trackIds(seedIds)
    for (const view of (rb?.value?.items ?? []) as WorkspaceViewLike[]) {
      const bound = view.path !== undefined && this.boundPaths.has(String(view.path))
      this.classOf.set(tagId(this.deviceId, String(view.workspaceId)), bound ? 0 : 2)
    }

    // Diagnostics: record exactly what the merge produced, then force a dump so
    // the very first baseline is on disk even if nothing else ever happens.
    this.stats.followsOpened++
    this.stats.baselines.push({
      at: new Date().toISOString(),
      localItems: Array.isArray(lb?.value?.items) ? lb.value.items.length : 0,
      remoteItems: Array.isArray(rb?.value?.items) ? rb.value.items.length : 0,
      sampleRemoteTagged: (Array.isArray(rb?.value?.items) ? rb.value.items : []).slice(0, 3)
        .map((v: WorkspaceViewLike) => tagId(this.deviceId, v.workspaceId)),
    })
    if (this.stats.baselines.length > 10) this.stats.baselines.shift()
    this.writeDebug(true)

    let activePumps = (localIt === undefined ? 0 : 1) + (remoteIt === undefined ? 0 : 1)
    if (activePumps === 0) queue.close()
    const pump = async (it: AsyncIterator<unknown>, remoteSide: boolean): Promise<void> => {
      try {
        while (!signal.aborted) {
          const r = await it.next()
          if (r.done) break
          const frame: any = r.value
          if (frame?.type === 'order') {
            const ids = remoteSide ? order.setRemote(frame.workspaceIds ?? []) : order.setLocal(frame.workspaceIds ?? [])
            this.trackIds(ids)
            queue.push({ type: 'order', workspaceIds: this.displayOrder() })
          } else if (frame?.type === 'archived') {
            const ids = remoteSide ? archived.setRemote(frame.archivedSessionIds ?? []) : archived.setLocal(frame.archivedSessionIds ?? [])
            queue.push({ type: 'archived', archivedSessionIds: ids })
          } else if (frame?.type === 'pinned') {
            const ids = remoteSide ? pinned.setRemote(frame.pinnedSessionIds ?? []) : pinned.setLocal(frame.pinnedSessionIds ?? [])
            queue.push({ type: 'pinned', pinnedSessionIds: ids })
          } else if (remoteSide) {
            this.stats.increments.remote++
            queue.push(retagIncrement(this.deviceId, frame))
          } else {
            this.stats.increments.local++
            const path = String(frame?.workspace?.path ?? '')
            const wid = String(frame?.workspaceId ?? '')
            if ((frame?.type === 'upsert' && this.boundLocalPaths.has(path)) || (frame?.type === 'remove' && this.twinIds.has(wid))) continue
            queue.push(frame)
          }
          this.writeDebug()
        }
      } catch (error) {
        // One side dying must not kill the merged stream; the surviving side
        // keeps serving and the native UI reconnects wholesale on mode change.
        this.noteError(remoteSide ? 'pump:remote' : 'pump:local', error)
      } finally {
        if (--activePumps === 0) queue.close()
      }
    }

    signal.addEventListener('abort', () => {
      queue.close()
      void localIt?.return?.()
      void remoteIt?.return?.()
    }, { once: true })

    this.liveQueues.add(queue)
    queue.push({ type: 'order', workspaceIds: this.displayOrder() })
    if (localIt !== undefined) void pump(localIt, false)
    if (remoteIt !== undefined) void pump(remoteIt, true)
    try {
      return queue.iterate()
    } finally {
      // queues are single-consumer; drop registration when the follow ends
      this.liveQueues.delete(queue)
    }
  }
}
/** Fork S11: absolute Windows path (drive letter) inside free text. CJK and
 * common delimiters end the match so prose after a path is not swallowed. */
export const LOCAL_PATH_RE = /[A-Za-z]:[\\/][^\s\u4e00-\u9fff"\u201c\u201d'`,;\n\r]*/g

export interface StageRow { remotePath: string; localPath: string; workspacePath?: string; title?: string }
export interface StageProbe { isFile(p: string): boolean; size(p: string): number; stageCopy(src: string, name: string): string | undefined }

/**
 * Rewrite local file references in `text` so a remote session can read them.
 * Paths may contain spaces: each regex hit is trimmed space-boundary by space
 * boundary (longest first) until probe.isFile accepts it. Files inside a bound
 * sync folder map straight to the mirrored remote path; anything else readable
 * is copied into the default binding's uploads/ and mapped to that path.
 */
export function rewriteLocalRefs(text: string, rows: readonly StageRow[], probe: StageProbe, skipBytes = 16 * 1024 * 1024): { text: string; staged: number } {
  const usable = rows.filter((r) => r.remotePath.length > 0 && r.localPath.length > 0)
  if (usable.length === 0) return { text, staged: 0 }
  const fallback = usable.find((r) => !/bible|dsh-dev/i.test(String(r.title ?? '') + r.remotePath)) ?? usable[0]
  const cache = new Map<string, string>()
  let staged = 0
  // One hit may be "D:\a b\c.pdf" (path with spaces) followed by prose that
  // ALSO starts after a space; longest-isFile-first disambiguates.
  const hitRe = /[A-Za-z]:[\\/][^\u4e00-\u9fff"'`\n\r]*/g
  const next = text.replace(hitRe, (match) => {
    const tokens = match.split(' ')
    let path: string | undefined
    let consumed = 0
    for (let n = tokens.length; n >= 1; n--) {
      const cand = tokens.slice(0, n).join(' ').replace(/[.,;:!?)\]]+$/, '')
      if (cand.length > 0 && probe.isFile(cand)) {
        path = cand
        consumed = cand.length
        break
      }
    }
    if (path === undefined) return match
    const rest = match.slice(consumed)
    const known = cache.get(path)
    if (known !== undefined) return known + rest
    const norm = path.replace(/\\/g, '/')
    let remote: string | undefined
    for (const row of usable) {
      const root = row.localPath.replace(/\\/g, '/').replace(/\/+$/, '')
      if (norm.toLowerCase().startsWith(root.toLowerCase() + '/')) {
        const rel = norm.slice(root.length).replace(/^\/+/, '')
        remote = `${(row.workspacePath ?? row.remotePath).replace(/\/+$/, '')}/${rel}`
        break
      }
    }
    if (remote === undefined) {
      if (probe.size(path) > skipBytes) return match
      const name = norm.split('/').pop() ?? 'file'
      const copied = probe.stageCopy(path, name)
      if (copied === undefined) return match
      remote = `${fallback.remotePath.replace(/\/+$/, '')}/uploads/${copied}`
    }
    staged++
    cache.set(path, remote)
    return remote + rest
  })
  return { text: next, staged }
}

/** Deep-walk a JSON payload rewriting every string with `fn`. */
export function rewriteStrings<T>(node: T, fn: (text: string) => string): T {
  if (typeof node === 'string') return fn(node) as T
  if (Array.isArray(node)) return node.map((x) => rewriteStrings(x, fn)) as unknown as T
  if (node !== null && typeof node === 'object') {
    return Object.fromEntries(Object.entries(node as Record<string, unknown>).map(([k, v]) => [k, rewriteStrings(v, fn)])) as T
  }
  return node
}
