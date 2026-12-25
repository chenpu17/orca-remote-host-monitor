import { execFileSync } from 'node:child_process'
import { assert, test } from 'orca/testing'
import {
  applyTransientSshHostGuard,
  reconcileDiscoveredHosts,
  type OrcaHostListEntry,
  type PersistedSshTarget
} from '../src/host-discovery'
import type { FleetSnapshot, HostSnapshot } from '../src/protocol'
import {
  fitSnapshotWithinLimit,
  getSampleStaleMs,
  isSampleFresh,
  MAX_PANEL_POST_BYTES,
  MAX_PANEL_POST_OBJECTS,
  measureStructuredClonePayload,
  packSnapshotForPanel
} from '../src/snapshot-utils'
import { buildRemoteProbeScript } from '../src/ssh-probe'
import { buildStatusBarSummary } from '../src/status-bar'

test('keeps same-named Remote Server and SSH host distinct even when ~/.ssh/config defines the same alias', () => {
  const persisted = new Map<string, PersistedSshTarget>([
    ['ssh-prod-other', { id: 'ssh-prod-other', host: '192.0.2.20', port: 22, username: 'ops' }],
    ['ssh-linked', { id: 'ssh-linked', host: '192.0.2.30', port: 2222, username: 'deploy' }]
  ])

  const discovered = reconcileDiscoveredHosts({
    showLocalMachine: false,
    cliHosts: [
      { kind: 'environment', id: 'env-prod', name: 'prod' },
      { kind: 'ssh', id: 'ssh-prod-other', name: 'prod', connected: true },
      { kind: 'environment', id: 'env-linked', name: 'staging-app' },
      { kind: 'ssh', id: 'ssh-linked', name: 'staging-bastion-alias', connected: true }
    ],
    cliEnvs: [
      { id: 'env-prod', name: 'prod' },
      { id: 'env-linked', name: 'staging-app', sshAccess: { sshTargetId: 'ssh-linked' } }
    ],
    persistedSshTargets: persisted,
    overrides: new Map([
      // Ambiguous display-name override for colliding `prod` must NOT hijack unlinked env-prod.
      ['prod', { useConfigHostDirectly: false, host: '192.0.2.99', port: 22 }]
    ]),
    // Even when ~/.ssh/config has `Host prod`, unlinked paired Remote Server must stay diagnostics-only.
    sshAliases: new Set(['prod'])
  })

  // Unlinked same-named `prod` hosts MUST stay 2 separate cards and env-prod must NOT borrow alias `prod`.
  const prodEnv = discovered.find((h) => h.id === 'env:env-prod')
  const prodSsh = discovered.find((h) => h.id === 'ssh:ssh-prod-other')
  assert.ok(prodEnv && prodSsh)
  assert.equal(prodEnv.sshTargetId, null)
  assert.equal(prodEnv.sshSpec, null)
  // Missing connected/connectionStatus on environment without linked SSH => unknown (eligible for diagnostics).
  assert.equal(prodEnv.connectionState, 'unknown')
  assert.equal(prodSsh.sshSpec?.host, '192.0.2.20')

  // Explicitly linked via sshAccess.sshTargetId merges into ONE card even with different display names.
  const linkedEnv = discovered.find((h) => h.id === 'env:env-linked')
  const orphanLinkedSsh = discovered.find((h) => h.id === 'ssh:ssh-linked')
  assert.ok(linkedEnv)
  assert.equal(orphanLinkedSsh, undefined)
  assert.equal(linkedEnv.sshTargetId, 'ssh-linked')
  assert.equal(linkedEnv.sshSpec?.host, '192.0.2.30')
  assert.equal(linkedEnv.sshSpec?.port, 2222)
  assert.equal(linkedEnv.connectionState, 'connected')
})

