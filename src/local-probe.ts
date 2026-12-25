import { readFile, statfs } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { runExec } from './cli.ts'
import {
  computeMetricsFromSamples,
  parseDarwinNetstat,
  parseDarwinVmStat,
  parseDfOutput,
  parseProcMeminfo,
  parseProcNetDev,
  parseProcStatCpu,
  parseWindowsNetstat,
  type RawCpuCounters,
  type RawNetCounters,
  type RawProbeSample
} from './metrics-parser.ts'
import type { DiskMetric, HostMetrics, MemoryMetric } from './protocol.ts'

async function windowsSystemDisk(root: string): Promise<DiskMetric | null> {
  const { bsize, blocks, bfree, bavail } = await statfs(root)
  const used = blocks - bfree
  if (blocks <= 0 || bsize <= 0 || used < 0 || used + bavail <= 0) return null
  const volume = {
    filesystem: root,
    mount: root,
    usedBytes: used * bsize,
    totalBytes: blocks * bsize,
    usedPercent: Math.round(1000 * used / (used + bavail)) / 10
  }
  return { ...volume, mounts: [volume] }
}

export class LocalHostCollector {
  private prevSample: RawProbeSample | null = null

  private readNodeCpuCounters(): RawCpuCounters {
    let total = 0
    let idle = 0
    for (const cpu of os.cpus()) {
      const t = cpu.times
      total += t.user + t.nice + t.sys + t.idle + t.irq
      idle += t.idle
    }
    return { total, idle }
  }

  async sample(): Promise<HostMetrics> {
    const now = Date.now()
    const platform = process.platform
    const loads = os.loadavg()
    const cores = Math.max(1, os.cpus().length)

    let cpuCounters: RawCpuCounters | null = this.readNodeCpuCounters()
    let memory: MemoryMetric | null = null
    let disk = null
    let netCounters: RawNetCounters | null = null

    if (platform === 'linux') {
      const [statRaw, memRaw, netRaw, dfRes] = await Promise.all([
        readFile('/proc/stat', 'utf8').catch(() => ''),
        readFile('/proc/meminfo', 'utf8').catch(() => ''),
        readFile('/proc/net/dev', 'utf8').catch(() => ''),
        runExec('df', ['-Pk'], { timeoutMs: 3_000 })
      ])
      const firstLine = statRaw.split(/\r?\n/)[0] ?? ''
      cpuCounters = parseProcStatCpu(firstLine) ?? cpuCounters
      memory = parseProcMeminfo(memRaw.split(/\r?\n/))
      netCounters = parseProcNetDev(netRaw.split(/\r?\n/))
      if (dfRes.code === 0) {
        disk = parseDfOutput(dfRes.stdout.split(/\r?\n/))
      }
    } else if (platform === 'darwin') {
      const [vmRes, dfRes, netRes] = await Promise.all([
        runExec('/usr/bin/vm_stat', [], { timeoutMs: 3_000 }),
        runExec('/bin/df', ['-Pk'], { timeoutMs: 3_000 }),
        runExec('/usr/sbin/netstat', ['-ibn'], { timeoutMs: 3_000 })
      ])
      if (vmRes.code === 0) {
        memory = parseDarwinVmStat(vmRes.stdout.split(/\r?\n/), os.totalmem())
      }
      if (dfRes.code === 0) {
        disk = parseDfOutput(dfRes.stdout.split(/\r?\n/))
      }
      if (netRes.code === 0) {
        netCounters = parseDarwinNetstat(netRes.stdout.split(/\r?\n/))
      }
    } else if (platform === 'win32') {
      const windows = process.env.SystemRoot || 'C:\\Windows'
      const [volume, net] = await Promise.all([
        windowsSystemDisk(path.win32.parse(windows).root).catch(() => null),
        runExec(path.win32.join(windows, 'System32', 'netstat.exe'), ['-e'], { timeoutMs: 3_000 })
      ])
      disk = volume
      if (net.code === 0) netCounters = parseWindowsNetstat(net.stdout)
    }

    if (!memory) {
      const totalBytes = os.totalmem()
      const freeBytes = os.freemem()
      const usedBytes = Math.max(0, totalBytes - freeBytes)
      memory = {
        usedBytes,
        totalBytes,
        usedPercent: totalBytes > 0 ? Math.round((usedBytes / totalBytes) * 1000) / 10 : 0,
        swapUsedBytes: null,
        swapTotalBytes: null
      }
    }

    const isWindows = platform === 'win32'
    const raw: RawProbeSample = {
      timestampMs: now,
      osName:
        platform === 'darwin'
          ? 'macOS'
          : platform === 'linux'
            ? 'Linux'
            : isWindows
              ? 'Windows'
              : platform,
      cores,
      cpuCounters,
      directCpuPercent: null,
      load1m: isWindows ? null : Math.round((loads[0] ?? 0) * 100) / 100,
      load5m: isWindows ? null : Math.round((loads[1] ?? 0) * 100) / 100,
      load15m: isWindows ? null : Math.round((loads[2] ?? 0) * 100) / 100,
      uptimeSec: Math.floor(os.uptime()),
      memory,
      disk,
      netCounters
    }

    const metrics = computeMetricsFromSamples(raw, this.prevSample)
    this.prevSample = raw
    return metrics
  }
}
