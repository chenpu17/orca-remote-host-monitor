import type { FleetSnapshot, FleetSnapshotChunk, HostSnapshot } from './protocol.ts'

/** Safe payload budget for `orca.panels.post` (Orca enforces 256 KiB / 10,000 objects via measureStructuredCloneMessage). */
export const MAX_PANEL_POST_BYTES = 240 * 1024
export const MAX_PANEL_POST_OBJECTS = 9_000
const STRUCTURED_CLONE_MAX_DEPTH = 100

// Match Orca's structured-clone costs for the JSON values used by the panel protocol.
export function measureStructuredClonePayload(
  data: unknown,
  maxBytes: number = MAX_PANEL_POST_BYTES,
  maxObjects: number = MAX_PANEL_POST_OBJECTS
): { bytes: number; objects: number; fits: boolean } {
  let bytes = 0
  let objects = 0
  const seen = new WeakSet<object>()

  function visit(value: unknown, depth: number): void {
    if (depth > STRUCTURED_CLONE_MAX_DEPTH) {
      bytes = maxBytes + 1
    } else if (value === null || typeof value === 'boolean' || value === undefined) {
      bytes += 1
    } else if (typeof value === 'number') {
      bytes += 8
    } else if (typeof value === 'string') {
      bytes += Buffer.byteLength(value)
    } else if (typeof value !== 'object') {
      bytes = maxBytes + 1
    } else if (seen.has(value)) {
      bytes += 8
    } else {
      seen.add(value)
      objects++
      if (Array.isArray(value)) {
        bytes += 8 + 4 * value.length
        for (const item of value) {
          if (bytes > maxBytes || objects > maxObjects) break
          visit(item, depth + 1)
        }
      } else {
        const record = value as Record<string, unknown>
        for (const key of Object.keys(record)) {
          if (bytes > maxBytes || objects > maxObjects) break
          bytes += 4 + Buffer.byteLength(key)
          visit(record[key], depth + 1)
        }
      }
    }
  }

  visit(data, 0)
  return { bytes, objects, fits: bytes <= maxBytes && objects <= maxObjects }
}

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

function fitSnapshot(
  snapshot: FleetSnapshot,
  maxBytes: number = MAX_PANEL_POST_BYTES,
  maxObjects: number = MAX_PANEL_POST_OBJECTS
): { snapshot: FleetSnapshot; fits: boolean } {
  const fits = (value: FleetSnapshot) => measureStructuredClonePayload(value, maxBytes, maxObjects).fits
  if (fits(snapshot)) return { snapshot, fits: true }

  const base = Buffer.byteLength(snapshot.settings.sshHostOverrides) > maxBytes / 4
    ? { ...snapshot, settings: { ...snapshot.settings, sshHostOverrides: '' } }
    : snapshot
  if (base !== snapshot && fits(base)) return { snapshot: base, fits: true }

  for (const points of [24, 16, 8, 4, 0]) {
    if (!snapshot.hosts.some((host) => host.history.length > points)) continue
    const candidate = { ...base, hosts: trimHostsHistory(snapshot.hosts, points, false) }
    if (fits(candidate)) return { snapshot: candidate, fits: true }
  }
  const compact = { ...base, hosts: trimHostsHistory(snapshot.hosts, 0, true) }
  return { snapshot: compact, fits: fits(compact) }
}

export function fitSnapshotWithinLimit(
  snapshot: FleetSnapshot,
  maxBytes: number = MAX_PANEL_POST_BYTES,
  maxObjects: number = MAX_PANEL_POST_OBJECTS
): FleetSnapshot {
  return fitSnapshot(snapshot, maxBytes, maxObjects).snapshot
}

export type PackedSnapshotMessages =
  | { kind: 'single'; snapshot: FleetSnapshot }
  | { kind: 'chunks'; chunks: FleetSnapshotChunk[] }

export function packSnapshotForPanel(
  snapshot: FleetSnapshot,
  maxBytes: number = MAX_PANEL_POST_BYTES,
  maxObjects: number = MAX_PANEL_POST_OBJECTS,
  batchId: string = `b-${snapshot.updatedAt}-${Math.random().toString(36).slice(2, 8)}`
): PackedSnapshotMessages {
  const { snapshot: fitted, fits } = fitSnapshot(snapshot, maxBytes, maxObjects)
  if (fits) {
    return { kind: 'single', snapshot: fitted }
  }

  // Indices and totals have fixed cost. Measure each host once, including its array slot.
  const header = { ...fitted, hosts: [], batchId, index: 0, total: 0 }
  const overhead = measureStructuredClonePayload(header, maxBytes, maxObjects)
  const chunks: FleetSnapshotChunk[] = []
  let bytes = overhead.bytes
  let objects = overhead.objects
  let hosts: HostSnapshot[] = []
  for (const host of fitted.hosts) {
    const cost = measureStructuredClonePayload(host, maxBytes, maxObjects)
    if (hosts.length && (bytes + cost.bytes + 4 > maxBytes || objects + cost.objects > maxObjects)) {
      chunks.push({ ...header, index: chunks.length, hosts })
      hosts = []
      bytes = overhead.bytes
      objects = overhead.objects
    }
    hosts.push(host)
    bytes += cost.bytes + 4
    objects += cost.objects
  }
  chunks.push({ ...header, index: chunks.length, hosts })
  for (const chunk of chunks) chunk.total = chunks.length
  return { kind: 'chunks', chunks }
}
