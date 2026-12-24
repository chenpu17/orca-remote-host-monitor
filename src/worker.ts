import type { OrcaWorkerApi } from 'orca/worker'
import { cleanupTempFiles, discoverHosts, type DiscoveredHost } from './host-discovery.ts'
import { LocalHostCollector } from './local-probe.ts'
import { probeViaOrcaDiagnostics } from './orca-fallback.ts'
import { openMonitorPanel } from './open-panel.ts'
import type {
  FleetSnapshot,
  HostHistoryPoint,
  HostMetrics,
  HostSnapshot,
  MonitorSettings,
  ProbeMode
} from './protocol.ts'
import { SshHostStream, sshSpecFingerprint } from './ssh-probe.ts'
import { buildStatusBarSummary } from './status-bar.ts'

const MAX_HISTORY_POINTS = 36
const DISCOVERY_INTERVAL_MS = 12_000
const STATUS_BAR_ROTATE_MS = 4_000

const DEFAULT_SETTINGS: MonitorSettings = {
  pollIntervalSec: 3,
  showLocalMachine: true,
  probeDisconnectedSsh: false,
  sshHostOverrides: ''
}

type HostRuntimeState = {
  discovered: DiscoveredHost
  probeMode: ProbeMode
  note: string | null
  sampledAt: number | null
  metrics: HostMetrics | null
  history: HostHistoryPoint[]
  stream: SshHostStream | null
  streamFingerprint: string
  sshFailed: boolean
  manualProbeActive: boolean
}

let activeStop: (() => void) | null = null

