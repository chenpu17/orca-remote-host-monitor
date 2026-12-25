import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parseOrcaEnvelope, runOrcaCli } from './cli.ts'
import type { HostConnectionState, HostKind } from './protocol.ts'

let tempDirPath: string | null = null
let cachedKnownHostsKey = ''
let cachedKnownHostsPath: string | null = null
let lastPersistedSshTargets = new Map<string, PersistedSshTarget>()
let sshCache: TransientSshCacheState = { lastSshHosts: [], consecutiveMissingSshLists: 0 }

export type DiscoveredConnectionState = HostConnectionState | 'unknown'

/** Removes any temporary known_hosts directory created during this worker's lifetime. */
export function cleanupTempFiles(): void {
  if (tempDirPath) {
    try {
      rmSync(tempDirPath, { recursive: true, force: true })
    } catch {
      // Best-effort cleanup.
    }
    tempDirPath = null
    cachedKnownHostsKey = ''
    cachedKnownHostsPath = null
  }
  lastPersistedSshTargets.clear()
  sshCache = { lastSshHosts: [], consecutiveMissingSshLists: 0 }
}

export type SshConnectionSpec = {
  /** Use this alias directly when derived from ~/.ssh/config so OpenSSH resolves Include/Match rules. */
  configHost?: string
  useConfigHostDirectly: boolean
  host: string
  port?: number
  username?: string
  identityFile?: string
  identityFileNone?: boolean
  identityAgent?: string
  identitiesOnly?: boolean
  jumpHost?: string
  proxyCommand?: string
}

export type DiscoveredHost = {
  id: string
  name: string
  kind: HostKind
  connectionState: DiscoveredConnectionState
  environmentId: string | null
  sshTargetId: string | null
  sshSpec: SshConnectionSpec | null
  installationId?: string
  pairingRevision?: number
  sshGeneration?: number
}

export type OrcaHostListEntry = {
  kind?: string
  name?: string
  id?: string
  machineName?: string
  connected?: boolean
  connectionStatus?: string
}

export type OrcaEnvironmentEntry = {
  id?: string
  name?: string
  installationId?: string
  pairingRevision?: number
  sshAccess?: SshLink
  orcadDeployment?: SshLink
}

type SshLink = {
  sshTargetId?: string
  sshTargetGeneration?: number
}

export type PersistedSshTarget = {
  id?: string
  generation?: number
  label?: string
  owner?: { type?: string }
  configHost?: string
  host?: string
  port?: number
  username?: string
  identityFile?: string
  identityFileNone?: boolean
  identityAgent?: string
  identitiesOnly?: boolean
  jumpHost?: string
  proxyCommand?: string
  source?: string
}

function getOrcaUserDataPath(): string {
  if (process.env.ORCA_USER_DATA_PATH) {
    return process.env.ORCA_USER_DATA_PATH
  }
  const home = os.homedir()
  if (process.platform === 'darwin') {
    return path.join(home, 'Library', 'Application Support', 'orca')
  }
  if (process.platform === 'win32') {
    return path.join(process.env.APPDATA || path.join(home, 'AppData', 'Roaming'), 'orca')
  }
  return path.join(process.env.XDG_CONFIG_HOME || path.join(home, '.config'), 'orca')
}

function getActiveOrcaProfileDir(): string | null {
  const userDataPath = getOrcaUserDataPath()
  const indexPath = path.join(userDataPath, 'orca-profile-index.json')
  if (!existsSync(indexPath)) return null
  try {
    const idx = JSON.parse(readFileSync(indexPath, 'utf8')) as {
      activeProfileId?: string
      profiles?: Array<{ id?: string }>
    }
    const profileId = idx.activeProfileId || idx.profiles?.[0]?.id || null
    if (!profileId) return null
    const dir = path.join(userDataPath, 'profiles', profileId)
    return existsSync(dir) ? dir : null
  } catch {
    return null
  }
}

