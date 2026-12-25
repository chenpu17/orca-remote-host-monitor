import type { FleetSnapshot, FleetSnapshotChunk, HostHistoryPoint, HostSnapshot } from '../src/protocol'

type ViewMode = 'bars' | 'rings'

const VIEW_MODE_KEY = 'rhm.viewMode'
// With no live samples, only discovery publishes snapshots (12 s interval, up to 8 s per query).
const MIN_SNAPSHOT_TIMEOUT_MS = 30_000
const GITHUB_REPO_URL = 'https://github.com/chenpu17/orca-remote-host-monitor'
const RING_RADIUS = 17
const RING_CIRC = 2 * Math.PI * RING_RADIUS

const isZh = (orca.locale || navigator.language || '').toLowerCase().startsWith('zh')

const copy = isZh
  ? {
      title: '远程主机监控',
      compactTitle: '主机',
      probeFailed: '探测请求失败，请重试。',
      authFailed: 'SSH 认证失败，请检查密钥或账号。',
      hostKeyFailed: 'SSH 主机密钥验证失败，请核对主机身份。',
      probeTimeout: '未收到采样数据，请检查连接。',
      onlineSummary: (on: number, total: number) => `${on}/${total} 在线`,
      offlineSection: (n: number) => `离线 / 未连接 (${n})`,
      barsTitle: '进度条视图',
      ringsTitle: '圆环视图',
      refreshTitle: '立即刷新',
      probeAction: '尝试探测',
      probingAction: '探测中…',
      retryAction: '重试',
      badgeRemote: '远程',
      badgeSsh: 'SSH',
      badgeLocal: '本机',
      justNow: '刚刚',
      secAgo: (s: number) => `${s}s`,
      minAgo: (m: number) => `${m}m`,
      loadLabel: '负载 (1/5/15m)',
      coresLabel: 'CPU 核数',
      memoryLabel: '内存用量',
      uptimeLabel: '运行时长',
      diskMounts: '磁盘分区',
      historyLabel: '近期趋势',
      estimatedCpu: '≈CPU 表示按一分钟负载和核数估算的使用率。',
      stale: '已过期',
      paused: '监控数据已过期，等待恢复更新。',
      degraded: '暂时无法获取远程主机列表，正在重试。',
      coresShort: (n: number) => `${n}核`,
      cpuTip: (n: number, est: boolean) => `${n} 核${est ? '（按负载估算）' : ''}`,
      fallbackBadge: '仅 CPU/内存',
      fallbackHintRow: '配置 SSH 免密登录以采集磁盘与网络',
      waiting: '采集中…',
      noDiskNet:
        '当前通过 Orca 诊断通道采集（仅含 CPU 与内存）。为该主机配置 SSH 公钥免密登录（如 ssh-copy-id）后，将自动展示磁盘与网络。',
      emptyTitle: '未发现远程主机',
      emptyDesc: '在 Orca 中连接远程服务器或配置 SSH 主机后，这里会自动展示实时资源占用。',
      errorTitle: '暂时无法获取主机状态',
      starLabel: '点星支持',
      starTitle: '在 GitHub 上给本项目点个 Star'
    }
  : {
      title: 'Remote Hosts',
      compactTitle: 'Hosts',
      probeFailed: 'Probe request failed. Try again.',
      authFailed: 'SSH authentication failed. Check the key or account.',
      hostKeyFailed: 'SSH host key verification failed. Verify the host identity.',
      probeTimeout: 'No samples received. Check the connection.',
      onlineSummary: (on: number, total: number) => `${on}/${total} online`,
      offlineSection: (n: number) => `Offline (${n})`,
      barsTitle: 'Progress bars',
      ringsTitle: 'Ring gauges',
      refreshTitle: 'Refresh now',
      probeAction: 'Probe',
      probingAction: 'Probing…',
      retryAction: 'Retry',
      badgeRemote: 'Remote',
      badgeSsh: 'SSH',
      badgeLocal: 'Local',
      justNow: 'now',
      secAgo: (s: number) => `${s}s`,
      minAgo: (m: number) => `${m}m`,
      loadLabel: 'Load (1/5/15m)',
      coresLabel: 'CPU Cores',
      memoryLabel: 'Memory',
      uptimeLabel: 'Uptime',
      diskMounts: 'Disk Mounts',
      historyLabel: 'Recent Trend',
      estimatedCpu: '≈CPU is estimated from the one-minute load and core count.',
      stale: 'Stale',
      paused: 'Data is stale. Waiting for updates.',
      degraded: 'Remote host list unavailable. Retrying…',
      coresShort: (n: number) => `${n}c`,
      cpuTip: (n: number, est: boolean) => `${n} cores${est ? ' (estimated from load)' : ''}`,
      fallbackBadge: 'Basic',
      fallbackHintRow: 'Add SSH key auth for Disk & Network',
      waiting: 'Sampling…',
      noDiskNet:
        'Using Orca diagnostics fallback (CPU & Memory only). Configure SSH key auth (e.g. ssh-copy-id) to enable live Disk & Network.',
      emptyTitle: 'No remote hosts found',
      emptyDesc: 'Connect a Remote Server or SSH host in Orca to observe live CPU, memory, disk, and network.',
      errorTitle: 'Unable to load host status',
      starLabel: 'Star',
      starTitle: 'Star chenpu17/orca-remote-host-monitor on GitHub'
    }

