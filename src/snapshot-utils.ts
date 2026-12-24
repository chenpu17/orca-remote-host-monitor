import type { FleetSnapshot, HostSnapshot } from './protocol.ts'

/** Maximum safe payload size for `orca.panels.post` (Orca enforces a 256 KiB hard limit). */
export const MAX_PANEL_POST_BYTES = 220 * 1024

/** Returns the staleness threshold (ms) for live samples based on configured poll interval. */
export function getSampleStaleMs(pollIntervalSec: number): number {
  const sec = Number.isFinite(pollIntervalSec) ? Math.max(2, Math.min(60, Math.round(pollIntervalSec))) : 3
  return Math.max(15_000, sec * 3 * 1000 + 5_000)
}

/** Returns how long an active SSH stream holds priority over Orca diagnostics fallback. */
export function getSshPriorityMs(pollIntervalSec: number): number {
  const sec = Number.isFinite(pollIntervalSec) ? Math.max(2, Math.min(60, Math.round(pollIntervalSec))) : 3
  return Math.max(10_000, sec * 2 * 1000 + 4_000)
}

export function isSampleFresh(
  sampledAt: number | null,
  pollIntervalSec: number,
  nowMs: number = Date.now()
): boolean {
  if (sampledAt === null || !Number.isFinite(sampledAt)) return false
  return nowMs - sampledAt <= getSampleStaleMs(pollIntervalSec)
}

function trimHostsHistory(hosts: HostSnapshot[], maxPoints: number, dropMounts: boolean): HostSnapshot[] {
  return hosts.map((h) => ({
    ...h,
    history: maxPoints === 0 ? [] : h.history.length > maxPoints ? h.history.slice(-maxPoints) : h.history,
    metrics:
      dropMounts && h.metrics?.disk
        ? {
            ...h.metrics,
            disk: {
              ...h.metrics.disk,
              mounts: []
            }
          }
        : h.metrics
  }))
}

/**
 * Ensures a FleetSnapshot fits comfortably within Orca's 256 KiB `panels.post` message cap
 * even when monitoring dozens or hundreds of hosts, by progressively trimming history points
 * and non-primary mount details.
 */
export function fitSnapshotWithinLimit(
  snapshot: FleetSnapshot,
  maxBytes: number = MAX_PANEL_POST_BYTES
): FleetSnapshot {
  if (Buffer.byteLength(JSON.stringify(snapshot), 'utf8') <= maxBytes) {
    return snapshot
  }

  const budgets: Array<{ history: number; dropMounts: boolean }> = [
    { history: 16, dropMounts: false },
    { history: 8, dropMounts: false },
    { history: 0, dropMounts: false },
    { history: 0, dropMounts: true }
  ]

  let candidate = snapshot
  for (const step of budgets) {
    candidate = {
      ...snapshot,
      hosts: trimHostsHistory(snapshot.hosts, step.history, step.dropMounts)
    }
    if (Buffer.byteLength(JSON.stringify(candidate), 'utf8') <= maxBytes) {
      return candidate
    }
  }

  // Extreme fleet size fallback: drop per-host note text too so core live metrics still deliver.
  return {
    ...candidate,
    hosts: candidate.hosts.map((h) => ({ ...h, note: null }))
  }
}