/**
 * Exports host keys already accepted by the user in Orca (`ssh-host-keys.json`) into a
 * private per-process OpenSSH known_hosts file so `ssh` enforces strict host-key verification
 * against both `~/.ssh/known_hosts` and Orca's own trusted host keys.
 */
export function buildOrcaVerifiedKnownHostsFile(): string | null {
  const profileDir = getActiveOrcaProfileDir()
  if (!profileDir) return null
  const keysPath = path.join(profileDir, 'ssh-host-keys.json')
  if (!existsSync(keysPath)) return null

  try {
    const st = statSync(keysPath)
    const cacheKey = `${keysPath}:${st.mtimeMs}:${st.size}`
    if (cachedKnownHostsPath && cachedKnownHostsKey === cacheKey && existsSync(cachedKnownHostsPath)) {
      return cachedKnownHostsPath
    }

    const parsed = JSON.parse(readFileSync(keysPath, 'utf8')) as {
      hostKeys?: Array<{ host?: string; port?: number; keyType?: string; key?: string }>
    }
    const records = Array.isArray(parsed.hostKeys) ? parsed.hostKeys : []
    const lines: string[] = []
    for (const rec of records) {
      if (!rec?.host || !rec?.keyType || !rec?.key) continue
      const host = rec.host.trim().toLowerCase()
      // Reject whitespace, control chars, OpenSSH known_hosts wildcards/markers, and leading dash.
      if (
        !host ||
        host.startsWith('-') ||
        /[\s\r\n\0*?,!@#[\]]/.test(host) ||
        /[\s\r\n\0]/.test(rec.keyType) ||
        /[\s\r\n\0]/.test(rec.key)
      ) {
        continue
      }
      const port =
        typeof rec.port === 'number' && Number.isInteger(rec.port) && rec.port >= 1 && rec.port <= 65535
          ? rec.port
          : 22
      const hostPattern = port === 22 ? host : `[${host}]:${port}`
      lines.push(`${hostPattern} ${rec.keyType} ${rec.key}`)
    }
    if (lines.length === 0) return null

    if (!tempDirPath || !existsSync(tempDirPath)) {
      tempDirPath = mkdtempSync(path.join(os.tmpdir(), 'orca-rhm-'))
    }
    const outPath = path.join(tempDirPath, 'orca_known_hosts')
    writeFileSync(outPath, `${lines.join('\n')}\n`, { mode: 0o600 })
    cachedKnownHostsKey = cacheKey
    cachedKnownHostsPath = outPath
    return outPath
  } catch {
    return null
  }
}

/** Reads Orca's persisted sshTargets read-only from the active profile SQLite store, if accessible. */
async function readOrcaPersistedSshTargets(): Promise<Map<string, PersistedSshTarget>> {
  const result = new Map<string, PersistedSshTarget>()
  const profileDir = getActiveOrcaProfileDir()
  if (!profileDir) return result

  const dbPath = path.join(profileDir, 'profile-state.db')
  if (!existsSync(dbPath)) return result

  try {
    const sqlite = (await import('node:sqlite')) as {
      DatabaseSync: new (file: string, opts?: { readOnly?: boolean }) => {
        exec: (sql: string) => void
        prepare: (sql: string) => {
          get: (...args: unknown[]) => { payload?: string } | undefined
          all: (...args: unknown[]) => Array<{ payload?: string }>
        }
        close: () => void
      }
    }
    const db = new sqlite.DatabaseSync(dbPath, { readOnly: true })
    try {
      db.exec('PRAGMA busy_timeout = 500')
      const doc = db
        .prepare('SELECT payload FROM profile_state_documents WHERE domain = ?')
        .get('sshTargets')
      let targets: PersistedSshTarget[] = []
      if (doc?.payload) {
        const parsed = JSON.parse(doc.payload)
        if (Array.isArray(parsed)) targets = parsed as PersistedSshTarget[]
      } else {
        const parts = db
          .prepare('SELECT payload FROM profile_state_document_parts WHERE domain = ? ORDER BY ordinal')
          .all('sshTargets')
        for (const part of parts) {
          if (!part.payload) continue
          const parsed = JSON.parse(part.payload)
          if (parsed && typeof parsed === 'object') {
            targets.push(parsed as PersistedSshTarget)
          }
        }
      }
      for (const target of targets) {
        if (target?.id && !target.owner) {
          result.set(target.id, target)
        }
      }
      lastPersistedSshTargets = result
      return result
    } finally {
      db.close()
    }
  } catch {
    // Preserve last-known-good targets across transient SQLITE_BUSY contention.
    return new Map(lastPersistedSshTargets)
  }
}

/** Reads Host aliases declared in ~/.ssh/config so standalone aliases can be matched. */
function readUserSshConfigAliases(): Set<string> {
  const aliases = new Set<string>()
  const configPath = path.join(os.homedir(), '.ssh', 'config')
  if (!existsSync(configPath)) return aliases
  try {
    const content = readFileSync(configPath, 'utf8')
    for (const line of content.split(/\r?\n/)) {
      const match = /^\s*Host\s+(.+)$/i.exec(line)
      if (!match) continue
      for (const token of match[1]!.trim().split(/\s+/)) {
        if (!token || token.includes('*') || token.includes('?') || token.startsWith('!')) continue
        aliases.add(token)
      }
    }
  } catch {
    // Ignore unreadable ~/.ssh/config.
  }
  return aliases
}

/** Parses `HostName=user@host:port` or `HostName=ssh-alias` lines from plugin settings. */
export function parseSshOverrides(raw: string): Map<string, SshConnectionSpec> {
  const map = new Map<string, SshConnectionSpec>()
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#') || line.includes('\0')) continue
    const eq = line.indexOf('=')
    if (eq <= 0) continue
    const key = line.slice(0, eq).trim()
    const target = line.slice(eq + 1).trim()
    if (!key || !target) continue

    const userHostPort = /^(?:([^@\s]+)@)?(?:\[([0-9a-fA-F:]+)\]|([^:\s]+))(?::(\d+))?$/.exec(target)
    if (!userHostPort) continue
    const username = userHostPort[1]
    const host = (userHostPort[2] ?? userHostPort[3])!
    if (!host || host.startsWith('-') || (username && username.startsWith('-'))) continue
    const port = userHostPort[4] ? Number.parseInt(userHostPort[4], 10) : 22
    if (!Number.isInteger(port) || port < 1 || port > 65535) continue
    const hasExplicitDetails = Boolean(username || userHostPort[4] || userHostPort[2])

    map.set(key, {
      configHost: hasExplicitDetails ? undefined : host,
      useConfigHostDirectly: !hasExplicitDetails,
      host,
      port: userHostPort[4] ? port : undefined,
      username
    })
  }
  return map
}

