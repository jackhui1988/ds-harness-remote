import { describe, expect, it, vi } from 'vitest'
import {
  PEER_TOOL_CANCEL_EVENT,
  PEER_TOOL_REQUEST_EVENT,
  PeerToolChannel,
  PeerToolError,
  createPeerToolExecutor,
  type PeerToolExecutor,
} from '../src/peer-tools.js'
import type { LocalTypertGateway } from '../src/typert-gateway-contract.js'
import { createRpcRequest } from '@ds-harness-remote/protocol'
import { RpcRouter } from '../src/rpc-router.js'

function channelWith(events: Array<{ event: string; data: unknown }>, executeLocal?: PeerToolExecutor) {
  const sendEvent = vi.fn(async (event: string, data: unknown) => {
    events.push({ event, data })
  })
  const onClosed = vi.fn()
  return {
    channel: new PeerToolChannel({
      deviceId: 'client-1', connectionId: 'connection-1',
      sendEvent: sendEvent as never,
      ...(executeLocal === undefined ? {} : { executeLocal }),
      onClosed,
    }),
    sendEvent,
    onClosed,
  }
}

describe('peer tool executor', () => {
  it('runs a shell command with bounded output on this machine', async () => {
    const resolve = vi.fn((request: Record<string, unknown>) => ({ ...request, resolved: true }))
    const execute = vi.fn(async () => ({
      result: async () => ({
        exitCode: 0, signal: null, timedOut: false, aborted: false, timeoutMs: 120_000,
        stdout: { text: 'hello\n', truncated: false },
        stderr: { text: '', truncated: false },
      }),
    }))
    const executor = createPeerToolExecutor({
      getShell: () => ({ resolve, execute } as never),
      getGateway: () => undefined,
    })
    const result = await executor.execute('run_command', { command: 'echo hello', workdir: '/work', timeoutMs: 5_000 }, new AbortController().signal)
    expect(resolve).toHaveBeenCalledWith(expect.objectContaining({
      command: 'echo hello', workdir: '/work', timeoutMs: 5_000, onExpiry: 'kill',
    }))
    expect(execute).toHaveBeenCalledWith(expect.objectContaining({ command: 'echo hello', resolved: true }))
    expect(result).toMatchObject({ exitCode: 0, stdout: 'hello\n', stderr: '', timedOut: false })
  })

  it('fails closed when the shell or gateway is unavailable', async () => {
    const missingShell = createPeerToolExecutor({ getShell: () => undefined, getGateway: () => undefined })
    await expect(missingShell.execute('run_command', { command: 'echo hi' }, new AbortController().signal))
      .rejects.toMatchObject({ code: 'PEER_SHELL_UNAVAILABLE' })
    const missingGateway = createPeerToolExecutor({ getShell: () => undefined, getGateway: () => undefined })
    await expect(missingGateway.execute('spawn_subagent', { workspaceId: 'ws', prompt: 'task' }, new AbortController().signal))
      .rejects.toMatchObject({ code: 'PEER_GATEWAY_UNAVAILABLE' })
    await expect(missingShell.execute('run_command', { command: '   ' }, new AbortController().signal)).rejects.toThrow()
  })

  it('creates a session and queues the task prompt through the local Harness API', async () => {
    const dispatch = vi.fn(async (endpoint: string, payload: unknown) => {
      if (endpoint === 'session/create') return { ok: true, value: { sessionId: 'session-1' } }
      if (endpoint === 'session/prompt') return { ok: true, value: { accepted: true } }
      throw new Error(`unexpected ${endpoint}`)
    })
    const gateway = { supportsCarrier: true, dispatch } as unknown as LocalTypertGateway
    const executor = createPeerToolExecutor({ getShell: () => undefined, getGateway: () => gateway })
    const result = await executor.execute('spawn_subagent', { workspaceId: 'ws-1', prompt: 'do it' }, new AbortController().signal)
    expect(dispatch).toHaveBeenNthCalledWith(1, 'session/create',
      { args: { request: { workspaceId: 'ws-1' } } }, expect.any(AbortSignal))
    const promptCall = dispatch.mock.calls[1]!
    expect(promptCall[0]).toBe('session/prompt')
    expect(promptCall[1]).toMatchObject({ args: { request: {
      sessionId: 'session-1', mode: 'queue', content: [{ type: 'text', text: 'do it' }],
    } } })
    expect(result).toMatchObject({ workspaceId: 'ws-1', sessionId: 'session-1', accepted: true })
  })

  it('surfaces a rejected task prompt only after reporting the created session', async () => {
    const gateway = {
      supportsCarrier: true,
      dispatch: vi.fn(async (endpoint: string) => endpoint === 'session/create'
        ? { ok: true, value: { sessionId: 'session-9' } }
        : { ok: false, error: { code: 'gateway/arguments-invalid', message: 'no' } }),
    } as unknown as LocalTypertGateway
    const executor = createPeerToolExecutor({ getShell: () => undefined, getGateway: () => gateway })
    await expect(executor.execute('spawn_subagent', { workspaceId: 'ws', prompt: 'task' }, new AbortController().signal))
      .rejects.toThrow(/session-9/)
  })

  it('lists local workspaces from the workspace baseline stream', async () => {
    const open = vi.fn(async () => (async function* () {
      yield {
        type: 'baseline',
        value: { items: [
          { workspaceId: 'ws-1', path: '/a', title: 'A' },
          { workspaceId: 2, path: '/bad' },
        ] },
      }
    })())
    const gateway = { supportsCarrier: true, open, dispatch: vi.fn() } as unknown as LocalTypertGateway
    const executor = createPeerToolExecutor({ getShell: () => undefined, getGateway: () => gateway })
    const result = await executor.execute('list_workspaces', {}, new AbortController().signal)
    expect(result).toEqual({ workspaces: [{ workspaceId: 'ws-1', path: '/a', title: 'A' }] })
    expect(open).toHaveBeenCalledWith('workspace/follow', { args: {} }, expect.any(AbortSignal))
  })
})

