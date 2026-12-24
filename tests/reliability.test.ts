import { execFileSync } from 'node:child_process'
import { assert, test } from 'orca/testing'
import { reconcileDiscoveredHosts, type PersistedSshTarget } from '../src/host-discovery'
import type { FleetSnapshot, HostSnapshot } from '../src/protocol'
import {
  fitSnapshotWithinLimit,
  getSampleStaleMs,
  isSampleFresh,
  MAX_PANEL_POST_BYTES
} from '../src/snapshot-utils'
import { buildRemoteProbeScript } from '../src/ssh-probe'
import { buildStatusBarSummary } from '../src/status-bar'

test('keeps same-named Remote Server and SSH host distinct, and links via sshAccess.sshTargetId', () => {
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
    overrides: new Map(),
    sshAliases: new Set()
  })

  // Unlinked same-named `prod` hosts MUST stay 2 separate cards and never borrow each other's SSH target.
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
  assert.equal(sb.text, '1·1 —·—')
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

test('trims 80-host FleetSnapshot safely below Orca 256 KiB panels.post limit', () => {
  const now = Date.now()
  const hosts: HostSnapshot[] = []
  for (let i = 0; i < 80; i += 1) {
    hosts.push({
      id: `env:host-${i}`,
      name: `production-cluster-node-${i.toString().padStart(2, '0')}`,
      kind: 'remote-server',
      connectionState: 'connected',
      probeMode: 'ssh-stream',
      note: null,
      sampledAt: now,
      hasSshTarget: true,
      environmentId: `host-${i}`,
      metrics: {
        cpu: { percent: 25 + (i % 50), estimated: false, cores: 16, load1m: 1.2, load5m: 1.0, load15m: 0.9 },
        memory: { usedBytes: 16e9, totalBytes: 64e9, usedPercent: 25, swapUsedBytes: 0, swapTotalBytes: 4e9 },
        disk: {
          mount: '/',
          usedBytes: 200e9,
          totalBytes: 500e9,
          usedPercent: 40,
          mounts: Array.from({ length: 6 }, (_, m) => ({
            mount: m === 0 ? '/' : `/mnt/volume-${m}`,
            filesystem: `/dev/nvme0n${m + 1}p1`,
            usedBytes: 50e9,
            totalBytes: 200e9,
            usedPercent: 25
          }))
        },
        network: { rxBytesPerSec: 120_000, txBytesPerSec: 45_000, interfaceCount: 2 },
        uptimeSec: 86_400 * 10,
        osName: 'Linux'
      },
      history: Array.from({ length: 36 }, (_, k) => ({
        at: now - (36 - k) * 3000,
        cpu: 30.5,
        mem: 44.2,
        rx: 120_000,
        tx: 45_000
      }))
    })
  }

  const rawSnapshot: FleetSnapshot = {
    updatedAt: now,
    onlineCount: 80,
    totalCount: 80,
    hosts,
    settings: {
      pollIntervalSec: 3,
      showLocalMachine: false,
      probeDisconnectedSsh: false,
      sshHostOverrides: ''
    }
  }

  const rawBytes = Buffer.byteLength(JSON.stringify(rawSnapshot), 'utf8')
  assert.ok(rawBytes > MAX_PANEL_POST_BYTES)

  const fitted = fitSnapshotWithinLimit(rawSnapshot)
  const fittedBytes = Buffer.byteLength(JSON.stringify(fitted), 'utf8')
  assert.ok(fittedBytes <= MAX_PANEL_POST_BYTES)
  assert.equal(fitted.hosts.length, 80)
  assert.equal(fitted.hosts[79]?.metrics?.cpu?.percent, rawSnapshot.hosts[79]?.metrics?.cpu?.percent)
})
