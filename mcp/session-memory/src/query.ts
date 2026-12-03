import type { Database } from 'bun:sqlite'
import { createReadStream, existsSync } from 'fs'
import { basename } from 'path'
import { createInterface } from 'readline'
import {
  FORMAT_NAMES,
  formatOf,
  nearby,
  parseAround,
  parseRecord,
  parseSince,
  renderLine,
  type Format,
} from '../../../plugins/session-search/hooks/search'
import { scrub } from '../../../plugins/session-search/hooks/redact'
import { scrubAndClip, scrubJsonLine } from './indexer'
import { defaultSources, isPathContainedInSources, type SourceSpec } from './sources'

const STOPWORDS = new Set([
  'a', 'an', 'the', 'and', 'or', 'of', 'to', 'in', 'on', 'at', 'by', 'for', 'with',
  'from', 'is', 'are', 'was', 'were', 'be', 'been', 'being', 'do', 'does', 'did',
  'have', 'has', 'had', 'it', 'its', 'this', 'that', 'these', 'those', 'my', 'our',
  'your', 'we', 'i', 'you', 'they', 'when', 'where', 'what', 'why', 'how', 'which',
  'about', 'into', 'over', 'after', 'before', 'instead', 'not', 'no', 'can', 'could',
  'should', 'would', 'will', 'just', 'still', 'also', 'too', 'very',
])

export type SearchParams = {
  query?: string
  agent?: string
  machine?: string
  project?: string
  since?: string
  role?: string
  includeResults?: boolean
  excludeSessionId?: string
  limit?: number
}

export type SessionSearchHit = {
  sessionId: string
  agent: string
  machine: string
  project: string
  filePath: string
  startedAt: string
  endedAt: string
  title: string
  relayed: boolean
  score: number
  matchedTerms: number
  totalTerms: number
  snippets: {
    ts: string
    lineNo: number
    role: string
    toolName: string
    isSidechain: boolean
    filePath: string
    subagent?: string
    text: string
  }[]
}

export type SearchResponse = {
  hits: SessionSearchHit[]
  totalMatched: number
  mode: 'filter' | 'and' | 'bm25_or'
  elapsedMs: number
  text: string
}

export function parseFtsTerms(raw: string): { phrases: string[]; terms: string[] } {
  const phrases: string[] = []
  const terms: string[] = []
  const seen = new Set<string>()

  for (const m of raw.matchAll(/"([^"]+)"|(\S+)/g)) {
    if (m[1]) {
      const cleaned = m[1].replace(/[^\p{L}\p{N}\s]+/gu, ' ').replace(/\s+/g, ' ').trim().toLowerCase()
      if (cleaned) phrases.push(cleaned)
    } else if (m[2]) {
      const sub = m[2].split(/[^\p{L}\p{N}]+/u).filter(Boolean)
      for (const tok of sub) {
        const lower = tok.toLowerCase()
        if (lower.length < 2 && !/^\d$/.test(lower)) continue
        if (STOPWORDS.has(lower)) continue
        if (!seen.has(lower)) {
          seen.add(lower)
          terms.push(lower)
        }
      }
    }
  }
  return { phrases, terms }
}

function escapeFtsToken(tok: string): string {
  return `"${tok.replace(/"/g, '""')}"`
}

function buildFtsExpr(phrases: string[], terms: string[], mode: 'AND' | 'OR'): string {
  const parts = [
    ...phrases.map(p => `"${p.replace(/"/g, '""')}"`),
    ...terms.map(t => escapeFtsToken(t)),
  ]
  return parts.join(` ${mode} `)
}