let viewMode: ViewMode = loadLocalFallbackViewMode()
let latestSnapshot: FleetSnapshot | null = null
let pendingChunkBatch: {
  batchId: string
  updatedAt: number
  total: number
  chunks: Map<number, HostSnapshot[]>
} | null = null
const probeRequests = new Set<string>()
const probeErrors = new Set<string>()
const expandedHosts = new Set<string>()
let offlineExpanded = false
let refreshing = false
let lastStructureKey = ''
let nextExpiry = Infinity

function loadLocalFallbackViewMode(): ViewMode {
  try {
    const saved = localStorage.getItem(VIEW_MODE_KEY)
    return saved === 'rings' ? 'rings' : 'bars'
  } catch {
    return 'bars'
  }
}

async function hydrateViewModeFromStorage(): Promise<void> {
  try {
    const saved = await orca.storage.get(VIEW_MODE_KEY)
    if (saved === 'bars' || saved === 'rings') {
      if (saved !== viewMode) {
        viewMode = saved
        updateToolbarState()
        if (latestSnapshot) renderSnapshot(latestSnapshot)
      }
    }
  } catch {
    // Fall back to localStorage value.
  }
}

function saveViewMode(mode: ViewMode): void {
  viewMode = mode
  try {
    localStorage.setItem(VIEW_MODE_KEY, mode)
  } catch {
    // Ignore storage unavailability in opaque fallback frames.
  }
  void orca.storage.set(VIEW_MODE_KEY, mode).catch(() => {})
  updateToolbarState()
  if (latestSnapshot) renderSnapshot(latestSnapshot)
}

function escapeHtml(text: string): string {
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function clampPct(value: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.max(0, Math.min(100, value))
}

function metricLevel(percent: number | null | undefined): 'normal' | 'warn' | 'danger' {
  if (percent === null || percent === undefined || !Number.isFinite(percent)) return 'normal'
  if (percent >= 85) return 'danger'
  if (percent >= 70) return 'warn'
  return 'normal'
}

function formatPercent(percent: number | null | undefined): string {
  if (percent === null || percent === undefined || !Number.isFinite(percent)) return '—'
  return `${Math.round(clampPct(percent))}%`
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B'
  const units = ['B', 'K', 'M', 'G', 'T']
  let val = bytes
  let idx = 0
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024
    idx += 1
  }
  const fixed = val >= 100 ? val.toFixed(0) : val.toFixed(1)
  return `${fixed.replace(/\.0$/, '')}${units[idx]}`
}

function formatRate(bytesPerSec: number): string {
  if (!Number.isFinite(bytesPerSec) || bytesPerSec <= 0) return '0 B/s'
  if (bytesPerSec < 1024) return `${Math.round(bytesPerSec)} B/s`
  const kb = bytesPerSec / 1024
  if (kb < 1024) return `${kb >= 100 ? Math.round(kb) : kb.toFixed(1).replace(/\.0$/, '')} KB/s`
  const mb = kb / 1024
  if (mb < 1024) return `${mb >= 100 ? Math.round(mb) : mb.toFixed(1).replace(/\.0$/, '')} MB/s`
  const gb = mb / 1024
  return `${gb.toFixed(2)} GB/s`
}

function formatUptime(sec: number | null): string {
  if (sec === null || !Number.isFinite(sec)) return '—'
  const days = Math.floor(sec / 86400)
  const hours = Math.floor((sec % 86400) / 3600)
  const mins = Math.floor((sec % 3600) / 60)
  if (days > 0) return `${days}d ${hours}h`
  if (hours > 0) return `${hours}h ${mins}m`
  return `${mins}m`
}

function formatFreshness(sampledAt: number | null): string {
  if (!sampledAt) return ''
  const diffSec = Math.max(0, Math.floor((Date.now() - sampledAt) / 1000))
  if (diffSec <= 4) return copy.justNow
  if (diffSec < 60) return copy.secAgo(diffSec)
  return copy.minAgo(Math.floor(diffSec / 60))
}

function hostDotTone(host: HostSnapshot): 'online' | 'warn' | 'danger' | 'offline' {
  if (host.connectionState !== 'connected') return 'offline'
  if (host.probeMode === 'error') return 'danger'
  const peak = Math.max(
    host.metrics?.cpu?.percent ?? 0,
    host.metrics?.memory?.usedPercent ?? 0,
    host.metrics?.disk?.usedPercent ?? 0
  )
  if (peak >= 85) return 'danger'
  if (peak >= 70) return 'warn'
  return 'online'
}

function renderBarRow(
  label: string,
  metric: 'cpu' | 'mem' | 'dsk',
  percent: number | null | undefined,
  meta?: string,
  tooltip?: string
): string {
  const missing = percent === null || percent === undefined || !Number.isFinite(percent)
  const clamped = missing ? 0 : clampPct(percent!)
  const level = metricLevel(percent)
  return `
    <div class="bar-row" data-metric-row="${metric}"${tooltip ? ` title="${escapeHtml(tooltip)}"` : ''}>
      <span class="bar-label">${label}</span>
      <div class="bar-track" role="progressbar" aria-label="${label}" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${Math.round(clamped)}">
        <div class="bar-fill" data-metric="${metric}" data-level="${level}" data-missing="${missing}" style="width: ${clamped.toFixed(1)}%"></div>
      </div>
      <span class="bar-pct" data-level="${level}" data-missing="${missing}">${formatPercent(percent)}</span>
      <span class="bar-meta">${meta ? escapeHtml(meta) : ''}</span>
    </div>
  `
}

