import { assert, mockHost, mountWorker, test } from 'orca/testing'
import * as main from '../src/worker'

test('worker activates, registers commands/handlers, and deactivates cleanly without host refusals', async () => {
  const worker = await mountWorker(main)
  try {
    const snap = await worker.request('monitor.getSnapshot', {})
    assert.ok(snap && typeof snap === 'object')
    assert.ok(Array.isArray(snap.hosts))
    assert.equal(typeof snap.onlineCount, 'number')
    assert.equal(typeof snap.totalCount, 'number')
    assert.deepEqual(worker.refusals, [])
  } finally {
    await worker.deactivate()
  }
})

test('open-monitor toggles right sidebar closed when panel responds to ping', async () => {
  const host = mockHost({
    results: {
      'commands.run': { ran: true }
    }
  })
  const worker = await mountWorker(main, { host })
  try {
    await worker.request('monitor.getSnapshot', {})
    const beforePings = worker.posts.filter((p) => p.event === 'monitor.ping').length

    const togglePromise = worker.command('open-monitor')

    // Wait briefly for worker to post monitor.ping, then respond with monitor.pong.
    let pingNonce: string | null = null
    for (let i = 0; i < 20; i += 1) {
      const pings = worker.posts.filter((p) => p.event === 'monitor.ping')
      if (pings.length > beforePings) {
        const payload = pings[pings.length - 1]?.payload as { nonce?: string } | undefined
        if (payload?.nonce) {
          pingNonce = payload.nonce
          break
        }
      }
      await new Promise((r) => setTimeout(r, 5))
    }

    assert.ok(pingNonce, 'expected worker to emit monitor.ping before toggling')
    await worker.request('monitor.pong', { nonce: pingNonce })
    await togglePromise

    const cmdCalls = host.callsOf('commands.run')
    assert.equal(cmdCalls.length, 1)
    assert.deepEqual(cmdCalls[0], { action: 'sidebar.right.toggle' })
    assert.deepEqual(worker.refusals, [])
  } finally {
    await worker.deactivate()
  }
})
