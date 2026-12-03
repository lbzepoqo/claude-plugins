import { afterEach, describe, expect, test } from 'bun:test'
import { appendFileSync, chmodSync, mkdtempSync, mkdirSync, rmSync, statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { openReadOnlyDb, openWriteDb } from '../src/schema'
import { syncIndex } from '../src/indexer'
import { queryMemory, readSession, searchSessions } from '../src/query'
import { SessionMemoryServer, tryAcquireLock } from '../src/server'

const temps: string[] = []
const chmodRestore: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'session-memory-test-'))
  temps.push(dir)
  return dir
}

afterEach(() => {
  while (chmodRestore.length) {
    try {
      chmodSync(chmodRestore.pop()!, 0o755)
    } catch {}
  }
  while (temps.length) {
    const d = temps.pop()!
    try {
      rmSync(d, { recursive: true, force: true })
    } catch {}
  }
})

function claudeUser(sessionId: string, cwd: string, ts: string, text: string) {
  return JSON.stringify({ type: 'user', sessionId, cwd, timestamp: ts, message: { role: 'user', content: text } })
}

function claudeAssistant(sessionId: string, cwd: string, ts: string, text: string, tool?: { name: string; input: Record<string, unknown> }) {
  const content: any[] = []
  if (text) content.push({ type: 'text', text })
  if (tool) content.push({ type: 'tool_use', id: 'tu_1', name: tool.name, input: tool.input })
  return JSON.stringify({ type: 'assistant', sessionId, cwd, timestamp: ts, message: { role: 'assistant', content } })
}

function codexMeta(cwd: string, ts: string) {
  return JSON.stringify({ type: 'session_meta', timestamp: ts, payload: { cwd } })
}

function codexMsg(role: 'user' | 'assistant', ts: string, text: string) {
  return JSON.stringify({ type: 'response_item', timestamp: ts, payload: { type: 'message', role, content: [{ type: 'input_text', text }] } })
}

function codexTool(name: string, ts: string, args: Record<string, unknown>) {
  return JSON.stringify({ type: 'response_item', timestamp: ts, payload: { type: 'function_call', name, arguments: JSON.stringify(args) } })
}

function agUser(ts: string, text: string) {
  return JSON.stringify({ type: 'USER_INPUT', created_at: ts, content: `<USER_REQUEST><user_request>${text}</user_request></USER_REQUEST>` })
}

function agAssistant(ts: string, text: string, tool?: { name: string; args: Record<string, unknown> }) {
  return JSON.stringify({
    type: 'PLANNER_RESPONSE',
    created_at: ts,
    content: text,
    tool_calls: tool ? [tool] : [],
  })
}

