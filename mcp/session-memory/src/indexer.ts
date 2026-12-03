import type { Database } from 'bun:sqlite'
import { createHash } from 'crypto'
import { closeSync, openSync, readSync } from 'fs'
import {
  codexFileTime,
  codexFolder,
  parseRecord,
  searchable,
  titleOf,
  type Format,
} from '../../../plugins/session-search/hooks/search'
import { scrub } from '../../../plugins/session-search/hooks/redact'
import { defaultSources, discoverFiles, type DiscoveredFile, type SourceSpec } from './sources'

const READ_CHUNK = 1024 * 1024 // 1 MiB streaming chunks
const SCRUB_MARGIN = 2048
const MAX_TEXT: Record<'user' | 'assistant' | 'tool' | 'result', number> = {
  user: 8000,
  assistant: 8000,
  tool: 2000,
  result: 1500,
}

const FILE_TOOLS = new Set([
  'Read',
  'Write',
  'Edit',
  'NotebookEdit',
  'read_file',
  'write_file',
  'edit_file',
  'MultiEdit',
  'apply_patch',
])
const SHELL_TOOLS = new Set(['Bash', 'PowerShell', 'run_command', 'exec_command', 'shell', 'user shell'])

const SECRET_KEY_RE =
  /(?:secret|token|password|passwd|api_?key|access_?key|private_?key|credential|(?:^|_)auth$|(?:^|_)pass$)/i
const PLACEHOLDER_KEY_RE = /(?:^|[^a-z])(placeholder|dummy)(?:[^a-z]|$)/i

function isExampleSecret(val: string): boolean {
  return /example|dummy|placeholder/i.test(val)
}

/**
 * Recursively redacts decoded JSON AST values while preserving valid JSON syntax and key context.
 * Handles credentials with whitespace or JSON escapes, double-encoded Codex `arguments` strings,
 * and avoids mutating raw JSON delimiters (which can drop valid lines).
 */
function scrubAstValue(val: unknown, keyName?: string, depth = 0): unknown {
  if (depth > 20 || val === null || val === undefined) return val
  if (typeof val === 'string') {
    if (
      keyName &&
      SECRET_KEY_RE.test(keyName) &&
      !PLACEHOLDER_KEY_RE.test(keyName) &&
      val.trim().length >= 8 &&
      !val.startsWith('[secret-guard') &&
      !val.startsWith('$') &&
      !isExampleSecret(val)
    ) {
      return '[secret-guard: secret-value]'
    }
    // Handle stringified JSON payloads (e.g. Codex function_call.arguments)
    const trimmed = val.trim()
    if (trimmed.length >= 2 && ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']')))) {
      try {
        const inner = JSON.parse(val)
        if (inner && typeof inner === 'object') {
          return JSON.stringify(scrubAstValue(inner, undefined, depth + 1))
        }
      } catch {
        // Not valid JSON; fall through to regular text scrubbing
      }
    }
    return scrub(val)
  }
  if (Array.isArray(val)) {
    return val.map(item => scrubAstValue(item, undefined, depth + 1))
  }
  if (typeof val === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      out[k] = scrubAstValue(v, k, depth + 1)
    }
    return out
  }
  return val
}

export function scrubJsonLine(line: string): string {
  try {
    const parsed = JSON.parse(line)
    if (!parsed || typeof parsed !== 'object') return line
    return JSON.stringify(scrubAstValue(parsed))
  } catch {
    return scrub(line)
  }
}

/**
 * Scrubs secrets BEFORE clipping so a credential straddling the truncation boundary can never be split
 * and leaked partially. For oversized text, scrubs generous head and tail windows aligned to line boundaries.
 */
export function scrubAndClip(raw: string, max: number): string {
  const trimmed = raw.trim()
  if (trimmed.length <= max + SCRUB_MARGIN * 2) {
    const clean = scrub(trimmed)
    if (clean.length <= max) return clean
    const head = Math.floor(max * 0.7)
    const tail = max - head - 7
    return `${clean.slice(0, head)} [...] ${clean.slice(clean.length - tail)}`
  }
  const headTarget = Math.floor(max * 0.7)
  const tailTarget = max - headTarget - 7
  const headEndRaw = Math.min(trimmed.length, headTarget + SCRUB_MARGIN)
  const headEndLine = trimmed.indexOf('\n', headEndRaw)
  const headSlice = trimmed.slice(0, headEndLine > 0 && headEndLine < headEndRaw + 2048 ? headEndLine : headEndRaw)

  const tailStartRaw = Math.max(0, trimmed.length - tailTarget - SCRUB_MARGIN)
  const tailStartLine = trimmed.lastIndexOf('\n', tailStartRaw)
  const tailSlice = trimmed.slice(tailStartLine >= 0 ? tailStartLine + 1 : tailStartRaw)

  const cleanHead = scrub(headSlice)
  const cleanTail = scrub(tailSlice)
  return `${cleanHead.slice(0, headTarget)} [...] ${cleanTail.slice(Math.max(0, cleanTail.length - tailTarget))}`
}

