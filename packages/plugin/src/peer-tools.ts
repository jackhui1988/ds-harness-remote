import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { SafeCodedError } from './safe-error.js'
import type { LocalTypertGateway } from './typert-gateway-contract.js'

/**
 * Cross-machine peer tools: Host agents can execute commands / start sessions
 * on a connected Remote Client, and Client agents can do the same on the Host.
 *
 * Client -> Host uses the authenticated RPC channel (`peer.tools.call`).
 * Host -> Client uses a Host event request plus a Client RPC result callback,
 * because the business channel's request direction is Client -> Host.
 */
export const PEER_TOOL_CAPABILITY = 'remote.peer.tools.v1'
export const PEER_TOOL_REQUEST_EVENT = 'peer.tool.request'
export const PEER_TOOL_CANCEL_EVENT = 'peer.tool.cancel'

export const PEER_TOOL_REQUEST_TIMEOUT_MS = 660_000
const MAX_PENDING_REQUESTS = 32
const MAX_OUTPUT_CHARS = 64_000
const SAFE_CODE_RE = /^[A-Z][A-Z0-9_]{2,63}$/

export class PeerToolError extends SafeCodedError {
  constructor(code: string, message: string) {
    super(SAFE_CODE_RE.test(code) ? code : 'PEER_TOOL_FAILED', message)
  }
}

export const peerToolOperationSchema = z.enum(['run_command', 'spawn_subagent', 'list_workspaces'])
export type PeerToolOperation = z.infer<typeof peerToolOperationSchema>

const runCommandArgsSchema = z.object({
  command: z.string().min(1).max(16_384).refine(value => value.trim().length > 0),
  workdir: z.string().min(1).max(4096).optional(),
  timeoutMs: z.number().int().min(1_000).max(600_000).optional(),
}).strict()

const spawnSubagentArgsSchema = z.object({
  workspaceId: z.string().min(1).max(256),
  prompt: z.string().min(1).max(64 * 1024).refine(value => value.trim().length > 0),
}).strict()

const emptyArgsSchema = z.object({}).strict()

export const peerToolRequestSchema = z.object({
  requestId: z.string().min(1).max(128),
  operation: peerToolOperationSchema,
  args: z.unknown(),
}).strict()

export const peerToolCancelSchema = z.object({
  requestId: z.string().min(1).max(128),
}).strict()

export const peerToolCallParamsSchema = z.object({
  operation: peerToolOperationSchema,
  args: z.unknown(),
}).strict()

export const peerToolResultSchema = z.object({
  requestId: z.string().min(1).max(128),
  ok: z.boolean(),
  result: z.unknown().optional(),
  error: z.object({
    code: z.string().max(64).optional(),
    message: z.string().max(500).optional(),
  }).strict().optional(),
}).strict()

export interface ShellRunResultLike {
  exitCode: number | null
  signal: string | null
  timedOut: boolean
  aborted: boolean
  timeoutMs: number
  stdout?: { text?: string; truncated?: boolean }
  stderr?: { text?: string; truncated?: boolean }
}

export interface ShellExecutionLike {
  result(): Promise<ShellRunResultLike>
}

export interface ShellExecutorLike {
  resolve(request: Record<string, unknown>): unknown
  execute(spec: unknown): Promise<ShellExecutionLike>
}

export interface PeerToolExecutor {
  execute(operation: PeerToolOperation, args: unknown, signal: AbortSignal): Promise<unknown>
}

export interface PeerToolExecutorOptions {
  getShell: () => ShellExecutorLike | undefined
  getGateway: () => LocalTypertGateway | undefined
}

const record = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}

function boundedOutput(value: { text?: string; truncated?: boolean } | undefined): { text: string; truncated: boolean } {
  const text = typeof value?.text === 'string' ? value.text : ''
  if (text.length <= MAX_OUTPUT_CHARS) return { text, truncated: value?.truncated === true }
  return { text: text.slice(0, MAX_OUTPUT_CHARS), truncated: true }
}

