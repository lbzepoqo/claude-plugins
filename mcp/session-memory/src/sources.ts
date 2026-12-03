import { accessSync, constants, existsSync, readdirSync, realpathSync, statSync } from 'fs'
import { join, sep } from 'path'
import { homedir } from 'os'
import { formatOf, mainTranscript, sessionIdFromPath, type Format } from '../../../plugins/session-search/hooks/search'

export type SourceSpec = {
  root: string
  machine: string
  priority: number // higher = preferred when same session exists in multiple roots
  /** `fast` = native local FS (always scanned); `slow` = cross-OS /mnt/c; `archive` = hourly /mnt/d/agent-logs */
  tier?: 'fast' | 'slow' | 'archive'
  sentinel?: string
}

export type DiscoveredFile = {
  path: string
  sessionId: string
  agent: Format
  machine: string
  isSubagent: boolean
  subagentKey: string
  size: number
  mtimeMs: number
  priority: number
}

export type DiscoveryResult = {
  files: DiscoveredFile[]
  /** Roots whose entire directory tree was read cleanly (safe to prune missing files under these roots). */
  scannedRoots: string[]
  /** Roots where the root or any nested directory/file was unreadable (never prune files under these). */
  unreadableRoots: string[]
  /** Specific `.jsonl` files that existed on disk but failed readability checks (must not outrank readable fallbacks). */
  unreadableFiles: Set<string>
  /** Directories whose `readdirSync` failed (stored copies beneath them must not outrank readable fallbacks). */
  unreadableDirs: string[]
}

export function defaultSources(): SourceSpec[] {
  const envRoots = process.env.SESSION_MEMORY_ROOTS
  if (envRoots !== undefined) {
    return envRoots
      .split(/[;\n]/)
      .map(s => s.trim())
      .filter(Boolean)
      .map((entry, idx) => {
        const eq = entry.indexOf('=')
        if (eq > 0 && !entry.slice(0, eq).includes('/') && !entry.slice(0, eq).includes('\\')) {
          return { machine: entry.slice(0, eq).trim(), root: entry.slice(eq + 1).trim(), priority: 100 - idx, tier: 'fast' as const }
        }
        return { machine: inferMachineFromPath(entry), root: entry, priority: 100 - idx, tier: 'fast' as const }
      })
      .filter(s => existsSync(s.root))
  }

  const home = process.env.HOME || process.env.USERPROFILE || homedir()
  const claudeDir = process.env.CLAUDE_CONFIG_DIR || join(home, '.claude')
  const codexDir = process.env.CODEX_HOME || join(home, '.codex')
  const isWsl = process.platform === 'linux' && existsSync('/mnt/c/Users')
  const ownMachine = process.platform === 'win32' ? 'pc-windows' : isWsl ? 'pc-wsl' : 'local'

  const specs: SourceSpec[] = [
    { root: join(claudeDir, 'projects'), machine: ownMachine, priority: 30, tier: 'fast' },
    { root: join(codexDir, 'sessions'), machine: ownMachine, priority: 30, tier: 'fast' },
    { root: join(codexDir, 'archived_sessions'), machine: ownMachine, priority: 25, tier: 'fast' },
    { root: join(home, '.t3', 'userdata', 'providers', 'antigravity'), machine: ownMachine, priority: 30, tier: 'fast' },
    { root: join(home, '.gemini', 'antigravity-cli'), machine: ownMachine, priority: 30, tier: 'fast' },
  ]

  if (isWsl) {
    const winUser = process.env.SESSION_MEMORY_WIN_USER || 'serge'
    const winHome = `/mnt/c/Users/${winUser}`
    if (existsSync(winHome)) {
      specs.push(
        { root: `${winHome}/.claude/projects`, machine: 'pc-windows', priority: 28, tier: 'slow' },
        { root: `${winHome}/.codex/sessions`, machine: 'pc-windows', priority: 28, tier: 'slow' },
        { root: `${winHome}/.codex/archived_sessions`, machine: 'pc-windows', priority: 24, tier: 'slow' },
        { root: `${winHome}/.t3/userdata/providers/antigravity`, machine: 'pc-windows', priority: 28, tier: 'slow' },
        { root: `${winHome}/.gemini/antigravity-cli`, machine: 'pc-windows', priority: 28, tier: 'slow' },
      )
    }
    const archive = '/mnt/d/agent-logs'
    const archiveLog = join(archive, 'archive.log')
    if (existsSync(archive)) {
      for (const machine of ['pc-wsl', 'pc-windows', 'squad-host']) {
        const mDir = join(archive, machine)
        if (existsSync(mDir)) {
          specs.push({
            root: mDir,
            machine,
            priority: 10,
            tier: 'archive',
            sentinel: existsSync(archiveLog) ? archiveLog : undefined,
          })
        }
      }
    }
  } else if (process.platform === 'win32') {
    const archive = 'D:\\agent-logs'
    const archiveLog = join(archive, 'archive.log')
    if (existsSync(archive)) {
      for (const machine of ['pc-windows', 'pc-wsl', 'squad-host']) {
        const mDir = join(archive, machine)
        if (existsSync(mDir)) {
          specs.push({
            root: mDir,
            machine,
            priority: 10,
            tier: 'archive',
            sentinel: existsSync(archiveLog) ? archiveLog : undefined,
          })
        }
      }
    }
  }

  return specs.filter(s => existsSync(s.root))
}