function buildWhereFilters(
  params: SearchParams,
  tableAlias: string,
  nowMs: number,
): { clauses: string[]; values: (string | number)[] } {
  const clauses: string[] = []
  const values: (string | number)[] = []

  if (params.agent?.trim()) {
    clauses.push(`${tableAlias}.agent = ?`)
    values.push(params.agent.trim().toLowerCase())
  }
  if (params.machine?.trim()) {
    clauses.push(`${tableAlias}.machine = ?`)
    values.push(params.machine.trim().toLowerCase())
  }
  if (params.project?.trim()) {
    const p = params.project.trim().replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
    clauses.push(`LOWER(REPLACE(${tableAlias}.project, '\\', '/')) LIKE ?`)
    values.push(`%${p}%`)
  }
  if (params.excludeSessionId?.trim()) {
    clauses.push(`${tableAlias}.session_id != ?`)
    values.push(params.excludeSessionId.trim())
  }
  if (params.since?.trim()) {
    const ms = parseSince(params.since, nowMs)
    if (Number.isNaN(ms) || ms === undefined) {
      throw new Error(`since "${params.since}" is neither an ISO date nor 7d / 12h`)
    }
    const iso = new Date(ms).toISOString()
    if (tableAlias === 's') {
      clauses.push(`(${tableAlias}.ended_at >= ? OR ${tableAlias}.started_at >= ?)`)
      values.push(iso, iso)
    } else {
      clauses.push(`${tableAlias}.ts >= ?`)
      values.push(iso)
    }
  }
  return { clauses, values }
}

function countMatchedTerms(text: string, phrases: string[], terms: string[]): number {
  const lower = text.toLowerCase()
  let count = 0
  for (const p of phrases) {
    if (lower.includes(p)) count++
  }
  for (const t of terms) {
    const stem = t.length >= 5 ? t.slice(0, Math.min(t.length - 1, Math.max(4, Math.floor(t.length * 0.72)))) : t
    if (lower.includes(t) || lower.includes(stem)) count++
  }
  return count
}

function makeSnippet(text: string, terms: string[], width = 200): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  if (flat.length <= width) return flat
  const lower = flat.toLowerCase()
  let hitIdx = -1
  for (const t of terms) {
    const idx = lower.indexOf(t)
    if (idx >= 0 && (hitIdx < 0 || idx < hitIdx)) hitIdx = idx
  }
  if (hitIdx < 0) {
    for (const t of terms) {
      const stem = t.length >= 5 ? t.slice(0, 4) : t
      const idx = lower.indexOf(stem)
      if (idx >= 0 && (hitIdx < 0 || idx < hitIdx)) hitIdx = idx
    }
  }
  if (hitIdx < 0) return `${flat.slice(0, width)}…`
  const start = Math.max(0, hitIdx - Math.floor(width / 3))
  const end = Math.min(flat.length, start + width)
  return `${start > 0 ? '…' : ''}${flat.slice(start, end)}${end < flat.length ? '…' : ''}`
}

type EventHitRow = {
  machine: string
  agent: string
  session_id: string
  file_path: string
  line_no: number
  ts: string
  role: string
  tool_name: string
  is_sidechain: number
  text: string
  rank: number
}

function compositeKey(machine: string, agent: string, sessionId: string): string {
  return `${machine}::${agent}::${sessionId}`
}