/** Executes peer-tool operations on THIS machine (Host or Client runtime). */
export function createPeerToolExecutor(options: PeerToolExecutorOptions): PeerToolExecutor {
  const gateway = (): LocalTypertGateway => {
    const value = options.getGateway()
    if (value === undefined || value.supportsCarrier !== true) {
      throw new PeerToolError('PEER_GATEWAY_UNAVAILABLE', 'The local Harness session API is unavailable on this machine.')
    }
    return value
  }
  return {
    async execute(operation, args, signal) {
      signal.throwIfAborted()
      switch (operation) {
        case 'run_command': {
          const parsed = runCommandArgsSchema.parse(args)
          const shell = options.getShell()
          if (shell === undefined) {
            throw new PeerToolError('PEER_SHELL_UNAVAILABLE', 'No shell executor is available on this machine.')
          }
          const spec = shell.resolve({
            command: parsed.command,
            ...(parsed.workdir === undefined ? {} : { workdir: parsed.workdir }),
            ...(parsed.timeoutMs === undefined ? {} : { timeoutMs: parsed.timeoutMs }),
            signal,
            onExpiry: 'kill',
          })
          const execution = await shell.execute(spec)
          const result = await execution.result()
          const stdout = boundedOutput(result.stdout)
          const stderr = boundedOutput(result.stderr)
          return {
            exitCode: result.exitCode,
            signal: result.signal,
            timedOut: result.timedOut,
            aborted: result.aborted,
            timeoutMs: result.timeoutMs,
            stdout: stdout.text,
            stdoutTruncated: stdout.truncated,
            stderr: stderr.text,
            stderrTruncated: stderr.truncated,
          }
        }
        case 'spawn_subagent': {
          const parsed = spawnSubagentArgsSchema.parse(args)
          const local = gateway()
          const created = await local.dispatch('session/create', {
            args: { request: { workspaceId: parsed.workspaceId } },
          }, signal)
          if (!created.ok) {
            throw new PeerToolError('PEER_SESSION_CREATE_FAILED', 'This machine could not create a session in that workspace. Check the workspaceId with the workspace listing tool.')
          }
          const sessionId = record(created.value).sessionId
          if (typeof sessionId !== 'string' || sessionId.length === 0) {
            throw new PeerToolError('PEER_SESSION_CREATE_FAILED', 'This machine returned an invalid session identity.')
          }
          const requestId = randomUUID()
          const prompted = await local.dispatch('session/prompt', {
            args: { request: {
              sessionId,
              requestId,
              mode: 'queue',
              content: [{ type: 'text', text: parsed.prompt }],
            } },
          }, signal)
          if (!prompted.ok) {
            throw new PeerToolError('PEER_PROMPT_FAILED', `The session was created, but sending its task was rejected (sessionId=${sessionId}).`)
          }
          return { workspaceId: parsed.workspaceId, sessionId, requestId, accepted: true }
        }
        case 'list_workspaces': {
          emptyArgsSchema.parse(args)
          const local = gateway()
          const source = await local.open('workspace/follow', { args: {} }, signal)
          const iterator = source[Symbol.asyncIterator]()
          try {
            const first = await iterator.next()
            signal.throwIfAborted()
            if (first.done) throw new PeerToolError('PEER_WORKSPACE_LIST_FAILED', 'This machine closed the workspace listing before supplying a baseline.')
            const frame = record(first.value)
            if (frame.type !== 'baseline') {
              throw new PeerToolError('PEER_WORKSPACE_LIST_FAILED', 'This machine returned an invalid workspace listing.')
            }
            const items = record(frame.value).items
            if (!Array.isArray(items)) {
              throw new PeerToolError('PEER_WORKSPACE_LIST_FAILED', 'This machine returned an invalid workspace listing.')
            }
            const workspaces = items.slice(0, 512).flatMap(item => {
              const row = record(item)
              if (typeof row.workspaceId !== 'string' || typeof row.path !== 'string' || typeof row.title !== 'string') return []
              return [{ workspaceId: row.workspaceId, path: row.path, title: row.title }]
            })
            return { workspaces }
          } finally {
            try { await iterator.return?.() } catch { /* best-effort stream cleanup */ }
          }
        }
      }
    },
  }
}

interface PendingClientRequest {
  resolve(value: unknown): void
  reject(error: Error): void
  timer: ReturnType<typeof setTimeout>
  removeAbort?: () => void
}

export interface PeerToolChannelOptions {
  deviceId: string
  connectionId: string
  sendEvent(event: typeof PEER_TOOL_REQUEST_EVENT | typeof PEER_TOOL_CANCEL_EVENT, data: unknown): Promise<void>
  executeLocal?: PeerToolExecutor
  onClosed?: () => void
}

/**
 * Host-side, per authenticated peer connection. Handles Client -> Host local
 * execution and Host -> Client event requests with RPC result callbacks.
 */
export class PeerToolChannel {
  private readonly pending = new Map<string, PendingClientRequest>()
  private ready = false
  private closed = false

  constructor(private readonly options: PeerToolChannelOptions) {}

  get deviceId(): string { return this.options.deviceId }
  get connectionId(): string { return this.options.connectionId }
  get capable(): boolean { return !this.closed && this.ready }

  /** The Client announced that its build handles Host -> Client peer requests. */
  markReady(): void {
    if (!this.closed) this.ready = true
  }