export function inferMachineFromPath(p: string): string {
  const norm = p.replace(/\\/g, '/').toLowerCase()
  if (norm.includes('/squad-host/')) return 'squad-host'
  if (norm.includes('/pc-windows/') || norm.startsWith('/mnt/c/') || /^[a-z]:\//.test(norm)) return 'pc-windows'
  if (norm.includes('/pc-wsl/') || norm.startsWith('/home/')) return 'pc-wsl'
  return 'local'
}

/** Verifies that `targetPath` resolves (following symlinks) inside one of the configured transcript roots. */
export function isPathContainedInSources(targetPath: string, sources: readonly SourceSpec[] = defaultSources()): boolean {
  let realTarget: string
  try {
    realTarget = realpathSync(targetPath)
  } catch {
    return false
  }
  for (const spec of sources) {
    let realRoot: string
    try {
      realRoot = realpathSync(spec.root)
    } catch {
      continue
    }
    if (realTarget === realRoot) return true
    const prefix = realRoot.endsWith(sep) ? realRoot : `${realRoot}${sep}`
    if (realTarget.startsWith(prefix)) return true
  }
  return false
}

/**
 * Walks the given roots and deduplicates identical sessions (e.g., live file vs D:\agent-logs copy),
 * always keeping the larger readable copy (and higher priority / newer mtime on ties). Propagates any
 * nested directory read failure up to its root so transient or permission errors never prune valid rows.
 */
export function discoverFiles(sources: readonly SourceSpec[] = defaultSources()): DiscoveryResult {
  const dedup = new Map<string, DiscoveredFile>()
  const scannedRoots: string[] = []
  const unreadableRoots: string[] = []
  const unreadableFiles = new Set<string>()
  const unreadableDirs: string[] = []

  const walk = (dir: string, spec: SourceSpec): boolean => {
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      unreadableDirs.push(dir)
      return false
    }
    let allOk = true
    for (const entry of entries) {
      const name = entry.name
      if (name === '.git' || name === 'chunks' || name === 'node_modules') continue
      const full = join(dir, name)
      if (entry.isDirectory()) {
        if (!walk(full, spec)) allOk = false
        continue
      }
      if (!entry.isFile() || !name.endsWith('.jsonl')) continue
      if (name === 'transcript.jsonl' && /[\\/]\.system_generated[\\/]logs[\\/]/.test(full)) continue
      let st
      try {
        st = statSync(full)
        // Skip unreadable files so an unreadable copy never outranks a readable live/archive copy.
        accessSync(full, constants.R_OK)
      } catch {
        unreadableFiles.add(full)
        allOk = false
        continue
      }
      if (st.size === 0) continue

      const isSubagent = /[\\/]subagents[\\/]/.test(full)
      const parentPath = mainTranscript(full)
      const sessionId = sessionIdFromPath(parentPath)
      const agent = formatOf(full)
      const subagentKey = isSubagent ? name : ''
      const key = `${spec.machine}::${agent}::${sessionId}::${isSubagent ? 1 : 0}::${subagentKey}`

      const candidate: DiscoveredFile = {
        path: full,
        sessionId,
        agent,
        machine: spec.machine,
        isSubagent,
        subagentKey,
        size: st.size,
        mtimeMs: st.mtimeMs,
        priority: spec.priority,
      }
      const existing = dedup.get(key)
      if (!existing) {
        dedup.set(key, candidate)
      } else {
        const isBetter =
          candidate.size > existing.size ||
          (candidate.size === existing.size &&
            (candidate.priority > existing.priority ||
              (candidate.priority === existing.priority && candidate.mtimeMs > existing.mtimeMs)))
        if (isBetter) dedup.set(key, candidate)
      }
    }
    return allOk
  }

  for (const spec of sources) {
    if (walk(spec.root, spec)) scannedRoots.push(spec.root)
    else unreadableRoots.push(spec.root)
  }

  return { files: [...dedup.values()], scannedRoots, unreadableRoots, unreadableFiles, unreadableDirs }
}
