import type {
  CpuMetric,
  DiskMetric,
  DiskMountMetric,
  HostMetrics,
  MemoryMetric,
  NetworkMetric
} from './protocol.ts'

export type RawCpuCounters = {
  total: number
  idle: number
}

export type RawNetCounters = {
  rxBytes: number
  txBytes: number
  interfaceCount: number
}

export type RawProbeSample = {
  timestampMs: number
  osName: string | null
  cores: number | null
  cpuCounters: RawCpuCounters | null
  directCpuPercent: number | null
  load1m: number | null
  load5m: number | null
  load15m: number | null
  uptimeSec: number | null
  memory: MemoryMetric | null
  disk: DiskMetric | null
  netCounters: RawNetCounters | null
}

const IGNORED_FS_TYPES = new Set([
  'tmpfs',
  'devtmpfs',
  'devfs',
  'overlay',
  'overlayfs',
  'squashfs',
  'proc',
  'sysfs',
  'cgroup',
  'cgroup2',
  'mqueue',
  'hugetlbfs',
  'debugfs',
  'tracefs',
  'securityfs',
  'fusectl',
  'pstore',
  'efivarfs',
  'autofs',
  'binfmt_misc',
  'nsfs',
  'ramfs',
  'rpc_pipefs',
  'map'
])

const IGNORED_MOUNT_PREFIXES = [
  '/proc',
  '/sys',
  '/dev',
  '/run',
  '/snap',
  '/boot/efi',
  '/System/Volumes/VM',
  '/System/Volumes/Preboot',
  '/System/Volumes/Update',
  '/System/Volumes/xarts',
  '/System/Volumes/iSCPreboot',
  '/System/Volumes/Hardware',
  '/private/var/vm'
]

const IGNORED_NET_PREFIXES = [
  'lo',
  'docker',
  'veth',
  'br-',
  'virbr',
  'cni',
  'flannel',
  'cali',
  'kube',
  'podman',
  'utun',
  'awdl',
  'llw',
  'anpi',
  'ap1',
  'bridge'
]

function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.max(0, Math.min(100, Math.round(value * 10) / 10))
}

function finiteOrNull(value: unknown): number | null {
  const num = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(num) ? num : null
}

/** Parses the aggregate `cpu ...` line from Linux `/proc/stat`. */
export function parseProcStatCpu(line: string): RawCpuCounters | null {
  const trimmed = line.trim()
  if (!trimmed.startsWith('cpu')) return null
  const parts = trimmed.split(/\s+/).slice(1).map(Number)
  if (parts.length < 4 || parts.some((n) => !Number.isFinite(n) || n < 0)) {
    return null
  }
  const user = parts[0] ?? 0
  const nice = parts[1] ?? 0
  const system = parts[2] ?? 0
  const idle = parts[3] ?? 0
  const iowait = parts[4] ?? 0
  const irq = parts[5] ?? 0
  const softirq = parts[6] ?? 0
  const steal = parts[7] ?? 0
  const idleAll = idle + iowait
  const total = user + nice + system + idleAll + irq + softirq + steal
  return total > 0 ? { total, idle: idleAll } : null
}

/** Parses Linux `/proc/meminfo` lines. */
export function parseProcMeminfo(lines: readonly string[]): MemoryMetric | null {
  const values = new Map<string, number>()
  for (const line of lines) {
    const match = /^([A-Za-z0-9_()]+):\s+(\d+)/.exec(line.trim())
    if (!match) continue
    const kb = Number.parseInt(match[2]!, 10)
    if (Number.isFinite(kb)) {
      values.set(match[1]!, kb * 1024)
    }
  }
  const totalBytes = values.get('MemTotal')
  if (!totalBytes || totalBytes <= 0) return null

  const available = values.get('MemAvailable')
  let usedBytes: number
  if (available !== undefined) {
    usedBytes = Math.max(0, totalBytes - Math.min(totalBytes, available))
  } else {
    const free = values.get('MemFree') ?? 0
    const buffers = values.get('Buffers') ?? 0
    const cached = values.get('Cached') ?? 0
    const reclaimable = values.get('SReclaimable') ?? 0
    usedBytes = Math.max(0, totalBytes - Math.min(totalBytes, free + buffers + cached + reclaimable))
  }

  const swapTotal = values.get('SwapTotal') ?? 0
  const swapFree = values.get('SwapFree') ?? 0
  const swapTotalBytes = swapTotal > 0 ? swapTotal : null
  const swapUsedBytes = swapTotal > 0 ? Math.max(0, swapTotal - Math.min(swapTotal, swapFree)) : null

  return {
    usedBytes,
    totalBytes,
    usedPercent: clampPercent((usedBytes / totalBytes) * 100),
    swapUsedBytes,
    swapTotalBytes
  }
}

