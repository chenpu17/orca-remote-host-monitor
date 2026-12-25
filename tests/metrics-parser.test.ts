import { execFileSync } from 'node:child_process'
import { assert, test } from 'orca/testing'
import {
  computeMetricsFromSamples,
  parseDfOutput,
  parseOrcaDiagnosticsMemory,
  parseProcMeminfo,
  parseProcNetDev,
  parseProcStatCpu,
  parseRawProbeBlock,
  parseWindowsNetstat
} from '../src/metrics-parser'
import { parseSshOverrides, reconcileDiscoveredHosts } from '../src/host-discovery'
import { buildRemoteProbeScript, buildSshArgs } from '../src/ssh-probe'
import { buildStatusBarSummary } from '../src/status-bar'
import type { FleetSnapshot } from '../src/protocol'

test('computes real CPU % and network B/s from two Linux probe blocks with monotonic TS', () => {
  const sample1 = `
OS=Linux
TS=86400.50
CORES=8
CPU=cpu  1000 0 200 8800 0 0 0 0 0 0
LOAD=1.20 0.85 0.60 2/312 1234
UPTIME=86400.50 600000.00
MEM_START
MemTotal:       24222105 kB
MemFree:         4000000 kB
MemAvailable:   12111052 kB
SwapTotal:       4194304 kB
SwapFree:        3145728 kB
MEM_END
DISK_START
Filesystem     1024-blocks      Used Available Capacity Mounted on
tmpfs              2422212      2100   2420112       1% /run
/dev/vda1        104857600  57671680  47185920      55% /
/dev/vdb1        209715200  41943040 167772160      20% /data
overlay          104857600  57671680  47185920      55% /var/lib/docker/overlay2/abc/merged
DISK_END
NET_START
Inter-|   Receive                                                |  Transmit
 face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed
    lo: 99999999  100    0    0    0     0          0         0 99999999  100    0    0    0     0       0          0
docker0: 5555555  100    0    0    0     0          0         0  5555555  100    0    0    0     0       0          0
  eth0: 1000000   100    0    0    0     0          0         0   500000  100    0    0    0     0       0          0
NET_END
`

  const sample2 = sample1
    .replace('TS=86400.50', 'TS=86402.50')
    .replace('CPU=cpu  1000 0 200 8800 0 0 0 0 0 0', 'CPU=cpu  1350 0 270 9380 0 0 0 0 0 0')
    .replace('  eth0: 1000000', '  eth0: 3400000')
    .replace('   500000  100', '  1180000  100')

  // Even when local wall clocks are identical (TCP coalescing), remote TS= produces exact 2s dt.
  const raw1 = parseRawProbeBlock(sample1, 50_000)
  const raw2 = parseRawProbeBlock(sample2, 50_000)
  assert.ok(raw1 && raw2)

  const metrics = computeMetricsFromSamples(raw2, raw1)
  assert.equal(metrics.cpu?.percent, 42)
  assert.equal(metrics.cpu?.estimated, false)
  assert.equal(metrics.cpu?.cores, 8)
  assert.equal(metrics.memory?.usedPercent, 50)
  assert.equal(metrics.memory?.swapUsedBytes, 1048576 * 1024)
  assert.equal(metrics.disk?.mount, '/')
  assert.equal(metrics.disk?.usedPercent, 55)
  assert.equal(metrics.disk?.mounts.length, 2)
  assert.equal(metrics.network?.rxBytesPerSec, 1_200_000)
  assert.equal(metrics.network?.txBytesPerSec, 340_000)
  assert.equal(metrics.network?.interfaceCount, 1)
})

test('handles Linux iowait dips and network counter wraparound cleanly', () => {
  const s1 = `
OS=Linux
TS=100.0
CORES=4
CPU=cpu 500 0 100 1000 10 0 0 0
NET_START
  eth0: 900000 0 0 0 0 0 0 0 500000 0 0 0 0 0 0 0
NET_END
`
  const s2 = `
OS=Linux
TS=102.0
CORES=4
CPU=cpu 600 0 110 998 8 0 0 0
NET_START
  eth0: 1000 0 0 0 0 0 0 0 500 0 0 0 0 0 0 0
NET_END
`
  const raw1 = parseRawProbeBlock(s1, 1000)
  const raw2 = parseRawProbeBlock(s2, 3000)
  assert.ok(raw1 && raw2)
  const metrics = computeMetricsFromSamples(raw2, raw1)
  assert.equal(metrics.cpu?.estimated, false)
  assert.equal(metrics.cpu?.percent, 100)
  assert.equal(metrics.network, null)
})

