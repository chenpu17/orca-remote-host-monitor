import { fileURLToPath } from 'node:url'
import { parseOrcaEnvelope, runOrcaCli } from './cli.ts'

export const PLUGIN_ID = 'remote-host-monitor'
export const PANEL_ID = 'monitor'

function pluginKeyFromWorkerFile(filePath: string): string | null {
  const parts = filePath.split(/[\\/]+/)
  for (let i = parts.length - 2; i >= 1; i -= 1) {
    const segment = parts[i]!
    const next = parts[i + 1] ?? ''
    if (
      parts[i - 1] === 'plugins' &&
      segment.endsWith(`.${PLUGIN_ID}`) &&
      /^([0-9a-f]{16,}|current)$/i.test(next)
    ) {
      return segment
    }
  }
  return null
}

type PluginListItem = {
  pluginKey?: string
  status?: string
  isDev?: boolean
  panels?: unknown[]
}

export async function openMonitorPanel(): Promise<void> {
  let workerFile: string | null = null
  try {
    workerFile = fileURLToPath(import.meta.url)
  } catch {
    workerFile = null
  }
  const pathKey = workerFile ? pluginKeyFromWorkerFile(workerFile) : null

  const listRes = await runOrcaCli(['plugin', 'list', '--json'], { timeoutMs: 8_000 })
  const listEnv = parseOrcaEnvelope<{ plugins?: PluginListItem[] }>(listRes.stdout, listRes.stderr)
  const plugins = listEnv.ok && Array.isArray(listEnv.result?.plugins) ? listEnv.result.plugins : []

  const candidates = plugins.filter(
    (p) =>
      typeof p.pluginKey === 'string' &&
      p.pluginKey.endsWith(`.${PLUGIN_ID}`) &&
      (p.status === 'running' || p.status === 'idle')
  )

  let key: string | null = null
  if (pathKey && candidates.some((c) => c.pluginKey === pathKey)) {
    key = pathKey
  } else if (candidates.length === 1) {
    key = candidates[0]!.pluginKey ?? null
  } else if (!pathKey) {
    const dev =
      candidates.find((c) => c.isDev === true) ??
      candidates.find((c) => c.pluginKey === `local.${PLUGIN_ID}`)
    key = dev?.pluginKey ?? candidates[0]?.pluginKey ?? `local.${PLUGIN_ID}`
  } else {
    key = candidates[0]?.pluginKey ?? pathKey
  }

  if (!key) {
    throw new Error('Could not resolve plugin key for Remote Host Monitor')
  }

  const openRes = await runOrcaCli(['plugin', 'open', key, '--panel', PANEL_ID, '--json'], {
    timeoutMs: 8_000
  })
  const openEnv = parseOrcaEnvelope(openRes.stdout, openRes.stderr)
  if (!openEnv.ok) {
    throw new Error(`Failed to open panel: ${openEnv.message}`)
  }
}