export type SyncMode = 'full' | 'fast'

export type IndexStats = {
  mode: SyncMode
  filesDiscovered: number
  filesIndexed: number
  filesAppended: number
  filesSkipped: number
  filesPruned: number
  eventsInserted: number
  sessionsUpdated: number
  elapsedMs: number
}

function isErrorText(text: string): boolean {
  return /\b(?:error|exception|failed|traceback|enoent|econnrefused|timeout|timed out|exit code [1-9])\b/i.test(text)
}

function extractFilePath(toolName: string, summary: string | undefined): string | undefined {
  if (!FILE_TOOLS.has(toolName) || !summary) return undefined
  const first = summary.split(' · ')[0]?.trim().split('\n')[0]?.trim() ?? ''
  if (!first || first.length > 260) return undefined
  if (first.includes('/') || first.includes('\\')) return first
  return undefined
}

type StoredFile = {
  path: string
  session_id: string
  agent: string
  machine: string
  is_subagent: number
  subagent_key: string
  priority: number
  size: number
  mtime_ms: number
  byte_offset: number
  line_count: number
  ends_with_nl: number
  prefix_hash: string
}

type SessionKey = { machine: string; agent: string; sessionId: string }

function sessionKeyStr(k: SessionKey): string {
  return `${k.machine}::${k.agent}::${k.sessionId}`
}

/**
 * Computes exact SHA-256 over the full prefix `[0, offset)` in 1 MiB chunks so ANY middle edit
 * (same-size or larger rewrite anywhere before `offset`) is caught and cleanly re-indexed.
 */
function computePrefixHash(fd: number, offset: number): string {
  if (offset <= 0) return ''
  const hash = createHash('sha256')
  const buf = Buffer.allocUnsafe(Math.min(READ_CHUNK, offset))
  let pos = 0
  while (pos < offset) {
    const toRead = Math.min(buf.length, offset - pos)
    const n = readSync(fd, buf, 0, toRead, pos)
    if (n <= 0) break
    hash.update(buf.subarray(0, n))
    pos += n
  }
  return hash.digest('hex')
}

function streamLinesFromFd(
  fd: number,
  startOffset: number,
  fileSize: number,
  startLineNo: number,
  prevEndsWithNl: boolean,
  onLine: (line: string, lineNo: number) => void,
): { endOffset: number; endLineNo: number; endsWithNl: boolean; prefixHash: string } {
  let effectiveStart = startOffset
  let endsWithNl = prevEndsWithNl

  if (!prevEndsWithNl && effectiveStart > 0 && effectiveStart < fileSize) {
    const peek = Buffer.allocUnsafe(Math.min(2, fileSize - effectiveStart))
    const pn = readSync(fd, peek, 0, peek.length, effectiveStart)
    if (pn >= 2 && peek[0] === 0x0d && peek[1] === 0x0a) {
      effectiveStart += 2
      endsWithNl = true
    } else if (pn >= 1 && peek[0] === 0x0a) {
      effectiveStart += 1
      endsWithNl = true
    }
  }

  if (effectiveStart >= fileSize) {
    return {
      endOffset: effectiveStart,
      endLineNo: startLineNo,
      endsWithNl,
      prefixHash: computePrefixHash(fd, effectiveStart),
    }
  }

  const buf = Buffer.allocUnsafe(Math.min(READ_CHUNK, fileSize - effectiveStart))
  let pos = effectiveStart
  let lineNo = startLineNo
  let leftover: Buffer = Buffer.alloc(0)
  let consumedBytes = effectiveStart

  while (pos < fileSize) {
    const toRead = Math.min(buf.length, fileSize - pos)
    const n = readSync(fd, buf, 0, toRead, pos)
    if (n <= 0) break
    pos += n
    const chunk = leftover.length > 0 ? Buffer.concat([leftover, buf.subarray(0, n)]) : buf.subarray(0, n)
    let start = 0
    while (true) {
      const nl = chunk.indexOf(0x0a, start)
      if (nl < 0) break
      const slice = chunk.subarray(start, nl)
      const line = slice.toString('utf8').replace(/\r$/, '')
      lineNo++
      if (line) onLine(line, lineNo)
      consumedBytes += nl - start + 1
      endsWithNl = true
      start = nl + 1
    }
    leftover = start < chunk.length ? Buffer.from(chunk.subarray(start)) : Buffer.alloc(0)
  }

  if (leftover.length > 0) {
    const line = leftover.toString('utf8').replace(/\r$/, '')
    if (line.trim()) {
      let complete = false
      try {
        JSON.parse(line)
        complete = true
      } catch {
        complete = false
      }
      if (complete) {
        lineNo++
        onLine(line, lineNo)
        consumedBytes += leftover.length
        endsWithNl = false
      }
    } else {
      consumedBytes += leftover.length
    }
  }

  return {
    endOffset: consumedBytes,
    endLineNo: lineNo,
    endsWithNl,
    prefixHash: computePrefixHash(fd, consumedBytes),
  }
}

