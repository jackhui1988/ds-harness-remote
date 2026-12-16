/**
 * MergedHarnessTarget unit tests (fork slice S1).
 *
 * Covers the routing contract and the pure merge helpers with fake carriers —
 * no network, no gateway. Per repo test policy this is core routing state, so
 * it gets the test budget.
 */

import { describe, expect, it } from 'vitest'
import {
  mergeModelCatalogs,
  rewriteLocalRefs,
  rewriteStrings,
  MergedHarnessTarget,
  mergeBaseline,
  retagIncrement,
  rewriteIds,
  tagId,
  parseId,
  isTagged,
  tagRemoteValues,
  stripRemoteValues,
  MergedArrayState,
  REMOTE_TITLE_MARKER,
} from '../src/merged-harness.js'
import type { LocalTypertGateway, RemoteTypertGatewayTarget, TypertRpcResult } from '../src/typert-gateway-contract.js'

const DEV = 'device-abc'

interface Call { endpoint: string; payload: unknown }

function fakeLocal(log: Call[]): LocalTypertGateway {
  return {
    supportsCarrier: true,
    failure: (e: unknown) => ({ code: 'x', message: String(e), details: {} }),
    invoke: async () => { throw new Error('unused') },
    dispatch: async (endpoint: string, payload: unknown) => {
      log.push({ endpoint, payload })
      return { ok: true, value: { items: [{ id: 'local-item' }] } } as TypertRpcResult
    },
    open: async (endpoint: string, payload: unknown) => {
      log.push({ endpoint, payload })
      return (async function* () { /* empty */ })()
    },
  } as unknown as LocalTypertGateway
}

function fakeRemote(log: Call[], respond: (endpoint: string, payload: unknown) => TypertRpcResult): RemoteTypertGatewayTarget {
  return {
    invoke: async () => { throw new Error('unused') },
    dispatch: async (endpoint: string, payload: unknown) => {
      log.push({ endpoint, payload })
      return respond(endpoint, payload)
    },
    open: async () => { throw new Error('unused in these tests') },
  }
}

const args = (request: unknown) => ({ args: { request } })
const signal = new AbortController().signal

describe('id tagging', () => {
  it('round-trips tagged ids and leaves local ids alone', () => {
    const tagged = tagId(DEV, 'ws-1')
    expect(tagged).toBe(`remote:${DEV}:ws-1`)
    expect(parseId(DEV, tagged)).toEqual({ remote: true, raw: 'ws-1' })
    expect(parseId(DEV, 'ws-1')).toEqual({ remote: false, raw: 'ws-1' })
    expect(tagId(DEV, tagged)).toBe(tagged) // idempotent
    expect(isTagged(tagged)).toBe(true)
    expect(isTagged('ws-1')).toBe(false)
  })

  it('rewriteIds strips outbound and tags inbound, depth-safe, non-id strings untouched', () => {
    const payload = args({
      sessionId: tagId(DEV, 'session-9'),
      address: { sessionId: tagId(DEV, 'session-9'), cwd: '/data/x' },
      sessionIds: [tagId(DEV, 'a'), 'b'],
      prompt: { text: `mentions ${tagId(DEV, 'session-9')} inside prose` },
    })
    const stripped: any = rewriteIds(payload, (s) => (isTagged(s) ? parseId(DEV, s).raw : s))
    expect(stripped.args.request.sessionId).toBe('session-9')
    expect(stripped.args.request.address.sessionId).toBe('session-9')
    expect(stripped.args.request.sessionIds).toEqual(['a', 'b'])
    // prose under a non-id key is NEVER rewritten
    expect(stripped.args.request.prompt.text).toContain(`remote:${DEV}:session-9`)
  })
})

