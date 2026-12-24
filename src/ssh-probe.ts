import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import os from 'node:os'
import path from 'node:path'
import { buildOrcaVerifiedKnownHostsFile, type SshConnectionSpec } from './host-discovery.ts'
import { computeMetricsFromSamples, parseRawProbeBlock, type RawProbeSample } from './metrics-parser.ts'
import type { HostMetrics } from './protocol.ts'
import { getSampleStaleMs } from './snapshot-utils.ts'

const SAMPLE_START = '---RHM_SAMPLE_START---'
const SAMPLE_END = '---RHM_SAMPLE_END---'

function hasControlChars(value: string): boolean {
  return /[\r\n\0]/.test(value)
}

function isSafeHostToken(value: string): boolean {
  return Boolean(value) && !hasControlChars(value) && !value.startsWith('-') && !/\s/.test(value)
}

function escapeOpenSshOptionPath(filePath: string): string {
  // OpenSSH expands % tokens in UserKnownHostsFile / IdentityAgent and splits on whitespace unless quoted.
  const escaped = filePath.replace(/%/g, '%%').replace(/"/g, '\\"')
  return /\s/.test(escaped) ? `"${escaped}"` : escaped
}

/**
 * Single-line POSIX sh streaming probe: zero remote install, ~500 bytes per tick,
 * and safe even if the remote user's login shell is csh/tcsh (no embedded newlines).
 * Emits a fast initial pair (0.5s apart) so real CPU % and network B/s appear immediately.
 */
export function buildRemoteProbeScript(intervalSec: number): string {
  const interval = Math.max(2, Math.min(60, Math.floor(intervalSec)))
  const darwinBranch = [
    'echo "TS=$(date +%s 2>/dev/null || echo 0)"',
    'echo "CORES=$(sysctl -n hw.ncpu 2>/dev/null || echo 1)"',
    'echo "LOAD=$(sysctl -n vm.loadavg 2>/dev/null || echo 0 0 0)"',
    'BT=$(sysctl -n kern.boottime 2>/dev/null | sed -n "s/.*{ *sec = \\([0-9]*\\).*/\\1/p"); NOW=$(date +%s 2>/dev/null); if [ -n "$BT" ] && [ -n "$NOW" ]; then echo "UPTIME=$((NOW - BT))"; fi',
    'echo "MEM_TOTAL_BYTES=$(sysctl -n hw.memsize 2>/dev/null || echo 0)"',
    'echo "VMSTAT_START"; vm_stat 2>/dev/null; echo "VMSTAT_END"',
    'echo "DISK_START"; df -Pk 2>/dev/null; echo "DISK_END"',
    'echo "NET_START"; netstat -ibn 2>/dev/null | awk "NR==1 || /<Link#/"; echo "NET_END"'
  ].join('; ')

  const linuxBranch = [
    'CORES=$(nproc 2>/dev/null || grep -c "^processor" /proc/cpuinfo 2>/dev/null || echo 1)',
    'echo "CORES=$CORES"',
    'if [ -r /proc/uptime ]; then UP=$(cat /proc/uptime); echo "UPTIME=$UP"; echo "TS=${UP%% *}"; fi',
    'if [ -r /proc/stat ]; then head -n 1 /proc/stat | sed "s/^/CPU=/"; fi',
    'if [ -r /proc/loadavg ]; then echo "LOAD=$(cat /proc/loadavg)"; fi',
    'echo "MEM_START"; if [ -r /proc/meminfo ]; then grep -E "^(MemTotal|MemFree|MemAvailable|Buffers|Cached|SReclaimable|SwapTotal|SwapFree):" /proc/meminfo; fi; echo "MEM_END"',
    'echo "DISK_START"; df -Pk 2>/dev/null; echo "DISK_END"',
    'echo "NET_START"; if [ -r /proc/net/dev ]; then cat /proc/net/dev; fi; echo "NET_END"'
  ].join('; ')

  const emitBody = [
    `echo "${SAMPLE_START}"`,
    'echo "OS=$OS"',
    `if [ "$OS" = "Darwin" ]; then ${darwinBranch}; else ${linuxBranch}; fi`,
    `echo "${SAMPLE_END}"`
  ].join('; ')

  return [
    'LC_ALL=C',
    'export LC_ALL',
    'OS=$(uname -s 2>/dev/null || echo Linux)',
    `emit() { ${emitBody}; }`,
    'emit',
    '(sleep 0.5 2>/dev/null || sleep 1)',
    `while true; do emit; sleep ${interval}; done`
  ].join('; ')
}

export function buildSshArgs(spec: SshConnectionSpec, remoteScript: string): string[] {
  const args: string[] = [
    '-T',
    '-o',
    'BatchMode=yes',
    '-o',
    'StrictHostKeyChecking=yes',
    '-o',
    'ConnectTimeout=6',
    '-o',
    'ServerAliveInterval=15',
    '-o',
    'ServerAliveCountMax=2',
    '-o',
    'LogLevel=ERROR'
  ]

  const orcaKnownHosts = buildOrcaVerifiedKnownHostsFile()
  if (orcaKnownHosts && !hasControlChars(orcaKnownHosts)) {
    const userKnownHosts = path.join(os.homedir(), '.ssh', 'known_hosts')
    args.push(
      '-o',
      `UserKnownHostsFile=${escapeOpenSshOptionPath(userKnownHosts)} ${escapeOpenSshOptionPath(orcaKnownHosts)}`
    )
  }

  if (spec.useConfigHostDirectly && spec.configHost) {
    if (!isSafeHostToken(spec.configHost)) {
      throw new Error('Invalid SSH config host alias')
    }
    args.push('--', spec.configHost)
  } else {
    if (!isSafeHostToken(spec.host)) {
      throw new Error('Invalid SSH host')
    }
    if (spec.username && !isSafeHostToken(spec.username)) {
      throw new Error('Invalid SSH username')
    }
    if (spec.port && spec.port !== 22) {
      if (!Number.isInteger(spec.port) || spec.port < 1 || spec.port > 65535) {
        throw new Error('Invalid SSH port')
      }
      args.push('-p', String(spec.port))
    }
    if (spec.identityFileNone) {
      args.push('-o', 'IdentityFile=none')
    } else if (spec.identityFile && !hasControlChars(spec.identityFile)) {
      args.push('-i', spec.identityFile)
    }
    if (spec.identitiesOnly) {
      args.push('-o', 'IdentitiesOnly=yes')
    }
    if (spec.identityAgent && !hasControlChars(spec.identityAgent)) {
      args.push('-o', `IdentityAgent=${escapeOpenSshOptionPath(spec.identityAgent)}`)
    }
    if (spec.jumpHost && !hasControlChars(spec.jumpHost) && !spec.jumpHost.startsWith('-')) {
      args.push('-J', spec.jumpHost)
    }
    if (spec.proxyCommand && !hasControlChars(spec.proxyCommand)) {
      args.push('-o', `ProxyCommand=${spec.proxyCommand}`)
    }
    const target = spec.username ? `${spec.username}@${spec.host}` : spec.host
    args.push('--', target)
  }

  args.push(`sh -c '${remoteScript.replace(/'/g, `'\\''`)}'`)
  return args
}

export type SshStreamCallbacks = {
  onSample: (metrics: HostMetrics, sampledAt: number) => void
  onError: (reason: string, permanentAuthFailure: boolean) => void
}

/** Maintains one lightweight persistent SSH stream to a single remote host. */
export class SshHostStream {
  private child: ChildProcessWithoutNullStreams | null = null
  private buffer = ''
  private stderrBuf = ''
  private prevRaw: RawProbeSample | null = null
  private disposed = false
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  private watchdogTimer: ReturnType<typeof setTimeout> | null = null
  private backoffMs = 2_000

  private readonly spec: SshConnectionSpec
  private intervalSec: number
  private readonly callbacks: SshStreamCallbacks

  constructor(spec: SshConnectionSpec, intervalSec: number, callbacks: SshStreamCallbacks) {
    this.spec = spec
    this.intervalSec = intervalSec
    this.callbacks = callbacks
  }

  start(): void {
    if (this.disposed || this.child) return
    this.launch()
  }

  updateInterval(intervalSec: number): void {
    if (this.intervalSec === intervalSec) return
    this.intervalSec = intervalSec
    if (!this.disposed) {
      this.restartNow()
    }
  }

  restartNow(): void {
    this.clearReconnectTimer()
    this.killChild()
    this.backoffMs = 2_000
    if (!this.disposed) {
      this.launch()
    }
  }

  dispose(): void {
    this.disposed = true
    this.clearReconnectTimer()
    this.killChild()
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
  }

  private clearWatchdogTimer(): void {
    if (this.watchdogTimer) {
      clearTimeout(this.watchdogTimer)
      this.watchdogTimer = null
    }
  }

  private armWatchdog(proc: ChildProcessWithoutNullStreams): void {
    this.clearWatchdogTimer()
    const timeoutMs = getSampleStaleMs(this.intervalSec)
    this.watchdogTimer = setTimeout(() => {
      this.watchdogTimer = null
      if (this.disposed || this.child !== proc) return
      this.killChild()
      this.callbacks.onError('SSH stream stalled (no samples received)', false)
      this.scheduleReconnect()
    }, timeoutMs)
  }

  private killChild(): void {
    this.clearWatchdogTimer()
    if (!this.child) return
    const proc = this.child
    this.child = null
    proc.stdout.removeAllListeners()
    proc.stderr.removeAllListeners()
    proc.removeAllListeners()
    // Keep a no-op error listener so late async spawn errors never throw uncaught exceptions.
    proc.on('error', () => {})
    proc.stdin.destroy()
    proc.stdout.destroy()
    proc.stderr.destroy()
    try {
      proc.kill('SIGTERM')
    } catch {
      return
    }
    const forceTimer = setTimeout(() => {
      if (proc.exitCode === null && proc.signalCode === null) {
        try {
          proc.kill('SIGKILL')
        } catch {
          // Already exited.
        }
      }
    }, 2_000)
    forceTimer.unref()
  }

  private launch(): void {
    if (this.disposed) return
    this.buffer = ''
    this.stderrBuf = ''

    const script = buildRemoteProbeScript(this.intervalSec)
    let args: string[]
    try {
      args = buildSshArgs(this.spec, script)
    } catch (err) {
      this.callbacks.onError(err instanceof Error ? err.message : 'Invalid SSH target', true)
      return
    }
    const sshProgram = process.platform === 'win32' ? 'ssh.exe' : 'ssh'

    let proc: ChildProcessWithoutNullStreams
    try {
      proc = spawn(sshProgram, args, {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        env: process.env
      })
    } catch (err) {
      this.callbacks.onError(err instanceof Error ? err.message : 'Failed to start ssh', false)
      this.scheduleReconnect()
      return
    }

    this.child = proc
    proc.stdin.end()
    this.armWatchdog(proc)

    proc.stdout.setEncoding('utf8')
    proc.stdout.on('data', (chunk: string) => {
      if (this.child !== proc || this.disposed) return
      this.buffer += chunk
      if (this.buffer.length > 256 * 1024) {
        this.buffer = this.buffer.slice(-64 * 1024)
      }
      this.drainBuffer(proc)
    })

    proc.stderr.setEncoding('utf8')
    proc.stderr.on('data', (chunk: string) => {
      if (this.child !== proc || this.disposed) return
      this.stderrBuf = (this.stderrBuf + chunk).slice(-1024)
    })

    proc.on('error', (err) => {
      if (this.child !== proc) return
      this.child = null
      if (this.disposed) return
      this.callbacks.onError(err.message, false)
      this.scheduleReconnect()
    })

    proc.on('close', (code) => {
      if (this.child !== proc) return
      this.child = null
      if (this.disposed) return

      const errText = this.stderrBuf.trim()
      const authFailed = /permission denied|host key verification failed|no more authentication methods/i.test(
        errText
      )
      const reason = errText
        ? errText.split(/\r?\n/)[0]!.slice(0, 140)
        : `SSH exited (code ${code ?? 'unknown'})`

      this.callbacks.onError(reason, authFailed)
      if (!authFailed) {
        this.scheduleReconnect()
      } else {
        // Retry slowly on auth failures in case the user unlocks ssh-agent later.
        this.backoffMs = Math.max(this.backoffMs, 30_000)
        this.scheduleReconnect()
      }
    })
  }

  private drainBuffer(proc: ChildProcessWithoutNullStreams): void {
    while (!this.disposed && this.child === proc) {
      const startIdx = this.buffer.indexOf(SAMPLE_START)
      if (startIdx === -1) return
      const endIdx = this.buffer.indexOf(SAMPLE_END, startIdx + SAMPLE_START.length)
      if (endIdx === -1) return

      const block = this.buffer.slice(startIdx + SAMPLE_START.length, endIdx)
      this.buffer = this.buffer.slice(endIdx + SAMPLE_END.length)

      const wallNow = Date.now()
      const raw = parseRawProbeBlock(block, wallNow)
      if (!raw) continue

      const metrics = computeMetricsFromSamples(raw, this.prevRaw)
      this.prevRaw = raw
      this.backoffMs = 2_000
      this.armWatchdog(proc)

      // Emit the first sample immediately (instant RAM & Disk); 0.5s later the second updates exact CPU & Net.
      this.callbacks.onSample(metrics, wallNow)
    }
  }

  private scheduleReconnect(): void {
    if (this.disposed || this.reconnectTimer) return
    const delay = this.backoffMs
    this.backoffMs = Math.min(60_000, Math.round(this.backoffMs * 1.8))
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      this.launch()
    }, delay)
  }
}

export function sshSpecFingerprint(spec: SshConnectionSpec | null): string {
  if (!spec) return ''
  return JSON.stringify([
    spec.useConfigHostDirectly,
    spec.configHost ?? '',
    spec.host,
    spec.port,
    spec.username ?? '',
    spec.identityFile ?? '',
    spec.identityFileNone ?? false,
    spec.identityAgent ?? '',
    spec.identitiesOnly ?? false,
    spec.jumpHost ?? '',
    spec.proxyCommand ?? ''
  ])
}