describe('session-memory 3-tier index', () => {
  test('indexes Claude, Codex, and Antigravity across machines with Porter stemming, BM25, dedup, and clean files_touched', () => {
    const root = makeTempDir()
    const dbPath = join(root, 'index.sqlite')
    const wslClaude = join(root, 'wsl-claude')
    const archiveWslClaude = join(root, 'archive-wsl-claude')
    const wslCodex = join(root, 'wsl-codex')
    const winAg = join(root, 'win-ag', '11111111-2222-3333-4444-555555555555', '.system_generated', 'logs')
    const squadClaude = join(root, 'squad-claude')

    for (const d of [wslClaude, archiveWslClaude, wslCodex, winAg, squadClaude]) mkdirSync(d, { recursive: true })

    const claudeId = 'aaaaaaaa-1111-2222-3333-444444444444'
    const claudeContent = [
      claudeUser(claudeId, '/home/ghoti/projects/fobkeep', '2026-12-01T10:00:00Z', 'Create an animated demo for layer rotation in fobkeep'),
      claudeAssistant(claudeId, '/home/ghoti/projects/fobkeep', '2026-12-01T10:01:00Z', 'Building the animated rotation walkthrough.', {
        name: 'Edit',
        input: {
          file_path: '/home/ghoti/projects/fobkeep/src/rotation.ts',
          old_string: 'const oldVal = 1',
          new_string: 'const newVal = 2',
        },
      }),
    ].join('\n') + '\n'

    writeFileSync(join(wslClaude, `${claudeId}.jsonl`), claudeContent)
    writeFileSync(join(archiveWslClaude, `${claudeId}.jsonl`), claudeContent.split('\n')[0] + '\n')

    const codexId = 'bbbbbbbb-1111-2222-3333-444444444444'
    writeFileSync(
      join(wslCodex, `rollout-2026-12-02T09-00-00-${codexId}.jsonl`),
      [
        codexMeta('/home/ghoti/projects/compact-timing', '2026-12-02T09:00:00Z'),
        codexMsg('user', '2026-12-02T09:00:01Z', 'Review dynamic mode partial compaction'),
        codexMsg('assistant', '2026-12-02T09:01:00Z', 'Checked partial compaction split anchor invariants.'),
      ].join('\n') + '\n',
    )

    const agId = '11111111-2222-3333-4444-555555555555'
    writeFileSync(
      join(winAg, 'transcript_full.jsonl'),
      [
        agUser('2026-12-02T12:00:00Z', 'Diagnose my Wi-Fi network adapter bottlenecks'),
        agAssistant('2026-12-02T12:00:10Z', 'Inspecting Windows wireless adapters.', {
          name: 'run_command',
          args: { CommandLine: 'Get-NetAdapter | Select-Object Name, LinkSpeed' },
        }),
      ].join('\n') + '\n',
    )
    writeFileSync(join(winAg, 'transcript.jsonl'), agUser('2026-12-02T12:00:00Z', 'TRUNCATED DUPLICATE') + '\n')

    const squadId = 'cccccccc-1111-2222-3333-444444444444'
    writeFileSync(
      join(squadClaude, `${squadId}.jsonl`),
      [
        claudeUser(squadId, '/opt/fobkeep', '2026-11-19T08:00:00Z', 'Check nginx2shell vulnerability on Pterodactyl'),
        claudeAssistant(squadId, '/opt/fobkeep', '2026-11-19T08:01:00Z', 'Checking running docker containers.', {
          name: 'Bash',
          input: { command: 'docker ps --format "{{.Names}}"' },
        }),
      ].join('\n') + '\n',
    )

    const db = openWriteDb(dbPath)
    const sources = [
      { root: wslClaude, machine: 'pc-wsl', priority: 30, tier: 'fast' as const },
      { root: archiveWslClaude, machine: 'pc-wsl', priority: 10, tier: 'archive' as const },
      { root: wslCodex, machine: 'pc-wsl', priority: 30, tier: 'fast' as const },
      { root: join(root, 'win-ag'), machine: 'pc-windows', priority: 28, tier: 'slow' as const },
      { root: squadClaude, machine: 'squad-host', priority: 10, tier: 'archive' as const },
    ]
    const stats = syncIndex(db, sources, 'full')
    expect(stats.filesDiscovered).toBe(4)
    expect(stats.filesIndexed).toBe(4)

    const stats2 = syncIndex(db, sources, 'full')
    expect(stats2.filesSkipped).toBe(4)
    expect(stats2.filesIndexed).toBe(0)

    const readDb = openReadOnlyDb(dbPath)
    expect(searchSessions(readDb, { query: 'animations rotating layers' }).hits[0]?.sessionId).toBe(claudeId)
    expect(searchSessions(readDb, { query: 'nginx2shell Pterodactyl', machine: 'squad-host' }).hits[0]?.sessionId).toBe(squadId)
    expect(searchSessions(readDb, { query: 'Get-NetAdapter', agent: 'antigravity' }).hits[0]?.sessionId).toBe(agId)
    expect(searchSessions(readDb, { query: 'partial compaction', project: 'compact-timing', agent: 'codex' }).hits[0]?.sessionId).toBe(codexId)

    // `files_touched` must contain ONLY the file path, never Edit's old_string/new_string text
    const sqlRes = queryMemory(
      readDb,
      "SELECT session_id, files_touched FROM sessions WHERE files_touched LIKE '%rotation.ts%'",
    )
    expect(sqlRes.rows.length).toBe(1)
    expect(sqlRes.rows[0]?.files_touched).toBe('/home/ghoti/projects/fobkeep/src/rotation.ts')
    expect(String(sqlRes.rows[0]?.files_touched)).not.toContain('oldVal')

    readDb.close()
    db.close()
  })

  test('detects rewrites via prefix hash, handles pending newline on append, and prunes deleted files', () => {
    const root = makeTempDir()
    const dbPath = join(root, 'index.sqlite')
    const dir = join(root, 'claude')
    mkdirSync(dir, { recursive: true })
    const sid = 'dddddddd-1111-2222-3333-444444444444'
    const file = join(dir, `${sid}.jsonl`)
    const sources = [{ root: dir, machine: 'pc-wsl', priority: 30, tier: 'fast' as const }]

    // Write valid final JSON line WITHOUT trailing newline
    writeFileSync(file, claudeUser(sid, '/repo', '2026-12-03T01:00:00Z', 'Initial alpha prompt'))
    const db = openWriteDb(dbPath)
    const s1 = syncIndex(db, sources, 'full')
    expect(s1.filesIndexed).toBe(1)

    // Append newline + line 2 -> line_no must be exactly 2, NOT 3!
    appendFileSync(file, '\n' + claudeAssistant(sid, '/repo', '2026-12-03T01:01:00Z', 'Unique zebra discovery in turn two') + '\n')
    const s2 = syncIndex(db, sources, 'full')
    expect(s2.filesAppended).toBe(1)
    const r = searchSessions(db, { query: 'zebra discovery' })
    expect(r.hits[0]?.snippets[0]?.lineNo).toBe(2)

    // Larger rewrite replacing the old prompt -> prefix_hash mismatch forces full re-index, removing old prompt
    writeFileSync(
      file,
      [
        claudeUser(sid, '/repo', '2026-12-03T01:00:00Z', 'Completely rewritten cobalt prompt with extra length padding'),
        claudeAssistant(sid, '/repo', '2026-12-03T01:02:00Z', 'Completely rewritten second turn replacing earlier content'),
      ].join('\n') + '\n',
    )
    const s3 = syncIndex(db, sources, 'full')
    expect(s3.filesIndexed).toBe(1)
    expect(s3.filesAppended).toBe(0)
    expect(searchSessions(db, { query: 'Initial alpha' }).hits.length).toBe(0)
    expect(searchSessions(db, { query: 'rewritten cobalt' }).hits[0]?.sessionId).toBe(sid)

    // Deleting file prunes its events and session
    unlinkSync(file)
    const s4 = syncIndex(db, sources, 'full')
    expect(s4.filesPruned).toBe(1)
    expect(searchSessions(db, { query: 'rewritten cobalt' }).hits.length).toBe(0)
    db.close()
  })

  test('hard invariant: redacts structured tool secrets, cwd tokens, clip-boundary tokens, and read_session output', async () => {
    const root = makeTempDir()
    const dbPath = join(root, 'index.sqlite')
    const dir = join(root, 'claude')
    const codexDir = join(root, 'codex')
    mkdirSync(dir, { recursive: true })
    mkdirSync(codexDir, { recursive: true })

    const sid = 'eeeeeeee-1111-2222-3333-444444444444'
    const codexId = 'efefefef-1111-2222-3333-444444444444'
    const ghToken = 'ghp_AbCdEfGhIjKlMnOpQrStUvWxYz0123456789'
    const awsKey = 'AKIAIOSFODNN7REALKEY'
    const antKey = 'sk-ant-api03-supersecretkeyvalue1234567890'
    const pgUrl = 'postgres://admin:SuperSecretPass99@db.internal:5432/app'
    const structPass = 'MyStructuredToolPass987654'
    const codexPass = 'CodexDoubleEscapedPass98765'
    const cwdToken = 'ghp_CwdSecretToken1234567890abcdefghijkl'
    const boundaryToken = 'ghp_BoundarySpanToken1234567890abcdefghi'
    // Put a token right across the 70% head clip boundary of a 9000-char user message (max=8000 -> head=5600)
    const boundaryMsg = 'a'.repeat(5585) + boundaryToken + 'b'.repeat(4000)

    writeFileSync(
      join(dir, `${sid}.jsonl`),
      [
        claudeUser(sid, `/tmp/${cwdToken}/repo`, '2026-12-03T02:00:00Z', `Deploy failed with ${ghToken} and ${awsKey}`),
        claudeAssistant(sid, `/tmp/${cwdToken}/repo`, '2026-12-03T02:01:00Z', `Checked ${antKey} and ${pgUrl}`, {
          name: 'custom_auth',
          input: { password: structPass, host: 'db.local' },
        }),
        claudeUser(sid, `/tmp/${cwdToken}/repo`, '2026-12-03T02:02:00Z', boundaryMsg),
      ].join('\n') + '\n',
    )

    writeFileSync(
      join(codexDir, `rollout-2026-12-03T02-00-00-${codexId}.jsonl`),
      [
        codexMeta(`/tmp/${cwdToken}/codex`, '2026-12-03T02:00:00Z'),
        codexTool('login', '2026-12-03T02:00:05Z', { password: codexPass, user: 'ops' }),
      ].join('\n') + '\n',
    )

    const sources = [
      { root: dir, machine: 'pc-wsl', priority: 30, tier: 'fast' as const },
      { root: codexDir, machine: 'pc-wsl', priority: 30, tier: 'fast' as const },
    ]
    const db = openWriteDb(dbPath)
    syncIndex(db, sources, 'full')
    const readDb = openReadOnlyDb(dbPath)

    const rawDump =
      JSON.stringify(queryMemory(readDb, 'SELECT project, text FROM events').rows) +
      JSON.stringify(queryMemory(readDb, 'SELECT project, title, last_prompt, commands_sample FROM sessions').rows)

    for (const secret of [ghToken, awsKey, antKey, 'SuperSecretPass99', structPass, codexPass, cwdToken, boundaryToken, 'BoundarySpanToken']) {
      expect(rawDump).not.toContain(secret)
    }

    const readOut = await readSession(readDb, { id: sid.slice(0, 8), around: 'L1', count: 5 }, sources)
    for (const secret of [ghToken, awsKey, antKey, 'SuperSecretPass99', structPass, cwdToken]) {
      expect(readOut).not.toContain(secret)
    }

    readDb.close()
    db.close()
  })

  test('hard invariant: query_memory blocks writes/DDL, accepts brackets & trailing comments, and bounds iteration', () => {
    const root = makeTempDir()
    const dbPath = join(root, 'index.sqlite')
    const db = openWriteDb(dbPath)
    for (let i = 1; i <= 12; i++) {
      db.query('INSERT INTO meta(key, value) VALUES (?, ?)').run(`k${i}`, `v${i}`)
    }
    db.close()
    const readDb = openReadOnlyDb(dbPath)

    for (const bad of [
      'DELETE FROM events',
      'DROP TABLE sessions',
      'INSERT INTO meta VALUES ("a","b")',
      'UPDATE meta SET value="x"',
      'PRAGMA journal_mode=DELETE',
      "ATTACH DATABASE '/tmp/x.db' AS x",
      'SELECT 1; DROP TABLE meta',
      '/* comment */ DELETE FROM meta',
    ]) {
      expect(() => queryMemory(readDb, bad)).toThrow()
    }

    // Valid SQLite bracket identifiers + trailing comment after semicolon
    const bracket = queryMemory(readDb, 'SELECT [key], [value] FROM [meta] LIMIT 3; -- trailing comment', 10)
    expect(bracket.rows.length).toBe(3)

    // Bounded execution stops at limit=2 and sets truncated=true
    const bounded = queryMemory(readDb, 'SELECT key FROM meta', 2)
    expect(bounded.rows.length).toBe(2)
    expect(bounded.truncated).toBe(true)

    readDb.close()
  })

  test('subagent pointers open the subagent transcript, role filter applies everywhere, and symlink escape is refused', async () => {
    const root = makeTempDir()
    const outside = makeTempDir()
    const dbPath = join(root, 'index.sqlite')
    const dir = join(root, 'claude')
    const sid = '56565656-1111-2222-3333-444444444444'
    const subDir = join(dir, sid, 'subagents')
    mkdirSync(subDir, { recursive: true })

    writeFileSync(
      join(dir, `${sid}.jsonl`),
      claudeUser(sid, '/repo', '2026-12-03T07:00:00Z', 'Parent prompt only without assistant') + '\n',
    )
    writeFileSync(
      join(subDir, 'agent-sub1.jsonl'),
      [
        claudeUser(sid, '/repo', '2026-12-03T07:00:05Z', 'Subagent task prompt'),
        claudeAssistant(sid, '/repo', '2026-12-03T07:00:10Z', 'Unique subagent orchid finding on line two'),
      ].join('\n') + '\n',
    )

    const sources = [{ root: dir, machine: 'pc-wsl', priority: 30, tier: 'fast' as const }]
    const db = openWriteDb(dbPath)
    syncIndex(db, sources, 'full')
    const readDb = openReadOnlyDb(dbPath)

    // Search matches subagent line and emits `subagent:agent-sub1` pointer
    const hit = searchSessions(readDb, { query: 'subagent orchid finding' })
    expect(hit.hits[0]?.snippets[0]?.subagent).toBe('agent-sub1')
    expect(hit.text).toContain('subagent:agent-sub1')

    // read_session opens the subagent file when given `subagent:agent-sub1 L2`
    const subRead = await readSession(readDb, { id: sid.slice(0, 8), around: 'subagent:agent-sub1 L2', count: 2 }, sources)
    expect(subRead).toContain('Unique subagent orchid finding')

    // role='tool' must return 0 sessions (no tool events exist) in BOTH search AND browse("*") mode
    expect(searchSessions(readDb, { query: '*', role: 'tool' }).hits.length).toBe(0)
    expect(searchSessions(readDb, { query: 'Parent prompt', role: 'tool' }).hits.length).toBe(0)
    expect(searchSessions(readDb, { query: 'Parent prompt', role: 'user' }).hits[0]?.sessionId).toBe(sid)

    // Symlink swap after indexing escaping outside configured roots must be refused by readSession
    const escapedTarget = join(outside, 'secret.jsonl')
    writeFileSync(escapedTarget, claudeUser(sid, '/outside', '2026-12-03T07:00:00Z', 'Outside secret') + '\n')
    const linkSid = '78787878-1111-2222-3333-444444444444'
    const linkPath = join(dir, `${linkSid}.jsonl`)
    writeFileSync(linkPath, claudeUser(linkSid, '/repo', '2026-12-03T07:00:00Z', 'Legitimate file before swap') + '\n')
    syncIndex(db, sources, 'full')
    unlinkSync(linkPath)
    symlinkSync(escapedTarget, linkPath)
    await expect(readSession(readDb, { id: linkSid.slice(0, 8) }, sources)).rejects.toThrow(/outside configured roots/i)

    readDb.close()
    db.close()
  })

  test('fast sync reconciles cross-tier copies without duplicating and skips pruning unreadable roots', () => {
    const root = makeTempDir()
    const dbPath = join(root, 'index.sqlite')
    const liveDir = join(root, 'live')
    const archiveDir = join(root, 'archive')
    mkdirSync(liveDir, { recursive: true })
    mkdirSync(archiveDir, { recursive: true })

    const sid = '90909090-1111-2222-3333-444444444444'
    // Archive copy is larger than live copy
    writeFileSync(
      join(archiveDir, `${sid}.jsonl`),
      [
        claudeUser(sid, '/repo', '2026-12-03T08:00:00Z', 'First turn archived'),
        claudeAssistant(sid, '/repo', '2026-12-03T08:01:00Z', 'Second turn archived making it larger'),
      ].join('\n') + '\n',
    )
    writeFileSync(join(liveDir, `${sid}.jsonl`), claudeUser(sid, '/repo', '2026-12-03T08:00:00Z', 'First turn archived') + '\n')

    const sources = [
      { root: liveDir, machine: 'pc-wsl', priority: 30, tier: 'fast' as const },
      { root: archiveDir, machine: 'pc-wsl', priority: 10, tier: 'archive' as const },
    ]
    const db = openWriteDb(dbPath)
    syncIndex(db, sources, 'full')
    expect((db.query('SELECT COUNT(*) as c FROM files').get() as any).c).toBe(1)

    // Subsequent fast sync sees smaller live copy, must NOT duplicate alongside larger archive copy
    syncIndex(db, sources, 'fast')
    expect((db.query('SELECT COUNT(*) as c FROM files').get() as any).c).toBe(1)

    // Unreadable root must NOT prune existing indexed files
    chmodSync(archiveDir, 0o000)
    chmodRestore.push(archiveDir)
    syncIndex(db, sources, 'full')
    expect((db.query('SELECT COUNT(*) as c FROM files').get() as any).c).toBe(1)
    db.close()
  })

  test('MCP server validates JSON-RPC envelopes, tool params, unknown tools (-32602), and skips locked background syncs', async () => {
    const root = makeTempDir()
    const dbPath = join(root, 'index.sqlite')
    const dir = join(root, 'claude')
    mkdirSync(dir, { recursive: true })
    const sid = 'ffffffff-1111-2222-3333-444444444444'
    writeFileSync(
      join(dir, `${sid}.jsonl`),
      [
        claudeUser(sid, '/repo/alpha', '2026-12-03T05:00:00Z', 'Investigate webhook signature mismatch on alpha'),
        claudeAssistant(sid, '/repo/alpha', '2026-12-03T05:01:00Z', 'Found trailing newline in HMAC secret verification.'),
      ].join('\n') + '\n',
    )

    const prevRoots = process.env.SESSION_MEMORY_ROOTS
    process.env.SESSION_MEMORY_ROOTS = `pc-wsl=${dir}`
    const server = new SessionMemoryServer(dbPath)
    try {
      // Malformed envelope missing jsonrpc -> -32600
      const badEnv = await server.handleRequest({ id: 99, method: 'ping' })
      expect(badEnv.error.code).toBe(-32600)

      // Unknown tool -> -32602 (per MCP 2024-11-05 spec)
      const unknownTool = await server.handleRequest({
        jsonrpc: '2.0',
        id: 98,
        method: 'tools/call',
        params: { name: 'no_such_tool', arguments: {} },
      })
      expect(unknownTool.error.code).toBe(-32602)

      // Missing required query -> -32602 before sync
      const missingQuery = await server.handleRequest({
        jsonrpc: '2.0',
        id: 97,
        method: 'tools/call',
        params: { name: 'search_sessions', arguments: {} },
      })
      expect(missingQuery.error.code).toBe(-32602)

      // Populate DB cleanly
      const search1 = await server.handleRequest({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'search_sessions', arguments: { query: 'HMAC signature mismatch' } },
      })
      expect(search1.result.content[0].text).toContain(sid)

      // Hold real OS-backed lock: second acquirer fails immediately, and second server reads from WAL without throwing
      const releaseHeld = tryAcquireLock(`${dbPath}.sync.lock`)
      expect(releaseHeld).not.toBeNull()
      expect(tryAcquireLock(`${dbPath}.sync.lock`)).toBeNull()
      const server2 = new SessionMemoryServer(dbPath)
      try {
        const search2 = await server2.handleRequest({
          jsonrpc: '2.0',
          id: 4,
          method: 'tools/call',
          params: { name: 'search_sessions', arguments: { query: 'HMAC signature mismatch' } },
        })
        expect(search2.result.isError).toBeUndefined()
        expect(search2.result.content[0].text).toContain(sid)
      } finally {
        server2.close()
        releaseHeld?.()
      }
      // After release, lock can be acquired again cleanly
      const reacquire = tryAcquireLock(`${dbPath}.sync.lock`)
      expect(reacquire).not.toBeNull()
      reacquire?.()

      // Strict JSON-RPC 2.0 validation: empty object, object id, and scalar params
      expect((await server.handleRequest({})).error.code).toBe(-32600)
      expect((await server.handleRequest({ jsonrpc: '2.0', id: { bad: 1 }, method: 'ping' })).error.code).toBe(-32600)
      expect((await server.handleRequest({ jsonrpc: '2.0', id: 5, method: 'ping', params: 'scalar' })).error.code).toBe(-32602)
    } finally {
      server.close()
      if (prevRoots === undefined) delete process.env.SESSION_MEMORY_ROOTS
      else process.env.SESSION_MEMORY_ROOTS = prevRoots
    }
  })

  test('regression suite: AST redaction with whitespace/escapes/PEM, middle rewrite, nested chmod, fallback promotion, composite machine key, tool_result anchor, strict fast mode, and in-place rebuild', async () => {
    const root = makeTempDir()
    const dbPath = join(root, 'index.sqlite')
    const wslDir = join(root, 'wsl')
    const winDir = join(root, 'win')
    const archiveDir = join(root, 'archive')
    const nestedDir = join(wslDir, 'lvl1', 'lvl2')
    mkdirSync(nestedDir, { recursive: true })
    mkdirSync(winDir, { recursive: true })
    mkdirSync(archiveDir, { recursive: true })

    // 1. AST redaction preserves valid JSON when PEM/whitespace/escaped credentials appear
    const secSid = '11223344-1111-2222-3333-444444444444'
    const wsPass = 'my spaced secret pass 999'
    const escPass = 'esc"quote\\secret999'
    const pem = '-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEA1234567890\n-----END RSA PRIVATE KEY-----'
    writeFileSync(
      join(nestedDir, `${secSid}.jsonl`),
      [
        claudeUser(secSid, '/repo', '2026-12-03T09:00:00Z', `Line with PEM ${pem} and normal quartz marker`),
        claudeAssistant(secSid, '/repo', '2026-12-03T09:00:05Z', 'Calling auth tool', {
          name: 'auth_tool',
          input: { password: wsPass, api_key: escPass },
        }),
        JSON.stringify({
          type: 'user',
          sessionId: secSid,
          cwd: '/repo',
          timestamp: '2026-12-03T09:00:08Z',
          message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_1', content: 'EXACT_TOOL_RESULT_MARKER_4455' }] },
        }),
        claudeUser(secSid, '/repo', '2026-12-03T09:00:10Z', 'Follow-up prompt after result'),
      ].join('\n') + '\n',
    )

    // 2. Same session UUID on two different machines stays distinct
    const sharedSid = '55667788-1111-2222-3333-444444444444'
    writeFileSync(join(wslDir, `${sharedSid}.jsonl`), claudeUser(sharedSid, '/wsl-repo', '2026-12-03T09:01:00Z', 'Linux-only wsl-exclusive prompt') + '\n')
    writeFileSync(join(winDir, `${sharedSid}.jsonl`), claudeUser(sharedSid, 'C:\\win-repo', '2026-12-03T09:02:00Z', 'Windows-only win-exclusive prompt') + '\n')

    // 3. Archive-only session for strict fast-mode test
    const archSid = '99aabbcc-1111-2222-3333-444444444444'
    writeFileSync(join(archiveDir, `${archSid}.jsonl`), claudeUser(archSid, '/opt/squad', '2026-12-03T09:03:00Z', 'Archive-only cobalt entry') + '\n')

    const sources = [
      { root: wslDir, machine: 'pc-wsl', priority: 30, tier: 'fast' as const },
      { root: winDir, machine: 'pc-windows', priority: 28, tier: 'slow' as const },
      { root: archiveDir, machine: 'squad-host', priority: 10, tier: 'archive' as const },
    ]

    const db = openWriteDb(dbPath)
    // Strict fast mode on empty DB must NOT index slow/archive tiers
    const fastOnly = syncIndex(db, sources, 'fast')
    expect(fastOnly.mode).toBe('fast')
    expect(searchSessions(db, { query: 'Archive-only cobalt' }).hits.length).toBe(0)

    // Full sync indexes all 3 tiers
    syncIndex(db, sources, 'full')
    const readDb = openReadOnlyDb(dbPath)

    // PEM line survived JSON parsing while all secrets were redacted
    expect(searchSessions(readDb, { query: 'normal quartz marker' }).hits[0]?.sessionId).toBe(secSid)
    const dump = JSON.stringify(queryMemory(readDb, 'SELECT text FROM events').rows)
    for (const s of [wsPass, 'quote\\\\secret999', 'esc"quote', 'MIIEpAIBAAKCAQEA']) {
      expect(dump).not.toContain(s)
    }

    // Tool-result anchor at L3 renders the result directly instead of skipping to L4
    const resRead = await readSession(readDb, { id: secSid.slice(0, 8), around: 'L3', count: 1 }, sources)
    expect(resRead).toContain('EXACT_TOOL_RESULT_MARKER_4455')

    // Composite machine identity keeps same UUID separate across pc-wsl and pc-windows
    const winHit = searchSessions(readDb, { query: 'win-exclusive', machine: 'pc-windows' })
    expect(winHit.hits.length).toBe(1)
    expect(winHit.hits[0]?.machine).toBe('pc-windows')
    expect(searchSessions(readDb, { query: '*', machine: 'pc-windows' }).hits.some(h => h.sessionId === sharedSid)).toBe(true)

    // Nested permission failure two levels deep must NOT prune indexed files under that root
    chmodSync(nestedDir, 0o000)
    chmodRestore.push(nestedDir)
    syncIndex(db, sources, 'full')
    expect(searchSessions(readDb, { query: 'normal quartz marker' }).hits[0]?.sessionId).toBe(secSid)
    chmodSync(nestedDir, 0o755)

    // Same-size middle rewrite outside head 4KiB + tail 256B must be caught and re-indexed
    const midSid = 'abcd1234-1111-2222-3333-444444444444'
    const midFile = join(wslDir, `${midSid}.jsonl`)
    const padHead = 'H'.repeat(5000)
    const padTail = 'T'.repeat(500)
    writeFileSync(midFile, claudeUser(midSid, '/repo', '2026-12-03T09:10:00Z', `${padHead} OLDMIDTOKEN1 ${padTail}`) + '\n')
    syncIndex(db, sources, 'full')
    expect(searchSessions(readDb, { query: 'OLDMIDTOKEN1' }).hits[0]?.sessionId).toBe(midSid)
    writeFileSync(midFile, claudeUser(midSid, '/repo', '2026-12-03T09:10:00Z', `${padHead} NEWMIDTOKEN2 ${padTail}`) + '\n')
    syncIndex(db, sources, 'full')
    expect(searchSessions(readDb, { query: 'OLDMIDTOKEN1' }).hits.length).toBe(0)
    expect(searchSessions(readDb, { query: 'NEWMIDTOKEN2' }).hits[0]?.sessionId).toBe(midSid)

    // Preferred copy deleted -> fallback copy promoted immediately in the SAME sync (never empty for one sync!)
    const fbSid = 'fedc4321-1111-2222-3333-444444444444'
    const prefDir = join(root, 'pref')
    const backDir = join(root, 'back')
    mkdirSync(prefDir, { recursive: true })
    mkdirSync(backDir, { recursive: true })
    const prefFile = join(prefDir, `${fbSid}.jsonl`)
    const backFile = join(backDir, `${fbSid}.jsonl`)
    writeFileSync(prefFile, claudeUser(fbSid, '/repo', '2026-12-03T09:20:00Z', 'Preferred larger fallback test text padded') + '\n')
    writeFileSync(backFile, claudeUser(fbSid, '/repo', '2026-12-03T09:20:00Z', 'Fallback copy') + '\n')
    const fbSources = [
      { root: prefDir, machine: 'pc-wsl', priority: 30, tier: 'fast' as const },
      { root: backDir, machine: 'pc-wsl', priority: 10, tier: 'archive' as const },
    ]
    syncIndex(db, fbSources, 'full')
    expect(searchSessions(readDb, { query: 'Preferred larger' }).hits[0]?.sessionId).toBe(fbSid)
    unlinkSync(prefFile)
    syncIndex(db, fbSources, 'full')
    expect(searchSessions(readDb, { query: 'Fallback copy' }).hits[0]?.sessionId).toBe(fbSid)

    // In-place rebuild keeps already-open readonly connection seeing updated data (no deleted-inode split)
    const rebuilt = openWriteDb(dbPath, { rebuild: true })
    syncIndex(rebuilt, fbSources, 'full')
    rebuilt.close()
    expect(searchSessions(readDb, { query: 'Fallback copy' }).hits[0]?.sessionId).toBe(fbSid)

    // Round 3 regressions:
    // (a) chmod 000 on indexed preferred copy promotes readable archive fallback immediately
    const permSid = '13572468-1111-2222-3333-444444444444'
    const permLive = join(prefDir, `${permSid}.jsonl`)
    const permArch = join(backDir, `${permSid}.jsonl`)
    writeFileSync(permLive, claudeUser(permSid, '/repo', '2026-12-03T09:30:00Z', 'Live preferred copy with extra bytes') + '\n')
    writeFileSync(permArch, claudeUser(permSid, '/repo', '2026-12-03T09:30:00Z', 'Readable archive fallback copy') + '\n')
    syncIndex(db, fbSources, 'full')
    expect(searchSessions(readDb, { query: 'Live preferred' }).hits[0]?.sessionId).toBe(permSid)
    chmodSync(permLive, 0o000)
    chmodRestore.push(permLive)
    syncIndex(db, fbSources, 'full')
    expect(searchSessions(readDb, { query: 'Readable archive fallback' }).hits[0]?.sessionId).toBe(permSid)
    chmodSync(permLive, 0o644)

    // (a2) chmod 000 on preferred copy's parent directory also promotes readable archive fallback immediately
    const permParentSub = join(prefDir, 'locked-sub')
    mkdirSync(permParentSub, { recursive: true })
    const dirSid = '13579999-1111-2222-3333-444444444444'
    const dirLive = join(permParentSub, `${dirSid}.jsonl`)
    const dirArch = join(backDir, `${dirSid}.jsonl`)
    writeFileSync(dirLive, claudeUser(dirSid, '/repo', '2026-12-03T09:31:00Z', 'Parent-dir preferred copy extra bytes') + '\n')
    writeFileSync(dirArch, claudeUser(dirSid, '/repo', '2026-12-03T09:31:00Z', 'Parent-dir archive fallback') + '\n')
    syncIndex(db, fbSources, 'full')
    expect(searchSessions(readDb, { query: 'Parent-dir preferred' }).hits[0]?.sessionId).toBe(dirSid)
    chmodSync(permParentSub, 0o000)
    chmodRestore.push(permParentSub)
    syncIndex(db, fbSources, 'full')
    expect(searchSessions(readDb, { query: 'Parent-dir archive fallback' }).hits[0]?.sessionId).toBe(dirSid)
    chmodSync(permParentSub, 0o755)

    // (b2) Repaired incomplete final JSON line with identical byte size and preserved mtime is picked up on full sync
    const tailSid = '24689999-1111-2222-3333-444444444444'
    const tailFile = join(prefDir, `${tailSid}.jsonl`)
    const validLine1 = claudeUser(tailSid, '/repo', '2026-12-03T09:36:00Z', 'Line one before broken tail') + '\n'
    const repairedTail = claudeAssistant(tailSid, '/repo', '2026-12-03T09:36:05Z', 'REPAIRED_TAIL_TOKEN_8899')
    const brokenTail = '{' + ' '.repeat(repairedTail.length - 1)
    writeFileSync(tailFile, validLine1 + brokenTail)
    const tailStat = statSync(tailFile)
    syncIndex(db, fbSources, 'full')
    expect(searchSessions(readDb, { query: 'REPAIRED_TAIL_TOKEN_8899' }).hits.length).toBe(0)
    writeFileSync(tailFile, validLine1 + repairedTail)
    utimesSync(tailFile, tailStat.atime, tailStat.mtime)
    syncIndex(db, fbSources, 'full')
    expect(searchSessions(readDb, { query: 'REPAIRED_TAIL_TOKEN_8899' }).hits[0]?.sessionId).toBe(tailSid)

    // (b) Preserved-mtime same-size middle rewrite caught on full sync
    const mtimeSid = '24681357-1111-2222-3333-444444444444'
    const mtimeFile = join(prefDir, `${mtimeSid}.jsonl`)
    writeFileSync(mtimeFile, claudeUser(mtimeSid, '/repo', '2026-12-03T09:35:00Z', `${padHead} MTIMEOLD111 ${padTail}`) + '\n')
    const origStat = statSync(mtimeFile)
    syncIndex(db, fbSources, 'full')
    expect(searchSessions(readDb, { query: 'MTIMEOLD111' }).hits[0]?.sessionId).toBe(mtimeSid)
    writeFileSync(mtimeFile, claudeUser(mtimeSid, '/repo', '2026-12-03T09:35:00Z', `${padHead} MTIMENEW222 ${padTail}`) + '\n')
    utimesSync(mtimeFile, origStat.atime, origStat.mtime)
    syncIndex(db, fbSources, 'full')
    expect(searchSessions(readDb, { query: 'MTIMEOLD111' }).hits.length).toBe(0)
    expect(searchSessions(readDb, { query: 'MTIMENEW222' }).hits[0]?.sessionId).toBe(mtimeSid)

    // (c) Codex `!` mixed command+result line renders BOTH command and result on readSession
    const bangSid = '98765432-1111-2222-3333-444444444444'
    const bangDir = join(root, 'bang-codex')
    mkdirSync(bangDir, { recursive: true })
    writeFileSync(
      join(bangDir, `rollout-2026-12-03T09-40-00-${bangSid}.jsonl`),
      codexMsg('user', '2026-12-03T09:40:00Z', '<user_shell_command><command>uname -a</command><result>CODEX_BANG_RESULT_7788</result></user_shell_command>') + '\n',
    )
    const bangSources = [{ root: bangDir, machine: 'pc-wsl', priority: 30, tier: 'fast' as const }]
    syncIndex(db, bangSources, 'full')
    const bangHit = searchSessions(readDb, { query: 'CODEX_BANG_RESULT_7788', includeResults: true })
    expect(bangHit.hits[0]?.sessionId).toBe(bangSid)
    const bangRead = await readSession(readDb, { id: bangSid.slice(0, 8), around: 'L1', count: 1 }, bangSources)
    expect(bangRead).toContain('uname -a')
    expect(bangRead).toContain('CODEX_BANG_RESULT_7788')

    readDb.close()
    db.close()
  })
})
