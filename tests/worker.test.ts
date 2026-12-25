import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, before } from 'node:test'
import { assert, mockHost, mountWorker, test, type TestWorker } from 'orca/testing'
import * as main from '../src/worker'

const dir = mkdtempSync(path.join(os.tmpdir(), 'rhm-test-'))
const original = {
  PATH: process.env.PATH,
  ORCA_CLI_COMMAND: process.env.ORCA_CLI_COMMAND,
  ORCA_USER_DATA_PATH: process.env.ORCA_USER_DATA_PATH
}

function setHosts(states: Record<string, boolean>): void {
  const hosts = Object.entries(states).map(([id, connected]) => ({ kind: 'ssh', id, connected }))
  writeFileSync(path.join(dir, 'host.json'), JSON.stringify({ ok: true, result: { hosts } }))
}

// The worker caches the CLI path across activations.
before(() => {
  const windows = process.platform === 'win32'
  const cli = path.join(dir, windows ? 'orca.cmd' : 'orca')
  const script = windows
    ? '@type "%ORCA_USER_DATA_PATH%\\%1.json"\r\n'
    : '#!/bin/sh\ncat "$ORCA_USER_DATA_PATH/$1.json"\n'
  writeFileSync(cli, script, { mode: 0o700 })
  writeFileSync(path.join(dir, 'environment.json'), '{"ok":true,"result":{"environments":[]}}')
  setHosts({})
  process.env.ORCA_CLI_COMMAND = cli
  process.env.ORCA_USER_DATA_PATH = dir
  if (windows) return
  process.env.PATH = dir + path.delimiter + original.PATH
  writeFileSync(path.join(dir, 'ssh'), `#!/bin/sh
case "$*" in
  *192.0.2.10*) cpu=82 ;;
  *192.0.2.20*) cpu=5 ;;
  *192.0.2.40*) echo 'Connection timed out' >&2; exit 255 ;;
  *192.0.2.99*)
    if [ ! -f "$ORCA_USER_DATA_PATH/ready" ]; then
      touch "$ORCA_USER_DATA_PATH/ready"
      echo 'Permission denied (publickey).' >&2
      exit 255
    fi
    cpu=33 ;;
  *) exit 1 ;;
esac
echo "---RHM_SAMPLE_START---
OS=Linux
CPU_PCT=$cpu
---RHM_SAMPLE_END---"
exec sleep 30
`, { mode: 0o700 })
})

