import { dlopen, FFIType } from 'bun:ffi'
import { randomBytes } from 'crypto'
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, statSync, unlinkSync, writeSync } from 'fs'
import { dirname } from 'path'
import type { Database } from 'bun:sqlite'
import { defaultDbPath, openReadOnlyDb, openWriteDb } from './schema'
import { syncIndex } from './indexer'
import { queryMemory, readSession, searchSessions } from './query'

const PROTOCOL_VERSION = '2024-11-05'
const SERVER_INFO = { name: 'session-memory', version: '0.1.0' }

const TOOLS = [
  {
    name: 'search_sessions',
    description:
      'Fast (<50ms) Porter-stemmed BM25 full-text search across all past agent sessions (Claude Code, Codex, Antigravity) on pc-wsl, pc-windows, and squad-host. Supports quoted phrases, natural-language reworded queries, and filters by agent, machine, project, since, or role. Returns ranked sessions with exact [ts L<line> role] pointers for read_session.',
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Search query (words, "quoted phrases", or "*" to browse latest sessions matching filters)',
        },
        agent: { type: 'string', enum: ['claude', 'codex', 'antigravity'], description: 'Filter by agent harness' },
        machine: { type: 'string', description: 'Filter by machine (e.g. pc-wsl, pc-windows, squad-host)' },
        project: { type: 'string', description: 'Substring or path prefix of the session working folder' },
        since: { type: 'string', description: 'ISO date/time or relative offset like 7d or 12h' },
        role: { type: 'string', enum: ['user', 'assistant', 'tool', 'result'], description: 'Filter by event role' },
        includeResults: { type: 'boolean', description: 'Also match tool result outputs (default false)' },
        limit: { type: 'number', description: 'Max sessions returned (default 10, max 50)' },
        refresh: { type: 'boolean', description: 'Force full incremental index sync across all roots before searching' },
      },
      required: ['query'],
    },
  },
  {
    name: 'query_memory',
    description:
      'Run a read-only SQLite SELECT/WITH query over the indexed session memory. Tables: sessions(machine, agent, session_id, project, file_path, started_at, ended_at, title, last_prompt, relayed, files_touched, tools_used, commands_sample, error_count, message_count), events(id, session_id, agent, machine, project, file_path, line_no, ts, role, tool_name, is_sidechain, relayed, text), events_fts(text, tool_name, project), results_fts(text, tool_name, project), sessions_fts(machine, agent, session_id, title, last_prompt, project, files_touched, commands_sample). Secrets are pre-redacted.',
    inputSchema: {
      type: 'object',
      properties: {
        sql: { type: 'string', description: 'Read-only SELECT or WITH SQL query' },
        limit: { type: 'number', description: 'Max rows returned (default 50, max 200)' },
        refresh: { type: 'boolean', description: 'Force full incremental index sync across all roots before querying' },
      },
      required: ['sql'],
    },
  },
  {
    name: 'read_session',
    description:
      'Read exact messages from the immutable raw transcript file on disk around a line number (L<n>), timestamp, or snippet text returned by search_sessions or query_memory. Supports tool_result lines and subagent:<name> pointers. Secrets are redacted.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Session id (full or at least first 8 characters)' },
        around: { type: 'string', description: 'Line (L123), timestamp, snippet text, or "subagent:<name> L123"; omit to read from the start' },
        subagent: { type: 'string', description: 'Optional subagent transcript name (e.g. agent-a1b2c3)' },
        machine: { type: 'string', description: 'Optional machine filter when the same session id exists on multiple machines' },
        agent: { type: 'string', enum: ['claude', 'codex', 'antigravity'], description: 'Optional agent filter' },
        count: { type: 'number', description: 'Messages before and after anchor (default 5, max 20)' },
      },
      required: ['id'],
    },
  },
]

const SYNC_INTERVAL_MS = 5000

const LOCK_EX = 2
const LOCK_NB = 4
const LOCK_UN = 8

let cachedFlock: ((fd: number, op: number) => number) | null | undefined

function getKernelFlock(): ((fd: number, op: number) => number) | null {
  if (cachedFlock !== undefined) return cachedFlock
  if (process.platform !== 'linux' && process.platform !== 'darwin') {
    cachedFlock = null
    return null
  }
  const libName = process.platform === 'darwin' ? 'libSystem.B.dylib' : 'libc.so.6'
  try {
    const lib = dlopen(libName, {
      flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
    })
    cachedFlock = (fd: number, op: number) => lib.symbols.flock(fd, op)
  } catch {
    cachedFlock = null
  }
  return cachedFlock
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err: any) {
    return err?.code === 'EPERM'
  }
}

/**
 * OS-backed non-blocking exclusive lock:
 * - On Linux/macOS: uses kernel `flock(fd, LOCK_EX | LOCK_NB)` on a persistent lock file (never unlinked!),
 *   so mutual exclusion is enforced by the kernel and released automatically on process exit or SIGKILL
 *   with zero stale-lock recovery race.
 * - Fallback (Windows): atomic `O_EXCL` lockfile with PID liveness and token ownership checks.
 */