function renderRingCell(label: string, metric: 'cpu' | 'mem' | 'dsk', percent: number | null | undefined): string {
  const missing = percent === null || percent === undefined || !Number.isFinite(percent)
  const clamped = missing ? 0 : clampPct(percent!)
  const level = metricLevel(percent)
  const offset = RING_CIRC * (1 - clamped / 100)
  return `
    <div class="ring-cell" data-metric-ring="${metric}">
      <div class="ring-wrap">
        <svg class="ring-svg" viewBox="0 0 44 44">
          <circle class="ring-track" cx="22" cy="22" r="${RING_RADIUS}" />
          <circle class="ring-arc" data-metric="${metric}" data-level="${level}" cx="22" cy="22" r="${RING_RADIUS}" stroke-dasharray="${RING_CIRC.toFixed(2)}" stroke-dashoffset="${missing ? RING_CIRC.toFixed(2) : offset.toFixed(2)}" style="opacity: ${missing ? 0 : 1}" />
        </svg>
        <span class="ring-value">${formatPercent(percent)}</span>
      </div>
      <span class="ring-label">${label}</span>
    </div>
  `
}

function renderNetworkRow(host: HostSnapshot): string {
  const net = host.metrics?.network
  if (!net) return ''

  const rxIdle = net.rxBytesPerSec < 128
  const txIdle = net.txBytesPerSec < 128
  return `
    <div class="net-row">
      <span class="bar-label">NET</span>
      <div class="net-values">
        <span class="net-pair">
          <span class="net-item" data-net="rx" data-idle="${rxIdle}"><span class="net-arrow-rx">↓</span><span class="net-rate">${formatRate(net.rxBytesPerSec)}</span></span>
          <span class="net-item" data-net="tx" data-idle="${txIdle}"><span class="net-arrow-tx">↑</span><span class="net-rate">${formatRate(net.txBytesPerSec)}</span></span>
        </span>
      </div>
    </div>
  `
}

function renderFallbackHintRow(host: HostSnapshot): string {
  return `
    <button type="button" class="fallback-hint-row" data-action="toggle-host" data-host-id="${escapeHtml(host.id)}">
      <span class="fallback-hint-tags">DSK · NET</span>
      <span class="fallback-hint-text">${copy.fallbackHintRow}</span>
    </button>
  `
}

function buildSparklinePoints(history: HostHistoryPoint[], key: 'cpu' | 'mem', width: number, height: number): string {
  const valid = history
    .map((p, i) => ({ x: history.length <= 1 ? width : (i / (history.length - 1)) * width, v: p[key] }))
    .filter((pt): pt is { x: number; v: number } => pt.v !== null && Number.isFinite(pt.v))
  if (valid.length < 2) return ''
  return valid
    .map((pt) => {
      const y = height - 4 - (clampPct(pt.v) / 100) * (height - 8)
      return `${pt.x.toFixed(1)},${y.toFixed(1)}`
    })
    .join(' ')
}

