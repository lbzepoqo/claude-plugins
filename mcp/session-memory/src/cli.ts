import { defaultDbPath, openReadOnlyDb, openWriteDb } from './schema'
import { syncIndex } from './indexer'
import { queryMemory, readSession, searchSessions } from './query'
import { tryAcquireLock } from './server'

const [cmd, ...rest] = process.argv.slice(2)
const dbPath = defaultDbPath()

if (cmd === 'index') {
  const release = dbPath === ':memory:' ? () => {} : tryAcquireLock(`${dbPath}.sync.lock`)
  if (!release) {
    console.error('session-memory: another index sync is already running; skipping')
    process.exit(0)
  }
  try {
    const rebuild = rest.includes('--rebuild')
    const mode = rest.includes('--fast') ? 'fast' : 'full'
    // Rebuild in place (drop & recreate tables inside a transaction) so live MCP readers never get split onto a deleted inode.
    const db = openWriteDb(dbPath, { rebuild })
    const stats = syncIndex(db, undefined, mode)
    db.close()
    console.log(JSON.stringify({ dbPath, ...stats }, null, 2))
  } finally {
    release()
  }
} else if (cmd === 'stats') {
  const db = openReadOnlyDb(dbPath)
  const sessions = db.query('SELECT machine, agent, COUNT(*) as count FROM sessions GROUP BY machine, agent ORDER BY machine, agent').all()
  const totals = db.query('SELECT (SELECT COUNT(*) FROM files) as files, (SELECT COUNT(*) FROM sessions) as sessions, (SELECT COUNT(*) FROM events) as events').get()
  db.close()
  console.log(JSON.stringify({ dbPath, totals, breakdown: sessions }, null, 2))
} else if (cmd === 'search') {
  const query = rest.join(' ')
  const db = openReadOnlyDb(dbPath)
  const res = searchSessions(db, { query })
  db.close()
  console.log(res.text)
} else if (cmd === 'sql') {
  const sql = rest.join(' ')
  const db = openReadOnlyDb(dbPath)
  const res = queryMemory(db, sql)
  db.close()
  console.log(res.text)
} else if (cmd === 'read') {
  const [id, around] = rest
  const db = openReadOnlyDb(dbPath)
  const text = await readSession(db, { id: id ?? '', around })
  db.close()
  console.log(text)
} else {
  console.error('Usage: bun run src/cli.ts <index [--rebuild|--fast] | stats | search <q> | sql <q> | read <id> [around]>')
  process.exit(1)
}