test('distinguishes an unmeasured rate from a measured idle Windows interface', () => {
  const net = parseWindowsNetstat('接收   发送\r\n字节   123400   56000\r\n单播数据包   5  6')
  assert.deepEqual(net, { rxBytes: 123400, txBytes: 56000, interfaceCount: 1 })
  const raw = parseRawProbeBlock('OS=Windows\nCPU_PCT=5\n', 1000)
  assert.ok(raw)
  const first = { ...raw, netCounters: net }
  assert.equal(computeMetricsFromSamples(first, null).network, null)
  assert.equal(computeMetricsFromSamples(first, first).network, null)
  assert.equal(computeMetricsFromSamples({ ...first, timestampMs: 1500 }, first).network?.rxBytesPerSec, 0)
})

test('an empty SSH access record preserves the deployment link and its generation', () => {
  const hosts = reconcileDiscoveredHosts({
    cliHosts: [{ kind: 'ssh', id: 's', connected: true }],
    cliEnvs: [{ id: 'e', sshAccess: {}, orcadDeployment: { sshTargetId: 's', sshTargetGeneration: 1 } }],
    persistedSshTargets: new Map([['s', { generation: 1, host: 'original.invalid' }]]),
    overrides: new Map(),
    sshAliases: new Set(),
    showLocalMachine: false
  })
  assert.deepEqual(hosts.map((h) => [h.id, h.sshTargetId, h.sshGeneration, h.sshSpec?.host]), [
    ['env:e', 's', 1, 'original.invalid']
  ])
})

test('a replacement target cannot supply the old environment address or connection state', () => {
  const input = {
    cliHosts: [{ kind: 'ssh', id: 's', connected: true }],
    cliEnvs: [{ id: 'e', name: 'build', sshAccess: {}, orcadDeployment: { sshTargetId: 's', sshTargetGeneration: 1 } }],
    persistedSshTargets: new Map([['s', { generation: 2, host: 'new.invalid' }]]),
    overrides: parseSshOverrides('ssh:s=new-alias\ne=bare-id\nbuild=name-alias'),
    sshAliases: new Set<string>(),
    showLocalMachine: false
  }
  const offline = reconcileDiscoveredHosts({
    ...input,
    overrides: parseSshOverrides('env:e=original-alias\nssh:s=new-alias')
  }).find((h) => h.id === 'env:e')
  assert.equal(offline?.sshTargetId, null)
  assert.equal(offline?.sshSpec?.host, 'original-alias')
  assert.equal(offline?.connectionState, 'disconnected')

  const online = reconcileDiscoveredHosts({
    ...input,
    cliHosts: [...input.cliHosts, { kind: 'environment', id: 'e', connected: true }]
  }).find((h) => h.id === 'env:e')
  assert.equal(online?.sshSpec, null)
  assert.equal(online?.connectionState, 'connected')
})

test('a qualified override cannot attach a replacement SSH target to an old pairing or a display name', () => {
  const hosts = reconcileDiscoveredHosts({
    cliHosts: [{ kind: 'ssh', id: 's', name: 'replacement', connected: true }],
    cliEnvs: [
      { id: 'original', sshAccess: { sshTargetId: 's', sshTargetGeneration: 1 } },
      { id: 'other', name: 'ssh:s' }
    ],
    persistedSshTargets: new Map([['s', { generation: 2, host: 'new.invalid' }]]),
    overrides: parseSshOverrides('ssh:s=ops@new.invalid:22'),
    sshAliases: new Set(),
    showLocalMachine: false
  })
  assert.equal(hosts.length, 3)
  assert.equal(hosts.find((h) => h.id === 'env:original')?.connectionState, 'disconnected')
  assert.deepEqual(hosts.filter((h) => h.sshSpec).map((h) => h.id), ['ssh:s'])
  const target = hosts.find((h) => h.id === 'ssh:s')?.sshSpec
  assert.ok(target)
  const args = buildSshArgs(target, 'true')
  assert.equal(args[args.indexOf('-p') + 1], '22')
})

test('parses Orca diagnostics.memory fallback snapshot cleanly', () => {
  const m = parseOrcaDiagnosticsMemory({
    host: {
      totalMemory: 24 * 1024 ** 3,
      usedMemory: 6 * 1024 ** 3,
      memoryUsagePercent: 25,
      cpuCoreCount: 8,
      loadAverage1m: 1.6
    }
  })
  assert.ok(m)
  assert.equal(m.cpu?.percent, 20)
  assert.equal(m.cpu?.estimated, true)
  assert.equal(m.memory?.usedPercent, 25)
  assert.equal(m.disk, null)
  assert.equal(m.network, null)
})