function renderHostDetails(host: HostSnapshot): string {
  const m = host.metrics
  const loadText =
    m?.cpu?.load1m !== null && m?.cpu?.load1m !== undefined
      ? [m.cpu.load1m, m.cpu.load5m, m.cpu.load15m]
          .filter((v): v is number => v !== null && v !== undefined && Number.isFinite(v))
          .map((v) => v.toFixed(2))
          .join(' / ')
      : '—'
  const coresText = m?.cpu?.cores ? String(m.cpu.cores) : '—'
  const memText = m?.memory
    ? `${formatBytes(m.memory.usedBytes)} / ${formatBytes(m.memory.totalBytes)}${
        m.memory.swapTotalBytes
          ? ` · Swap ${formatBytes(m.memory.swapUsedBytes ?? 0)}/${formatBytes(m.memory.swapTotalBytes)}`
          : ''
      }`
    : '—'
  const uptimeText = formatUptime(m?.uptimeSec ?? null)

  const cpuPts = buildSparklinePoints(host.history, 'cpu', 240, 36)
  const memPts = buildSparklinePoints(host.history, 'mem', 240, 36)
  const sparklineHtml =
    cpuPts || memPts
      ? `
        <div class="sparkline-box">
          <div class="sparkline-header">
            <span>${copy.historyLabel}</span>
            <span class="sparkline-legend">
              <span><i class="legend-dot" style="background: var(--bar-normal-cpu)"></i>CPU</span>
              <span><i class="legend-dot" style="background: var(--bar-normal-mem)"></i>MEM</span>
            </span>
          </div>
          <svg class="sparkline-svg" viewBox="0 0 240 36" preserveAspectRatio="none">
            ${memPts ? `<polyline fill="none" stroke="var(--bar-normal-mem)" stroke-width="1.4" stroke-opacity="0.75" points="${memPts}" />` : ''}
            ${cpuPts ? `<polyline fill="none" stroke="var(--bar-normal-cpu)" stroke-width="1.5" points="${cpuPts}" />` : ''}
          </svg>
        </div>
      `
      : ''

  const mounts = m?.disk?.mounts ?? []
  const mountsHtml =
    mounts.length > 0
      ? `
        <div class="mounts-list">
          <span class="detail-k">${copy.diskMounts}</span>
          ${mounts
            .slice(0, 6)
            .map((mt) => {
              const pct = clampPct(mt.usedPercent)
              const lvl = metricLevel(pct)
              return `
                <div class="mount-row">
                  <span class="mount-path" title="${escapeHtml(mt.filesystem)} → ${escapeHtml(mt.mount)}">${escapeHtml(mt.mount)}</span>
                  <div class="bar-track">
                    <div class="bar-fill" data-metric="dsk" data-level="${lvl}" style="width: ${pct.toFixed(1)}%"></div>
                  </div>
                  <span class="mount-size">${formatBytes(mt.usedBytes)}/${formatBytes(mt.totalBytes)}</span>
                </div>
              `
            })
            .join('')}
        </div>
      `
      : ''

  const noteText =
    host.probeMode === 'orca-fallback'
      ? copy.noDiskNet
      : host.probeMode === 'error'
        ? host.note
        : null

  return `
    <div class="host-details">
      <div class="detail-kv-grid">
        <div class="detail-kv">
          <span class="detail-k">${copy.memoryLabel}</span>
          <span class="detail-v" title="${escapeHtml(memText)}">${escapeHtml(memText)}</span>
        </div>
        <div class="detail-kv">
          <span class="detail-k">${copy.coresLabel}</span>
          <span class="detail-v">${escapeHtml(coresText)}</span>
        </div>
        <div class="detail-kv">
          <span class="detail-k">${copy.loadLabel}</span>
          <span class="detail-v">${escapeHtml(loadText)}</span>
        </div>
        <div class="detail-kv">
          <span class="detail-k">${copy.uptimeLabel}</span>
          <span class="detail-v">${escapeHtml(uptimeText)}</span>
        </div>
      </div>
      ${m?.cpu?.estimated ? `<div class="host-note">${copy.estimatedCpu}</div>` : ''}
      ${sparklineHtml}
      ${mountsHtml}
      ${noteText ? `<div class="host-note">${escapeHtml(noteText)}</div>` : ''}
    </div>
  `
}

function isFallbackOnlyHost(host: HostSnapshot): boolean {
  return host.probeMode === 'orca-fallback' && !host.metrics?.disk && !host.metrics?.network
}

function renderHostCard(host: HostSnapshot): string {
  const expanded = expandedHosts.has(host.id)
  const tone = hostDotTone(host)
  const m = host.metrics

  const kindBadge =
    host.kind === 'local'
      ? `<span class="badge">${copy.badgeLocal}</span>`
      : host.probeMode === 'orca-fallback'
        ? `<span class="badge" title="${escapeHtml(copy.noDiskNet)}">${copy.fallbackBadge}</span>`
        : host.kind === 'ssh'
          ? `<span class="badge">${copy.badgeSsh}</span>`
          : ''

  const cpuLabel = m?.cpu?.estimated ? '≈CPU' : 'CPU'
  const freshness = hostAge(host)
  const cpuMeta = m?.cpu?.cores ? copy.coresShort(m.cpu.cores) : ''
  const memMeta = m?.memory ? `${formatBytes(m.memory.usedBytes)}/${formatBytes(m.memory.totalBytes)}` : ''
  const dskMeta = m?.disk ? `${formatBytes(m.disk.usedBytes)}/${formatBytes(m.disk.totalBytes)}` : ''
  const cpuTip = m?.cpu?.cores ? copy.cpuTip(m.cpu.cores, m.cpu.estimated) : undefined
  const memTip = m?.memory ? `${formatBytes(m.memory.usedBytes)} / ${formatBytes(m.memory.totalBytes)}` : undefined
  const dskTip = m?.disk ? `${m.disk.mount}: ${formatBytes(m.disk.usedBytes)} / ${formatBytes(m.disk.totalBytes)}` : undefined
  const isFallbackOnly = isFallbackOnlyHost(host)

  const bodyHtml =
    viewMode === 'rings'
      ? `
        <div class="metrics-rings">
          <div class="rings-grid" data-cols="${isFallbackOnly ? '2' : '3'}">
            ${renderRingCell(cpuLabel, 'cpu', m?.cpu?.percent)}
            ${renderRingCell('MEM', 'mem', m?.memory?.usedPercent)}
            ${isFallbackOnly ? '' : renderRingCell('DSK', 'dsk', m?.disk?.usedPercent)}
          </div>
          ${isFallbackOnly ? renderFallbackHintRow(host) : renderNetworkRow(host)}
        </div>
      `
      : `
        <div class="metrics-bars">
          ${renderBarRow(cpuLabel, 'cpu', m?.cpu?.percent, cpuMeta, cpuTip)}
          ${renderBarRow('MEM', 'mem', m?.memory?.usedPercent, memMeta, memTip)}
          ${
            isFallbackOnly
              ? renderFallbackHintRow(host)
              : `${renderBarRow('DSK', 'dsk', m?.disk?.usedPercent, dskMeta, dskTip)}${renderNetworkRow(host)}`
          }
        </div>
      `

  return `
    <section class="host-card" data-host-id="${escapeHtml(host.id)}" data-state="${host.connectionState}" data-expanded="${expanded}">
      <button type="button" class="host-head" data-action="toggle-host" data-host-id="${escapeHtml(host.id)}" aria-expanded="${expanded}">
        <div class="host-head-left">
          <span class="status-dot" data-tone="${tone}"></span>
          <span class="host-name" title="${escapeHtml(host.name)}">${escapeHtml(host.name)}</span>
          ${kindBadge}
        </div>
        <div class="host-head-right">
          <span class="freshness-text" data-sampled-at="${m ? host.sampledAt : 0}">${escapeHtml(freshness)}</span>
          <svg class="chevron" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round">
            <path d="M6 4l4 4-4 4" />
          </svg>
        </div>
      </button>
      ${bodyHtml}
      ${expanded ? renderHostDetails(host) : ''}
    </section>
  `
}