describe('peer tool channel', () => {
  it('rejects Host -> Client requests until the Client announces the capability', async () => {
    const { channel, sendEvent } = channelWith([])
    await expect(channel.requestClient('run_command', { command: 'echo hi' }, new AbortController().signal))
      .rejects.toMatchObject({ code: 'CLIENT_PEER_TOOLS_UNAVAILABLE' })
    expect(sendEvent).not.toHaveBeenCalled()
  })

  it('correlates a Host -> Client result callback and reports failures', async () => {
    const events: Array<{ event: string; data: unknown }> = []
    const { channel } = channelWith(events)
    channel.markReady()
    const pending = channel.requestClient('list_workspaces', {}, new AbortController().signal)
    expect(events[0]).toMatchObject({ event: PEER_TOOL_REQUEST_EVENT, data: { operation: 'list_workspaces', args: {} } })
    const requestId = (events[0]!.data as { requestId: string }).requestId
    expect(channel.acceptResult({ requestId, ok: true, result: { workspaces: [] } })).toEqual({ accepted: true })
    await expect(pending).resolves.toEqual({ workspaces: [] })

    const failed = channel.requestClient('run_command', { command: 'false' }, new AbortController().signal)
    const failedId = (events[1]!.data as { requestId: string }).requestId
    channel.acceptResult({ requestId: failedId, ok: false, error: { code: 'PEER_TOOL_FAILED', message: 'failed' } })
    await expect(failed).rejects.toMatchObject({ code: 'PEER_TOOL_FAILED', message: 'failed' })
    expect(channel.acceptResult({ requestId: failedId, ok: true, result: {} })).toEqual({ accepted: false })
  })

  it('cancels an in-flight request on abort and rejects all pending on connection close', async () => {
    const events: Array<{ event: string; data: unknown }> = []
    const { channel, onClosed } = channelWith(events)
    channel.markReady()
    const controller = new AbortController()
    const pending = channel.requestClient('run_command', { command: 'sleep 60' }, controller.signal)
    controller.abort()
    await expect(pending).rejects.toMatchObject({ code: 'PEER_TOOL_CANCELLED' })
    expect(events.some(item => item.event === PEER_TOOL_CANCEL_EVENT)).toBe(true)

    const other = channel.requestClient('run_command', { command: 'sleep 60' }, new AbortController().signal)
    channel.closeAll()
    await expect(other).rejects.toMatchObject({ code: 'PEER_TOOL_UNAVAILABLE' })
    expect(onClosed).toHaveBeenCalledOnce()
    await expect(channel.requestClient('run_command', { command: 'true' }, new AbortController().signal))
      .rejects.toMatchObject({ code: 'PEER_TOOL_UNAVAILABLE' })
  })

  it('executes Client -> Host calls locally and validates operation arguments', async () => {
    const execute = vi.fn(async () => ({ exitCode: 0 }))
    const { channel } = channelWith([], { execute })
    await expect(channel.callLocal({ operation: 'run_command', args: { command: 'echo hi' } }))
      .resolves.toEqual({ exitCode: 0 })
    expect(execute).toHaveBeenCalledWith('run_command', { command: 'echo hi' }, expect.any(AbortSignal))
    await expect(channel.callLocal({ operation: 'unknown', args: {} })).rejects.toThrow()
    await expect(channel.callLocal({ operation: 'run_command', args: {}, extra: true })).rejects.toThrow()
  })

  it('does not leak unexpected executor errors across the channel', async () => {
    const { channel } = channelWith([], {
      execute: async () => { throw new Error('secret path /home/user/.ssh') },
    })
    const error = await channel.callLocal({ operation: 'run_command', args: { command: 'cat' } }).then(
      () => undefined,
      (value: unknown) => value as PeerToolError,
    )
    expect(error).toBeInstanceOf(PeerToolError)
    expect(error?.code).toBe('PEER_TOOL_FAILED')
    expect(String(error?.message)).not.toContain('.ssh')
  })
})

