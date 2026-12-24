import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export type CommandResult = {
  code: number | null
  stdout: string
  stderr: string
  timedOut: boolean
}

export type OrcaEnvelope<T = unknown> =
  | { ok: true; result: T }
  | { ok: false; message: string; code?: string }

let cachedOrcaBinary: string | null = null

function findOnPath(exeNames: readonly string[]): string | null {
  const pathEnv = process.env.PATH ?? ''
  const sep = process.platform === 'win32' ? ';' : ':'
  for (const exeName of exeNames) {
    for (const dir of pathEnv.split(sep)) {
      if (!dir) continue
      const candidate = path.join(dir, exeName)
      if (existsSync(candidate)) {
        return candidate
      }
    }
  }
  return null
}

export function resolveOrcaBinary(): string {
  if (cachedOrcaBinary) return cachedOrcaBinary

  // Honor explicit Orca CLI override first (avoids GNOME Orca screen reader on Linux).
  const envCli = process.env.ORCA_CLI_COMMAND?.trim()
  if (envCli) {
    if (existsSync(envCli)) {
      cachedOrcaBinary = envCli
      return envCli
    }
    const foundEnv = findOnPath([envCli])
    if (foundEnv) {
      cachedOrcaBinary = foundEnv
      return foundEnv
    }
  }

  if (process.platform === 'darwin') {
    const found = findOnPath(['orca'])
    if (found) {
      cachedOrcaBinary = found
      return found
    }
    for (const candidate of [
      '/Applications/Orca.app/Contents/Resources/bin/orca',
      path.join(os.homedir(), 'Applications/Orca.app/Contents/Resources/bin/orca'),
      '/usr/local/bin/orca',
      '/opt/homebrew/bin/orca'
    ]) {
      if (existsSync(candidate)) {
        cachedOrcaBinary = candidate
        return candidate
      }
    }
    cachedOrcaBinary = 'orca'
    return cachedOrcaBinary
  }

  if (process.platform === 'win32') {
    const found = findOnPath(['orca.exe', 'orca.cmd'])
    if (found) {
      cachedOrcaBinary = found
      return found
    }
    const localAppData = process.env.LOCALAPPDATA
    if (localAppData) {
      for (const name of ['orca.exe', 'orca.cmd']) {
        const candidate = path.join(localAppData, 'Programs', 'Orca', 'resources', 'bin', name)
        if (existsSync(candidate)) {
          cachedOrcaBinary = candidate
          return candidate
        }
      }
    }
    cachedOrcaBinary = 'orca.cmd'
    return cachedOrcaBinary
  }

  // Linux: prefer `orca-ide` because `/usr/bin/orca` is the GNOME Orca screen reader.
  const foundLinux = findOnPath(['orca-ide'])
  if (foundLinux) {
    cachedOrcaBinary = foundLinux
    return foundLinux
  }
  for (const candidate of [
    '/usr/local/bin/orca-ide',
    path.join(os.homedir(), '.local/bin/orca-ide'),
    '/opt/Orca/resources/bin/orca-ide'
  ]) {
    if (existsSync(candidate)) {
      cachedOrcaBinary = candidate
      return candidate
    }
  }

  cachedOrcaBinary = 'orca-ide'
  return cachedOrcaBinary
}

function quoteCmdArg(arg: string): string {
  if (!/[\s"&|<>^()%!]/.test(arg)) return arg
  return `"${arg.replace(/"/g, '""')}"`
}

export function runExec(
  program: string,
  args: readonly string[],
  options: { timeoutMs?: number; maxBuffer?: number } = {}
): Promise<CommandResult> {
  const timeoutMs = options.timeoutMs ?? 8_000
  const maxBuffer = options.maxBuffer ?? 4 * 1024 * 1024

  // Node 20.12+/22+ rejects direct execFile of .cmd/.bat without a shell (CVE-2024-27980).
  const isWinBatch = process.platform === 'win32' && /\.(cmd|bat)$/i.test(program)
  const spawnProg = isWinBatch ? process.env.ComSpec || 'cmd.exe' : program
  const spawnArgs = isWinBatch
    ? ['/d', '/s', '/c', `"${[quoteCmdArg(program), ...args.map(quoteCmdArg)].join(' ')}"`]
    : [...args]

  return new Promise((resolve) => {
    execFile(
      spawnProg,
      spawnArgs,
      {
        timeout: timeoutMs,
        maxBuffer,
        windowsHide: true,
        windowsVerbatimArguments: isWinBatch,
        env: process.env
      },
      (error, stdout, stderr) => {
        if (!error) {
          resolve({ code: 0, stdout: String(stdout), stderr: String(stderr), timedOut: false })
          return
        }
        const err = error as NodeJS.ErrnoException & { killed?: boolean; signal?: string; code?: number | string }
        const timedOut = Boolean(err.killed && err.signal === 'SIGTERM')
        const code = typeof err.code === 'number' ? err.code : 1
        resolve({
          code,
          stdout: String(stdout ?? ''),
          stderr: String(stderr ?? err.message ?? ''),
          timedOut
        })
      }
    )
  })
}

export async function runOrcaCli(
  args: readonly string[],
  options: { timeoutMs?: number } = {}
): Promise<CommandResult> {
  return runExec(resolveOrcaBinary(), args, options)
}

export function parseOrcaEnvelope<T = unknown>(stdout: string, stderr: string): OrcaEnvelope<T> {
  const trimmed = stdout.trim()
  if (trimmed) {
    try {
      const parsed = JSON.parse(trimmed) as {
        ok?: boolean
        result?: T
        error?: { code?: string; message?: string } | string
        message?: string
      }
      if (parsed && parsed.ok === true) {
        return { ok: true, result: parsed.result as T }
      }
      if (parsed && parsed.ok === false) {
        const msg =
          typeof parsed.error === 'string'
            ? parsed.error
            : parsed.error?.message || parsed.message || 'Orca CLI returned an error'
        const code = typeof parsed.error === 'object' ? parsed.error?.code : undefined
        return { ok: false, message: msg, code }
      }
    } catch {
      // Fall through to stderr reporting.
    }
  }
  return { ok: false, message: stderr.trim() || 'Empty or non-JSON response from orca CLI' }
}
