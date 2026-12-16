import { describe, expect, it, vi } from 'vitest'
import { PluginUpdateChecker, isForkVersion } from '../src/update-check.js'

describe('plugin update check', () => {
  it('recognizes fork builds and does not query npm or publish an update notice for them', async () => {
    expect(isForkVersion('0.6.11-fork.6')).toBe(true)
    expect(isForkVersion('0.6.11')).toBe(false)
    const fetchImpl = vi.fn()
    const logger = { debug() {}, info() {}, warn() {}, error() {} }
    const checker = new PluginUpdateChecker(logger as never, fetchImpl as never)
    checker.start()
    await checker.check()
    expect(fetchImpl).not.toHaveBeenCalled()
    expect(checker.snapshot()).toBeUndefined()
    checker.stop()
  })
})
