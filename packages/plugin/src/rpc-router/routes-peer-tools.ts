import { z } from 'zod'
import { PeerToolError } from '../peer-tools.js'
import { RpcError } from '../safe-error.js'
import { emptyParamsSchema, requireFeature, type NormalizedRpcRouterDeps, type RouteEntries } from './types.js'

/** Peer Tools: Client -> Host local execution and Host -> Client result callbacks. */
export function buildPeerToolRoutes(deps: NormalizedRpcRouterDeps): RouteEntries {
  const requirePeerTools = () => requireFeature(
    deps.peerTools,
    'Peer tools are unavailable on this Host.',
    'CAPABILITY_NOT_SUPPORTED',
  )
  return [
    ['peer.tools.hello', params => {
      emptyParamsSchema.parse(params)
      requirePeerTools().markReady()
      return { supported: true }
    }],
    ['peer.tools.result', params => requirePeerTools().acceptResult(params)],
    ['peer.tools.call', async params => {
      const channel = requirePeerTools()
      try {
        return await channel.callLocal(params)
      } catch (error) {
        if (error instanceof PeerToolError) throw new RpcError(error.code, error.message)
        if (error instanceof z.ZodError) throw new RpcError('INVALID_MESSAGE', 'The peer tool arguments are invalid.')
        throw new RpcError('PEER_TOOL_FAILED', 'The operation failed on the Host.')
      }
    }],
  ]
}
