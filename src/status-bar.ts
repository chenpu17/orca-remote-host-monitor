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

function formatPercent(value: number | null | undefined, limit = 100): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—'
  return `${Math.min(limit, Math.max(0, Math.round(value)))}%`
}

// Orca status items are plain text. Widths are in 1/1000 em for Geist with Orca's 0.01em tracking.
const WIDTH: Record<string, number> = {
  0: 673, 1: 394, 2: 629, 3: 623, 4: 625, 5: 636, 6: 603, 7: 534, 8: 614, 9: 603,
  '—': 917, '/': 490, '%': 812
}
const KERN: Record<string, number> = {
  '00': 10, '01': -10, '04': -10, '06': 10, '07': -40,
  10: -10, 11: -40, 12: -10, 14: -20, 16: -10, 17: -20, 18: -20,
  21: -10, 23: -20, 24: -40, 27: -30, 37: -20, 40: -10, 41: -20, 43: -20, 46: -10, 47: -30,
  50: -20, 52: -10, 56: -20, 57: -50, 61: -20, 62: -10, 67: -40, 71: 10, 72: -10, 74: -60,
  77: 20, 78: -10, 81: -20, 87: -20, 90: 10, 91: -10, 94: -10, 96: 10, 97: -40,
  '4%': -20, '7%': 10,
  '1/': -20, '2/': -10, '3/': -30, '5/': -20, '6/': -20, '7/': -60,
  '/0': -20, '/1': -20, '/2': -40, '/3': -40, '/4': -80, '/5': -10, '/6': -20, '/8': -20, '/9': -20
}

function numberWidth(text: string): number {
  let width = 0
  for (let i = 0; i < text.length; i++) {
    width += (WIDTH[text[i]!] ?? 0) + (KERN[text.slice(i, i + 2)] ?? 0)
  }
  return width
}

const SPACES: [number, string][] = [
  [1010, '\u2003'], [673, '\u2007'], [510, '\u2002'], [343, '\u2004'], [260, '\u2005'],
  [210, '\u2009'], [177, '\u2006'], [73, '\u200a'], [0, '']
]

// Three spaces cover the useful gaps without approaching Orca's 64-character limit.
const PADDING = SPACES.flatMap(([a, first], i) =>
  SPACES.slice(i).flatMap(([b, second], j) =>
    SPACES.slice(i + j).map(([c, third]) => ({ width: a + b + c, text: first + second + third }))
  )
)

function gap(width: number) {
  return PADDING.reduce((best, entry) =>
    Math.abs(entry.width - width) < Math.abs(best.width - width) ? entry : best
  )
}

const CPU_SLOT = 2288
const PAIR_WIDTH = 4580 // Excludes the two fixed symbols and their hair spaces.

function compactMetrics(host: HostSnapshot): string {
  const cpu = formatPercent(host.metrics?.cpu?.percent, 99)
  const mem = formatPercent(host.metrics?.memory?.usedPercent, 99)
  const cpuWidth = numberWidth(cpu)
  const middle = gap(CPU_SLOT - cpuWidth)
  const end = gap(PAIR_WIDTH - cpuWidth - middle.width - numberWidth(mem))
  return `▣\u200a${cpu}${middle.text}▥\u200a${mem}${end.text}`
}

function remotePosition(index: number, count: number): string {
  const position = `${index}/${count}`
  const target = 2 * String(count).length * WIDTH['0']! + WIDTH['/']! + 100
  return gap(target - numberWidth(position)).text + position
}

function tooltipHost(host: HostSnapshot, nameLimit = 18): string {
  const name = host.name.length > nameLimit ? `${host.name.slice(0, nameLimit - 1)}…` : host.name
  const cpu = host.metrics?.cpu
  const cpuText = (cpu?.estimated ? '≈' : '') + formatPercent(cpu?.percent)
  const memory = formatPercent(host.metrics?.memory?.usedPercent)
  const disk = host.metrics?.disk ? ` · DSK ${formatPercent(host.metrics.disk.usedPercent)}` : ''
  return `${name}  CPU ${cpuText} · MEM ${memory}${disk}`
}

const HOST_SEPARATOR = '│'

export function buildStatusBarSummary(
  snapshot: FleetSnapshot,
  activeIndex: number = 0
): StatusBarSummary {
  const localHost = snapshot.hosts.find((h) => h.kind === 'local') ?? null
  const remoteHosts = snapshot.hosts.filter(
    (h) => h.kind !== 'local' && h.connectionState === 'connected'
  )
  if (remoteHosts.length === 0) {
    if (localHost) {
      const totalRemoteCount = snapshot.hosts.length - 1
      const offline = totalRemoteCount > 0 ? HOST_SEPARATOR + remotePosition(0, totalRemoteCount) : ''
      return {
        text: (compactMetrics(localHost) + offline).slice(0, 64),
        tone: maxPercentForHost(localHost) >= 90 ? 'danger' : 'neutral',
        tooltip: tooltipHost(localHost, 180)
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

  const remotePart = `${remotePosition(idx + 1, remoteHosts.length)}\u2009${compactMetrics(current)}`
  const text = localHost ? compactMetrics(localHost) + HOST_SEPARATOR + remotePart : remotePart

  const lines: string[] = []
  if (localHost) lines.push(`• ${tooltipHost(localHost)}`)

  for (let i = 0; i < remoteHosts.length; i += 1) {
    const host = remoteHosts[i]!
    const marker = i === idx ? '▸' : ' '
    const line = `${marker} ${i + 1}. ${tooltipHost(host)}`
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