/** Parses POSIX `df -Pk` output (1024-byte blocks). */
export function parseDfOutput(lines: readonly string[]): DiskMetric | null {
  const seenDevices = new Set<string>()
  const mounts: DiskMountMetric[] = []
  let overlayRoot: DiskMountMetric | undefined

  for (const rawLine of lines) {
    const line = rawLine.trim()
    if (!line || line.startsWith('Filesystem')) continue
    const parts = line.split(/\s+/)
    if (parts.length < 6) continue

    // Locate the `%` capacity column so filesystems with spaces (e.g. `//nas/My Share`) parse cleanly.
    const capIdx = parts.findIndex((p, i) => i >= 4 && /^\d+%$/.test(p))
    if (capIdx < 4 || capIdx + 1 >= parts.length) continue

    const filesystem = parts.slice(0, capIdx - 3).join(' ')
    const totalKb = Number.parseInt(parts[capIdx - 3]!, 10)
    const usedKb = Number.parseInt(parts[capIdx - 2]!, 10)
    const availKb = Number.parseInt(parts[capIdx - 1]!, 10)
    const mount = parts.slice(capIdx + 1).join(' ')

    if (!Number.isFinite(totalKb) || totalKb <= 0 || !Number.isFinite(usedKb) || usedKb < 0) {
      continue
    }

    const fsLower = filesystem.toLowerCase()
    const isOverlayRoot = mount === '/' && (fsLower === 'overlay' || fsLower === 'overlayfs')
    if (
      (IGNORED_FS_TYPES.has(fsLower) && !isOverlayRoot) ||
      fsLower === 'none' ||
      fsLower === 'udev' ||
      fsLower.startsWith('shm') ||
      fsLower.startsWith('nsfs')
    ) {
      continue
    }
    if (
      IGNORED_MOUNT_PREFIXES.some((prefix) => mount === prefix || mount.startsWith(`${prefix}/`)) ||
      mount.startsWith('/Library/Developer/CoreSimulator') ||
      mount.startsWith('/private/var/run/com.apple.') ||
      mount.startsWith('/private/var/folders/') ||
      mount === '/Volumes/Recovery' ||
      filesystem.endsWith('.app/Wrapper')
    ) {
      continue
    }
    // Skip tiny pseudo mounts (< 64 MiB) unless it is root.
    if (mount !== '/' && totalKb < 64 * 1024) {
      continue
    }

    const dedupeKey = filesystem.startsWith('/') ? filesystem : `${filesystem}:${mount}`
    if (seenDevices.has(dedupeKey)) {
      continue
    }
    seenDevices.add(dedupeKey)

    const totalBytes = totalKb * 1024
    const usedBytes = usedKb * 1024
    // Match `df` semantic ratio: used / (used + avail) when avail is finite, falling back to used / total.
    const effectiveTotal = Number.isFinite(availKb) && availKb >= 0 ? usedKb + availKb : totalKb
    const usedPercent =
      effectiveTotal > 0 ? clampPercent((usedKb / effectiveTotal) * 100) : clampPercent((usedKb / totalKb) * 100)

    const metric = { mount, filesystem, usedBytes, totalBytes, usedPercent }
    if (isOverlayRoot) overlayRoot = metric
    else mounts.push(metric)
  }

  if (!mounts.length && overlayRoot) mounts.push(overlayRoot)
  if (mounts.length === 0) return null

  // On macOS APFS, `/System/Volumes/Data` holds actual user data while `/` is the sealed system snapshot.
  const darwinData = mounts.find((m) => m.mount === '/System/Volumes/Data')
  const root = mounts.find((m) => m.mount === '/')
  const primary =
    darwinData ??
    root ??
    [...mounts].sort((a, b) => b.totalBytes - a.totalBytes)[0]!

  mounts.sort((a, b) => {
    if (a.mount === primary.mount) return -1
    if (b.mount === primary.mount) return 1
    return b.usedPercent - a.usedPercent
  })

  return {
    mount: primary.mount,
    usedBytes: primary.usedBytes,
    totalBytes: primary.totalBytes,
    usedPercent: primary.usedPercent,
    mounts: mounts.slice(0, 6)
  }
}

