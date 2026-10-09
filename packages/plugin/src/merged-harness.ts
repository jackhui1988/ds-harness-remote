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
 *   - `$events` forwards REMOTE only, so live sidebar activity for LOCAL
 *     sessions does not update until reload. Chat itself uses session/follow,
 *     which is prefix-routed and fully works for both sides.
 *   - Legacy apiProxy transport is not merged (remoteGateway/Typert only).
 */

import { readFileSync, writeFileSync } from 'node:fs'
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
  }
  private lastDebugWrite = 0
  /** Remote workspace paths with a local folder designated (from dsh-sync bindings). */
  private boundPaths = new Set<string>()
  /** Display class per workspace id: 0 = bound remote, 1 = local, 2 = pure remote. */
  private readonly classOf = new Map<string, number>()
  /** Fork S8: this machine's own merged-view order. Overrides never forward. */
  private overrideOrder: string[] | undefined
  private readonly liveQueues = new Set<{ push: (frame: unknown) => void }>()
  private lastSeenOrder: readonly string[] = []
  private readonly lastSeenIds = new Set<string>()

  constructor(
    private readonly remote: RemoteTypertGatewayTarget,
    private readonly local: LocalTypertGateway,
    readonly deviceId: string,
    private readonly debugPath?: string,
    /** Resolves the remote workspace paths that currently have a local folder bound. */
    private readonly boundPathsProvider?: () => Promise<readonly string[]>,
    /** Fork S8: per-machine display order file (this machine's own row order). */
    private readonly orderPath?: string,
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

  private saveOrder(): void {
    if (this.orderPath === undefined || this.overrideOrder === undefined) return
    try { writeFileSync(this.orderPath, JSON.stringify(this.overrideOrder)) } catch { /* best effort */ }
  }

  /** Live rows currently in the merged view, in last-seen order (class-sorted when no override). */
  private trackIds(ids: readonly string[]): void {
    this.lastSeenOrder = ids
    for (const id of ids) this.lastSeenIds.add(id)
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
    const owner = this.route(endpoint, payload)
    if (owner === 'both') return this.dispatchMergedList(endpoint, payload, signal)
    if (endpoint === 'workspace/insertBefore') {
      return { ok: true, value: this.applyOrderMove(requestArg(payload)) }
    }
    if (endpoint === 'session/modelCatalog' && owner === 'local') {
      // No session tagged: this is the composer's picker. Show BOTH hosts'
      // models (remote ones are valid for sessions created in tagged workspaces;
      // local ones stay default). A tagged call still routes to its own host.
      return this.dispatchMergedCatalog(payload, signal)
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
    const owner = this.route(endpoint, { args: request.args })
    if (owner === 'local') return this.local.invoke(request)
    const stripped = { ...request, args: this.stripPayload(request.args) as Readonly<Record<string, unknown>> }
    return this.tagPayload(await this.remote.invoke(stripped))
  }


  /** Local catalog + remote catalog, merged by provider group with model dedup. */
  private async dispatchMergedCatalog(payload: unknown, signal: AbortSignal): Promise<TypertRpcResult> {
    const [l, r] = await Promise.allSettled([
      this.local.dispatch('session/modelCatalog', payload, signal),
      this.remote.dispatch('session/modelCatalog', this.stripPayload(payload), signal),
    ])
    const lv = l.status === 'fulfilled' && l.value.ok ? (l.value as { value?: CatalogShape }).value : undefined
    const rv = r.status === 'fulfilled' && r.value.ok ? (r.value as { value?: CatalogShape }).value : undefined
    if (lv === undefined && rv === undefined) return { ok: false, error: this.local.failure(new Error('model catalog unavailable on either host')) }
    if (rv === undefined) return { ok: true, value: lv }
    if (lv === undefined) return { ok: true, value: this.tagPayload(rv) }
    return { ok: true, value: mergeModelCatalogs(lv, this.tagPayload(rv) as CatalogShape) }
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
      const paths = await this.boundPathsProvider().catch(() => [])
      this.boundPaths = new Set(paths)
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

    queue.push(mergeBaseline(this.deviceId, lb?.value, rb?.value, this.boundPaths))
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