function probeErrorText(reason: string): string {
  if (/permission denied|no more authentication methods/i.test(reason)) return copy.authFailed
  if (/host key verification failed/i.test(reason)) return copy.hostKeyFailed
  if (/SSH stream stalled/i.test(reason)) return copy.probeTimeout
  return reason || copy.probeFailed
}

function renderOfflineRow(host: HostSnapshot): string {
  const kindLabel = host.kind === 'remote-server' ? copy.badgeRemote : copy.badgeSsh
  const isProbing = probeRequests.has(host.id) || (host.probeMode === 'probing' && !probeErrors.has(host.id))
  const isError = !isProbing && (host.probeMode === 'error' || probeErrors.has(host.id))
  const reason = probeErrors.has(host.id) ? copy.probeFailed : host.note ?? ''
  const dotTone = isError ? 'danger' : 'offline'
  const btnLabel = isProbing ? copy.probingAction : isError ? copy.retryAction : copy.probeAction
  return `
    <div class="offline-item" data-host-id="${escapeHtml(host.id)}">
      <div class="offline-row">
        <div class="offline-row-left">
          <span class="status-dot" data-tone="${dotTone}"></span>
          <span class="offline-row-name" title="${escapeHtml(host.name)}">${escapeHtml(host.name)}</span>
          <span class="badge">${kindLabel}</span>
        </div>
        ${
          host.hasSshTarget
            ? `<button type="button" class="probe-btn" data-action="probe-host" data-host-id="${escapeHtml(host.id)}" aria-label="${btnLabel} · ${escapeHtml(host.name)}" aria-busy="${isProbing}"${isProbing ? ' disabled' : ''}>${btnLabel}</button>`
            : ''
        }
      </div>
      ${isError ? `<div class="offline-note" role="status" title="${escapeHtml(reason)}">${escapeHtml(probeErrorText(reason))}</div>` : ''}
    </div>
  `
}

function computeStructureKey(onlineHosts: HostSnapshot[], offlineHosts: HostSnapshot[]): string {
  const onlineKey = onlineHosts
    .map(
      (h) =>
        `${h.id}:${h.name}:${h.kind}:${h.probeMode}:${h.metrics?.cpu?.estimated ? 1 : 0}:${isFallbackOnlyHost(h) ? 'fb' : 'full'}:${
          h.metrics?.network ? 'n' : '0'
        }:${expandedHosts.has(h.id) ? '1' : '0'}`
    )
    .join('|')
  const offlineKey = JSON.stringify(offlineHosts.map((h) => [
    h.id, h.name, h.hasSshTarget, h.probeMode, h.note, probeRequests.has(h.id), probeErrors.has(h.id)
  ]))
  return `${viewMode}#${offlineExpanded ? '1' : '0'}#${onlineKey}#${offlineKey}`
}

function patchMetricBar(
  card: Element,
  metric: 'cpu' | 'mem' | 'dsk',
  percent: number | null | undefined,
  meta: string,
  tooltip?: string
): void {
  const row = card.querySelector<HTMLElement>(`[data-metric-row="${metric}"]`)
  if (!row) return
  if (tooltip) row.title = tooltip
  else row.removeAttribute('title')

  const missing = percent === null || percent === undefined || !Number.isFinite(percent)
  const clamped = missing ? 0 : clampPct(percent!)
  const level = metricLevel(percent)

  const track = row.querySelector<HTMLElement>('.bar-track')
  if (track) track.setAttribute('aria-valuenow', String(Math.round(clamped)))

  const fill = row.querySelector<HTMLElement>('.bar-fill')
  if (fill) {
    fill.style.width = `${clamped.toFixed(1)}%`
    fill.dataset.level = level
    fill.dataset.missing = String(missing)
  }

  const pctEl = row.querySelector<HTMLElement>('.bar-pct')
  if (pctEl) {
    pctEl.textContent = formatPercent(percent)
    pctEl.dataset.level = level
    pctEl.dataset.missing = String(missing)
  }

  const metaEl = row.querySelector<HTMLElement>('.bar-meta')
  if (metaEl) metaEl.textContent = meta
}