test('preserves standalone SSH hosts and disconnected linked state when host list transiently omits SSH rows', () => {
  const persisted = new Map<string, PersistedSshTarget>([
    ['ssh-linked-off', { id: 'ssh-linked-off', host: '192.0.2.40', port: 22, username: 'ops' }],
    ['ssh-standalone', { id: 'ssh-standalone', host: '192.0.2.41', port: 22, username: 'ops' }]
  ])
  const envs = [
    { id: 'env-linked-off', name: 'linked-off', sshAccess: { sshTargetId: 'ssh-linked-off' } },
    { id: 'env-unlinked', name: 'unlinked-diag' }
  ]

  const initialHosts: OrcaHostListEntry[] = [
    { kind: 'environment', id: 'env-linked-off', name: 'linked-off' },
    { kind: 'environment', id: 'env-unlinked', name: 'unlinked-diag' },
    { kind: 'ssh', id: 'ssh-linked-off', name: 'linked-off', connected: false },
    { kind: 'ssh', id: 'ssh-standalone', name: 'standalone', connected: false }
  ]

  const step0 = applyTransientSshHostGuard(initialHosts, { lastSshHosts: [], consecutiveMissingSshLists: 0 })
  const d0 = reconcileDiscoveredHosts({
    showLocalMachine: false,
    cliHosts: step0.effectiveHosts,
    cliEnvs: envs,
    persistedSshTargets: persisted,
    overrides: new Map(),
    sshAliases: new Set()
  })
  assert.equal(d0.length, 3)
  assert.equal(d0.find((h) => h.id === 'env:env-linked-off')?.connectionState, 'disconnected')
  assert.equal(d0.find((h) => h.id === 'ssh:ssh-standalone')?.connectionState, 'disconnected')
  assert.equal(d0.find((h) => h.id === 'env:env-unlinked')?.connectionState, 'unknown')

  // 1st transient empty-SSH `host list` (Orca best-effort SSH enumeration failure returning ok:true):
  // MUST retain standalone SSH host AND keep linked-off as `disconnected` (never `unknown`).
  const emptySshHosts: OrcaHostListEntry[] = [
    { kind: 'environment', id: 'env-linked-off', name: 'linked-off' },
    { kind: 'environment', id: 'env-unlinked', name: 'unlinked-diag' }
  ]
  const step1 = applyTransientSshHostGuard(emptySshHosts, step0.cache)
  const d1 = reconcileDiscoveredHosts({
    showLocalMachine: false,
    cliHosts: step1.effectiveHosts,
    cliEnvs: envs,
    persistedSshTargets: persisted,
    overrides: new Map(),
    sshAliases: new Set()
  })
  assert.equal(d1.length, 3)
  assert.ok(d1.find((h) => h.id === 'ssh:ssh-standalone'))
  assert.equal(d1.find((h) => h.id === 'env:env-linked-off')?.connectionState, 'disconnected')

  // 2nd consecutive empty-SSH `host list`: confirms standalone removal, while linked-off STILL stays `disconnected`
  // (never flips to `unknown` to launch unsolicited SSH) and unlinked-diag remains `unknown` for diagnostics.
  const step2 = applyTransientSshHostGuard(emptySshHosts, step1.cache)
  const d2 = reconcileDiscoveredHosts({
    showLocalMachine: false,
    cliHosts: step2.effectiveHosts,
    cliEnvs: envs,
    persistedSshTargets: persisted,
    overrides: new Map(),
    sshAliases: new Set()
  })
  assert.equal(d2.length, 2)
  assert.equal(d2.find((h) => h.id === 'ssh:ssh-standalone'), undefined)
  assert.equal(d2.find((h) => h.id === 'env:env-linked-off')?.connectionState, 'disconnected')
  assert.equal(d2.find((h) => h.id === 'env:env-unlinked')?.connectionState, 'unknown')
})

test('scales freshness threshold with pollIntervalSec and flags stale/errored hosts in status bar', () => {
  const now = 1_800_000_000_000
  // At 60s poll interval, a 24s-old sample is still fresh (no 20s flapping).
  assert.equal(isSampleFresh(now - 24_000, 60, now), true)
  assert.equal(isSampleFresh(now - getSampleStaleMs(60) - 1, 60, now), false)

  // At 3s poll interval, a 5-minute-old sample is stale.
  assert.equal(isSampleFresh(now - 5 * 60_000, 3, now), false)

  const staleSnapshot: FleetSnapshot = {
    updatedAt: now,
    onlineCount: 1,
    totalCount: 1,
    settings: {
      pollIntervalSec: 3,
      showLocalMachine: false,
      probeDisconnectedSsh: false,
      sshHostOverrides: ''
    },
    hosts: [
      {
        id: 'env:1',
        name: 'prod-web-1',
        kind: 'remote-server',
        connectionState: 'connected',
        probeMode: 'error',
        note: 'Metrics stale — awaiting fresh sample',
        sampledAt: now - 300_000,
        metrics: null,
        history: [],
        hasSshTarget: true,
        environmentId: '1'
      }
    ]
  }
  const sb = buildStatusBarSummary(staleSnapshot, 0)
  assert.deepEqual(sb.text.match(/\d+/g), ['1', '1'])
  assert.equal(sb.tone, 'warning')
})

test('Darwin boottime parser extracts sec rather than usec', () => {
  if (process.platform === 'win32') return
  const script = buildRemoteProbeScript(3)
  assert.ok(script.includes('{ *sec = \\([0-9]*\\)'))

  const out = execFileSync(
    '/bin/sh',
    [
      '-c',
      'printf "{ sec = 1794874623, usec = 987654 } Thu Nov 19 00:00:00 2026\\n" | sed -n "s/.*{ *sec = \\([0-9]*\\).*/\\1/p"'
    ],
    { encoding: 'utf8' }
  ).trim()
  assert.equal(out, '1794874623')
})

