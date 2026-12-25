export type HostKind = 'remote-server' | 'ssh' | 'local'

export type HostConnectionState = 'connected' | 'disconnected'

export type ProbeMode = 'ssh-stream' | 'orca-fallback' | 'local' | 'probing' | 'idle' | 'error'

export type DiskMountMetric = {
  mount: string
  filesystem: string
  usedBytes: number
  totalBytes: number
  usedPercent: number
}

export type CpuMetric = {
  /** 0-100 overall host CPU utilization percentage. */
  percent: number
  /** True when derived from load average instead of real /proc/stat delta. */
  estimated: boolean
  cores: number | null
  load1m: number | null
  load5m: number | null
  load15m: number | null
}

export type MemoryMetric = {
  usedBytes: number
  totalBytes: number
  usedPercent: number
  swapUsedBytes: number | null
  swapTotalBytes: number | null
}

export type DiskMetric = {
  /** Primary displayed mount (root `/` or fullest physical mount). */
  mount: string
  usedBytes: number
  totalBytes: number
  usedPercent: number
  mounts: DiskMountMetric[]
}

export type NetworkMetric = {
  /** Bytes per second received across non-loopback interfaces. */
  rxBytesPerSec: number
  /** Bytes per second transmitted across non-loopback interfaces. */
  txBytesPerSec: number
  interfaceCount: number
}

export type HostMetrics = {
  cpu: CpuMetric | null
  memory: MemoryMetric | null
  disk: DiskMetric | null
  network: NetworkMetric | null
  uptimeSec: number | null
  osName: string | null
}

export type HostHistoryPoint = {
  at: number
  cpu: number | null
  mem: number | null
  rx: number | null
  tx: number | null
}

export type HostSnapshot = {
  id: string
  name: string
  kind: HostKind
  connectionState: HostConnectionState
  probeMode: ProbeMode
  /** Short human-readable diagnostic when degraded or errored. */
  note: string | null
  /** Timestamp (ms) of the latest successful sample. */
  sampledAt: number | null
  metrics: HostMetrics | null
  history: HostHistoryPoint[]
  /** True when an SSH probe is configured/resolvable for this host. */
  hasSshTarget: boolean
  /** Paired environment id if this host is a Remote Server. */
  environmentId: string | null
}

export type MonitorSettings = {
  pollIntervalSec: number
  showLocalMachine: boolean
  probeDisconnectedSsh: boolean
  sshHostOverrides: string
}

export type FleetSnapshot = {
  updatedAt: number
  staleAfterMs?: number
  discoveryDegraded?: boolean
  onlineCount: number
  totalCount: number
  hosts: HostSnapshot[]
  settings: MonitorSettings
}

export type FleetSnapshotChunk = FleetSnapshot & {
  batchId: string
  index: number
  total: number
}

export {}

declare module 'orca' {
  interface PluginRequests {
    'monitor.getSnapshot': {
      input?: Record<string, never>
      output: FleetSnapshot | null
    }
    'monitor.refreshNow': {
      input?: { hostId?: string }
      output: FleetSnapshot | null
    }
    'monitor.probeHost': {
      input: { hostId: string }
      output: FleetSnapshot | null
    }
    'monitor.pong': {
      input: { nonce: string }
      output: { ok: true }
    }
    'monitor.panelClosed': {
      input?: Record<string, never>
      output: { ok: true }
    }
  }

  interface PluginPanelEvents {
    'monitor.snapshot': FleetSnapshot
    'monitor.snapshotChunk': FleetSnapshotChunk
    'monitor.ping': { nonce: string }
  }
}