export function tryAcquireLock(lockPath: string): (() => void) | null {
  mkdirSync(dirname(lockPath), { recursive: true })
  const kernelFlock = getKernelFlock()
  if (kernelFlock) {
    const fd = openSync(lockPath, 'a+')
    if (kernelFlock(fd, LOCK_EX | LOCK_NB) !== 0) {
      closeSync(fd)
      return null
    }
    let released = false
    return () => {
      if (released) return
      released = true
      try {
        kernelFlock(fd, LOCK_UN)
      } catch {}
      try {
        closeSync(fd)
      } catch {}
    }
  }

  const token = randomBytes(12).toString('hex')
  const payload = JSON.stringify({ pid: process.pid, token, ts: Date.now() })
  const attempt = (): boolean => {
    try {
      const fd = openSync(lockPath, 'wx')
      writeSync(fd, payload)
      closeSync(fd)
      return true
    } catch (err: any) {
      if (err?.code === 'EEXIST') return false
      throw err
    }
  }
  let acquired = attempt()
  if (!acquired) {
    try {
      const raw = readFileSync(lockPath, 'utf8')
      const info = JSON.parse(raw) as { pid?: number }
      if (typeof info.pid === 'number' && !isPidAlive(info.pid)) {
        if (readFileSync(lockPath, 'utf8') === raw) {
          unlinkSync(lockPath)
          acquired = attempt()
        }
      }
    } catch {}
  }
  if (!acquired) return null
  return () => {
    try {
      const cur = readFileSync(lockPath, 'utf8')
      const info = JSON.parse(cur) as { token?: string }
      if (info.token === token) unlinkSync(lockPath)
    } catch {}
  }
}

function isValidRpcId(id: unknown): id is string | number | null {
  return id === null || typeof id === 'string' || (typeof id === 'number' && Number.isFinite(id))
}

export class SessionMemoryServer {
  private readonly dbPath: string
  private writeDb: Database | null = null
  private readDb: Database | null = null
  private dbIno: number | null = null
  private lastSyncAt = 0

  constructor(dbPath = defaultDbPath()) {
    this.dbPath = dbPath
  }

  /** Reopens cached SQLite handles if the DB file on disk was replaced (inode changed). */
  private checkDbInode() {
    if (this.dbPath === ':memory:') return
    let curIno: number | null = null
    try {
      curIno = statSync(this.dbPath).ino
    } catch {
      curIno = null
    }
    if (this.dbIno !== null && curIno !== null && curIno !== this.dbIno) {
      this.close()
    }
    if (curIno !== null) this.dbIno = curIno
  }

  private ensureWriteDb(): Database {
    this.checkDbInode()
    if (!this.writeDb) {
      this.writeDb = openWriteDb(this.dbPath)
      if (this.dbPath !== ':memory:') {
        try {
          this.dbIno = statSync(this.dbPath).ino
        } catch {}
      }
    }
    return this.writeDb
  }

  private ensureReadDb(): Database {
    this.checkDbInode()
    if (!this.readDb) {
      if (this.dbPath === ':memory:') {
        this.ensureWriteDb()
      } else if (!existsSync(this.dbPath)) {
        // Never create/initialize the DB without holding the sync lock
        throw new Error('session-memory index is initializing in another process; retry shortly')
      }
      this.readDb = openReadOnlyDb(this.dbPath)
      if (this.dbPath !== ':memory:') {
        try {
          this.dbIno = statSync(this.dbPath).ino
        } catch {}
      }
    }
    return this.readDb
  }

  private maybeSync(force = false) {
    const now = Date.now()
    if (!force && this.lastSyncAt > 0 && now - this.lastSyncAt < SYNC_INTERVAL_MS) return

    if (this.dbPath === ':memory:') {
      syncIndex(this.ensureWriteDb(), undefined, force ? 'full' : 'fast')
      this.lastSyncAt = Date.now()
      return
    }

    const dbExists = existsSync(this.dbPath)
    const release = tryAcquireLock(`${this.dbPath}.sync.lock`)
    if (!release) {
      if (!force && dbExists) {
        this.lastSyncAt = Date.now()
        return
      }
      throw new Error(
        dbExists
          ? 'index sync is already running in another process; retry shortly'
          : 'session-memory index is initializing in another process; retry shortly',
      )
    }

    try {
      const db = this.ensureWriteDb()
      syncIndex(db, undefined, force ? 'full' : 'fast')
      this.lastSyncAt = Date.now()
    } catch (err) {
      if (force || !dbExists) throw err
    } finally {
      release()
    }
  }

  close() {
    try {
      this.readDb?.close()
    } catch {}
    try {
      this.writeDb?.close()
    } catch {}
    this.readDb = null
    this.writeDb = null
    this.dbIno = null
  }