function sanitizeOpt(value: string | undefined): string | undefined {
  if (!value || /[\r\n\0]/.test(value)) return undefined
  return value
}

function buildSshSpecFromPersisted(target: PersistedSshTarget): SshConnectionSpec | null {
  const host = sanitizeOpt(target.host || target.configHost || '')
  const configHost = sanitizeOpt(target.configHost)
  if (!host || host.startsWith('-')) return null
  if (configHost && configHost.startsWith('-')) return null
  const username = sanitizeOpt(target.username)
  if (username && username.startsWith('-')) return null
  const port =
    typeof target.port === 'number' && Number.isInteger(target.port) && target.port >= 1 && target.port <= 65535
      ? target.port
      : 22
  const useConfigHostDirectly = target.source === 'ssh-config' && Boolean(configHost)
  return {
    configHost,
    useConfigHostDirectly,
    host,
    port,
    username,
    identityFile: sanitizeOpt(target.identityFile),
    identityFileNone: target.identityFileNone === true,
    identityAgent: sanitizeOpt(target.identityAgent),
    identitiesOnly: target.identitiesOnly === true,
    jumpHost: sanitizeOpt(target.jumpHost),
    proxyCommand: sanitizeOpt(target.proxyCommand)
  }
}

function resolveExplicitConnectionState(
  entry: OrcaHostListEntry | undefined
): DiscoveredConnectionState {
  if (!entry) return 'unknown'
  if (typeof entry.connected === 'boolean') {
    return entry.connected ? 'connected' : 'disconnected'
  }
  if (typeof entry.connectionStatus === 'string' && entry.connectionStatus.length > 0) {
    return entry.connectionStatus === 'connected' ? 'connected' : 'disconnected'
  }
  return 'unknown'
}