export default async function activate(orca: OrcaWorkerApi): Promise<void> {
  // Clean up any prior activation before registering new timers/streams.
  if (activeStop) {
    activeStop()
    activeStop = null
  }

  let settings: MonitorSettings = { ...DEFAULT_SETTINGS }
  const hostStates = new Map<string, HostRuntimeState>()
  const localCollector = new LocalHostCollector()
  const disposables: Array<{ dispose(): void }> = []

  let discoveryTimer: ReturnType<typeof setInterval> | null = null
  let pollTimer: ReturnType<typeof setTimeout> | null = null
  let statusBarRotateTimer: ReturnType<typeof setInterval> | null = null
  let pushScheduled: ReturnType<typeof setTimeout> | null = null
  let stopped = false
  let discoveryPromise: Promise<void> | null = null
  let polling = false
  let lastStatusBarJson = ''
  let statusBarHostIndex = 0

  async function loadSettings(): Promise<boolean> {
    try {
      const res = await orca.host.call('settings.get', {})
      const raw = res?.settings ?? {}
      const next: MonitorSettings = {
        pollIntervalSec:
          typeof raw.pollIntervalSec === 'number' && Number.isFinite(raw.pollIntervalSec)
            ? Math.max(2, Math.min(60, Math.round(raw.pollIntervalSec)))
            : DEFAULT_SETTINGS.pollIntervalSec,
        showLocalMachine:
          typeof raw.showLocalMachine === 'boolean'
            ? raw.showLocalMachine
            : DEFAULT_SETTINGS.showLocalMachine,
        probeDisconnectedSsh:
          typeof raw.probeDisconnectedSsh === 'boolean'
            ? raw.probeDisconnectedSsh
            : DEFAULT_SETTINGS.probeDisconnectedSsh,
        sshHostOverrides:
          typeof raw.sshHostOverrides === 'string'
            ? raw.sshHostOverrides
            : DEFAULT_SETTINGS.sshHostOverrides
      }
      const changed = JSON.stringify(next) !== JSON.stringify(settings)
      settings = next
      return changed
    } catch {
      return false
    }
  }

  function appendHistory(state: HostRuntimeState, metrics: HostMetrics, at: number): void {
    const point: HostHistoryPoint = {
      at,
      cpu: metrics.cpu ? metrics.cpu.percent : null,
      mem: metrics.memory ? metrics.memory.usedPercent : null,
      rx: metrics.network ? metrics.network.rxBytesPerSec : null,
      tx: metrics.network ? metrics.network.txBytesPerSec : null
    }
    state.history.push(point)
    if (state.history.length > MAX_HISTORY_POINTS) {
      state.history.splice(0, state.history.length - MAX_HISTORY_POINTS)
    }
  }

  function buildSnapshot(): FleetSnapshot {
    const hosts: HostSnapshot[] = []
    let onlineCount = 0

    for (const state of hostStates.values()) {
      const d = state.discovered
      const effectivelyConnected =
        d.connectionState === 'connected' ||
        (state.probeMode === 'ssh-stream' && state.sampledAt !== null && Date.now() - state.sampledAt < 20_000)

      if (effectivelyConnected) onlineCount += 1

      hosts.push({
        id: d.id,
        name: d.name,
        kind: d.kind,
        connectionState: effectivelyConnected ? 'connected' : 'disconnected',
        probeMode: state.probeMode,
        note: state.note,
        sampledAt: state.sampledAt,
        metrics: state.metrics,
        history: state.history,
        hasSshTarget: Boolean(d.sshSpec),
        environmentId: d.environmentId
      })
    }

    return {
      updatedAt: Date.now(),
      onlineCount,
      totalCount: hosts.length,
      hosts,
      settings
    }
  }

  async function syncStatusBar(snapshot: FleetSnapshot): Promise<void> {
    if (stopped) return
    const summary = buildStatusBarSummary(snapshot, statusBarHostIndex)
    const serialized = JSON.stringify(summary)
    if (serialized === lastStatusBarJson) return
    lastStatusBarJson = serialized
    try {
      await orca.host.call('statusBar.update', {
        id: 'summary',
        text: summary.text,
        tone: summary.tone,
        tooltip: summary.tooltip
      })
    } catch {
      // Non-fatal in headless or older builds.
    }
  }

  function scheduleBroadcast(): void {
    if (stopped || pushScheduled) return
    pushScheduled = setTimeout(() => {
      pushScheduled = null
      if (stopped) return
      const snapshot = buildSnapshot()
      orca.panels.post('monitor.snapshot', snapshot)
      void syncStatusBar(snapshot)
    }, 120)
  }

  function stopStream(state: HostRuntimeState): void {
    if (state.stream) {
      state.stream.dispose()
      state.stream = null
      state.streamFingerprint = ''
    }
  }

  function ensureHostProbing(state: HostRuntimeState): void {
    const d = state.discovered
    if (d.kind === 'local') {
      stopStream(state)
      state.probeMode = 'local'
      return
    }

    const shouldProbeSsh =
      Boolean(d.sshSpec) &&
      (d.connectionState === 'connected' || settings.probeDisconnectedSsh || state.manualProbeActive)

    if (!shouldProbeSsh) {
      stopStream(state)
      if (d.connectionState === 'disconnected') {
        state.probeMode = 'idle'
        state.note = null
        state.sshFailed = false
      }
      return
    }

    const fp = sshSpecFingerprint(d.sshSpec)
    if (state.stream && state.streamFingerprint === fp) {
      state.stream.updateInterval(settings.pollIntervalSec)
      return
    }

    stopStream(state)
    state.sshFailed = false
    const stream = new SshHostStream(d.sshSpec!, settings.pollIntervalSec, {
      onSample: (metrics, sampledAt) => {
        if (stopped) return
        state.metrics = metrics
        state.sampledAt = sampledAt
        state.probeMode = 'ssh-stream'
        state.note = null
        state.sshFailed = false
        appendHistory(state, metrics, sampledAt)
        scheduleBroadcast()
      },
      onError: (reason) => {
        if (stopped) return
        state.sshFailed = true
        if (d.environmentId) {
          // Immediately trigger Orca diagnostics fallback for paired Remote Servers.
          state.note = null
          void pollSingleFallback(state)
        } else {
          state.probeMode = 'error'
          state.note = reason
        }
        scheduleBroadcast()
      }
    })

    state.stream = stream
    state.streamFingerprint = fp
    stream.start()
  }

  async function pollSingleFallback(state: HostRuntimeState): Promise<void> {
    const envId = state.discovered.environmentId
    if (!envId || stopped) return

    // Guard against overwriting an active SSH stream with fallback data.
    if (
      state.probeMode === 'ssh-stream' &&
      !state.sshFailed &&
      state.sampledAt &&
      Date.now() - state.sampledAt < 10_000
    ) {
      return
    }

    const res = await probeViaOrcaDiagnostics(envId)
    if (stopped) return
    if (
      state.probeMode === 'ssh-stream' &&
      !state.sshFailed &&
      state.sampledAt &&
      Date.now() - state.sampledAt < 10_000
    ) {
      return
    }
    if (res.ok) {
      const sampledAt = Date.now()
      state.metrics = res.metrics
      state.sampledAt = sampledAt
      state.probeMode = 'orca-fallback'
      state.note = null
      appendHistory(state, res.metrics, sampledAt)
      scheduleBroadcast()
    } else if (!state.metrics) {
      state.probeMode = 'error'
      state.note = res.message
      scheduleBroadcast()
    }
  }

  async function pollFallbacksAndLocal(): Promise<void> {
    if (stopped || polling) return
    polling = true
    try {
      const tasks: Promise<void>[] = []

      for (const state of hostStates.values()) {
        const d = state.discovered
        if (d.kind === 'local') {
          tasks.push(
            localCollector
              .sample()
              .then((metrics) => {
                if (stopped) return
                const now = Date.now()
                state.metrics = metrics
                state.sampledAt = now
                state.probeMode = 'local'
                state.note = null
                appendHistory(state, metrics, now)
              })
              .catch(() => {})
          )
          continue
        }

        if (d.connectionState !== 'connected') continue
        const needsFallback =
          Boolean(d.environmentId) &&
          (!d.sshSpec ||
            state.sshFailed ||
            (state.probeMode !== 'ssh-stream' && (!state.sampledAt || Date.now() - state.sampledAt > 5_000)))
        if (needsFallback) {
          tasks.push(pollSingleFallback(state))
        }
      }

      if (tasks.length > 0) {
        await Promise.all(tasks)
        scheduleBroadcast()
      }
    } finally {
      polling = false
    }
  }

  function scheduleNextPoll(): void {
    if (stopped) return
    if (pollTimer) clearTimeout(pollTimer)
    pollTimer = setTimeout(() => {
      pollTimer = null
      void pollFallbacksAndLocal().finally(() => {
        scheduleNextPoll()
      })
    }, settings.pollIntervalSec * 1000)
  }

  function refreshDiscovery(): Promise<void> {
    if (stopped) return Promise.resolve()
    if (discoveryPromise) return discoveryPromise

    discoveryPromise = (async () => {
      try {
        const discovered = await discoverHosts({
          showLocalMachine: settings.showLocalMachine,
          sshHostOverrides: settings.sshHostOverrides
        })
        if (stopped) return

        const nextIds = new Set(discovered.map((h) => h.id))

        for (const [id, state] of hostStates.entries()) {
          if (!nextIds.has(id)) {
            stopStream(state)
            hostStates.delete(id)
          }
        }

        // Rebuild Map in sorted discovery order while preserving runtime history and streams.
        const reordered = new Map<string, HostRuntimeState>()
        for (const item of discovered) {
          const existing = hostStates.get(item.id)
          if (existing) {
            existing.discovered = item
            reordered.set(item.id, existing)
          } else {
            reordered.set(item.id, {
              discovered: item,
              probeMode: item.kind === 'local' ? 'local' : 'idle',
              note: null,
              sampledAt: null,
              metrics: null,
              history: [],
              stream: null,
              streamFingerprint: '',
              sshFailed: false,
              manualProbeActive: false
            })
          }
        }

        hostStates.clear()
        for (const [id, state] of reordered.entries()) {
          hostStates.set(id, state)
          ensureHostProbing(state)
        }

        scheduleBroadcast()
      } catch (err) {
        orca.log(`Discovery failed: ${err instanceof Error ? err.message : String(err)}`)
      } finally {
        discoveryPromise = null
      }
    })()

    return discoveryPromise
  }

  async function handleSettingsChanged(): Promise<void> {
    const changed = await loadSettings()
    if (!changed || stopped) return
    scheduleNextPoll()
    for (const state of hostStates.values()) {
      ensureHostProbing(state)
    }
    await refreshDiscovery()
    void pollFallbacksAndLocal()
  }

  // Register panel request handlers.
  disposables.push(
    orca.panels.handle('monitor.getSnapshot', async () => {
      if (discoveryPromise) {
        await discoveryPromise
      } else if (hostStates.size === 0) {
        await refreshDiscovery()
      }
      return buildSnapshot()
    })
  )

  disposables.push(
    orca.panels.handle('monitor.refreshNow', async (input) => {
      await loadSettings()
      await refreshDiscovery()
      const targetId = input?.hostId
      for (const state of hostStates.values()) {
        if (targetId && state.discovered.id !== targetId) continue
        if (state.stream) {
          state.stream.restartNow()
        }
      }
      await pollFallbacksAndLocal()
      return buildSnapshot()
    })
  )

  disposables.push(
    orca.panels.handle('monitor.probeHost', async ({ hostId }) => {
      const state = hostStates.get(hostId)
      if (state) {
        state.manualProbeActive = true
        ensureHostProbing(state)
        if (state.discovered.environmentId && !state.discovered.sshSpec) {
          await pollSingleFallback(state)
        }
      }
      return buildSnapshot()
    })
  )

  // Register commands.
  disposables.push(
    orca.commands.register('open-monitor', async () => {
      await openMonitorPanel()
    })
  )

  disposables.push(
    orca.commands.register('refresh-now', async () => {
      await loadSettings()
      await refreshDiscovery()
      await pollFallbacksAndLocal()
    })
  )

  // Subscribe to settings changes instead of polling.
  if (typeof orca.settings?.onDidChange === 'function') {
    disposables.push(
      orca.settings.onDidChange(() => {
        void handleSettingsChanged()
      })
    )
  }

  // Initial bootstrap.
  await loadSettings()
  await refreshDiscovery()
  void pollFallbacksAndLocal().finally(() => {
    scheduleNextPoll()
  })

  discoveryTimer = setInterval(() => {
    void refreshDiscovery()
  }, DISCOVERY_INTERVAL_MS)

  statusBarRotateTimer = setInterval(() => {
    if (stopped) return
    const snapshot = buildSnapshot()
    const remoteOnline = snapshot.hosts.filter(
      (h) => h.kind !== 'local' && h.connectionState === 'connected'
    ).length
    if (remoteOnline > 1) {
      statusBarHostIndex = (statusBarHostIndex + 1) % remoteOnline
      void syncStatusBar(snapshot)
    }
  }, STATUS_BAR_ROTATE_MS)

  activeStop = () => {
    stopped = true
    if (pushScheduled) clearTimeout(pushScheduled)
    if (discoveryTimer) clearInterval(discoveryTimer)
    if (pollTimer) clearTimeout(pollTimer)
    if (statusBarRotateTimer) clearInterval(statusBarRotateTimer)
    for (const d of disposables) {
      try {
        d.dispose()
      } catch {
        // Ignore teardown errors.
      }
    }
    disposables.length = 0
    for (const state of hostStates.values()) {
      stopStream(state)
    }
    hostStates.clear()
    cleanupTempFiles()
  }
}

export async function deactivate(): Promise<void> {
  if (activeStop) {
    activeStop()
    activeStop = null
  }
}