  async handleRequest(msg: any): Promise<any | null> {
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
      return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } }
    }
    const { jsonrpc, method, params } = msg
    const hasId = Object.prototype.hasOwnProperty.call(msg, 'id')
    const id = hasId ? msg.id : undefined

    // Validate JSON-RPC 2.0 envelope BEFORE checking notification status
    if (jsonrpc !== '2.0' || typeof method !== 'string' || !method) {
      return {
        jsonrpc: '2.0',
        id: hasId && isValidRpcId(id) ? id : null,
        error: { code: -32600, message: 'Invalid Request: expected jsonrpc "2.0" and non-empty method string' },
      }
    }
    if (hasId && !isValidRpcId(id)) {
      return {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32600, message: 'Invalid Request: id must be string, number, or null' },
      }
    }
    if (params !== undefined && (typeof params !== 'object' || params === null)) {
      if (!hasId) return null
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32602, message: 'Invalid params: params must be an object or array when present' },
      }
    }

    // Valid notification (no id member) gets no response
    if (!hasId) return null

    try {
      if (method === 'initialize') {
        return {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: PROTOCOL_VERSION,
            capabilities: { tools: {} },
            serverInfo: SERVER_INFO,
          },
        }
      }
      if (method === 'ping') {
        return { jsonrpc: '2.0', id, result: {} }
      }
      if (method === 'tools/list') {
        return { jsonrpc: '2.0', id, result: { tools: TOOLS } }
      }
      if (method === 'tools/call') {
        if (!params || Array.isArray(params) || typeof params.name !== 'string') {
          return { jsonrpc: '2.0', id, error: { code: -32602, message: 'Invalid params: expected tool name string' } }
        }
        const name = params.name
        const args = params.arguments
        if (args !== undefined && (typeof args !== 'object' || args === null || Array.isArray(args))) {
          return { jsonrpc: '2.0', id, error: { code: -32602, message: 'Invalid params: arguments must be an object' } }
        }
        const a = (args ?? {}) as Record<string, unknown>

        if (name === 'search_sessions') {
          if (typeof a.query !== 'string' || !a.query.trim()) {
            return { jsonrpc: '2.0', id, error: { code: -32602, message: 'Invalid params: "query" must be a non-empty string' } }
          }
          this.maybeSync(a.refresh === true)
          const res = searchSessions(this.ensureReadDb(), {
            query: a.query,
            agent: typeof a.agent === 'string' ? a.agent : undefined,
            machine: typeof a.machine === 'string' ? a.machine : undefined,
            project: typeof a.project === 'string' ? a.project : undefined,
            since: typeof a.since === 'string' ? a.since : undefined,
            role: typeof a.role === 'string' ? a.role : undefined,
            includeResults: a.includeResults === true,
            limit: typeof a.limit === 'number' ? a.limit : undefined,
          })
          return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: res.text }] } }
        }

        if (name === 'query_memory') {
          if (typeof a.sql !== 'string' || !a.sql.trim()) {
            return { jsonrpc: '2.0', id, error: { code: -32602, message: 'Invalid params: "sql" must be a non-empty string' } }
          }
          this.maybeSync(a.refresh === true)
          const limit = typeof a.limit === 'number' ? a.limit : 50
          const res = queryMemory(this.ensureReadDb(), a.sql, limit)
          return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: res.text }] } }
        }

        if (name === 'read_session') {
          if (typeof a.id !== 'string' || !a.id.trim()) {
            return { jsonrpc: '2.0', id, error: { code: -32602, message: 'Invalid params: "id" must be a non-empty string' } }
          }
          this.maybeSync(false)
          const text = await readSession(this.ensureReadDb(), {
            id: a.id,
            around: typeof a.around === 'string' ? a.around : undefined,
            subagent: typeof a.subagent === 'string' ? a.subagent : undefined,
            machine: typeof a.machine === 'string' ? a.machine : undefined,
            agent: typeof a.agent === 'string' ? a.agent : undefined,
            count: typeof a.count === 'number' ? a.count : undefined,
          })
          return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text }] } }
        }

        return {
          jsonrpc: '2.0',
          id,
          error: { code: -32602, message: `Unknown tool: ${name}` },
        }
      }
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `Method not found: ${method}` },
      }
    } catch (err) {
      const text = err instanceof Error ? err.message : String(err)
      if (method === 'tools/call') {
        return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: `Error: ${text}` }], isError: true } }
      }
      return { jsonrpc: '2.0', id, error: { code: -32603, message: text } }
    }
  }
}

async function runStdio() {
  const server = new SessionMemoryServer()
  let buf = ''
  const decoder = new TextDecoder()

  const writeMsg = (payload: unknown) => {
    process.stdout.write(`${JSON.stringify(payload)}\n`)
  }

  for await (const chunk of Bun.stdin.stream()) {
    buf += decoder.decode(chunk, { stream: true })
    let nl: number
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim()
      buf = buf.slice(nl + 1)
      if (!line) continue
      let parsed: any
      try {
        parsed = JSON.parse(line)
      } catch {
        writeMsg({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })
        continue
      }
      const reply = await server.handleRequest(parsed)
      if (reply !== null) writeMsg(reply)
    }
  }
  server.close()
}

if (import.meta.main) {
  runStdio().catch(err => {
    process.stderr.write(`session-memory fatal: ${err instanceof Error ? err.stack : String(err)}\n`)
    process.exit(1)
  })
}
