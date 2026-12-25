import type { FleetSnapshot, HostSnapshot } from './protocol.ts'

export type StatusBarTone = 'neutral' | 'accent' | 'success' | 'warning' | 'danger'

export type StatusBarSummary = {
  text: string
  tone: StatusBarTone
  tooltip: string
}

function maxPercentForHost(host: HostSnapshot): number {
  if (!host.metrics) return 0
  return Math.max(
    host.metrics.cpu?.percent ?? 0,
    host.metrics.memory?.usedPercent ?? 0,
    host.metrics.disk?.usedPercent ?? 0
  )
}

function roundInt(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—'
  return `${Math.round(value)}%`
}

function cpuText(host: HostSnapshot): string {
  const cpu = host.metrics?.cpu
  return (cpu?.estimated ? '≈' : '') + roundInt(cpu?.percent)
}

export function buildStatusBarSummary(
  snapshot: FleetSnapshot,
  activeIndex: number = 0
): StatusBarSummary {
  const localHost = snapshot.hosts.find((h) => h.kind === 'local') ?? null
  const remoteHosts = snapshot.hosts.filter(
    (h) => h.kind !== 'local' && h.connectionState === 'connected'
  )
  const totalRemoteCount = snapshot.hosts.filter((h) => h.kind !== 'local').length

  const localPart = localHost
    ? `${cpuText(localHost)}·${roundInt(localHost.metrics?.memory?.usedPercent)}`
    : null

  if (remoteHosts.length === 0) {
    const localPeak = localHost ? maxPercentForHost(localHost) : 0
    const tone: StatusBarTone = localPeak >= 90 ? 'danger' : 'neutral'
    if (localPart) {
      const text = totalRemoteCount > 0 ? `${localPart} | 0` : localPart
      const d = localHost?.metrics?.disk ? ` D ${roundInt(localHost.metrics.disk.usedPercent)}` : ''
      const rawTip = `${localHost!.name}: ${localPart}${d}`
      return {
        text: text.slice(0, 64),
        tone,
        tooltip: rawTip.length > 250 ? `${rawTip.slice(0, 249)}…` : rawTip
      }
    }
    return {
      text: `0/${snapshot.totalCount}`,
      tone: 'neutral',
      tooltip: 'Remote Host Monitor — no connected remote hosts'
    }
  }

  const idx = ((activeIndex % remoteHosts.length) + remoteHosts.length) % remoteHosts.length
  const current = remoteHosts[idx]!
  const hostPeak = maxPercentForHost(current)
  const localPeak = localHost ? maxPercentForHost(localHost) : 0
  const tone: StatusBarTone =
    hostPeak >= 88 || localPeak >= 92
      ? 'danger'
      : hostPeak >= 72 || current.probeMode === 'error'
        ? 'warning'
        : 'neutral'

  const cpu = cpuText(current)
  const mem = roundInt(current.metrics?.memory?.usedPercent)
  const remotePart = `${remoteHosts.length}·${idx + 1} ${cpu}·${mem}`
  const text = localPart ? `${localPart} | ${remotePart}` : remotePart

  const lines: string[] = []
  if (localHost) {
    const lc = cpuText(localHost)
    const lm = roundInt(localHost.metrics?.memory?.usedPercent)
    const ld = localHost.metrics?.disk ? ` D ${roundInt(localHost.metrics.disk.usedPercent)}` : ''
    const shortLocal = localHost.name.length > 18 ? `${localHost.name.slice(0, 17)}…` : localHost.name
    lines.push(`• ${shortLocal} ${lc}·${lm}${ld}`)
  }

  for (let i = 0; i < remoteHosts.length; i += 1) {
    const host = remoteHosts[i]!
    const c = cpuText(host)
    const m = roundInt(host.metrics?.memory?.usedPercent)
    const d = host.metrics?.disk ? ` D ${roundInt(host.metrics.disk.usedPercent)}` : ''
    const shortName = host.name.length > 18 ? `${host.name.slice(0, 17)}…` : host.name
    const marker = i === idx ? '▸' : ' '
    const line = `${marker} ${i + 1}. ${shortName} ${c}·${m}${d}`
    if (i === idx) lines.unshift(line)
    else lines.push(line)
  }

  let tooltip = lines.join('\n')
  if (tooltip.length > 250) {
    tooltip = `${tooltip.slice(0, 249)}…`
  }

  return {
    text: text.slice(0, 64),
    tone,
    tooltip: tooltip || 'Remote Host Monitor'
  }
}