function patchMetricRing(card: Element, metric: 'cpu' | 'mem' | 'dsk', percent: number | null | undefined): void {
  const cell = card.querySelector<HTMLElement>(`[data-metric-ring="${metric}"]`)
  if (!cell) return
  const missing = percent === null || percent === undefined || !Number.isFinite(percent)
  const clamped = missing ? 0 : clampPct(percent!)
  const level = metricLevel(percent)
  const offset = RING_CIRC * (1 - clamped / 100)

  const arc = cell.querySelector<SVGCircleElement>('.ring-arc')
  if (arc) {
    arc.dataset.level = level
    arc.setAttribute('stroke-dashoffset', missing ? RING_CIRC.toFixed(2) : offset.toFixed(2))
    arc.style.opacity = missing ? '0' : '1'
  }
  const valEl = cell.querySelector<HTMLElement>('.ring-value')
  if (valEl) valEl.textContent = formatPercent(percent)
}

function patchOnlineCardsInPlace(content: HTMLElement, onlineHosts: HostSnapshot[]): boolean {
  const cards = content.querySelectorAll<HTMLElement>('.host-card')
  if (cards.length !== onlineHosts.length) return false

  for (let i = 0; i < onlineHosts.length; i += 1) {
    const host = onlineHosts[i]!
    const card = cards[i]!
    if (card.dataset.hostId !== host.id) return false

    const dot = card.querySelector<HTMLElement>('.status-dot')
    if (dot) dot.dataset.tone = hostDotTone(host)

    const freshEl = card.querySelector<HTMLElement>('.freshness-text')
    if (freshEl) {
      freshEl.dataset.sampledAt = String(host.metrics ? host.sampledAt : 0)
      freshEl.textContent = hostAge(host)
    }

    const m = host.metrics
    const cpuMeta = m?.cpu?.cores ? copy.coresShort(m.cpu.cores) : ''
    const memMeta = m?.memory ? `${formatBytes(m.memory.usedBytes)}/${formatBytes(m.memory.totalBytes)}` : ''
    const dskMeta = m?.disk ? `${formatBytes(m.disk.usedBytes)}/${formatBytes(m.disk.totalBytes)}` : ''
    const cpuTip = m?.cpu?.cores ? copy.cpuTip(m.cpu.cores, m.cpu.estimated) : undefined
    const memTip = m?.memory ? `${formatBytes(m.memory.usedBytes)} / ${formatBytes(m.memory.totalBytes)}` : undefined
    const dskTip = m?.disk
      ? `${m.disk.mount}: ${formatBytes(m.disk.usedBytes)} / ${formatBytes(m.disk.totalBytes)}`
      : undefined

    if (viewMode === 'rings') {
      patchMetricRing(card, 'cpu', m?.cpu?.percent)
      patchMetricRing(card, 'mem', m?.memory?.usedPercent)
      patchMetricRing(card, 'dsk', m?.disk?.usedPercent)
    } else {
      patchMetricBar(card, 'cpu', m?.cpu?.percent, cpuMeta, cpuTip)
      patchMetricBar(card, 'mem', m?.memory?.usedPercent, memMeta, memTip)
      patchMetricBar(card, 'dsk', m?.disk?.usedPercent, dskMeta, dskTip)
    }

    if (m?.network) {
      const rxEl = card.querySelector<HTMLElement>('[data-net="rx"]')
      if (rxEl) {
        rxEl.dataset.idle = String(m.network.rxBytesPerSec < 128)
        const rate = rxEl.querySelector<HTMLElement>('.net-rate')
        if (rate) rate.textContent = formatRate(m.network.rxBytesPerSec)
      }
      const txEl = card.querySelector<HTMLElement>('[data-net="tx"]')
      if (txEl) {
        txEl.dataset.idle = String(m.network.txBytesPerSec < 128)
        const rate = txEl.querySelector<HTMLElement>('.net-rate')
        if (rate) rate.textContent = formatRate(m.network.txBytesPerSec)
      }
    }

    if (expandedHosts.has(host.id)) {
      const existingDetails = card.querySelector('.host-details')
      if (existingDetails) {
        existingDetails.outerHTML = renderHostDetails(host)
      }
    }
  }
  return true
}

function hostAge(host: HostSnapshot): string {
  if (!host.sampledAt) return copy.waiting
  return host.metrics ? formatFreshness(host.sampledAt) : copy.stale
}

function refreshAges(): void {
  if (!latestSnapshot || document.hidden) return
  if (Date.now() >= nextExpiry) {
    renderSnapshot(latestSnapshot)
    return
  }
  for (const label of document.querySelectorAll<HTMLElement>('.freshness-text')) {
    const at = Number(label.dataset.sampledAt)
    if (!at) continue
    const text = formatFreshness(at)
    if (text !== label.textContent) label.textContent = text
  }
}

function acceptSnapshot(snapshot: FleetSnapshot | null): void {
  if (!snapshot) return
  if (latestSnapshot && snapshot.updatedAt < latestSnapshot.updatedAt) return
  latestSnapshot = snapshot
  for (const id of probeErrors) {
    if (!snapshot.hosts.some((host) => host.id === id && host.connectionState === 'disconnected')) {
      probeErrors.delete(id)
    }
  }
  renderSnapshot(snapshot)
}