describe('routing', () => {
  it('tagged session/prompt goes remote with stripped id; untagged stays local', async () => {
    const lc: Call[] = []; const rc: Call[] = []
    const merged = new MergedHarnessTarget(fakeRemote(rc, () => ({ ok: true, value: {} })), fakeLocal(lc), DEV)
    await merged.dispatch('session/prompt', args({ sessionId: tagId(DEV, 'session-1'), prompt: 'hi' }), signal)
    expect(rc.length).toBe(1); expect(lc.length).toBe(0)
    expect((rc[0].payload as any).args.request.sessionId).toBe('session-1')

    await merged.dispatch('session/prompt', args({ sessionId: 'session-local', prompt: 'hi' }), signal)
    expect(lc.length).toBe(1)
    expect(lc[0].endpoint).toBe('session/prompt')
  })

  it('session/create routes by workspaceId and tags ids in the remote response', async () => {
    const lc: Call[] = []; const rc: Call[] = []
    const merged = new MergedHarnessTarget(
      fakeRemote(rc, () => ({ ok: true, value: { session: { sessionId: 'session-new', workspaceId: 'ws-r' } } })),
      fakeLocal(lc), DEV)
    const r = await merged.dispatch('session/create', args({ workspaceId: tagId(DEV, 'ws-r') }), signal)
    expect(rc.length).toBe(1)
    expect((r as any).value.session.sessionId).toBe(tagId(DEV, 'session-new'))
    expect((r as any).value.session.workspaceId).toBe(tagId(DEV, 'ws-r'))

    await merged.dispatch('session/create', args({ workspaceId: 'ws-local' }), signal)
    expect(lc.length).toBe(1)
  })

  it('workspace/create always goes local (the desktop picker is local)', async () => {
    const lc: Call[] = []; const rc: Call[] = []
    const merged = new MergedHarnessTarget(fakeRemote(rc, () => ({ ok: true, value: {} })), fakeLocal(lc), DEV)
    await merged.dispatch('workspace/create', args({ path: 'D:\\DS Remote' }), signal)
    expect(lc.length).toBe(1); expect(rc.length).toBe(0)
  })

  it('routes local shell panels and their management/config endpoints to local', async () => {
    for (const endpoint of [
      'pluginManager/listBundles', 'pluginManager/inspect', 'pluginManager/installBundle',
      'pluginInventory/list', 'pluginRegistryProbe/fastest', 'pluginMarket/search',
      'schedule/list', 'schedule/create', 'settings/describe', 'settings/mutate',
      'llm/listProviders', 'credentials/describe', 'models/initializeDefaultModel',
    ]) {
      const lc: Call[] = []; const rc: Call[] = []
      const merged = new MergedHarnessTarget(fakeRemote(rc, () => ({ ok: true, value: {} })), fakeLocal(lc), DEV)
      await merged.dispatch(endpoint, args({}), signal)
      expect(rc.length).toBe(0)
      expect(lc.map(call => call.endpoint)).toEqual([endpoint])
    }
  })

  it('unknown endpoints default to remote (preserves stock remote-mode behavior)', async () => {
    const lc: Call[] = []; const rc: Call[] = []
    const merged = new MergedHarnessTarget(fakeRemote(rc, () => ({ ok: true, value: {} })), fakeLocal(lc), DEV)
    await merged.dispatch('skills/list', args({}), signal)
    expect(rc.length).toBe(1); expect(lc.length).toBe(0)
  })

  it('workspace/list merges both sides, remote items tagged', async () => {
    const merged = new MergedHarnessTarget(
      fakeRemote([], () => ({ ok: true, value: { items: [{ workspaceId: 'ws-r', title: 'ecs' }] } })),
      fakeLocal([]), DEV)
    const r: any = await merged.dispatch('workspace/list', args({}), signal)
    expect(r.ok).toBe(true)
    expect(r.value.items).toEqual([
      { id: 'local-item' }, // local fake shape
      { workspaceId: tagId(DEV, 'ws-r'), title: 'ecs' },
    ])
  })
})

describe('object-key tagging (session/control projections maps)', () => {
  const uid = 'session-12345678-1234-1234-1234-123456789abc'

  it('tags map KEYS shaped like session ids and round-trips through strip', () => {
    const baseline = { type: 'baseline', value: { queues: {}, jobs: {}, projections: { [uid]: { title: 'x' } } } }
    const tagged: any = tagRemoteValues(baseline, DEV)
    const taggedKey = tagId(DEV, uid)
    expect(Object.keys(tagged.value.projections)).toEqual([taggedKey])
    expect(tagged.value.projections[taggedKey]).toEqual({ title: 'x' })
    const back: any = stripRemoteValues(tagged, DEV)
    expect(Object.keys(back.value.projections)).toEqual([uid])
  })

  it('session/control stream from remote is key-tagged end to end', async () => {
    const frames = [{ type: 'baseline', value: { queues: {}, jobs: {}, projections: { [uid]: { v: 1 } } } }]
    const remote: RemoteTypertGatewayTarget = {
      invoke: async () => { throw new Error('unused') },
      dispatch: async () => ({ ok: true }),
      open: async () => (async function* () { yield* frames })(),
    }
    const merged = new MergedHarnessTarget(remote, fakeLocal([]), DEV)
    const out: any[] = []
    for await (const f of await merged.open('session/control', {}, new AbortController().signal)) out.push(f)
    expect(Object.keys(out[0].value.projections)[0]).toBe(tagId(DEV, uid))
  })
})