/** Rebuilds the L1 `sessions` + `sessions_fts` derived view for `(machine, agent, sessionId)` inside the caller's tx. */
export function refreshSessionRow(db: Database, key: SessionKey) {
  const primaryFile = db
    .query(
      `SELECT path FROM files
       WHERE machine = ? AND agent = ? AND session_id = ?
       ORDER BY is_subagent ASC, size DESC LIMIT 1`,
    )
    .get(key.machine, key.agent, key.sessionId) as { path: string } | null

  if (!primaryFile) {
    db.query('DELETE FROM sessions WHERE machine = ? AND agent = ? AND session_id = ?').run(key.machine, key.agent, key.sessionId)
    db.query('DELETE FROM sessions_fts WHERE machine = ? AND agent = ? AND session_id = ?').run(key.machine, key.agent, key.sessionId)
    return
  }

  const rows = db
    .query(
      `SELECT ts, project, role, tool_name, is_sidechain, relayed, text
       FROM events
       WHERE machine = ? AND agent = ? AND session_id = ?
       ORDER BY id ASC`,
    )
    .all(key.machine, key.agent, key.sessionId) as {
    ts: string
    project: string
    role: string
    tool_name: string
    is_sidechain: number
    relayed: number
    text: string
  }[]

  let startedAt = ''
  let endedAt = ''
  let project = ''
  let title = ''
  let lastPrompt = ''
  let relayed = 0
  let errorCount = 0
  let messageCount = 0
  const filesSet = new Set<string>()
  const toolsSet = new Set<string>()
  const cmdsSet = new Set<string>()
  let cmdsChars = 0

  for (const r of rows) {
    if (r.ts) {
      if (!startedAt || r.ts < startedAt) startedAt = r.ts
      if (!endedAt || r.ts > endedAt) endedAt = r.ts
    }
    if (!project && r.project && !r.is_sidechain) project = r.project
    if (r.role === 'user' || r.role === 'assistant') messageCount++
    if (r.role === 'user' && !r.is_sidechain) {
      const flat = r.text.replace(/\s+/g, ' ').trim()
      if (flat) {
        if (!title) {
          title = flat.slice(0, 300)
          relayed = r.relayed
        }
        lastPrompt = flat.slice(0, 300)
      }
    } else if (r.role === 'tool') {
      if (r.tool_name) toolsSet.add(r.tool_name)
      const fp = extractFilePath(r.tool_name, r.text)
      if (fp && filesSet.size < 60) filesSet.add(fp)
      if (SHELL_TOOLS.has(r.tool_name) && cmdsSet.size < 40 && cmdsChars < 3000) {
        const cmd = r.text.replace(/\s+/g, ' ').trim().slice(0, 140)
        if (cmd && !cmdsSet.has(cmd)) {
          cmdsSet.add(cmd)
          cmdsChars += cmd.length + 1
        }
      }
    } else if (r.role === 'result') {
      if (isErrorText(r.text)) errorCount++
    }
  }

  if (!project) {
    const anyProj = rows.find(r => r.project)?.project
    if (anyProj) project = anyProj
  }

  const filesTouched = [...filesSet].join('\n')
  const toolsUsed = [...toolsSet].join(', ')
  const commandsSample = [...cmdsSet].join('\n')

  db.query(
    `INSERT OR REPLACE INTO sessions(
      machine, agent, session_id, project, file_path, started_at, ended_at,
      title, last_prompt, relayed, files_touched, tools_used, commands_sample,
      error_count, message_count
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    key.machine,
    key.agent,
    key.sessionId,
    project,
    primaryFile.path,
    startedAt,
    endedAt,
    title,
    lastPrompt,
    relayed,
    filesTouched,
    toolsUsed,
    commandsSample,
    errorCount,
    messageCount,
  )

  db.query('DELETE FROM sessions_fts WHERE machine = ? AND agent = ? AND session_id = ?').run(key.machine, key.agent, key.sessionId)
  db.query(
    `INSERT INTO sessions_fts(machine, agent, session_id, title, last_prompt, project, files_touched, commands_sample)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(key.machine, key.agent, key.sessionId, title, lastPrompt, project, filesTouched, commandsSample)
}

function pathUnderAnyRoot(filePath: string, roots: readonly string[]): boolean {
  for (const r of roots) {
    const prefix = r.endsWith('/') || r.endsWith('\\') ? r : `${r}/`
    const winPrefix = r.endsWith('\\') ? r : `${r}\\`
    if (filePath === r || filePath.startsWith(prefix) || filePath.startsWith(winPrefix)) return true
  }
  return false
}

/**
 * Incrementally synchronizes the SQLite + FTS5 index with transcript files on disk.
 * Strictly honors `mode` (`fast` scans only `tier === 'fast'`; `full` scans all tiers).
 * Never prunes a superseded copy before its replacement opens cleanly, and commits `files`,
 * `events`, `sessions`, and `sessions_fts` atomically in each batch transaction.
 */
export function syncIndex(
  db: Database,
  sources: readonly SourceSpec[] = defaultSources(),
  mode: SyncMode = 'full',
): IndexStats {
  const t0 = performance.now()
  const activeSources = mode === 'full' ? [...sources] : sources.filter(s => (s.tier ?? 'fast') === 'fast')

  const discovery = discoverFiles(activeSources)
  const discovered = discovery.files
  const discoveredMap = new Map<string, DiscoveredFile>()
  const discoveredByLogical = new Map<string, DiscoveredFile>()
  for (const f of discovered) {
    discoveredMap.set(f.path, f)
    const lkey = `${f.machine}::${f.agent}::${f.sessionId}::${f.isSubagent ? 1 : 0}::${f.subagentKey}`
    discoveredByLogical.set(lkey, f)
  }

  const storedRows = db
    .query(
      `SELECT path, session_id, agent, machine, is_subagent, subagent_key, priority,
              size, mtime_ms, byte_offset, line_count, ends_with_nl, prefix_hash
       FROM files`,
    )
    .all() as StoredFile[]

  let filesPruned = 0
  let filesSkipped = 0
  let filesIndexed = 0
  let filesAppended = 0
  let eventsInserted = 0
  const allUpdatedSessions = new Set<string>()

  const deleteEventsByFile = db.query('DELETE FROM events WHERE file_path = ?')
  const deleteFileRow = db.query('DELETE FROM files WHERE path = ?')
  const upsertFileRow = db.query(
    `INSERT OR REPLACE INTO files(
      path, session_id, agent, machine, is_subagent, subagent_key, priority,
      size, mtime_ms, byte_offset, line_count, ends_with_nl, prefix_hash, indexed_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
  const insertEvent = db.query(
    `INSERT INTO events(session_id, agent, machine, project, file_path, line_no, ts, role, tool_name, is_sidechain, relayed, text)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )

  // 1. Prune genuinely deleted files (missing from disk under cleanly scanned roots AND having no replacement
  //    in `discoveredByLogical` — replacements prune their superseded sibling atomically ONLY after opening!).
  const prunedSet = new Set<string>()
  const genuinelyDeleted: StoredFile[] = []
  for (const r of storedRows) {
    if (!pathUnderAnyRoot(r.path, discovery.scannedRoots)) continue
    if (discoveredMap.has(r.path)) continue
    const lkey = `${r.machine}::${r.agent}::${r.session_id}::${r.is_subagent}::${r.subagent_key}`
    // If a fallback/replacement copy exists for this logical key, defer pruning until step 3 opens it cleanly;
    // EXCEPT if the missing path itself no longer exists on disk, we must NOT let it outrank the fallback!
    if (discoveredByLogical.has(lkey)) {
      // Mark as absent-from-scanned-root so it cannot outrank the discovered fallback in step 2;
      // step 3 will delete it atomically after opening the fallback!
      prunedSet.add(r.path)
      continue
    }
    genuinelyDeleted.push(r)
    prunedSet.add(r.path)
  }

  if (genuinelyDeleted.length > 0) {
    const pruneTx = db.transaction((toRemove: StoredFile[]) => {
      const prunedSessions = new Map<string, SessionKey>()
      for (const old of toRemove) {
        deleteEventsByFile.run(old.path)
        deleteFileRow.run(old.path)
        const sk: SessionKey = { machine: old.machine, agent: old.agent, sessionId: old.session_id }
        prunedSessions.set(sessionKeyStr(sk), sk)
        filesPruned++
      }
      for (const sk of prunedSessions.values()) {
        refreshSessionRow(db, sk)
        allUpdatedSessions.add(sessionKeyStr(sk))
      }
    })
    pruneTx(genuinelyDeleted)
  }

  // Build active stored/logical maps excluding files already removed or absent from scanned roots
  const storedMap = new Map<string, StoredFile>()
  const activeLogicalMap = new Map<string, StoredFile[]>()
  const allLogicalMap = new Map<string, StoredFile[]>()
  for (const r of storedRows) {
    if (!genuinelyDeleted.includes(r)) {
      storedMap.set(r.path, r)
      const lkey = `${r.machine}::${r.agent}::${r.session_id}::${r.is_subagent}::${r.subagent_key}`
      const allList = allLogicalMap.get(lkey) ?? []
      allList.push(r)
      allLogicalMap.set(lkey, allList)
      const isUnreadable =
        discovery.unreadableFiles.has(r.path) || pathUnderAnyRoot(r.path, discovery.unreadableDirs)
      if (!prunedSet.has(r.path) && !isUnreadable) {
        const activeList = activeLogicalMap.get(lkey) ?? []
        activeList.push(r)
        activeLogicalMap.set(lkey, activeList)
      }
    }
  }

  // 2. Reconcile cross-tier copies using ONLY still-present siblings (absent rows never outrank fallbacks)
  type PendingFile = {
    file: DiscoveredFile
    prev?: StoredFile
    supersededPaths: string[]
  }
  const toProcess: PendingFile[] = []

  for (const file of discovered) {
    const lkey = `${file.machine}::${file.agent}::${file.sessionId}::${file.isSubagent ? 1 : 0}::${file.subagentKey}`
    const liveSiblings = (activeLogicalMap.get(lkey) ?? []).filter(s => s.path !== file.path)
    const beatenBySibling = liveSiblings.some(
      s => s.size > file.size || (s.size === file.size && s.priority > file.priority),
    )
    if (beatenBySibling) {
      filesSkipped++
      continue
    }

    const prev = storedMap.get(file.path)
    const supersededPaths = (allLogicalMap.get(lkey) ?? []).filter(s => s.path !== file.path).map(s => s.path)
    if (
      prev &&
      supersededPaths.length === 0 &&
      prev.size === file.size &&
      Math.abs(prev.mtime_ms - file.mtimeMs) < 1
    ) {
      if (mode === 'fast') {
        filesSkipped++
        continue
      }
      // On full sync, only skip when the entire file was indexed (`byte_offset === file.size`) AND its SHA-256 matches.
      // If `byte_offset < file.size`, trailing bytes (e.g. a previously incomplete JSON tail repaired in place) must be re-checked.
      let hashUnchanged = false
      if (prev.byte_offset === file.size && prev.prefix_hash && prev.byte_offset > 0) {
        try {
          const checkFd = openSync(file.path, 'r')
          try {
            hashUnchanged = computePrefixHash(checkFd, prev.byte_offset) === prev.prefix_hash
          } finally {
            closeSync(checkFd)
          }
        } catch {
          hashUnchanged = true
        }
      }
      if (hashUnchanged) {
        filesSkipped++
        continue
      }
    }
    toProcess.push({ file, prev, supersededPaths })
  }

  // 3. Index batches atomically: open & validate before deleting superseded/old rows, and refresh sessions in the SAME tx!
  const now = Date.now()
  const BATCH_SIZE = 40
  for (let i = 0; i < toProcess.length; i += BATCH_SIZE) {
    const batch = toProcess.slice(i, i + BATCH_SIZE)
    const tx = db.transaction(() => {
      const batchSessions = new Map<string, SessionKey>()
      for (const { file, prev, supersededPaths } of batch) {
        let fd: number
        try {
          fd = openSync(file.path, 'r')
        } catch (err: any) {
          if (err?.code === 'ENOENT' || err?.code === 'EACCES') continue
          throw err
        }

        try {
          let startOffset = 0
          let startLineNo = 0
          let prevEndsWithNl = true
          let isAppend = false

          if (
            prev &&
            prev.byte_offset > 0 &&
            file.size >= prev.byte_offset &&
            prev.prefix_hash &&
            computePrefixHash(fd, prev.byte_offset) === prev.prefix_hash
          ) {
            startOffset = prev.byte_offset
            startLineNo = prev.line_count
            prevEndsWithNl = prev.ends_with_nl !== 0
            isAppend = true
          }

          // Delete superseded copies & stale events ONLY after the replacement fd opened cleanly.
          for (const oldPath of supersededPaths) {
            deleteEventsByFile.run(oldPath)
            deleteFileRow.run(oldPath)
            filesPruned++
          }
          if (prev && !isAppend) {
            deleteEventsByFile.run(file.path)
          }

          const format: Format = file.agent
          const fileFallbackTime = format === 'codex' ? codexFileTime(file.path) : ''
          let detectedProject = ''

          if (isAppend && format === 'codex') {
            const sRow = db
              .query('SELECT project FROM sessions WHERE machine = ? AND agent = ? AND session_id = ?')
              .get(file.machine, format, file.sessionId) as { project: string } | null
            if (sRow?.project) detectedProject = sRow.project
          }

          const streamed = streamLinesFromFd(fd, startOffset, file.size, startLineNo, prevEndsWithNl, (rawLine, lineNo) => {
            // Scrub decoded JSON AST BEFORE parsing/flattening so structured keys & escapes are handled safely.
            const safeLine = scrubJsonLine(rawLine)
            if (format === 'codex' && !detectedProject) {
              const cwd = codexFolder(safeLine)
              if (cwd) detectedProject = scrub(cwd)
            }
            const rec = parseRecord(safeLine, format)
            if (!rec) return
            if (rec.cwd && !detectedProject) detectedProject = scrub(rec.cwd)
            const project = scrub(rec.cwd || detectedProject)
            const ts = rec.timestamp || fileFallbackTime
            const isSidechain = file.isSubagent || rec.isSidechain ? 1 : 0

            const entries = searchable(rec, true)
            for (const entry of entries) {
              const raw =
                entry.role === 'tool'
                  ? FILE_TOOLS.has(entry.name ?? '') && entry.summary
                    ? entry.summary
                    : entry.text || entry.summary || ''
                  : entry.text
              if (!raw.trim()) continue
              const cleaned = scrubAndClip(raw, MAX_TEXT[entry.role])
              if (!cleaned) continue
              if (entry.role === 'user' && !isSidechain && !titleOf([safeLine], format) && rec.isMeta) continue
              insertEvent.run(
                file.sessionId,
                format,
                file.machine,
                project,
                file.path,
                lineNo,
                ts,
                entry.role,
                entry.name ?? '',
                isSidechain,
                entry.relayed ? 1 : 0,
                cleaned,
              )
              eventsInserted++
            }
          })

          upsertFileRow.run(
            file.path,
            file.sessionId,
            format,
            file.machine,
            file.isSubagent ? 1 : 0,
            file.subagentKey,
            file.priority,
            file.size,
            file.mtimeMs,
            streamed.endOffset,
            streamed.endLineNo,
            streamed.endsWithNl ? 1 : 0,
            streamed.prefixHash,
            now,
          )
          const sk: SessionKey = { machine: file.machine, agent: format, sessionId: file.sessionId }
          batchSessions.set(sessionKeyStr(sk), sk)
          if (isAppend) filesAppended++
          else filesIndexed++
        } finally {
          closeSync(fd)
        }
      }

      for (const sk of batchSessions.values()) {
        refreshSessionRow(db, sk)
        allUpdatedSessions.add(sessionKeyStr(sk))
      }
    })
    tx()
  }

  return {
    mode,
    filesDiscovered: discovered.length,
    filesIndexed,
    filesAppended,
    filesSkipped,
    filesPruned,
    eventsInserted,
    sessionsUpdated: allUpdatedSessions.size,
    elapsedMs: Math.round(performance.now() - t0),
  }
}