  /** Client -> Host direct invocation (`peer.tools.call`). */
  async callLocal(params: unknown): Promise<unknown> {
    const parsed = peerToolCallParamsSchema.parse(params)
    if (this.closed) {
      throw new PeerToolError('PEER_TOOL_UNAVAILABLE', 'The peer connection is closed.')
    }
    if (this.options.executeLocal === undefined) {
      throw new PeerToolError('PEER_TOOLS_UNAVAILABLE', 'Peer tools are not available on this machine.')
    }
    try {
      return await this.options.executeLocal.execute(parsed.operation, parsed.args, AbortSignal.timeout(PEER_TOOL_REQUEST_TIMEOUT_MS))
    } catch (error) {
      if (error instanceof PeerToolError) throw error
      if (error instanceof z.ZodError) throw new PeerToolError('INVALID_MESSAGE', 'The peer tool arguments are invalid.')
      throw new PeerToolError('PEER_TOOL_FAILED', 'The operation failed on this machine.')
    }
  }

  /** Client result callback for a Host -> Client request (`peer.tools.result`). */
  acceptResult(params: unknown): { accepted: boolean } {
    const parsed = peerToolResultSchema.parse(params)
    const outstanding = this.pending.get(parsed.requestId)
    if (outstanding === undefined) return { accepted: false }
    this.pending.delete(parsed.requestId)
    clearTimeout(outstanding.timer)
    outstanding.removeAbort?.()
    if (parsed.ok) {
      outstanding.resolve(parsed.result)
    } else {
      const code = parsed.error?.code !== undefined && SAFE_CODE_RE.test(parsed.error.code)
        ? parsed.error.code
        : 'PEER_TOOL_FAILED'
      const message = parsed.error?.message !== undefined && parsed.error.message.length > 0
        ? parsed.error.message
        : 'The Client could not complete the operation.'
      outstanding.reject(new PeerToolError(code, message))
    }
    return { accepted: true }
  }

  /** Host -> Client request: send the event and wait for the Client's RPC result. */
  async requestClient(operation: PeerToolOperation, args: unknown, signal: AbortSignal): Promise<unknown> {
    if (this.closed) throw new PeerToolError('PEER_TOOL_UNAVAILABLE', 'The Client connection is closed.')
    if (!this.ready) {
      throw new PeerToolError('CLIENT_PEER_TOOLS_UNAVAILABLE', 'The connected Client does not support peer tools yet. Update and reconnect the Client plugin.')
    }
    if (this.pending.size >= MAX_PENDING_REQUESTS) {
      throw new PeerToolError('PEER_TOOL_BUSY', 'Too many Client operations are already pending.')
    }
    signal.throwIfAborted()
    const requestId = randomUUID()
    const promise = new Promise<unknown>((resolve, reject) => {
      const removeAbort = (): void => { signal.removeEventListener('abort', onAbort) }
      const onAbort = (): void => {
        if (this.pending.get(requestId) === entry) {
          this.pending.delete(requestId)
          clearTimeout(entry.timer)
          void this.options.sendEvent(PEER_TOOL_CANCEL_EVENT, { requestId }).catch(() => undefined)
          reject(new PeerToolError('PEER_TOOL_CANCELLED', 'The operation was cancelled before the Client returned a result.'))
        }
      }
      const entry: PendingClientRequest = {
        resolve,
        reject,
        timer: setTimeout(() => {
          if (this.pending.get(requestId) !== entry) return
          this.pending.delete(requestId)
          signal.removeEventListener('abort', onAbort)
          void this.options.sendEvent(PEER_TOOL_CANCEL_EVENT, { requestId }).catch(() => undefined)
          reject(new PeerToolError('PEER_TOOL_TIMEOUT', 'The Client did not finish the operation in time.'))
        }, PEER_TOOL_REQUEST_TIMEOUT_MS),
        removeAbort,
      }
      this.pending.set(requestId, entry)
      if (signal.aborted) onAbort()
      else signal.addEventListener('abort', onAbort, { once: true })
    })
    // The request may settle (timeout/abort) before sendEvent resolves; never
    // surface that as an unhandled rejection while the caller awaits the send.
    void promise.catch(() => undefined)
    try {
      await this.options.sendEvent(PEER_TOOL_REQUEST_EVENT, { requestId, operation, args })
    } catch {
      const outstanding = this.pending.get(requestId)
      if (outstanding !== undefined) {
        this.pending.delete(requestId)
        clearTimeout(outstanding.timer)
        outstanding.removeAbort?.()
        outstanding.reject(new PeerToolError('PEER_TOOL_UNAVAILABLE', 'The Client connection could not send the operation.'))
      }
    }
    return promise
  }

  /** Reject every in-flight Host -> Client request when the connection ends. */
  closeAll(): void {
    if (this.closed) return
    this.closed = true
    for (const [requestId, outstanding] of [...this.pending]) {
      this.pending.delete(requestId)
      clearTimeout(outstanding.timer)
      outstanding.removeAbort?.()
      outstanding.reject(new PeerToolError('PEER_TOOL_UNAVAILABLE', 'The Client connection closed before the operation finished.'))
    }
    this.options.onClosed?.()
  }
}