describe('workspace/follow merge helpers', () => {
  it('baseline merges items and registry arrays, tagging + titling remote rows', () => {
    const lb = { items: [{ workspaceId: 'wl', title: 'local', sessionIds: ['sl'] }], archivedSessionIds: ['al'], pinnedSessionIds: ['pl'] }
    const rb = { items: [{ workspaceId: 'wr', title: 'remote-ws', sessionIds: ['sr'] }], archivedSessionIds: ['ar'], pinnedSessionIds: ['pr'] }
    const frame = mergeBaseline(DEV, lb, rb)
    expect(frame.type).toBe('baseline')
    // local rows are labelled [本地]; remote rows keep [远端] unless bound
    expect(frame.value.items[0]).toEqual({ ...lb.items[0], title: `[本地] ${lb.items[0].title}` })
    expect(frame.value.items[1].workspaceId).toBe(tagId(DEV, 'wr'))
    expect(frame.value.items[1].title).toBe(`${REMOTE_TITLE_MARKER}remote-ws`)
    expect(frame.value.items[1].sessionIds).toEqual([tagId(DEV, 'sr')])
    expect(frame.value.archivedSessionIds).toEqual(['al', tagId(DEV, 'ar')])
    expect(frame.value.pinnedSessionIds).toEqual(['pl', tagId(DEV, 'pr')])
  })

  it('retagIncrement tags upsert/remove and value-tags unknown frame types', () => {
    const up = retagIncrement(DEV, { type: 'upsert', workspace: { workspaceId: 'wr', title: 't', sessionIds: ['s'] } })
    expect(up.workspace.workspaceId).toBe(tagId(DEV, 'wr'))
    expect(up.workspace.title).toBe(`${REMOTE_TITLE_MARKER}t`)
    const rm = retagIncrement(DEV, { type: 'remove', workspaceId: 'wr' })
    expect(rm.workspaceId).toBe(tagId(DEV, 'wr'))
    const other = retagIncrement(DEV, { type: 'weird', x: 1 })
    expect(other).toEqual({ type: 'weird', x: 1 })
  })

  it('MergedArrayState keeps the union across full-replacement frames', () => {
    const st = new MergedArrayState(DEV)
    expect(st.setLocal(['a', 'b'])).toEqual(['a', 'b'])
    expect(st.setRemote(['r1'])).toEqual(['a', 'b', tagId(DEV, 'r1')])
    // full replacement on one side keeps the other side intact
    expect(st.setLocal(['c'])).toEqual(['c', tagId(DEV, 'r1')])
  })
})