export type ReconcileDiscoveryInput = {
  cliHosts: readonly OrcaHostListEntry[]
  cliEnvs: readonly OrcaEnvironmentEntry[]
  persistedSshTargets: ReadonlyMap<string, PersistedSshTarget>
  overrides: ReadonlyMap<string, SshConnectionSpec>
  sshAliases: ReadonlySet<string>
  showLocalMachine: boolean
  localFallbackName?: string
}

export type TransientSshCacheState = {
  lastSshHosts: OrcaHostListEntry[]
  consecutiveMissingSshLists: number
}

/**
 * Orca's `host list` treats SSH enumeration as best-effort and returns `{ ok: true }` with zero
 * SSH rows when SSH target enumeration transiently fails. Preserve the last known SSH entries on
 * the first empty list and only accept removal after two consecutive confirmations.
 */
export function applyTransientSshHostGuard(
  incomingHosts: readonly OrcaHostListEntry[],
  cache: TransientSshCacheState
): { effectiveHosts: OrcaHostListEntry[]; cache: TransientSshCacheState } {
  const incomingSsh = incomingHosts.filter(
    (h) => h.kind === 'ssh' && h.id && !h.id.startsWith('runtime:')
  )
  const firstMiss =
    incomingSsh.length === 0 &&
    cache.lastSshHosts.length > 0 &&
    cache.consecutiveMissingSshLists === 0
  return firstMiss
    ? {
        effectiveHosts: [...incomingHosts, ...cache.lastSshHosts],
        cache: { ...cache, consecutiveMissingSshLists: 1 }
      }
    : {
        effectiveHosts: [...incomingHosts],
        cache: { lastSshHosts: incomingSsh, consecutiveMissingSshLists: 0 }
      }
}

/**
 * Pure host reconciliation: merges paired Remote Servers ONLY via explicit Orca SSH target IDs
 * (`sshAccess.sshTargetId` or `orcadDeployment.sshTargetId`), never by matching display names.
 */