function renderSnapshot(snapshot: FleetSnapshot): void {
  const pill = document.getElementById('online-pill')
  const content = document.getElementById('content')
  if (!pill || !content) return

  const now = Date.now()
  const staleAfter = snapshot.staleAfterMs ?? Math.max(15_000, (snapshot.settings.pollIntervalSec || 3) * 3000 + 5000)
  const snapshotTimeout = Math.max(MIN_SNAPSHOT_TIMEOUT_MS, staleAfter)
  const silent = now - snapshot.updatedAt > snapshotTimeout
  nextExpiry = silent ? Infinity : snapshot.updatedAt + snapshotTimeout + 1
  const warning = document.getElementById('monitor-warning')
  if (warning) {
    const text = silent ? copy.paused : snapshot.discoveryDegraded ? copy.degraded : ''
    const visible = snapshot.hosts.length > 0 && Boolean(text)
    if (warning.textContent !== text) warning.textContent = text
    warning.hidden = !visible
  }
  pill.textContent = silent ? copy.stale : copy.onlineSummary(snapshot.onlineCount, snapshot.totalCount)

  if (snapshot.hosts.length === 0) {
    lastStructureKey = 'empty'
    content.innerHTML = `
      <div class="empty-state">
        <p class="empty-title">${snapshot.discoveryDegraded ? copy.errorTitle : copy.emptyTitle}</p>
        <p class="empty-desc">${snapshot.discoveryDegraded ? copy.degraded : copy.emptyDesc}</p>
      </div>
    `
    return
  }

  const onlineHosts = snapshot.hosts
    .filter((h) => h.connectionState === 'connected')
    .map((host): HostSnapshot => {
      if (silent || (host.metrics && host.sampledAt && now - host.sampledAt > staleAfter)) {
        return { ...host, metrics: null, probeMode: 'error', note: silent ? null : copy.paused }
      }
      if (host.metrics && host.sampledAt) nextExpiry = Math.min(nextExpiry, host.sampledAt + staleAfter + 1)
      return host
    })
  const offlineHosts = snapshot.hosts.filter((h) => h.connectionState !== 'connected')
  const nextStructureKey = computeStructureKey(onlineHosts, offlineHosts)

  // Patch values in place when card structure is unchanged so CSS bar/ring animations stay smooth
  // and keyboard focus / pointer clicks are never disrupted.
  if (nextStructureKey === lastStructureKey && patchOnlineCardsInPlace(content, onlineHosts)) {
    return
  }
  lastStructureKey = nextStructureKey

  const parts: string[] = []
  for (const host of onlineHosts) {
    parts.push(renderHostCard(host))
  }

  if (offlineHosts.length > 0) {
    parts.push(`
      <div class="offline-section">
        <button type="button" class="section-toggle" data-action="toggle-offline" aria-expanded="${offlineExpanded}">
          <svg class="section-chevron" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
            <path d="M6 4l4 4-4 4" />
          </svg>
          <span>${copy.offlineSection(offlineHosts.length)}</span>
        </button>
        ${offlineExpanded ? offlineHosts.map(renderOfflineRow).join('') : ''}
      </div>
    `)
  }

  const scrollTop = content.scrollTop
  content.innerHTML = parts.join('')
  content.scrollTop = scrollTop
}

function updateToolbarState(): void {
  const titleEl = document.getElementById('title')
  const barsBtn = document.getElementById('btn-mode-bars')
  const ringsBtn = document.getElementById('btn-mode-rings')
  const refreshBtn = document.getElementById('btn-refresh')
  if (titleEl) {
    titleEl.textContent = copy.title
    titleEl.dataset.compact = copy.compactTitle
  }
  if (barsBtn) {
    const active = viewMode === 'bars'
    barsBtn.setAttribute('data-active', String(active))
    barsBtn.setAttribute('aria-pressed', String(active))
    barsBtn.setAttribute('title', copy.barsTitle)
    barsBtn.setAttribute('aria-label', copy.barsTitle)
  }
  if (ringsBtn) {
    const active = viewMode === 'rings'
    ringsBtn.setAttribute('data-active', String(active))
    ringsBtn.setAttribute('aria-pressed', String(active))
    ringsBtn.setAttribute('title', copy.ringsTitle)
    ringsBtn.setAttribute('aria-label', copy.ringsTitle)
  }
  if (refreshBtn) {
    refreshBtn.setAttribute('title', copy.refreshTitle)
    refreshBtn.setAttribute('aria-label', copy.refreshTitle)
    refreshBtn.setAttribute('data-spinning', String(refreshing))
  }
  const starBtn = document.getElementById('btn-github-star')
  const starLabel = document.getElementById('github-star-label')
  if (starBtn) {
    starBtn.setAttribute('title', copy.starTitle)
    starBtn.setAttribute('aria-label', copy.starTitle)
  }
  if (starLabel) {
    starLabel.textContent = copy.starLabel
  }
}

function openGitHubRepo(): void {
  if (orca.shell?.openExternal) {
    void orca.shell.openExternal(GITHUB_REPO_URL).catch(() => {})
    return
  }
  window.open(GITHUB_REPO_URL, '_blank', 'noopener,noreferrer')
}