describe('merged workspace/follow stream', () => {
  it('passes the caller payload to both sides and emits a merged baseline (regression: {} aborted the stream)', async () => {
    const seen: Array<{ side: string; payload: any }> = []
    const local: LocalTypertGateway = {
      supportsCarrier: true,
      failure: (e: unknown) => ({ code: 'x', message: String(e), details: {} }),
      invoke: async () => { throw new Error('unused') },
      dispatch: async () => ({ ok: true, value: {} }) as TypertRpcResult,
      open: async (_endpoint: string, payload: unknown) => {
        // The real gateway validates the payload shape and rejects it without `args`.
        if ((payload as any)?.args === undefined) throw new Error('gateway/arguments-invalid')
        seen.push({ side: 'local', payload })
        return (async function* () {
          yield { type: 'baseline', value: { items: [{ workspaceId: 'wl', title: 'local', sessionIds: ['sl'] }], archivedSessionIds: [], pinnedSessionIds: [] } }
        })()
      },
    } as unknown as LocalTypertGateway
    const remote: RemoteTypertGatewayTarget = {
      invoke: async () => { throw new Error('unused') },
      dispatch: async () => ({ ok: true }),
      open: async (_endpoint: string, payload: unknown) => {
        seen.push({ side: 'remote', payload })
        return (async function* () {
          yield { type: 'baseline', value: { items: [{ workspaceId: 'wr', title: 'remote', sessionIds: ['sr'] }], archivedSessionIds: [], pinnedSessionIds: [] } }
        })()
      },
    }
    const merged = new MergedHarnessTarget(remote, local, DEV)
    const payload = args({})
    const out: any[] = []
    for await (const f of await merged.open('workspace/follow', payload, signal)) out.push(f)

    expect(seen.map((s) => s.side).sort()).toEqual(['local', 'remote'])
    expect(seen.find((s) => s.side === 'local')!.payload).toEqual(payload) // unchanged, not {}
    expect(out[0].type).toBe('baseline')
    expect(out[0].value.items.map((v: any) => v.workspaceId)).toEqual(['wl', tagId(DEV, 'wr')])
    const snap: any = merged.debugSnapshot()
    expect(snap.follow.baselineLocal).toBe(1)
    expect(snap.follow.baselineRemote).toBe(1)
  })

  it('degrades to the surviving side when the local follow cannot open', async () => {
    const local = {
      ...fakeLocal([]),
      open: async () => { throw new Error('local gateway refused') },
    } as unknown as LocalTypertGateway
    const remote: RemoteTypertGatewayTarget = {
      invoke: async () => { throw new Error('unused') },
      dispatch: async () => ({ ok: true }),
      open: async () => (async function* () {
        yield { type: 'baseline', value: { items: [{ workspaceId: 'wr', title: 'remote', sessionIds: ['sr'] }], archivedSessionIds: [], pinnedSessionIds: [] } }
      })(),
    }
    const merged = new MergedHarnessTarget(remote, local, DEV)
    const out: any[] = []
    for await (const f of await merged.open('workspace/follow', args({}), signal)) out.push(f)
    expect(out[0].type).toBe('baseline')
    expect(out[0].value.items.map((v: any) => v.workspaceId)).toEqual([tagId(DEV, 'wr')])
    const snap: any = merged.debugSnapshot()
    expect(snap.follow.baselineRemote).toBe(1)
    expect(snap.follow.errors.some((e: any) => e.where === 'local-open')).toBe(true)
  })

  it('merges local shell events into $events while filtering other local events', async () => {
    const remoteFrames = [
      { type: 'ready', clientId: 'c1', host: { home: '/remote' } },
      { type: 'emit', event: { name: 'api-session/added', args: [{ id: 'session-12345678-1234-1234-1234-123456789abc' }] } },
    ]
    const localFrames = [
      { type: 'ready', clientId: 'c0', host: { home: '/local' } },
      { type: 'emit', event: { name: 'plugin-manager/changed', args: [{ reason: 'install' }] } },
      { type: 'emit', event: { name: 'settings/document-updated', args: ['plugins', 2] } },
      { type: 'emit', event: { name: 'schedule/changed', args: [] } },
      { type: 'emit', event: { name: 'api-session/added', args: [{ id: 'local-session' }] } },
    ]
    const local = {
      supportsCarrier: true,
      failure: (e: unknown) => ({ code: 'x', message: String(e), details: {} }),
      invoke: async () => { throw new Error('unused') },
      dispatch: async () => ({ ok: true }),
      open: async () => (async function* () { yield* localFrames })(),
    } as unknown as LocalTypertGateway
    const remote: RemoteTypertGatewayTarget = {
      invoke: async () => { throw new Error('unused') },
      dispatch: async () => ({ ok: true }),
      open: async () => (async function* () { yield* remoteFrames })(),
    }
    const merged = new MergedHarnessTarget(remote, local, DEV)
    const out: any[] = []
    for await (const frame of await merged.open('$events', {}, new AbortController().signal)) out.push(frame)
    const names = out.filter(frame => frame?.type === 'emit').map(frame => frame.event.name)
    expect(names).toContain('plugin-manager/changed')
    expect(names).toContain('settings/document-updated')
    expect(names).toContain('schedule/changed')
    const sessionEvents = out.filter(frame => frame?.type === 'emit' && frame.event.name === 'api-session/added')
    expect(sessionEvents).toHaveLength(1)
    expect(sessionEvents[0].event.args[0].id).toBe(tagId(DEV, 'session-12345678-1234-1234-1234-123456789abc'))
    expect(out.some(frame => frame?.type === 'ready' && frame.host?.home === '/remote')).toBe(true)
  })

  it('forwards local waterfall events and routes each $events/result to its originating host', async () => {
    const localFrames = [
      { type: 'ready', clientId: 'local-client', host: { home: '/local' } },
      { type: 'waterfall', event: 'approval/request', eventId: 'ev-local', agentId: 'local-agent', request: { toolName: 'bash' } },
      { type: 'emit', event: { name: 'settings/document-updated', args: ['plugins', 1] } },
      { type: 'emit', event: { name: 'api-session/added', args: [{ id: 'session-12345678-1234-1234-1234-123456789abc' }] } },
      { type: 'cancel', eventId: 'ev-local-cancel' },
    ]
    const remoteFrames = [
      { type: 'ready', clientId: 'remote-client', host: { home: '/remote' } },
      { type: 'waterfall', event: 'approval/request', eventId: 'ev-remote', agentId: 'remote-agent', request: { toolName: 'bash' } },
    ]
    const lc: Call[] = []
    const rc: Call[] = []
    const local = {
      supportsCarrier: true,
      failure: (e: unknown) => ({ code: 'x', message: String(e), details: {} }),
      invoke: async () => { throw new Error('unused') },
      dispatch: async (endpoint: string, payload: unknown) => {
        lc.push({ endpoint, payload })
        return { ok: true, value: {} }
      },
      open: async () => (async function* () { yield* localFrames })(),
    } as unknown as LocalTypertGateway
    const remote: RemoteTypertGatewayTarget = {
      invoke: async () => { throw new Error('unused') },
      dispatch: async (endpoint: string, payload: unknown) => {
        rc.push({ endpoint, payload })
        return { ok: true, value: {} }
      },
      open: async () => (async function* () { yield* remoteFrames })(),
    }
    const merged = new MergedHarnessTarget(remote, local, DEV)
    const out: any[] = []
    for await (const frame of await merged.open('$events', {}, new AbortController().signal)) out.push(frame)
    expect(out[0].type).toBe('ready')
    expect(out[0].clientId).toBe('remote-client')
    const waterfalls = out.filter(frame => frame?.type === 'waterfall')
    expect(waterfalls.map(frame => frame.eventId)).toEqual(['ev-local', 'ev-remote'])
    expect(out.some(frame => frame?.type === 'emit' && frame.event.name === 'settings/document-updated')).toBe(true)
    expect(out.some(frame => frame?.type === 'emit' && frame.event.name === 'api-session/added')).toBe(false)
    expect(out.some(frame => frame?.type === 'cancel' && frame.eventId === 'ev-local-cancel')).toBe(true)

    await merged.dispatch('$events/result', {
      args: { clientId: 'remote-client', eventId: 'ev-local', outcome: { kind: 'result', value: { decision: 'allow' } } },
    }, signal)
    expect(rc).toHaveLength(0)
    expect(lc).toHaveLength(1)
    expect(lc[0]!.endpoint).toBe('$events/result')
    expect((lc[0]!.payload as any).args).toMatchObject({
      clientId: 'local-client', eventId: 'ev-local', outcome: { kind: 'result', value: { decision: 'allow' } },
    })

    await merged.dispatch('$events/result', {
      args: { clientId: 'remote-client', eventId: 'ev-remote', outcome: { kind: 'result' } },
    }, signal)
    expect(rc).toHaveLength(1)
    expect((rc[0]!.payload as any).args.clientId).toBe('remote-client')
    expect(lc).toHaveLength(1)
  })

  it('$events frames get remote ids tagged so session rows match workspace rosters', async () => {
    const frames = [
      { type: 'ready', clientId: 'c1', host: { home: '/home/x' } },
      { type: 'emit', event: { name: 'api-session/added', sessionId: 'session-r1', workspaceId: 'ws-r' } },
      { type: 'emit', event: { name: 'api-session/status', sessionId: tagId(DEV, 'already-tagged') } },
      // 真实线格式：会话摘要用通用 `id` 键、事件参数是位置数组——必须按值打标
      { type: 'emit', event: { name: 'api-session/added', args: [{ id: 'session-12345678-1234-1234-1234-123456789abc', title: 'chat' }] } },
      { type: 'emit', event: { name: 'api-session/removed', args: ['session-12345678-1234-1234-1234-123456789abc'] } },
      // 非会话形状的字符串绝不能被误标
      { type: 'emit', event: { name: 'x', args: [{ cwd: '/data/projects/session-like', text: 'mentions session-12345678-1234-1234-1234-123456789abc in prose session-12345678-1234-1234-1234-123456789abc' }] } },
    ]
    const remote: RemoteTypertGatewayTarget = {
      invoke: async () => { throw new Error('unused') },
      dispatch: async () => ({ ok: true }),
      open: async () => (async function* () { yield* frames })(),
    }
    const merged = new MergedHarnessTarget(remote, fakeLocal([]), DEV)
    const out: any[] = []
    for await (const f of await merged.open('$events', {}, new AbortController().signal)) out.push(f)
    expect(out[0]).toEqual(frames[0]) // ready frame has no id keys: untouched
    expect(out[1].event.sessionId).toBe(tagId(DEV, 'session-r1'))
    expect(out[1].event.workspaceId).toBe(tagId(DEV, 'ws-r'))
    expect(out[2].event.sessionId).toBe(tagId(DEV, 'already-tagged')) // idempotent
    const uid = 'session-12345678-1234-1234-1234-123456789abc'
    expect(out[3].event.args[0].id).toBe(tagId(DEV, uid)) // generic `id` key, value-shaped
    expect(out[4].event.args[0]).toBe(tagId(DEV, uid))    // positional arg
    expect(out[5].event.args[0].cwd).toBe('/data/projects/session-like') // path untouched
    expect(out[5].event.args[0].text.startsWith('mentions')).toBe(true)  // prose string is not an exact id: untouched
  })

  it('emits one merged baseline then re-tagged remote increments', async () => {
    const localFrames = [
      { type: 'baseline', value: { items: [{ workspaceId: 'wl', title: 'L', sessionIds: [] }], archivedSessionIds: [], pinnedSessionIds: [] } },
      { type: 'upsert', workspace: { workspaceId: 'wl', title: 'L2', sessionIds: [] } },
    ]
    const remoteFrames = [
      { type: 'baseline', value: { items: [{ workspaceId: 'wr', title: 'R', sessionIds: ['sr'] }], archivedSessionIds: [], pinnedSessionIds: [] } },
      { type: 'upsert', workspace: { workspaceId: 'wr', title: 'R2', sessionIds: ['sr'] } },
      { type: 'order', workspaceIds: ['wr'] },
    ]
    const stream = (frames: unknown[]) => (async function* () { yield* frames })()
    const local = {
      dispatch: async () => ({ ok: true }), open: async () => stream(localFrames),
      invoke: async () => { throw new Error('unused') }, failure: () => ({ code: '', message: '', details: {} }), supportsCarrier: true,
    } as unknown as LocalTypertGateway
    const remote: RemoteTypertGatewayTarget = {
      invoke: async () => { throw new Error('unused') },
      dispatch: async () => ({ ok: true }),
      open: async () => stream(remoteFrames),
    }
    const merged = new MergedHarnessTarget(remote, local, DEV)
    const ac = new AbortController()
    const out: any[] = []
    for await (const frame of await merged.open('workspace/follow', {}, ac.signal)) {
      out.push(frame)
      if (out.length >= 5) ac.abort()
    }
    expect(out[0].type).toBe('baseline')
    expect(out[0].value.items.map((i: any) => i.workspaceId)).toEqual(['wl', tagId(DEV, 'wr')])
    const ups = out.filter((f) => f.type === 'upsert')
    expect(ups.some((f) => f.workspace.workspaceId === 'wl' && f.workspace.title === 'L2')).toBe(true)
    expect(ups.some((f) => f.workspace.workspaceId === tagId(DEV, 'wr') && f.workspace.title === `${REMOTE_TITLE_MARKER}R2`)).toBe(true)
    const order = out.find((f) => f.type === 'order')
    expect(order.workspaceIds).toEqual(['wl', tagId(DEV, 'wr')])
  })
})