describe('peer tool RPC routes', () => {
  it('announces capability, runs local calls, and delivers result callbacks over the Host router', async () => {
    const events: Array<{ event: string; data: unknown }> = []
    const execute = vi.fn(async () => ({ exitCode: 0 }))
    const { channel } = channelWith(events, { execute })
    const router = new RpcRouter({ peerTools: channel })
    expect(channel.capable).toBe(false)
    const hello = await router.handle(createRpcRequest('peer.tools.hello', {}))
    expect(hello.type).toBe('rpc.response')
    expect(channel.capable).toBe(true)

    const local = await router.handle(createRpcRequest('peer.tools.call', {
      operation: 'run_command', args: { command: 'echo hi' },
    }))
    expect(local.type).toBe('rpc.response')
    expect(execute).toHaveBeenCalledOnce()

    const pending = channel.requestClient('list_workspaces', {}, new AbortController().signal)
    const requestId = (events[0]!.data as { requestId: string }).requestId
    const callback = await router.handle(createRpcRequest('peer.tools.result', {
      requestId, ok: true, result: { workspaces: [] },
    }))
    expect(callback.type).toBe('rpc.response')
    await expect(pending).resolves.toEqual({ workspaces: [] })
  })

  it('fails closed without a peer tool channel', async () => {
    const router = new RpcRouter({})
    for (const method of ['peer.tools.hello', 'peer.tools.result', 'peer.tools.call'] as const) {
      const response = await router.handle(createRpcRequest(method, {}))
      expect(response.type).toBe('rpc.error')
      expect((response.payload as { code: string }).code).toBe('CAPABILITY_NOT_SUPPORTED')
    }
  })
})