/** Parses Linux `/proc/net/dev` byte counters across non-loopback physical/primary interfaces. */
export function parseProcNetDev(lines: readonly string[]): RawNetCounters | null {
  let rxBytes = 0
  let txBytes = 0
  let interfaceCount = 0

  for (const rawLine of lines) {
    const colon = rawLine.indexOf(':')
    if (colon === -1) continue
    const iface = rawLine.slice(0, colon).trim()
    if (!iface) continue
    if (IGNORED_NET_PREFIXES.some((prefix) => iface === prefix || iface.startsWith(prefix))) {
      continue
    }
    const fields = rawLine
      .slice(colon + 1)
      .trim()
      .split(/\s+/)
    if (fields.length < 10) continue
    const rx = Number(fields[0])
    const tx = Number(fields[8])
    if (!Number.isFinite(rx) || !Number.isFinite(tx) || rx < 0 || tx < 0) continue
    rxBytes += rx
    txBytes += tx
    interfaceCount += 1
  }

  return interfaceCount > 0 ? { rxBytes, txBytes, interfaceCount } : null
}

/** Windows netstat -e reports received/sent bytes before the packet counters, with localized labels. */
export function parseWindowsNetstat(output: string): RawNetCounters | null {
  const row = output.split(/\r?\n/).find((line) => /\s+\d+\s+\d+\s*$/.test(line))
  if (!row) return null
  const [rxBytes, txBytes] = row.trim().split(/\s+/).slice(-2).map(Number)
  if (rxBytes === undefined || txBytes === undefined || !Number.isFinite(rxBytes + txBytes)) return null
  return { rxBytes, txBytes, interfaceCount: 1 }
}

/** Parses macOS `netstat -ibn` byte counters across physical Link# interfaces. */
export function parseDarwinNetstat(lines: readonly string[]): RawNetCounters | null {
  const seen = new Set<string>()
  let rxBytes = 0
  let txBytes = 0
  let interfaceCount = 0

  for (const rawLine of lines) {
    const parts = rawLine.trim().split(/\s+/)
    if (parts.length < 10) continue
    const iface = parts[0]!
    if (!iface || iface === 'Name' || seen.has(iface)) continue
    if (IGNORED_NET_PREFIXES.some((prefix) => iface === prefix || iface.startsWith(prefix))) {
      continue
    }
    // Only take the Link# layer row to avoid double counting IPv4/IPv6 aliases.
    if (!parts[2]?.startsWith('<Link#')) continue
    // Format varies by whether Address column is present (10 vs 11 columns).
    const ibytes = Number(parts[parts.length - 5])
    const obytes = Number(parts[parts.length - 2])
    if (!Number.isFinite(ibytes) || !Number.isFinite(obytes) || ibytes < 0 || obytes < 0) continue
    seen.add(iface)
    rxBytes += ibytes
    txBytes += obytes
    interfaceCount += 1
  }

  return interfaceCount > 0 ? { rxBytes, txBytes, interfaceCount } : null
}

/** Parses macOS `vm_stat` + total physical bytes into MemoryMetric. */
export function parseDarwinVmStat(lines: readonly string[], totalBytes: number): MemoryMetric | null {
  if (!Number.isFinite(totalBytes) || totalBytes <= 0) return null
  let pageSize = 4096
  const pages = new Map<string, number>()

  for (const line of lines) {
    const pageMatch = /page size of (\d+) bytes/i.exec(line)
    if (pageMatch) {
      pageSize = Number.parseInt(pageMatch[1]!, 10) || 4096
      continue
    }
    const kv = /^([^:]+):\s+(\d+)\.?/.exec(line.trim())
    if (kv) {
      pages.set(kv[1]!.trim().toLowerCase(), Number.parseInt(kv[2]!, 10))
    }
  }

  // Approximate Activity Monitor "Memory Used" = App (anonymous - purgeable) + Wired + Compressed.
  const active = pages.get('pages active') ?? 0
  const wired = pages.get('pages wired down') ?? 0
  const compressed = pages.get('pages occupied by compressor') ?? 0
  const anonymous = pages.get('anonymous pages') ?? active
  const purgeable = pages.get('pages purgeable') ?? 0
  const usedPages = Math.max(0, anonymous - purgeable) + wired + compressed
  const usedBytes = Math.min(totalBytes, usedPages * pageSize)

  return {
    usedBytes,
    totalBytes,
    usedPercent: clampPercent((usedBytes / totalBytes) * 100),
    swapUsedBytes: null,
    swapTotalBytes: null
  }
}