describe('model catalog merge', () => {
  it('unions provider groups, dedupes models by id, keeps local default', () => {
    const local = { default: { provider: 'deepseek', model: 'd1' }, routableProviders: ['deepseek'], groups: [{ id: 'deepseek', name: 'DeepSeek', models: [{ id: 'd1', name: 'D1' }] }], failures: [] }
    const remote = { default: { provider: 'aliyun', model: 'a1' }, routableProviders: ['aliyun', 'deepseek'], groups: [{ id: 'deepseek', name: 'DeepSeek', models: [{ id: 'd1', name: 'D1' }, { id: 'd2', name: 'D2' }] }, { id: 'aliyun', name: 'Aliyun', models: [{ id: 'a1', name: 'A1' }] }], failures: [] }
    const merged: any = mergeModelCatalogs(local as any, remote as any)
    expect(merged.default).toEqual({ provider: 'deepseek', model: 'd1' })
    expect(merged.groups.map((g: any) => g.id)).toEqual(['deepseek', 'aliyun'])
    expect(merged.groups[0].models.map((m: any) => m.id)).toEqual(['d1', 'd2'])
    expect(merged.routableProviders).toEqual(['deepseek', 'aliyun'])
  })
})

describe('DSH 0.3 global model catalog', () => {
  it('merges models/catalog from both hosts and routes it as a global catalog read', async () => {
    const local: LocalTypertGateway = {
      supportsCarrier: true,
      failure: (e: unknown) => ({ code: 'x', message: String(e), details: {} }),
      invoke: async () => ({ ok: true, value: {} }),
      dispatch: async (endpoint: string) => endpoint === 'models/catalog'
        ? { ok: true, value: { default: { provider: 'local', model: 'l1' }, routableProviders: ['local'], groups: [{ id: 'local', name: 'Local', models: [{ id: 'l1', name: 'L1' }] }], failures: [] } } as TypertRpcResult
        : { ok: true, value: {} } as TypertRpcResult,
      open: async () => (async function* () { /* empty */ })(),
    } as unknown as LocalTypertGateway
    const remote = fakeRemote([], (endpoint) => endpoint === 'models/catalog'
      ? { ok: true, value: { default: { provider: 'remote', model: 'r1' }, routableProviders: ['remote'], groups: [{ id: 'remote', name: 'Remote', models: [{ id: 'r1', name: 'R1' }] }], failures: [] } }
      : { ok: true, value: {} })
    const merged = new MergedHarnessTarget(remote, local, DEV)
    const result: any = await merged.dispatch('models/catalog', args({}), signal)
    expect(result.ok).toBe(true)
    expect(result.value.default).toEqual({ provider: 'local', model: 'l1' })
    expect(result.value.groups.map((g: any) => g.id)).toEqual(['local', 'remote'])
    expect(result.value.routableProviders).toEqual(['local', 'remote'])
  })
})

