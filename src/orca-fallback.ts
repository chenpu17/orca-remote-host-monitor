import { parseOrcaEnvelope, runOrcaCli } from './cli.ts'
import { parseOrcaDiagnosticsMemory } from './metrics-parser.ts'
import type { HostMetrics } from './protocol.ts'

export async function probeViaOrcaDiagnostics(
  environmentId: string
): Promise<{ ok: true; metrics: HostMetrics } | { ok: false; message: string }> {
  const res = await runOrcaCli(
    ['diagnostics', 'memory', '--environment', environmentId, '--json'],
    { timeoutMs: 6_000 }
  )
  const envelope = parseOrcaEnvelope<unknown>(res.stdout, res.stderr)
  if (!envelope.ok) {
    return { ok: false, message: envelope.message }
  }
  const metrics = parseOrcaDiagnosticsMemory(envelope.result)
  if (!metrics) {
    return { ok: false, message: 'No host metrics returned by Orca diagnostics' }
  }
  return { ok: true, metrics }
}