/** Parses one delimited block emitted by our remote SSH probe script. */
export function parseRawProbeBlock(block: string, fallbackNowMs: number = Date.now()): RawProbeSample | null {
  const lines = block.split(/\r?\n/)
  let timestampMs = fallbackNowMs
  let osName: string | null = null
  let cores: number | null = null
  let cpuCounters: RawCpuCounters | null = null
  let directCpuPercent: number | null = null
  let load1m: number | null = null
  let load5m: number | null = null
  let load15m: number | null = null
  let uptimeSec: number | null = null
  let darwinMemTotal = 0

  let section: 'none' | 'mem' | 'disk' | 'net' | 'vmstat' = 'none'
  const memLines: string[] = []
  const diskLines: string[] = []
  const netLines: string[] = []
  const vmstatLines: string[] = []

  for (const rawLine of lines) {
    const line = rawLine.trim()
    if (!line) continue

    if (line === 'MEM_START') {
      section = 'mem'
      continue
    }
    if (line === 'MEM_END' || line === 'DISK_END' || line === 'NET_END' || line === 'VMSTAT_END') {
      section = 'none'
      continue
    }
    if (line === 'DISK_START') {
      section = 'disk'
      continue
    }
    if (line === 'NET_START') {
      section = 'net'
      continue
    }
    if (line === 'VMSTAT_START') {
      section = 'vmstat'
      continue
    }

    if (section === 'mem') {
      memLines.push(rawLine)
      continue
    }
    if (section === 'disk') {
      diskLines.push(rawLine)
      continue
    }
    if (section === 'net') {
      netLines.push(rawLine)
      continue
    }
    if (section === 'vmstat') {
      vmstatLines.push(rawLine)
      continue
    }

    if (line.startsWith('TS=')) {
      const val = Number(line.slice(3))
      if (Number.isFinite(val) && val > 0) {
        // Accept monotonic uptime seconds, epoch seconds, or epoch milliseconds.
        timestampMs = val > 10_000_000_000 ? Math.round(val) : Math.round(val * 1000)
      }
    } else if (line.startsWith('OS=')) {
      osName = line.slice(3).trim() || null
    } else if (line.startsWith('CORES=')) {
      const n = Number.parseInt(line.slice(6).trim(), 10)
      if (Number.isFinite(n) && n > 0) cores = n
    } else if (line.startsWith('CPU=')) {
      cpuCounters = parseProcStatCpu(line.slice(4))
    } else if (line.startsWith('CPU_PCT=')) {
      const pct = finiteOrNull(line.slice(8).trim())
      if (pct !== null) directCpuPercent = clampPercent(pct)
    } else if (line.startsWith('LOAD=')) {
      const nums = line
        .slice(5)
        .replace(/[{}]/g, '')
        .trim()
        .split(/\s+/)
        .map(Number)
      if (Number.isFinite(nums[0])) load1m = Math.round(nums[0]! * 100) / 100
      if (Number.isFinite(nums[1])) load5m = Math.round(nums[1]! * 100) / 100
      if (Number.isFinite(nums[2])) load15m = Math.round(nums[2]! * 100) / 100
    } else if (line.startsWith('UPTIME=')) {
      const up = finiteOrNull(line.slice(7).trim().split(/\s+/)[0])
      if (up !== null && up >= 0) uptimeSec = Math.floor(up)
    } else if (line.startsWith('MEM_TOTAL_BYTES=')) {
      darwinMemTotal = Number(line.slice('MEM_TOTAL_BYTES='.length).trim()) || 0
    }
  }

  const isDarwin = osName?.toLowerCase() === 'darwin'
  const memory = isDarwin
    ? parseDarwinVmStat(vmstatLines, darwinMemTotal)
    : parseProcMeminfo(memLines)
  const disk = parseDfOutput(diskLines)
  const netCounters = isDarwin ? parseDarwinNetstat(netLines) : parseProcNetDev(netLines)

  if (!cpuCounters && directCpuPercent === null && !memory && !disk && !netCounters) {
    return null
  }

  return {
    timestampMs,
    osName,
    cores,
    cpuCounters,
    directCpuPercent,
    load1m,
    load5m,
    load15m,
    uptimeSec,
    memory,
    disk,
    netCounters
  }
}