describe('fork S11 auto-staging', () => {
  const rows = [
    { remotePath: '/data/projects/Adolescent Culture and Development/sync', localPath: 'D:\\Biola\\Courses\\TTPT 607\\dsh', title: 'adolescent' },
    { remotePath: '/data/projects/dsh/.dsh-dev/bible-tracker', localPath: 'D:\\dsh-sync\\bible-tracker', title: 'bible-tracker' },
  ]
  const probe = {
    isFile: (p: string) => p.toLowerCase().startsWith('d:'),
    size: () => 1024,
    stageCopy: (_src: string, name: string) => `staged-${name}`,
  }
  it('maps files inside the sync folder straight to mirrored remote paths', () => {
    const r = rewriteLocalRefs('请读 D:\\Biola\\Courses\\TTPT 607\\dsh\\wk6.pdf 并总结', rows, probe)
    expect(r.staged).toBe(1)
    expect(r.text).toContain('/data/projects/Adolescent Culture and Development/sync/wk6.pdf')
    expect(r.text).not.toContain('D:\\')
  })
  it('copies outside files into uploads/ of the non-bible binding', () => {
    const r = rewriteLocalRefs('附件 D:\\Downloads\\report.docx 看一下。', rows, probe)
    expect(r.text).toContain('/uploads/staged-report.docx')
    expect(r.text).not.toContain('bible')
  })
  it('leaves unknown and CJK-adjacent text untouched', () => {
    const r = rewriteLocalRefs('路径不存在 C:\\nope.txt 以及中文 D:\\a.txt后面有中文', rows, { ...probe, isFile: () => false })
    expect(r.staged).toBe(0)
    expect(r.text).toContain('C:\\nope.txt')
  })
  it('deep-rewrites strings inside nested payload', () => {
    const out = rewriteStrings({ args: { request: { parts: [{ type: 'text', text: 'x D:\\Biola\\Courses\\TTPT 607\\dsh\\a.md' }] } } }, (t) => rewriteLocalRefs(t, rows, probe).text) as { args: { request: { parts: { text: string }[] } } }
    expect(out.args.request.parts[0].text).toContain('/sync/a.md')
  })
})