export function searchSessions(db: Database, params: SearchParams): SearchResponse {
  const t0 = performance.now()
  const nowMs = Date.now()
  const limit = Math.max(1, Math.min(50, Math.floor(Number(params.limit) || 10)))
  const rawQuery = (params.query ?? '').trim()
  const includeResults = params.includeResults === true
  const roleFilter = params.role?.trim().toLowerCase()

  // Filter-only browse mode (empty query or "*") — always respects composite identity & role filter
  if (!rawQuery || rawQuery === '*') {
    const { clauses, values } = buildWhereFilters(params, 's', nowMs)
    if (roleFilter) {
      clauses.push(
        'EXISTS (SELECT 1 FROM events e WHERE e.machine = s.machine AND e.agent = s.agent AND e.session_id = s.session_id AND e.role = ?)',
      )
      values.push(roleFilter)
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''
    const totalRow = db.query(`SELECT COUNT(*) as c FROM sessions s ${where}`).get(...values) as { c: number }
    const rows = db
      .query(`SELECT s.* FROM sessions s ${where} ORDER BY s.ended_at DESC LIMIT ?`)
      .all(...values, limit) as any[]
    const hits: SessionSearchHit[] = rows.map(r => ({
      sessionId: r.session_id,
      agent: r.agent,
      machine: r.machine,
      project: r.project,
      filePath: r.file_path,
      startedAt: r.started_at,
      endedAt: r.ended_at,
      title: r.title,
      relayed: r.relayed === 1,
      score: 1,
      matchedTerms: 0,
      totalTerms: 0,
      snippets: [],
    }))
    const elapsedMs = Math.round(performance.now() - t0)
    return {
      hits,
      totalMatched: totalRow.c,
      mode: 'filter',
      elapsedMs,
      text: formatSearchOutput(hits, totalRow.c, rawQuery || '*', 'filter', elapsedMs),
    }
  }

  const { phrases, terms } = parseFtsTerms(rawQuery)
  const totalTerms = phrases.length + terms.length
  if (totalTerms === 0) {
    const elapsedMs = Math.round(performance.now() - t0)
    return {
      hits: [],
      totalMatched: 0,
      mode: 'and',
      elapsedMs,
      text: `No searchable terms in query "${rawQuery}".`,
    }
  }

  const { clauses: baseClauses, values: baseValues } = buildWhereFilters(params, 'e', nowMs)
  if (roleFilter) {
    baseClauses.push('e.role = ?')
    baseValues.push(roleFilter)
  }
  const hasExtraFilter = baseClauses.length > 0
  const extraAnd = hasExtraFilter ? `AND ${baseClauses.join(' AND ')}` : ''

  const ftsTables: ('events_fts' | 'results_fts')[] =
    roleFilter === 'result' ? ['results_fts'] : includeResults ? ['events_fts', 'results_fts'] : ['events_fts']

  const runFtsTable = (table: 'events_fts' | 'results_fts', expr: string, maxRows: number): EventHitRow[] => {
    if (!hasExtraFilter) {
      return db
        .query(
          `SELECT e.machine, e.agent, e.session_id, e.file_path, e.line_no, e.ts, e.role, e.tool_name, e.is_sidechain, e.text, top.rank
           FROM (
             SELECT rowid, rank FROM ${table} WHERE ${table} MATCH ? ORDER BY rank LIMIT ?
           ) top
           JOIN events e ON e.id = top.rowid`,
        )
        .all(expr, maxRows) as EventHitRow[]
    }
    return db
      .query(
        `SELECT e.machine, e.agent, e.session_id, e.file_path, e.line_no, e.ts, e.role, e.tool_name, e.is_sidechain, e.text, ${table}.rank AS rank
         FROM ${table}
         JOIN events e ON e.id = ${table}.rowid
         WHERE ${table} MATCH ? ${extraAnd}
         ORDER BY ${table}.rank
         LIMIT ?`,
      )
      .all(expr, ...baseValues, maxRows) as EventHitRow[]
  }

  const runFts = (expr: string, maxRows: number): EventHitRow[] => {
    if (ftsTables.length === 1) return runFtsTable(ftsTables[0]!, expr, maxRows)
    return [...runFtsTable('events_fts', expr, maxRows), ...runFtsTable('results_fts', expr, Math.ceil(maxRows / 2))]
  }

  const runSessionFts = (expr: string, maxRows: number) => {
    if (roleFilter) return []
    const { clauses: sClauses, values: sValues } = buildWhereFilters(params, 's', nowMs)
    const sWhere = sClauses.length ? `AND ${sClauses.join(' AND ')}` : ''
    return db
      .query(
        `SELECT s.machine, s.agent, s.session_id, sessions_fts.rank AS rank
         FROM sessions_fts
         JOIN sessions s
           ON s.machine = sessions_fts.machine
          AND s.agent = sessions_fts.agent
          AND s.session_id = sessions_fts.session_id
         WHERE sessions_fts MATCH ? ${sWhere}
         ORDER BY sessions_fts.rank
         LIMIT ?`,
      )
      .all(expr, ...sValues, maxRows) as { machine: string; agent: string; session_id: string; rank: number }[]
  }

  let mode: 'and' | 'bm25_or' = 'and'
  const andExpr = buildFtsExpr(phrases, terms, 'AND')
  let eventRows = runFts(andExpr, 200)
  let sessionFtsRows = runSessionFts(andExpr, 60)

  const uniqueStage1 = new Set([
    ...eventRows.map(r => compositeKey(r.machine, r.agent, r.session_id)),
    ...sessionFtsRows.map(r => compositeKey(r.machine, r.agent, r.session_id)),
  ])

  if (uniqueStage1.size < Math.min(limit, 5) && totalTerms >= 2) {
    mode = 'bm25_or'
    const orExpr = buildFtsExpr(phrases, terms, 'OR')
    const orSessions = runSessionFts(orExpr, 100)
    let eventOrExpr = orExpr
    if (terms.length > 3) {
      const countTable = ftsTables[0]!
      const scored = terms.map(t => {
        const c = db
          .query(`SELECT COUNT(*) as c FROM (SELECT rowid FROM ${countTable} WHERE ${countTable} MATCH ? LIMIT 2000)`)
          .get(escapeFtsToken(t)) as { c: number }
        return { t, c: c.c }
      })
      scored.sort((a, b) => a.c - b.c)
      const rarest = scored.filter(x => x.c > 0).slice(0, 3).map(x => x.t)
      if (rarest.length > 0) eventOrExpr = buildFtsExpr(phrases, rarest, 'OR')
    }
    const orEvents = runFts(eventOrExpr, 250)
    eventRows = [...eventRows, ...orEvents]
    sessionFtsRows = [...sessionFtsRows, ...orSessions]
  }

  type Agg = {
    machine: string
    agent: string
    sessionId: string
    bestRank: number
    sessionFtsBoost: number
    hitCount: number
    seenKeys: Set<string>
    snippets: SessionSearchHit['snippets']
    combinedSample: string
    inStage1: boolean
  }
  const aggMap = new Map<string, Agg>()
  const ensure = (machine: string, agent: string, sid: string): Agg => {
    const key = compositeKey(machine, agent, sid)
    let a = aggMap.get(key)
    if (!a) {
      a = {
        machine,
        agent,
        sessionId: sid,
        bestRank: 0,
        sessionFtsBoost: 0,
        hitCount: 0,
        seenKeys: new Set(),
        snippets: [],
        combinedSample: '',
        inStage1: uniqueStage1.has(key),
      }
      aggMap.set(key, a)
    }
    return a
  }

  for (const sr of sessionFtsRows) {
    const a = ensure(sr.machine, sr.agent, sr.session_id)
    const boost = Math.min(25, Math.abs(sr.rank))
    if (boost > a.sessionFtsBoost) a.sessionFtsBoost = boost
  }

  for (const er of eventRows) {
    const a = ensure(er.machine, er.agent, er.session_id)
    const dedupKey = `${er.file_path}:${er.line_no}`
    if (a.seenKeys.has(dedupKey)) continue
    a.seenKeys.add(dedupKey)
    a.hitCount++
    const bm = Math.min(30, Math.abs(er.rank))
    if (bm > a.bestRank) a.bestRank = bm
    if (a.combinedSample.length < 12000) a.combinedSample += '\n' + er.text.slice(0, 1200)
    if (a.snippets.length < 3) {
      const isSub = /[\\/]subagents[\\/]/.test(er.file_path)
      a.snippets.push({
        ts: er.ts,
        lineNo: er.line_no,
        role: er.role,
        toolName: er.tool_name,
        isSidechain: er.is_sidechain === 1,
        filePath: er.file_path,
        subagent: isSub ? basename(er.file_path, '.jsonl') : undefined,
        text: makeSnippet(er.text, [...phrases, ...terms]),
      })
    }
  }

  if (aggMap.size === 0) {
    const elapsedMs = Math.round(performance.now() - t0)
    return {
      hits: [],
      totalMatched: 0,
      mode,
      elapsedMs,
      text: `No matching sessions for "${rawQuery}" (${elapsedMs} ms).`,
    }
  }

  // Hydrate by composite (machine, agent, session_id) so identical UUIDs on different machines never collide
  const uniqueIds = [...new Set([...aggMap.values()].map(a => a.sessionId))]
  const placeholders = uniqueIds.map(() => '?').join(',')
  const sessionMeta = new Map<string, any>()
  for (const row of db.query(`SELECT * FROM sessions WHERE session_id IN (${placeholders})`).all(...uniqueIds) as any[]) {
    sessionMeta.set(compositeKey(row.machine, row.agent, row.session_id), row)
  }

  const minCoverage = totalTerms >= 3 ? 2 : 1
  const hits: SessionSearchHit[] = []

  for (const [ckey, agg] of aggMap) {
    const meta = sessionMeta.get(ckey)
    if (!meta) continue
    const corpusForCoverage = `${meta.title}\n${meta.last_prompt}\n${meta.project}\n${meta.files_touched}\n${meta.commands_sample}\n${agg.combinedSample}`
    const matchedTerms = countMatchedTerms(corpusForCoverage, phrases, terms)
    if (mode === 'bm25_or' && !agg.inStage1 && matchedTerms < minCoverage) continue

    const coverageRatio = matchedTerms / Math.max(1, totalTerms)
    const stage1Bonus = agg.inStage1 ? 40 : 0
    const score =
      stage1Bonus +
      coverageRatio * 35 +
      matchedTerms * 4 +
      agg.sessionFtsBoost * 1.6 +
      agg.bestRank * 1.0 +
      Math.min(6, Math.log2(1 + agg.hitCount))

    hits.push({
      sessionId: meta.session_id,
      agent: meta.agent,
      machine: meta.machine,
      project: meta.project,
      filePath: meta.file_path,
      startedAt: meta.started_at,
      endedAt: meta.ended_at,
      title: meta.title,
      relayed: meta.relayed === 1,
      score,
      matchedTerms,
      totalTerms,
      snippets: agg.snippets,
    })
  }

  hits.sort((a, b) => (b.score !== a.score ? b.score - a.score : b.endedAt.localeCompare(a.endedAt)))
  const shown = hits.slice(0, limit)
  const elapsedMs = Math.round(performance.now() - t0)
  return {
    hits: shown,
    totalMatched: hits.length,
    mode,
    elapsedMs,
    text: formatSearchOutput(shown, hits.length, rawQuery, mode, elapsedMs),
  }
}

function formatSearchOutput(
  shown: SessionSearchHit[],
  total: number,
  query: string,
  mode: string,
  elapsedMs: number,
): string {
  const header = `Found ${total} session${total === 1 ? '' : 's'} for "${query}" (showing ${shown.length}, mode=${mode}, ${elapsedMs} ms):`
  if (shown.length === 0) return header
  const blocks = shown.map((h, i) => {
    const agentName = FORMAT_NAMES[h.agent as Format] ?? h.agent
    const dateRange =
      h.startedAt && h.endedAt && h.startedAt.slice(0, 10) !== h.endedAt.slice(0, 10)
        ? `${h.startedAt.slice(0, 10)}..${h.endedAt.slice(0, 10)}`
        : (h.endedAt || h.startedAt || 'unknown date').slice(0, 16)
    const lines = [
      `${i + 1}. ${h.sessionId} [${agentName} · ${h.machine}] · ${dateRange}${h.project ? ` · ${h.project}` : ''}`,
      `   Title: ${h.relayed ? '[relayed] ' : ''}${h.title || '(no prompt)'}`,
    ]
    for (const s of h.snippets) {
      const tag = s.toolName ? `${s.role}:${s.toolName}` : s.role
      const sub = s.subagent ? ` subagent:${s.subagent}` : s.isSidechain ? ' subagent' : ''
      lines.push(`   [${s.ts ? `${s.ts} ` : ''}L${s.lineNo} ${tag}${sub}] ${s.text}`)
    }
    return lines.join('\n')
  })
  return `${header}\n\n${blocks.join('\n\n')}`
}

const FORBIDDEN_SQL = /\b(ATTACH|DETACH|PRAGMA|VACUUM|REINDEX|INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|REPLACE|LOAD_EXTENSION)\b/i

function stripSqlCommentsAndLiterals(sql: string): string {
  let out = ''
  let i = 0
  while (i < sql.length) {
    const ch = sql[i]!
    const next = sql[i + 1]
    if (ch === '-' && next === '-') {
      while (i < sql.length && sql[i] !== '\n') i++
      out += ' '
      continue
    }
    if (ch === '/' && next === '*') {
      i += 2
      while (i + 1 < sql.length && !(sql[i] === '*' && sql[i + 1] === '/')) i++
      i += 2
      out += ' '
      continue
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      const q = ch
      i++
      while (i < sql.length) {
        if (sql[i] === q && sql[i + 1] === q) {
          i += 2
          continue
        }
        if (sql[i] === q) {
          i++
          break
        }
        i++
      }
      out += "''"
      continue
    }
    if (ch === '[') {
      i++
      while (i < sql.length && sql[i] !== ']') i++
      if (i < sql.length) i++
      out += 'id'
      continue
    }
    out += ch
    i++
  }
  return out
}

export function queryMemory(
  readDb: Database,
  rawSql: string,
  limit = 50,
): { rows: Record<string, unknown>[]; truncated: boolean; elapsedMs: number; text: string } {
  const t0 = performance.now()
  const sql = rawSql.trim()
  if (!sql) throw new Error('sql query is empty')

  const stripped = stripSqlCommentsAndLiterals(sql).trim().replace(/;+\s*$/, '').trim()
  if (!stripped) throw new Error('sql query is empty')
  if (stripped.includes(';')) throw new Error('multiple SQL statements are not allowed')
  if (!/^(SELECT|WITH)\b/i.test(stripped)) {
    throw new Error('only read-only SELECT or WITH queries are allowed')
  }
  const bad = FORBIDDEN_SQL.exec(stripped)
  if (bad) throw new Error(`forbidden SQL keyword "${bad[1]}" in read-only query`)

  const maxRows = Math.max(1, Math.min(200, Math.floor(Number(limit) || 50)))
  const stmt = readDb.query(sql) as unknown as {
    iterate: () => IterableIterator<Record<string, unknown>>
    all: () => Record<string, unknown>[]
  }

  const sliced: Record<string, unknown>[] = []
  let truncated = false
  if (typeof stmt.iterate === 'function') {
    for (const row of stmt.iterate()) {
      if (sliced.length >= maxRows) {
        truncated = true
        break
      }
      const clean: Record<string, unknown> = {}
      for (const [k, v] of Object.entries(row)) {
        if (typeof v === 'string') {
          const s = scrub(v)
          clean[k] = s.length > 500 ? `${s.slice(0, 500)}…` : s
        } else {
          clean[k] = v
        }
      }
      sliced.push(clean)
    }
  } else {
    const rawRows = stmt.all()
    truncated = rawRows.length > maxRows
    for (const row of rawRows.slice(0, maxRows)) {
      const clean: Record<string, unknown> = {}
      for (const [k, v] of Object.entries(row)) {
        if (typeof v === 'string') {
          const s = scrub(v)
          clean[k] = s.length > 500 ? `${s.slice(0, 500)}…` : s
        } else {
          clean[k] = v
        }
      }
      sliced.push(clean)
    }
  }

  const elapsedMs = Math.round(performance.now() - t0)
  let json = JSON.stringify(sliced, null, 2)
  const MAX_OUT = 24000
  if (json.length > MAX_OUT) {
    json = `${json.slice(0, MAX_OUT)}\n... (output truncated at ${MAX_OUT} chars; add LIMIT or narrow columns)`
  }
  const summary = `${sliced.length} row${sliced.length === 1 ? '' : 's'}${truncated ? ` (more available; capped at ${maxRows})` : ''} in ${elapsedMs} ms:\n${json}`
  return { rows: sliced, truncated, elapsedMs, text: summary }
}

/** Renders a targeted tool_result line cleanly when `read_session` follows a `role='result'` pointer. */
function renderResultLine(safeLine: string, lineNo: number, format: Format): string | undefined {
  const rec = parseRecord(safeLine, format)
  if (!rec) return undefined
  const results = rec.entries.filter(e => e.role === 'result' && e.text.trim())
  if (!results.length) return undefined
  const joined = results.map(r => r.text.trim()).join('\n')
  const clipped = scrubAndClip(joined, 600).replace(/\s+/g, ' ').trim()
  const ts = rec.timestamp ? `${rec.timestamp} ` : ''
  return `> [${ts}L${lineNo} result] ${clipped}`
}

export async function readSession(
  db: Database,
  params: { id: string; around?: string; subagent?: string; machine?: string; agent?: string; count?: number },
  sources: readonly SourceSpec[] = defaultSources(),
): Promise<string> {
  const id = (params.id ?? '').trim()
  if (!/^[0-9a-f][0-9a-f-]{7,35}$/i.test(id)) {
    throw new Error('id must be a session id (at least 8 characters)')
  }
  const count = Math.max(1, Math.min(20, Math.floor(Number(params.count) || 5)))
  const rawAround = (params.around ?? '').trim()

  const whereParts = ['LOWER(session_id) LIKE ?']
  const whereVals: string[] = [`${id.toLowerCase()}%`]
  if (params.machine?.trim()) {
    whereParts.push('machine = ?')
    whereVals.push(params.machine.trim().toLowerCase())
  }
  if (params.agent?.trim()) {
    whereParts.push('agent = ?')
    whereVals.push(params.agent.trim().toLowerCase())
  }

  const matches = db
    .query(`SELECT session_id, agent, machine, file_path FROM sessions WHERE ${whereParts.join(' AND ')} LIMIT 6`)
    .all(...whereVals) as { session_id: string; agent: string; machine: string; file_path: string }[]

  if (matches.length === 0) throw new Error(`no indexed session starting with "${id}"`)
  if (matches.length > 1) {
    const desc = matches.map(m => `${m.session_id} (${m.agent} · ${m.machine})`).join(', ')
    throw new Error(`id "${id}" matches ${matches.length} sessions (${desc}); pass more characters or specify machine/agent`)
  }

  const sess = matches[0]!

  const subMatch = /\bsubagent:([A-Za-z0-9_.-]+)/.exec(rawAround)
  const subName = params.subagent?.trim() || subMatch?.[1]
  const around = subMatch ? rawAround.replace(subMatch[0], '').trim() : rawAround

  let targetFile = sess.file_path
  let subLabel = ''
  if (subName) {
    const key = subName.endsWith('.jsonl') ? subName : `${subName}.jsonl`
    const subRow = db
      .query('SELECT path FROM files WHERE machine = ? AND agent = ? AND session_id = ? AND is_subagent = 1 AND subagent_key = ? LIMIT 1')
      .get(sess.machine, sess.agent, sess.session_id, key) as { path: string } | null
    if (!subRow) {
      throw new Error(`subagent "${subName}" not found for session ${sess.session_id}`)
    }
    targetFile = subRow.path
    subLabel = ` · subagent ${basename(targetFile, '.jsonl')}`
  }

  if (!existsSync(targetFile)) {
    throw new Error(`raw transcript file no longer exists at ${targetFile}`)
  }
  if (!isPathContainedInSources(targetFile, sources)) {
    throw new Error(`refused to read transcript outside configured roots: ${targetFile}`)
  }

  const format: Format = formatOf(targetFile)
  const agentName = FORMAT_NAMES[format]
  const header = `Session ${sess.session_id} [${agentName} · ${sess.machine}]${subLabel} · ${targetFile}`

  if (!around) {
    const lines: { number: number; text: string }[] = []
    let shown = 0
    const rl = createInterface({ input: createReadStream(targetFile, 'utf8'), crlfDelay: Infinity })
    let lineNo = 0
    for await (const raw of rl) {
      lineNo++
      const text = scrubJsonLine(raw)
      lines.push({ number: lineNo, text })
      if (renderLine(text, format) !== undefined) shown++
      if (shown > count * 2) {
        rl.close()
        break
      }
    }
    return [`${header} · from the start`, ...nearby(lines, lines[0]?.number ?? 1, count * 2, false, format)].join('\n')
  }

  const spot = parseAround(around)
  let targetLine = spot.line

  if (!targetLine) {
    if (spot.time) {
      const row = db
        .query('SELECT line_no FROM events WHERE machine = ? AND agent = ? AND session_id = ? AND file_path = ? AND ts >= ? ORDER BY line_no ASC LIMIT 1')
        .get(sess.machine, sess.agent, sess.session_id, targetFile, spot.time) as { line_no: number } | null
      if (row) targetLine = row.line_no
    }
    if (!targetLine) {
      const needle = around.replace(/^…|…$/g, '').trim().slice(0, 80)
      if (needle) {
        const row = db
          .query('SELECT line_no FROM events WHERE machine = ? AND agent = ? AND session_id = ? AND file_path = ? AND LOWER(text) LIKE ? ORDER BY line_no ASC LIMIT 1')
          .get(sess.machine, sess.agent, sess.session_id, targetFile, `%${needle.toLowerCase()}%`) as { line_no: number } | null
        if (row) targetLine = row.line_no
      }
    }
  }

  if (!targetLine) {
    throw new Error(`"${around}" was not found in session ${sess.session_id}; pass L<line> or a timestamp from search_sessions`)
  }

  const windowRadius = Math.max(40, count * 10)
  const minLine = Math.max(1, targetLine - windowRadius)
  const maxLine = targetLine + windowRadius
  const collected: { number: number; text: string }[] = []
  let targetRaw: string | undefined
  const rl = createInterface({ input: createReadStream(targetFile, 'utf8'), crlfDelay: Infinity })
  let lineNo = 0
  for await (const raw of rl) {
    lineNo++
    if (lineNo >= minLine && lineNo <= maxLine) {
      const safe = scrubJsonLine(raw)
      collected.push({ number: lineNo, text: safe })
      if (lineNo === targetLine) targetRaw = safe
    }
    if (lineNo > maxLine) {
      rl.close()
      break
    }
  }

  // Render targeted `tool_result` content directly — both for pure result lines and mixed lines (e.g. Codex `!` shell turns).
  const targetIsMessage = targetRaw !== undefined && renderLine(targetRaw, format) !== undefined
  const resultAnchor = targetRaw !== undefined ? renderResultLine(targetRaw, targetLine, format) : undefined

  if (resultAnchor && !targetIsMessage) {
    const before = nearby(collected.filter(l => l.number < targetLine), targetLine - 1, count, false, format).slice(-count)
    const after = nearby(collected.filter(l => l.number > targetLine), targetLine + 1, count, false, format).slice(0, count)
    return [`${header} · around line ${targetLine}`, ...before, resultAnchor, ...after].join('\n')
  }

  const rendered = nearby(collected, targetLine, count, true, format)
  if (!rendered.length) {
    throw new Error(`line ${targetLine} of session ${sess.session_id} shows no renderable message`)
  }
  if (resultAnchor) {
    const anchorIdx = rendered.findIndex(line => line.startsWith('> '))
    if (anchorIdx >= 0) rendered.splice(anchorIdx + 1, 0, resultAnchor)
    else rendered.push(resultAnchor)
  }
  return [`${header} · around line ${targetLine}`, ...rendered].join('\n')
}