async function triggerRefresh(): Promise<void> {
  if (refreshing) return
  refreshing = true
  updateToolbarState()
  try {
    const snap = await orca.plugin.request('monitor.refreshNow', {}, { timeoutMs: 12_000 })
    acceptSnapshot(snap)
  } catch (err) {
    console.error('Refresh failed:', err)
  } finally {
    refreshing = false
    updateToolbarState()
  }
}

function bindEvents(): void {
  document.getElementById('btn-mode-bars')?.addEventListener('click', () => saveViewMode('bars'))
  document.getElementById('btn-mode-rings')?.addEventListener('click', () => saveViewMode('rings'))
  document.getElementById('btn-refresh')?.addEventListener('click', () => void triggerRefresh())
  document.getElementById('btn-github-star')?.addEventListener('click', () => openGitHubRepo())

  document.getElementById('content')?.addEventListener('click', (event) => {
    const target = (event.target as HTMLElement | null)?.closest<HTMLElement>('[data-action]')
    if (!target) return
    const action = target.dataset.action
    const hostId = target.dataset.hostId

    if (action === 'toggle-host' && hostId) {
      if (expandedHosts.has(hostId)) {
        expandedHosts.delete(hostId)
      } else {
        expandedHosts.add(hostId)
      }
      if (latestSnapshot) renderSnapshot(latestSnapshot)
    } else if (action === 'toggle-offline') {
      offlineExpanded = !offlineExpanded
      if (latestSnapshot) renderSnapshot(latestSnapshot)
    } else if (action === 'probe-host' && hostId) {
      if (probeRequests.has(hostId)) return
      probeErrors.delete(hostId)
      probeRequests.add(hostId)
      if (latestSnapshot) renderSnapshot(latestSnapshot)
      void orca.plugin
        .request('monitor.probeHost', { hostId }, { timeoutMs: 12_000 })
        .then(acceptSnapshot)
        .catch(() => {
          probeErrors.add(hostId)
        })
        .finally(() => {
          probeRequests.delete(hostId)
          if (latestSnapshot) renderSnapshot(latestSnapshot)
        })
    }
  })

  orca.plugin.on('monitor.snapshot', (snapshot) => {
    if (pendingChunkBatch && snapshot.updatedAt >= pendingChunkBatch.updatedAt) pendingChunkBatch = null
    acceptSnapshot(snapshot)
  })

  orca.plugin.on('monitor.snapshotChunk', (chunk: FleetSnapshotChunk) => {
    if (latestSnapshot && chunk.updatedAt < latestSnapshot.updatedAt) return
    if (pendingChunkBatch && chunk.updatedAt < pendingChunkBatch.updatedAt) return
    if (!pendingChunkBatch || pendingChunkBatch.batchId !== chunk.batchId) {
      pendingChunkBatch = {
        batchId: chunk.batchId,
        updatedAt: chunk.updatedAt,
        total: chunk.total,
        chunks: new Map()
      }
    }
    pendingChunkBatch.chunks.set(chunk.index, chunk.hosts)
    if (pendingChunkBatch.chunks.size >= pendingChunkBatch.total) {
      const hosts: HostSnapshot[] = []
      for (let i = 0; i < pendingChunkBatch.total; i += 1) {
        const part = pendingChunkBatch.chunks.get(i)
        if (!part) return
        hosts.push(...part)
      }
      pendingChunkBatch = null
      const assembled: FleetSnapshot = {
        updatedAt: chunk.updatedAt,
        staleAfterMs: chunk.staleAfterMs,
        discoveryDegraded: chunk.discoveryDegraded,
        onlineCount: chunk.onlineCount,
        totalCount: chunk.totalCount,
        settings: chunk.settings,
        hosts
      }
      acceptSnapshot(assembled)
    }
  })

  orca.plugin.on('monitor.ping', ({ nonce }) => {
    if (document.visibilityState !== 'hidden') {
      void orca.plugin.request('monitor.pong', { nonce }, { timeoutMs: 2_000 }).catch(() => {})
    }
  })

  const ageTimer = window.setInterval(refreshAges, 1000)
  document.addEventListener('visibilitychange', refreshAges)
  window.addEventListener('pagehide', () => {
    window.clearInterval(ageTimer)
    document.removeEventListener('visibilitychange', refreshAges)
    void orca.plugin.request('monitor.panelClosed', {}, { timeoutMs: 1_000 }).catch(() => {})
  })
}

async function boot(): Promise<void> {
  updateToolbarState()
  bindEvents()
  void hydrateViewModeFromStorage()

  try {
    const snapshot = await orca.plugin.request('monitor.getSnapshot', {}, { timeoutMs: 12_000 })
    acceptSnapshot(snapshot)
  } catch (err) {
    if (latestSnapshot) return
    const content = document.getElementById('content')
    if (content) {
      const msg = err instanceof Error ? err.message : String(err)
      lastStructureKey = 'error'
      content.innerHTML = `
        <div class="empty-state">
          <p class="empty-title">${copy.errorTitle}</p>
          <p class="empty-desc">${escapeHtml(msg)}</p>
        </div>
      `
    }
  }
}

void boot()