after(() => {
  for (const [key, value] of Object.entries(original)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  rmSync(dir, { recursive: true, force: true })
})

async function waitForMode(worker: TestWorker, id: string, mode: 'ssh-stream' | 'error') {
  const deadline = Date.now() + 5000
  while (Date.now() < deadline) {
    const snapshot = await worker.request('monitor.getSnapshot', {})
    const match = snapshot?.hosts.find((h) => h.id === id && h.probeMode === mode)
    if (match) return match
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  throw new Error(`Missing ${mode} for ${id}`)
}

test('worker activates and deactivates cleanly without host refusals', async () => {
  const worker = await mountWorker(main)
  try {
    const snap = await worker.request('monitor.getSnapshot', {})
    assert.ok(snap && Array.isArray(snap.hosts))
    assert.equal(snap.onlineCount, 1)
    assert.equal(snap.totalCount, 1)
  } finally {
    await worker.deactivate()
  }
  assert.deepEqual(worker.refusals, [])
})

test('open-monitor toggles the right sidebar closed when the panel responds to ping', async () => {
  const host = mockHost({ results: { 'commands.run': { ran: true } } })
  const worker = await mountWorker(main, { host })
  try {
    await worker.request('monitor.getSnapshot', {})
    const toggle = worker.command('open-monitor')
    const ping = worker.posts.find((post) => post.event === 'monitor.ping')
    const nonce = (ping?.payload as { nonce?: string } | undefined)?.nonce
    assert.ok(nonce)
    await worker.request('monitor.pong', { nonce })
    await toggle
    assert.deepEqual(host.callsOf('commands.run'), [{ action: 'sidebar.right.toggle' }])
    assert.deepEqual(worker.refusals, [])
  } finally {
    await worker.deactivate()
  }
})

test('disconnect clears an online stream error but rediscovery keeps an offline probe failure', async () => {
  if (process.platform === 'win32') return
  setHosts({ a: true })
  const settings = { showLocalMachine: false, sshHostOverrides: 'a=192.0.2.40' }
  const host = mockHost({ results: { 'settings.get': () => ({ settings }) } })
  const worker = await mountWorker(main, { host })
  try {
    const online = await waitForMode(worker, 'ssh:a', 'error')
    assert.equal(online.connectionState, 'connected')
    assert.equal(online.note, 'Connection timed out')
    setHosts({ a: false })
    const offline = await worker.request('monitor.refreshNow', {})
    assert.equal(offline?.hosts[0]?.connectionState, 'disconnected')
    assert.equal(offline?.hosts[0]?.probeMode, 'idle')
    assert.equal(offline?.hosts[0]?.note, null)

    await worker.request('monitor.probeHost', { hostId: 'ssh:a' })
    await waitForMode(worker, 'ssh:a', 'error')
    const refreshed = await worker.request('monitor.refreshNow', {})
    assert.equal(refreshed?.hosts[0]?.probeMode, 'error')
    assert.equal(refreshed?.hosts[0]?.note, 'Connection timed out')
    assert.deepEqual(worker.refusals, [])
  } finally {
    await worker.deactivate()
  }
})

test('disabling offline probing stops a live stream even when discovery and refresh fail', async () => {
  if (process.platform === 'win32') return
  setHosts({ a: false })
  const settings = { showLocalMachine: false, probeDisconnectedSsh: true, sshHostOverrides: 'a=192.0.2.10' }
  const host = mockHost({ results: { 'settings.get': () => ({ settings }) } })
  const worker = await mountWorker(main, { host })
  try {
    await waitForMode(worker, 'ssh:a', 'ssh-stream')
    writeFileSync(path.join(dir, 'host.json'), '{"ok":false,"error":"offline"}')
    settings.probeDisconnectedSsh = false
    const snap = await worker.request('monitor.refreshNow', {})
    assert.equal(snap?.discoveryDegraded, true)
    assert.equal(snap?.hosts[0]?.connectionState, 'disconnected')
    assert.equal(snap?.hosts[0]?.metrics, null)
    assert.deepEqual(worker.refusals, [])
  } finally {
    await worker.deactivate()
    setHosts({})
  }
})

test('retargeting a host clears its history and a failed manual probe can be retried', async () => {
  if (process.platform === 'win32') return
  setHosts({ a: true, b: false })
  const settings = {
    showLocalMachine: false,
    sshHostOverrides: 'a=192.0.2.10\nb=192.0.2.99'
  }
  const host = mockHost({ results: { 'settings.get': () => ({ settings }) } })
  const worker = await mountWorker(main, { host })
  try {
    const first = await waitForMode(worker, 'ssh:a', 'ssh-stream')
    assert.equal(first.metrics?.cpu?.percent, 82)
    settings.sshHostOverrides = 'a=192.0.2.20\nb=192.0.2.99'
    await worker.request('monitor.refreshNow', {})
    const second = await waitForMode(worker, 'ssh:a', 'ssh-stream')
    assert.deepEqual(second.history.map((point) => point.cpu), [5])

    await worker.request('monitor.probeHost', { hostId: 'ssh:b' })
    const failure = await waitForMode(worker, 'ssh:b', 'error')
    assert.equal(failure.connectionState, 'disconnected')
    assert.ok(failure.note?.includes('Permission denied'))
    await worker.request('monitor.probeHost', { hostId: 'ssh:b' })
    const recovered = await waitForMode(worker, 'ssh:b', 'ssh-stream')
    assert.equal(recovered.metrics?.cpu?.percent, 33)
    assert.equal(recovered.note, null)
    assert.deepEqual(worker.refusals, [])
  } finally {
    await worker.deactivate()
  }
})