/** Combines a current raw sample with the previous raw sample to produce real CPU % and network B/s. */
export function computeMetricsFromSamples(
  current: RawProbeSample,
  previous: RawProbeSample | null
): HostMetrics {
  let cpu: CpuMetric | null = null

  if (current.cpuCounters && previous?.cpuCounters) {
    const deltaTotal = current.cpuCounters.total - previous.cpuCounters.total
    // Clamp minor Linux iowait jiffy dips so CPU % doesn't fall back to load estimation for one tick.
    const deltaIdle = Math.max(0, current.cpuCounters.idle - previous.cpuCounters.idle)
    if (deltaTotal > 0) {
      const active = Math.max(0, deltaTotal - deltaIdle)
      cpu = {
        percent: clampPercent((active / deltaTotal) * 100),
        estimated: false,
        cores: current.cores,
        load1m: current.load1m,
        load5m: current.load5m,
        load15m: current.load15m
      }
    }
  }

  if (!cpu && current.directCpuPercent !== null) {
    cpu = {
      percent: clampPercent(current.directCpuPercent),
      estimated: false,
      cores: current.cores,
      load1m: current.load1m,
      load5m: current.load5m,
      load15m: current.load15m
    }
  }

  // Fallback to load1m / cores only if no delta yet (e.g. first tick).
  if (!cpu && current.load1m !== null && current.cores && current.cores > 0) {
    cpu = {
      percent: clampPercent((current.load1m / current.cores) * 100),
      estimated: true,
      cores: current.cores,
      load1m: current.load1m,
      load5m: current.load5m,
      load15m: current.load15m
    }
  }

  let network: NetworkMetric | null = null
  if (current.netCounters && previous?.netCounters) {
    const dtSec = (current.timestampMs - previous.timestampMs) / 1000
    const dRx = current.netCounters.rxBytes - previous.netCounters.rxBytes
    const dTx = current.netCounters.txBytes - previous.netCounters.txBytes
    if (dtSec >= 0.1 && dtSec <= 120 && dRx >= 0 && dTx >= 0) {
      network = {
        rxBytesPerSec: Math.round(dRx / dtSec),
        txBytesPerSec: Math.round(dTx / dtSec),
        interfaceCount: current.netCounters.interfaceCount
      }
    }
  }

  return {
    cpu,
    memory: current.memory,
    disk: current.disk,
    network,
    uptimeSec: current.uptimeSec,
    osName: current.osName
  }
}

/** Parses Orca's `diagnostics memory --json` result as fallback when SSH is unavailable. */
export function parseOrcaDiagnosticsMemory(raw: unknown): HostMetrics | null {
  if (!raw || typeof raw !== 'object') return null
  const record = raw as Record<string, unknown>
  const host = record.host as Record<string, unknown> | undefined
  if (!host || typeof host !== 'object') return null

  const totalMemory = finiteOrNull(host.totalMemory)
  const usedMemory = finiteOrNull(host.usedMemory)
  const memoryUsagePercent = finiteOrNull(host.memoryUsagePercent)
  const cpuCoreCount = finiteOrNull(host.cpuCoreCount)
  const loadAverage1m = finiteOrNull(host.loadAverage1m)

  const memory: MemoryMetric | null =
    totalMemory && totalMemory > 0 && usedMemory !== null
      ? {
          usedBytes: Math.max(0, usedMemory),
          totalBytes: totalMemory,
          usedPercent: clampPercent(memoryUsagePercent ?? (usedMemory / totalMemory) * 100),
          swapUsedBytes: null,
          swapTotalBytes: null
        }
      : null

  const cpu: CpuMetric | null =
    cpuCoreCount && cpuCoreCount > 0 && loadAverage1m !== null
      ? {
          percent: clampPercent((loadAverage1m / cpuCoreCount) * 100),
          estimated: true,
          cores: Math.max(1, Math.round(cpuCoreCount)),
          load1m: Math.round(loadAverage1m * 100) / 100,
          load5m: null,
          load15m: null
        }
      : null

  if (!memory && !cpu) return null

  return {
    cpu,
    memory,
    disk: null,
    network: null,
    uptimeSec: null,
    osName: null
  }
}