export function reconcileDiscoveredHosts(input: ReconcileDiscoveryInput): DiscoveredHost[] {
  const { cliHosts, cliEnvs, persistedSshTargets, overrides, sshAliases, showLocalMachine } = input

  const sshEntryById = new Map<string, OrcaHostListEntry>()
  for (const h of cliHosts) {
    if (h.kind === 'ssh' && h.id) {
      // Skip internal runtime-owned per-workspace SSH targets.
      if (h.id.startsWith('runtime:')) continue
      sshEntryById.set(h.id, h)
    }
  }

  const envById = new Map<string, OrcaEnvironmentEntry>()
  for (const env of cliEnvs) {
    if (env.id) envById.set(env.id, env)
  }

  const environmentHosts = new Map<string, OrcaHostListEntry>()
  for (const h of cliHosts) {
    if (h.kind === 'environment' && h.id) environmentHosts.set(h.id, h)
  }
  const envIds = new Set([...envById.keys(), ...environmentHosts.keys()])

  const consumedSshIds = new Set<string>()
  const mismatched = new Set<string>()
  const sshLinks = new Map<string, SshLink>()
  for (const [envId, env] of envById) {
    const link = env.sshAccess?.sshTargetId ? env.sshAccess : env.orcadDeployment
    if (!link?.sshTargetId) continue
    sshLinks.set(envId, link)
    const generation = persistedSshTargets.get(link.sshTargetId)?.generation
    if (generation != null && link.sshTargetGeneration != null && generation !== link.sshTargetGeneration) {
      mismatched.add(envId)
    } else {
      consumedSshIds.add(link.sshTargetId)
    }
  }

  // Count display names across all resulting cards so name-based user overrides only apply when unambiguous.
  const nameCounts = new Map<string, number>()
  const addName = (n: string): void => {
    nameCounts.set(n, (nameCounts.get(n) ?? 0) + 1)
  }
  for (const envId of envIds) {
    const env = envById.get(envId)
    const cliEnvHost = environmentHosts.get(envId)
    addName(env?.name || cliEnvHost?.name || envId)
  }
  for (const [sshId, entry] of sshEntryById.entries()) {
    if (consumedSshIds.has(sshId)) continue
    addName(entry.name || sshId)
  }

  const unqualified = (key: string) => /^(env|ssh):/.test(key) ? undefined : overrides.get(key)
  const byName = (name: string) =>
    nameCounts.get(name) === 1 && !envIds.has(name) && !sshEntryById.has(name)
      ? unqualified(name)
      : undefined

  const discovered: DiscoveredHost[] = []

  // 1. Optional local machine.
  if (showLocalMachine) {
    const localEntry = cliHosts.find((h) => h.kind === 'local')
    discovered.push({
      id: 'local',
      name: localEntry?.machineName || input.localFallbackName || os.hostname(),
      kind: 'local',
      connectionState: 'connected',
      environmentId: null,
      sshTargetId: null,
      sshSpec: null
    })
  }

  // 2. Paired Remote Servers (merged ONLY via explicit SSH target ID links).
  for (const envId of envIds) {
    const env = envById.get(envId)
    const cliEnvHost = environmentHosts.get(envId)
    const name = env?.name || cliEnvHost?.name || envId
    const hostId = `env:${envId}`
    const link = sshLinks.get(envId)
    const mismatch = mismatched.has(envId)
    const linkedSshId = mismatch ? null : link?.sshTargetId ?? null
    const linkedSshEntry = linkedSshId ? sshEntryById.get(linkedSshId) : undefined

    const persistedTarget = linkedSshId ? persistedSshTargets.get(linkedSshId) : undefined
    // A replaced target cannot supply an alias or inherit a name-based override.
    let sshSpec = overrides.get(hostId) ?? null
    if (!sshSpec && !mismatch) {
      sshSpec =
        unqualified(envId) ??
        (linkedSshId ? overrides.get(`ssh:${linkedSshId}`) ?? unqualified(linkedSshId) : undefined) ??
        byName(name) ??
        (persistedTarget ? buildSshSpecFromPersisted(persistedTarget) : null)
    }

    if (!sshSpec && !persistedTarget && linkedSshEntry?.name && sshAliases.has(linkedSshEntry.name)) {
      sshSpec = {
        configHost: linkedSshEntry.name,
        useConfigHostDirectly: true,
        host: linkedSshEntry.name,
        port: 22
      }
    }

    // A missing linked target is not permission to start a disconnected SSH probe.
    let connectionState: DiscoveredConnectionState
    if (linkedSshEntry) {
      const sshState = resolveExplicitConnectionState(linkedSshEntry)
      connectionState = sshState === 'unknown' ? 'disconnected' : sshState
    } else if (mismatch) {
      connectionState = resolveExplicitConnectionState(cliEnvHost) === 'connected' ? 'connected' : 'disconnected'
    } else if (linkedSshId) {
      connectionState = 'disconnected'
    } else {
      connectionState = resolveExplicitConnectionState(cliEnvHost)
    }

    discovered.push({
      id: hostId,
      name,
      kind: 'remote-server',
      connectionState,
      environmentId: envId,
      sshTargetId: linkedSshId,
      installationId: env?.installationId,
      pairingRevision: env?.pairingRevision,
      sshGeneration: persistedTarget?.generation ?? link?.sshTargetGeneration,
      sshSpec
    })
  }

  // 3. Standalone SSH hosts (never collapsed with same-named Remote Servers unless explicitly linked).
  for (const [sshId, entry] of sshEntryById.entries()) {
    if (consumedSshIds.has(sshId)) continue
    const name = entry.name || sshId
    const hostId = `ssh:${sshId}`
    const persistedTarget = persistedSshTargets.get(sshId)

    let sshSpec: SshConnectionSpec | null =
      overrides.get(hostId) ??
      unqualified(sshId) ??
      byName(name) ??
      (persistedTarget ? buildSshSpecFromPersisted(persistedTarget) : null)

    if (!sshSpec && sshAliases.has(name) && !persistedTarget) {
      sshSpec = { configHost: name, useConfigHostDirectly: true, host: name, port: 22 }
    }

    const explicitState = resolveExplicitConnectionState(entry)
    const connectionState: DiscoveredConnectionState =
      explicitState === 'connected' ? 'connected' : 'disconnected'

    discovered.push({
      id: hostId,
      name,
      kind: 'ssh',
      connectionState,
      environmentId: null,
      sshTargetId: sshId,
      sshGeneration: persistedTarget?.generation,
      sshSpec
    })
  }

  // Sort: local first, then connected/unknown remote servers & SSH, then disconnected.
  discovered.sort((a, b) => {
    const rank = (h: DiscoveredHost): number => {
      if (h.kind === 'local') return 0
      if (h.connectionState === 'connected' && h.kind === 'remote-server') return 1
      if (h.connectionState === 'unknown' && h.kind === 'remote-server') return 2
      if (h.connectionState === 'connected' && h.kind === 'ssh') return 3
      if (h.kind === 'remote-server') return 4
      return 5
    }
    const diff = rank(a) - rank(b)
    return diff !== 0 ? diff : a.name.localeCompare(b.name)
  })

  return discovered
}

