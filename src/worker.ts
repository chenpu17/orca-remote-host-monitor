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
import {
  fitSnapshotWithinLimit,
  getSshPriorityMs,
  isSampleFresh,
  measureStructuredClonePayload,
  packSnapshotForPanel
} from './snapshot-utils.ts'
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
  /** Tracks backing host target identity so switching an ID to a different machine drops stale samples/history. */
  targetIdentity: string
  targetEpoch: number
  sshFailed: boolean
  manualProbeActive: boolean
}

function hostTargetIdentity(d: DiscoveredHost): string {
  return `${d.environmentId ?? ''}|${d.sshTargetId ?? ''}|${sshSpecFingerprint(d.sshSpec)}`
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
  let nextBroadcastAt = 0
  let stopped = false
  let discoveryPromise: Promise<void> | null = null
  let polling = false
  let lastStatusBarJson = ''
  let statusBarHostIndex = 0
  let panelPossiblyOpen = false
  let toggleInFlight = false
  let pingSeq = 0
  const pendingPings = new Map<string, (open: boolean) => void>()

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

  function buildSnapshot(nowMs: number = Date.now()): FleetSnapshot {
    const hosts: HostSnapshot[] = []
    let onlineCount = 0

    for (const state of hostStates.values()) {
      const d = state.discovered
      const fresh = state.metrics !== null && isSampleFresh(state.sampledAt, settings.pollIntervalSec, nowMs)
      const stale = state.metrics !== null && !fresh

      const effectivelyConnected =
        d.kind === 'local' ||
        d.connectionState === 'connected' ||
        (d.connectionState === 'unknown' && fresh) ||
        (d.connectionState === 'disconnected' && state.probeMode === 'ssh-stream' && fresh)

      if (effectivelyConnected) onlineCount += 1

      const effectiveMetrics = stale ? null : state.metrics
      const effectiveProbeMode: ProbeMode = stale
        ? effectivelyConnected
          ? 'error'
          : 'idle'
        : state.probeMode
      const effectiveNote = stale
        ? state.note ?? 'Metrics stale — awaiting fresh sample'
        : state.note

      hosts.push({
        id: d.id,
        name: d.name,
        kind: d.kind,
        connectionState: effectivelyConnected ? 'connected' : 'disconnected',
        probeMode: effectiveProbeMode,
        note: effectiveNote,
        sampledAt: state.sampledAt,
        metrics: effectiveMetrics,
        history: state.history,
        hasSshTarget: Boolean(d.sshSpec),
        environmentId: d.environmentId
      })
    }

    return {
      updatedAt: nowMs,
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

  function snapshotReply(): FleetSnapshot | null {
    const snapshot = fitSnapshotWithinLimit(buildSnapshot())
    // Orca caps replies at 1 MiB. Larger fleets arrive through the chunk listener.
    if (measureStructuredClonePayload(snapshot, 960 * 1024).fits) return snapshot
    scheduleBroadcast()
    return null
  }

  function scheduleBroadcast(): void {
    if (stopped || pushScheduled) return
    pushScheduled = setTimeout(() => {
      pushScheduled = null
      if (stopped) return
      const snapshot = buildSnapshot()
      const packed = packSnapshotForPanel(snapshot)
      if (packed.kind === 'single') {
        orca.panels.post('monitor.snapshot', packed.snapshot)
      } else {
        // Leave room for control messages within Orca's 200 posts per 10 seconds.
        nextBroadcastAt = Date.now() + packed.chunks.length * 60
        for (const chunk of packed.chunks) {
          orca.panels.post('monitor.snapshotChunk', chunk)
        }
      }
      void syncStatusBar(snapshot)
    }, Math.max(120, nextBroadcastAt - Date.now()))
  }

  function resetHostTelemetry(state: HostRuntimeState): void {
    stopStream(state)
    state.targetEpoch += 1
    state.metrics = null
    state.sampledAt = null
    state.history = []
    state.sshFailed = false
    state.note = null
    state.probeMode = state.discovered.kind === 'local' ? 'local' : 'idle'
    state.manualProbeActive = false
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
      (d.connectionState === 'connected' ||
        d.connectionState === 'unknown' ||
        settings.probeDisconnectedSsh ||
        state.manualProbeActive)

    if (!shouldProbeSsh) {
      stopStream(state)
      if (d.connectionState === 'disconnected') {
        if (state.probeMode !== 'error') {
          state.probeMode = 'idle'
          state.note = null
        }
        state.sshFailed = false
        state.metrics = null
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
    const streamEpoch = state.targetEpoch
    const stream = new SshHostStream(d.sshSpec!, settings.pollIntervalSec, {
      onSample: (metrics, sampledAt) => {
        if (stopped || state.targetEpoch !== streamEpoch) return
        state.metrics = metrics
        state.sampledAt = sampledAt
        state.probeMode = 'ssh-stream'
        state.note = null
        state.sshFailed = false
        appendHistory(state, metrics, sampledAt)
        scheduleBroadcast()
      },
      onError: (reason) => {
        if (stopped || state.targetEpoch !== streamEpoch) return
        state.sshFailed = true
        const now = Date.now()
        const fresh = state.metrics !== null && isSampleFresh(state.sampledAt, settings.pollIntervalSec, now)

        const current = state.discovered
        if (state.manualProbeActive && current.connectionState !== 'connected') {
          state.manualProbeActive = false
          if (current.connectionState === 'disconnected' && !settings.probeDisconnectedSsh) {
            stopStream(state)
          }
          state.probeMode = 'error'
          state.metrics = null
          state.note = reason
          scheduleBroadcast()
          return
        }

        const canFallback = current.environmentId && current.connectionState !== 'disconnected'
        if (!fresh) state.metrics = null
        if (!canFallback || !fresh || state.probeMode === 'probing') {
          state.probeMode = 'error'
          state.note = reason
        }
        if (canFallback) void pollSingleFallback(state)
        scheduleBroadcast()
      }
    })

    state.stream = stream
    state.streamFingerprint = fp
    stream.start()
  }

  async function pollSingleFallback(state: HostRuntimeState): Promise<void> {
    const envId = state.discovered.environmentId
    if (!envId || stopped || state.discovered.connectionState === 'disconnected' || state.probeMode === 'probing') {
      return
    }

    const reqEpoch = state.targetEpoch
    const sshPriorityMs = getSshPriorityMs(settings.pollIntervalSec)
    // Guard against overwriting an active SSH stream with fallback data.
    if (
      state.probeMode === 'ssh-stream' &&
      !state.sshFailed &&
      state.sampledAt !== null &&
      Date.now() - state.sampledAt < sshPriorityMs
    ) {
      return
    }

    const res = await probeViaOrcaDiagnostics(envId)
    if (stopped || state.targetEpoch !== reqEpoch || hostStates.get(state.discovered.id) !== state) {
      return
    }
    const now = Date.now()
    if (
      state.probeMode === 'ssh-stream' &&
      !state.sshFailed &&
      state.sampledAt !== null &&
      now - state.sampledAt < sshPriorityMs
    ) {
      return
    }

    if (res.ok) {
      state.metrics = res.metrics
      state.sampledAt = now
      state.probeMode = 'orca-fallback'
      state.note = null
      appendHistory(state, res.metrics, now)
      scheduleBroadcast()
    } else if (!state.metrics || !isSampleFresh(state.sampledAt, settings.pollIntervalSec, now)) {
      // Transition out of stale metrics when diagnostics also fail.
      state.metrics = null
      if (!state.sshFailed || state.probeMode !== 'error') {
        state.probeMode = state.discovered.connectionState === 'unknown' ? 'idle' : 'error'
        state.note = state.discovered.connectionState === 'unknown' ? null : res.message.slice(0, 512)
      }
      scheduleBroadcast()
    }
  }

  async function pollFallbacksAndLocal(): Promise<void> {
    if (stopped || polling) return
    polling = true
    try {
      const now = Date.now()
      const tasks: Promise<void>[] = []
      let stateChanged = false

      for (const state of hostStates.values()) {
        const d = state.discovered

        // Sweep stale samples so stopped streams never leave frozen percentages in UI or status bar.
        if (state.metrics !== null && !isSampleFresh(state.sampledAt, settings.pollIntervalSec, now)) {
          state.metrics = null
          state.probeMode = d.connectionState === 'disconnected' && !state.manualProbeActive ? 'idle' : 'error'
          state.note = state.note ?? 'Metrics stale — awaiting fresh sample'
          stateChanged = true
        }

        if (d.kind === 'local') {
          tasks.push(
            localCollector
              .sample()
              .then((metrics) => {
                if (stopped) return
                const sampledAt = Date.now()
                state.metrics = metrics
                state.sampledAt = sampledAt
                state.probeMode = 'local'
                state.note = null
                appendHistory(state, metrics, sampledAt)
              })
              .catch(() => {})
          )
          continue
        }

        // Probe both explicitly connected and unknown-state paired Remote Servers.
        if (d.connectionState === 'disconnected') continue

        const sshPriorityMs = getSshPriorityMs(settings.pollIntervalSec)
        const needsFallback =
          Boolean(d.environmentId) &&
          (!d.sshSpec ||
            state.sshFailed ||
            (state.probeMode !== 'ssh-stream' &&
              (state.sampledAt === null || now - state.sampledAt >= settings.pollIntervalSec * 1000)) ||
            (state.probeMode === 'ssh-stream' &&
              (state.sampledAt === null || now - state.sampledAt >= sshPriorityMs)))
        if (needsFallback) {
          tasks.push(pollSingleFallback(state))
        }
      }

      if (tasks.length > 0) {
        await Promise.all(tasks)
        stateChanged = true
      }
      if (stateChanged) {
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
        let discovered: DiscoveredHost[]
        let requested: MonitorSettings
        do {
          requested = settings
          discovered = await discoverHosts(requested)
          if (stopped) return
        } while (
          requested.showLocalMachine !== settings.showLocalMachine ||
          requested.sshHostOverrides !== settings.sshHostOverrides
        )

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
          const nextIdentity = hostTargetIdentity(item)
          const existing = hostStates.get(item.id)
          if (existing) {
            const prevState = existing.discovered.connectionState
            const identityChanged = existing.targetIdentity !== nextIdentity
            existing.discovered = item
            existing.targetIdentity = nextIdentity

            if (identityChanged) {
              // Target host address/port/alias changed under the same ID: drop old samples & trend immediately.
              resetHostTelemetry(existing)
            } else if (prevState !== item.connectionState) {
              if (item.connectionState === 'disconnected') {
                stopStream(existing)
                existing.targetEpoch++
              }
              existing.manualProbeActive = false
              if (
                item.connectionState === 'disconnected' ||
                existing.probeMode === 'probing' ||
                (item.connectionState === 'connected' && existing.probeMode === 'error')
              ) {
                existing.probeMode = 'idle'
                existing.note = null
              }
            }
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
              targetIdentity: nextIdentity,
              targetEpoch: 0,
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

  async function performRefresh(targetHostId?: string): Promise<FleetSnapshot | null> {
    const streams = new Set(Array.from(hostStates.values(), (state) => state.stream))
    await loadSettings()
    await refreshDiscovery()
    for (const state of hostStates.values()) {
      if (targetHostId && state.discovered.id !== targetHostId) continue
      if (state.stream && streams.has(state.stream)) {
        state.stream.restartNow()
      }
    }
    await pollFallbacksAndLocal()
    return snapshotReply()
  }

  async function handleSettingsChanged(): Promise<void> {
    const changed = await loadSettings()
    if (!changed || stopped) return
    scheduleNextPoll()
    await refreshDiscovery()
    void pollFallbacksAndLocal()
  }

  function isPanelCurrentlyOpen(): Promise<boolean> {
    if (!panelPossiblyOpen || stopped) return Promise.resolve(false)
    const nonce = `p-${++pingSeq}-${Date.now()}`
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        pendingPings.delete(nonce)
        panelPossiblyOpen = false
        resolve(false)
      }, 180)
      pendingPings.set(nonce, (open: boolean) => {
        clearTimeout(timer)
        pendingPings.delete(nonce)
        resolve(open)
      })
      orca.panels.post('monitor.ping', { nonce })
    })
  }

  // Register panel request handlers.
  disposables.push(
    orca.panels.handle('monitor.getSnapshot', async () => {
      panelPossiblyOpen = true
      if (discoveryPromise) {
        await discoveryPromise
      } else if (hostStates.size === 0) {
        await refreshDiscovery()
      }
      return snapshotReply()
    })
  )

  disposables.push(
    orca.panels.handle('monitor.pong', async ({ nonce }) => {
      panelPossiblyOpen = true
      const done = pendingPings.get(nonce)
      if (done) done(true)
      return { ok: true as const }
    })
  )

  disposables.push(
    orca.panels.handle('monitor.panelClosed', async () => {
      panelPossiblyOpen = false
      return { ok: true as const }
    })
  )

  disposables.push(
    orca.panels.handle('monitor.refreshNow', async (input) => {
      return performRefresh(input?.hostId)
    })
  )

  disposables.push(
    orca.panels.handle('monitor.probeHost', async ({ hostId }) => {
      const state = hostStates.get(hostId)
      if (
        state?.discovered.sshSpec &&
        state.probeMode !== 'probing' &&
        state.discovered.connectionState !== 'connected'
      ) {
        // A deliberate retry supersedes an automatic reconnect timer.
        stopStream(state)
        state.targetEpoch++
        state.manualProbeActive = true
        state.sshFailed = false
        state.probeMode = 'probing'
        state.note = null
        ensureHostProbing(state)
        scheduleBroadcast()
      } else if (state?.discovered.environmentId && !state.discovered.sshSpec) {
        await pollSingleFallback(state)
      }
      return snapshotReply()
    })
  )

  // Register commands (status bar click toggles open/close cleanly).
  disposables.push(
    orca.commands.register('open-monitor', async () => {
      if (toggleInFlight) return
      toggleInFlight = true
      try {
        const openNow = await isPanelCurrentlyOpen()
        if (openNow && orca.host.has('commands.run')) {
          await orca.host.call('commands.run', { action: 'sidebar.right.toggle' })
          panelPossiblyOpen = false
          return
        }
        await openMonitorPanel()
        panelPossiblyOpen = true
      } finally {
        toggleInFlight = false
      }
    })
  )

  disposables.push(
    orca.commands.register('refresh-now', async () => {
      await performRefresh()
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
    for (const done of pendingPings.values()) {
      done(false)
    }
    pendingPings.clear()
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
