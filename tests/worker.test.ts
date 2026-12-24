import { assert, mountWorker, test } from 'orca/testing'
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