test('trims low-value 80-host FleetSnapshot using Orca structured-clone accounting and chunks extreme fleets', () => {
  const now = Date.now()
  const makeHost = (i: number, historyLen: number): HostSnapshot => ({
    id: `ssh:host-${i}`,
    name: `node-${i.toString().padStart(2, '0')}`,
    kind: 'ssh',
    connectionState: 'connected',
    probeMode: 'ssh-stream',
    note: null,
    sampledAt: now,
    hasSshTarget: true,
    environmentId: null,
    metrics: {
      cpu: { percent: 1, estimated: false, cores: 4, load1m: 0.1, load5m: 0.1, load15m: 0.1 },
      memory: { usedBytes: 1e9, totalBytes: 10e9, usedPercent: 10, swapUsedBytes: 0, swapTotalBytes: 0 },
      disk: {
        mount: '/',
        usedBytes: 10e9,
        totalBytes: 100e9,
        usedPercent: 10,
        mounts: [
          {
            mount: '/',
            filesystem: '/dev/sda1',
            usedBytes: 10e9,
            totalBytes: 100e9,
            usedPercent: 10
          }
        ]
      },
      network: { rxBytesPerSec: 0, txBytesPerSec: 0, interfaceCount: 1 },
      uptimeSec: 3600,
      osName: 'Linux'
    },
    history: Array.from({ length: historyLen }, (_, k) => ({
      at: now - (historyLen - k) * 3000,
      cpu: 1,
      mem: 10,
      rx: 0,
      tx: 0
    }))
  })

  const rawSnapshot: FleetSnapshot = {
    updatedAt: now,
    onlineCount: 80,
    totalCount: 80,
    hosts: Array.from({ length: 80 }, (_, i) => makeHost(i, 36)),
    settings: {
      pollIntervalSec: 3,
      showLocalMachine: false,
      probeDisconnectedSsh: false,
      sshHostOverrides: ''
    }
  }

  // Low-digit numbers serialize smaller in JSON (~200 KiB) than Orca's structured-clone budget (>256 KiB).
  const jsonBytes = Buffer.byteLength(JSON.stringify(rawSnapshot), 'utf8')
  const rawMeasure = measureStructuredClonePayload(rawSnapshot, 262_144, 10_000)
  assert.ok(jsonBytes < 262_144)
  assert.equal(rawMeasure.fits, false)

  const fitted = fitSnapshotWithinLimit(rawSnapshot)
  const fittedMeasure = measureStructuredClonePayload(fitted, MAX_PANEL_POST_BYTES, MAX_PANEL_POST_OBJECTS)
  assert.equal(fittedMeasure.fits, true)
  assert.equal(fitted.hosts[0]?.history.length, 24)
  assert.ok(fittedMeasure.bytes <= MAX_PANEL_POST_BYTES)
  assert.ok(fittedMeasure.objects <= MAX_PANEL_POST_OBJECTS)
  assert.equal(fitted.hosts.length, 80)
  assert.equal(fitted.hosts[79]?.metrics?.cpu?.percent, 1)

  const overridesOnly = fitSnapshotWithinLimit({
    ...rawSnapshot,
    totalCount: 1,
    onlineCount: 1,
    settings: { ...rawSnapshot.settings, sshHostOverrides: 'x'.repeat(MAX_PANEL_POST_BYTES) },
    hosts: [makeHost(0, 0)]
  })
  assert.equal(overridesOnly.settings.sshHostOverrides, '')
  assert.equal(overridesOnly.hosts[0]?.metrics?.disk?.mounts[0]?.filesystem, '/dev/sda1')

  // Extreme fleet size (450 hosts): exceeds single message even at 0 history, so packSnapshotForPanel splits cleanly.
  const hugeSnapshot: FleetSnapshot = {
    ...rawSnapshot,
    onlineCount: 450,
    totalCount: 450,
    hosts: Array.from({ length: 450 }, (_, i) => makeHost(i, 0))
  }
  const packed = packSnapshotForPanel(hugeSnapshot)
  assert.ok(packed.kind === 'chunks')
  assert.ok(packed.chunks.length >= 2)
  const hostIds: string[] = []
  for (const chunk of packed.chunks) {
    const m = measureStructuredClonePayload(chunk, MAX_PANEL_POST_BYTES, MAX_PANEL_POST_OBJECTS)
    assert.equal(m.fits, true)
    hostIds.push(...chunk.hosts.map((host) => host.id))
  }
  assert.deepEqual(hostIds, hugeSnapshot.hosts.map((host) => host.id))
})