export async function discoverHosts(options: {
  showLocalMachine: boolean
  sshHostOverrides: string
}): Promise<DiscoveredHost[]> {
  const [hostListRes, envListRes, persistedSshTargets] = await Promise.all([
    runOrcaCli(['host', 'list', '--json'], { timeoutMs: 8_000 }),
    runOrcaCli(['environment', 'list', '--json'], { timeoutMs: 8_000 }),
    readOrcaPersistedSshTargets()
  ])

  const overrides = parseSshOverrides(options.sshHostOverrides)
  const sshAliases = readUserSshConfigAliases()

  const hostListEnv = parseOrcaEnvelope<{ hosts?: OrcaHostListEntry[] }>(
    hostListRes.stdout,
    hostListRes.stderr
  )
  const envListEnv = parseOrcaEnvelope<{ environments?: OrcaEnvironmentEntry[] }>(
    envListRes.stdout,
    envListRes.stderr
  )

  if (!hostListEnv.ok || !Array.isArray(hostListEnv.result?.hosts)) {
    throw new Error('Host list unavailable')
  }
  if (!envListEnv.ok || !Array.isArray(envListEnv.result?.environments)) {
    throw new Error('Environment links unavailable')
  }
  const envs = envListEnv.result.environments
  const ids = new Set(envs.map((env) => env.id))
  if (hostListEnv.result.hosts.some((h) => h.kind === 'environment' && h.id && !ids.has(h.id))) {
    throw new Error('Host and environment lists are out of sync')
  }
  const guarded = applyTransientSshHostGuard(hostListEnv.result.hosts, sshCache)
  // Repeated empty CLI results can also mean the runtime is unavailable.
  const confirmed = guarded.cache.lastSshHosts.length === 0
    ? sshCache.lastSshHosts.filter((host) => host.id && persistedSshTargets.has(host.id))
    : []
  if (confirmed.length) {
    const offline = confirmed.map((host) => ({ ...host, connected: false, connectionStatus: 'disconnected' }))
    guarded.effectiveHosts.push(...offline)
    guarded.cache.lastSshHosts = offline
  }
  sshCache = guarded.cache
  return reconcileDiscoveredHosts({
    cliHosts: guarded.effectiveHosts,
    cliEnvs: envs,
    persistedSshTargets,
    overrides,
    sshAliases,
    showLocalMachine: options.showLocalMachine
  })
}