test('parses df mounts with spaces and ignores virtual filesystems and container interfaces', () => {
  const df = parseDfOutput([
    'Filesystem 1024-blocks Used Available Capacity Mounted on',
    'tmpfs 1000000 50000 950000 5% /dev/shm',
    'overlay 50000000 25000000 25000000 50% /var/lib/docker/overlay2/x/merged',
    '/dev/nvme0n1p2 500000000 250000000 250000000 50% /',
    '//nas/My Share 200000000 100000000 100000000 50% /mnt/My Share'
  ])
  assert.equal(df?.mounts.length, 2)
  assert.equal(df?.mount, '/')
  assert.equal(df?.mounts[1]?.filesystem, '//nas/My Share')
  assert.equal(df?.mounts[1]?.mount, '/mnt/My Share')
  assert.equal(parseDfOutput(['overlay 100000 30000 70000 30% /'])?.usedPercent, 30)

  const net = parseProcNetDev([
    'lo: 100 0 0 0 0 0 0 0 100 0 0 0 0 0 0 0',
    'veth12ab: 200 0 0 0 0 0 0 0 200 0 0 0 0 0 0 0',
    'ens3: 500 0 0 0 0 0 0 0 300 0 0 0 0 0 0 0'
  ])
  assert.deepEqual(net, { rxBytes: 500, txBytes: 300, interfaceCount: 1 })
  assert.ok(parseProcStatCpu('cpu  10 0 5 85 0 0 0 0'))
  assert.ok(parseProcMeminfo(['MemTotal: 1000 kB', 'MemAvailable: 250 kB']))
})

test('hardens SSH overrides, SSH args, and status bar summary formatting', () => {
  const overrides = parseSshOverrides(
    [
      '# comment',
      'prod-web-1=ubuntu@192.0.2.10:2222',
      'dev-box=dev-alias',
      'ipv6-box=ops@[2001:db8::1]:2200',
      'bad-dash=-oProxyCommand=evil',
      'bad-port=ubuntu@192.0.2.11:99999'
    ].join('\n')
  )
  assert.equal(overrides.get('prod-web-1')?.username, 'ubuntu')
  assert.equal(overrides.get('prod-web-1')?.port, 2222)
  assert.equal(overrides.get('dev-box')?.useConfigHostDirectly, true)
  assert.equal(overrides.get('ipv6-box')?.host, '2001:db8::1')
  assert.equal(overrides.get('ipv6-box')?.port, 2200)
  assert.equal(overrides.has('bad-dash'), false)
  assert.equal(overrides.has('bad-port'), false)

  const sshArgs = buildSshArgs(overrides.get('prod-web-1')!, 'echo ok')
  assert.ok(sshArgs.includes('StrictHostKeyChecking=yes'))
  assert.throws(() =>
    buildSshArgs({ useConfigHostDirectly: false, host: '-evil', port: 22 }, 'echo ok')
  )

  if (process.platform !== 'win32') {
    const script = buildRemoteProbeScript(3)
    assert.ok(!script.includes('\n'))
    execFileSync('/bin/sh', ['-n', '-c', script], { stdio: 'pipe' })
  }

  const snapshot: FleetSnapshot = {
    updatedAt: Date.now(),
    onlineCount: 1,
    totalCount: 2,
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
        probeMode: 'ssh-stream',
        note: null,
        sampledAt: Date.now(),
        hasSshTarget: true,
        environmentId: '1',
        history: [],
        metrics: {
          cpu: { percent: 42, estimated: false, cores: 8, load1m: 1.1, load5m: 1.0, load15m: 0.9 },
          memory: { usedBytes: 10, totalBytes: 20, usedPercent: 78, swapUsedBytes: null, swapTotalBytes: null },
          disk: { mount: '/', usedBytes: 55, totalBytes: 100, usedPercent: 55, mounts: [] },
          network: { rxBytesPerSec: 1024, txBytesPerSec: 512, interfaceCount: 1 },
          uptimeSec: 3600,
          osName: 'Linux'
        }
      }
    ]
  }
  const sb = buildStatusBarSummary(snapshot, 0)
  assert.equal(sb.tone, 'warning')
  assert.deepEqual(sb.text.match(/\d+/g), ['1', '1', '42', '78'])
  assert.ok(sb.tooltip.includes('1. prod-web-1'))

  const withLocal: FleetSnapshot = {
    ...snapshot,
    onlineCount: 2,
    totalCount: 3,
    hosts: [
      {
        id: 'local',
        name: 'MacBook Pro',
        kind: 'local',
        connectionState: 'connected',
        probeMode: 'local',
        note: null,
        sampledAt: Date.now(),
        hasSshTarget: false,
        environmentId: null,
        history: [],
        metrics: {
          cpu: { percent: 12, estimated: false, cores: 10, load1m: 1.5, load5m: 1.2, load15m: 1.0 },
          memory: { usedBytes: 18, totalBytes: 24, usedPercent: 75, swapUsedBytes: null, swapTotalBytes: null },
          disk: { mount: '/System/Volumes/Data', usedBytes: 50, totalBytes: 100, usedPercent: 50, mounts: [] },
          network: { rxBytesPerSec: 2048, txBytesPerSec: 1024, interfaceCount: 2 },
          uptimeSec: 7200,
          osName: 'macOS'
        }
      },
      ...snapshot.hosts
    ]
  }
  const sbLocal = buildStatusBarSummary(withLocal, 0)
  assert.deepEqual(sbLocal.text.match(/\d+/g), ['12', '75', '1', '1', '42', '78'])
  assert.ok(sbLocal.tooltip.includes('MacBook Pro'))
})
