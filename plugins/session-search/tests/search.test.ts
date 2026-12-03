import { expect, test } from 'claude-code/testing'

import { scrub } from '../hooks/redact'
import { contextArgv, countOption, defaultRoots, prefilterArgv, rootsOption } from '../hooks/register'
import {
  anchorNeedles,
  byFolder,
  codexFileTime,
  codexFolder,
  collect,
  formatOf,
  sessionIdFromPath,
  mainTranscript,
  matchesProject,
  nearby,
  parseAround,
  parseNumbered,
  parseQuery,
  parseRecord,
  parseSince,
  pickShown,
  ranked,
  renderRecord,
  renderResults,
  snippet,
  titleFrom,
  titleOf,
  typedText,
  USER_SHELL_NAME,
  CODEX_SUBAGENT_NEEDLE,
  isCodexSubagentMeta,
  type Query,
  type SessionHit,
} from '../hooks/search'

const line = (record: Record<string, unknown>) => JSON.stringify({ parentUuid: null, isSidechain: false, cwd: '/home/me/projects/app', sessionId: 's1', timestamp: '2026-11-08T10:00:00.000Z', ...record })
const user = (content: unknown, extra: Record<string, unknown> = {}) => line({ type: 'user', message: { role: 'user', content }, ...extra })
const assistant = (content: unknown[], extra: Record<string, unknown> = {}) => line({ type: 'assistant', message: { role: 'assistant', content }, ...extra })
const query = (text: string) => parseQuery(text) as Query
const options = (text: string, extra: Partial<{ project: string; since: number; includeResults: boolean; exclude: string }> = {}) => ({ query: query(text), includeResults: false, exclude: 'current', ...extra })
// Built at run time: secret-guard refuses to write a file that holds its own tags.
const tag = (rule: string) => `[${['secret', 'guard'].join('-')}: ${rule}]`
const fakeToken = () => ['ghp', 'a1B2'.repeat(9)].join('_')

test('a query is terms, quoted phrases or a /regex/, spelled for the raw JSON line', () => {
  expect(query('Nftables  "open port" nftables')).toEqual({ label: 'Nftables  "open port" nftables', terms: ['nftables', 'open port'], prefilter: { fixed: true, patterns: ['nftables', 'open port', 'open\\",\\"port', 'open\\", \\"port'] } })
  // Also as Codex keeps it in a tool call's arguments: JSON inside a JSON string.
  expect(query('C:\\Users port').prefilter.patterns).toEqual(['c:\\\\users', 'c:\\\\\\\\users', 'port'])
  const regex = query('/deploy(ed|ing)/')
  expect(regex.regex?.test('Deployed it')).toBe(true)
  expect(regex.prefilter).toEqual({ fixed: false, patterns: ['deploy(ed|ing)'] })
  expect(parseQuery('  ')).toBe('query is empty')
  expect(parseQuery('/(/')).toContain('not a valid regex')
  // A path with slashes inside is words, not a regex; an escaped slash keeps a regex.
  expect(query('/opt/app(v2)/')).toEqual({ label: '/opt/app(v2)/', terms: ['/opt/app(v2)/'], prefilter: { fixed: true, patterns: ['/opt/app(v2)/'] } })
  expect(query('/a\\/b/').regex?.test('a/b')).toBe(true)
})

test('a Windows path in a tool input is found as typed', () => {
  const sessions = new Map<string, SessionHit>()
  const opts = options('C:\\Users\\me\\notes\\TODO.md')
  collect(sessions, '/r/p/s1.jsonl', assistant([{ type: 'tool_use', name: 'Read', input: { file_path: 'C:\\Users\\me\\notes\\TODO.md' } }]), opts)
  expect(ranked(sessions, opts.query).map(session => session.id)).toEqual(['s1'])
  expect(sessions.get('s1')?.snippets[0]?.text).toBe('C:\\Users\\me\\notes\\TODO.md')
})

test('only user and assistant messages are parsed; API logs are skipped unread', () => {
  expect(parseRecord('{"type":"api-request-blob","message":{"content":"nftables"}}')).toBe(undefined)
  expect(parseRecord('{"type":"custom-title","customTitle":"x"}')).toBe(undefined)
  expect(parseRecord('not json')).toBe(undefined)
  const record = parseRecord(assistant([{ type: 'thinking', thinking: 'hm' }, { type: 'text', text: 'Done.' }, { type: 'tool_use', name: 'Bash', input: { command: 'nft list ruleset' } }]))
  expect(record?.entries).toEqual([
    { role: 'assistant', text: 'Done.' },
    { role: 'tool', name: 'Bash', text: 'nft list ruleset', summary: 'nft list ruleset' },
  ])
  expect(parseRecord(user([{ type: 'tool_result', content: [{ type: 'text', text: 'table inet' }] }]))?.entries).toEqual([{ role: 'result', text: 'table inet' }])
})

test('sessions hold every term somewhere, tool results only when asked, never the current session', () => {
  const sessions = new Map<string, SessionHit>()
  const opts = options('nftables port')
  collect(sessions, '/r/p/s1.jsonl', user('how do I open a port with nftables?'), opts)
  collect(sessions, '/r/p/s2.jsonl', user('nftables only', { sessionId: 's2' }), opts)
  collect(sessions, '/r/p/s3.jsonl', user([{ type: 'tool_result', content: 'nftables port 22' }], { sessionId: 's3' }), opts)
  collect(sessions, '/r/p/current.jsonl', user('nftables port', { sessionId: 'current' }), opts)
  expect(ranked(sessions, opts.query).map(session => session.id)).toEqual(['s1'])

  const withResults = new Map<string, SessionHit>()
  collect(withResults, '/r/p/s3.jsonl', user([{ type: 'tool_result', content: 'nftables port 22' }], { sessionId: 's3' }), options('nftables port', { includeResults: true }))
  expect(ranked(withResults, opts.query).map(session => session.id)).toEqual(['s3'])
})

test('sessions whose own prompts hold more of the query come first, then the newest', () => {
  const sessions = new Map<string, SessionHit>()
  const opts = options('banked reset')
  const at = (sessionId: string, timestamp: string) => ({ sessionId, timestamp })
  // Newer sessions where only answers, a subagent or a plugin's notice say it; an older one where the user asked.
  collect(sessions, '/r/p/old.jsonl', user('how many banked resets do I have?', at('old', '2026-11-01T00:00:00Z')), opts)
  collect(sessions, '/r/p/half.jsonl', user('when is the reset?', at('half', '2026-11-02T00:00:00Z')), opts)
  collect(sessions, '/r/p/half.jsonl', assistant([{ type: 'text', text: 'One banked reset left.' }], at('half', '2026-11-02T00:01:00Z')), opts)
  collect(sessions, '/r/p/answer.jsonl', assistant([{ type: 'text', text: 'Weekly 80%, 1 banked reset.' }], at('answer', '2026-11-20T00:00:00Z')), opts)
  collect(sessions, '/r/p/sub.jsonl', user('check the banked reset', { ...at('sub', '2026-11-21T00:00:00Z'), isSidechain: true }), opts)
  collect(sessions, '/r/p/plugin.jsonl', user('Compacted: you asked about the banked reset', { ...at('plugin', '2026-11-22T00:00:00Z'), origin: { kind: 'plugin', name: 'x' } }), opts)
  collect(sessions, '/r/p/report.jsonl', user('Delegated task node:delegated-task:abc (quota) [completed]: banked reset unused', at('report', '2026-11-23T00:00:00Z')), opts)
  collect(sessions, '/r/p/typed.jsonl', user('and the banked reset?', { ...at('typed', '2026-11-19T00:00:00Z'), origin: { kind: 'human' } }), opts)
  expect(ranked(sessions, opts.query).map(session => session.id)).toEqual(['typed', 'old', 'half', 'report', 'plugin', 'sub', 'answer'])
  // A prompt's snippet is kept over another with as many terms, so it shows why the session ranks where it does.
  const many = new Map<string, SessionHit>()
  for (const [index, text] of ['banked reset one', 'banked reset two', 'banked reset three'].entries()) collect(many, '/r/p/s.jsonl', assistant([{ type: 'text', text }], at('s', `2026-11-0${index + 1}T00:00:00Z`)), opts)
  collect(many, '/r/p/s.jsonl', user('my banked reset', at('s', '2026-11-05T00:00:00Z')), opts)
  // It replaces the latest of the equally weak, so the earliest stay.
  expect(many.get('s')?.snippets.map(snip => snip.text)).toEqual(['banked reset one', 'banked reset two', 'my banked reset'])
})

test('messages a program sent in the user\'s place are notices, not prompts or titles', () => {
  expect(parseRecord(user('Compacted by a plugin', { origin: { kind: 'plugin', name: 'x' } }))?.entries).toEqual([{ role: 'user', text: 'Compacted by a plugin', notice: true }])
  expect(parseRecord(user('<task-notification>done</task-notification>', { origin: { kind: 'task-notification' } }))?.entries[0]?.notice).toBe(true)
  expect(parseRecord(user('yes', { origin: { kind: 'human' } }))?.entries).toEqual([{ role: 'user', text: 'yes' }])
  // Older Claude Code versions write no origin at all; those stay prompts.
  expect(parseRecord(user('yes'))?.entries).toEqual([{ role: 'user', text: 'yes' }])
  expect(parseRecord(codexText('user', 'Delegated task node:delegated-task:x (review) [completed]: fine'), 'codex')?.entries[0]?.notice).toBe(true)
  expect(parseRecord(user('Context handoff (delta_since_target_last_seen): what changed'))?.isMeta).toBe(true)
  const notice = user('Compacted by a plugin', { origin: { kind: 'plugin', name: 'x' } })
  expect(titleFrom([notice, user('open the port')])).toBe('open the port')
  expect(renderRecord(parseRecord(notice)!)).toBe('[2026-11-08T10:00:00.000Z notice] Compacted by a plugin')
})

test('text Claude Code wrote into the user turn is not searched', () => {
  const sessions = new Map<string, SessionHit>()
  collect(sessions, '/r/p/s1.jsonl', user('Base directory for this skill: nftables', { isMeta: true }), options('nftables'))
  collect(sessions, '/r/p/s1.jsonl', user('<system-reminder>nftables is installed</system-reminder>\nwhat next?'), options('nftables'))
  collect(sessions, '/r/p/s1.jsonl', user('<local-command-stdout>nftables</local-command-stdout>'), options('nftables'))
  expect(sessions.size).toBe(0)
})

test('project, since and the subagent file narrow and group the hits', () => {
  const sessions = new Map<string, SessionHit>()
  collect(sessions, '/r/p/s1/subagents/agent-a1.jsonl', assistant([{ type: 'text', text: 'nftables ruleset' }], { isSidechain: true }), options('nftables', { project: '/home/me/projects' }))
  const hit = sessions.get('s1')
  expect(hit?.file).toBe('/r/p/s1.jsonl')
  expect(hit?.snippets[0]?.isSidechain).toBe(true)
  const other = new Map<string, SessionHit>()
  collect(other, '/r/p/s1.jsonl', user('nftables'), options('nftables', { project: 'C:\\Users' }))
  collect(other, '/r/p/s1.jsonl', user('nftables'), options('nftables', { since: Date.parse('2026-11-09') }))
  expect(other.size).toBe(0)
})

test('a project is a path prefix in either spelling, or a name anywhere in the path', () => {
  expect(matchesProject('C:\\Users\\me\\notes', 'c:/users/me')).toBe(true)
  expect(matchesProject('C:\\Users\\me\\notes', 'C:\\Users\\m')).toBe(false)
  expect(matchesProject('/home/me/projects/games/app', 'app')).toBe(true)
  expect(matchesProject('/home/me/x', undefined)).toBe(true)
})

test('since takes an ISO date or a count of days or hours', () => {
  const now = Date.parse('2026-11-12T00:00:00Z')
  expect(parseSince('7d', now)).toBe(Date.parse('2026-11-05T00:00:00Z'))
  expect(parseSince('12h', now)).toBe(Date.parse('2026-11-11T12:00:00Z'))
  expect(parseSince('2026-11-01', now)).toBe(Date.parse('2026-11-01'))
  expect(parseSince('last week', now)).toBeNaN()
  expect(parseSince(undefined, now)).toBe(undefined)
})

test('a snippet is about 200 characters around the match, whitespace folded, secrets hidden', () => {
  const text = `${'a'.repeat(300)} the nftables\n\nrule ${'b'.repeat(300)}`
  const cut = snippet(text, query('nftables'))!
  expect(cut.startsWith('…')).toBe(true)
  expect(cut.endsWith('…')).toBe(true)
  expect(cut).toContain('the nftables rule')
  expect(cut.length).toBeLessThanOrEqual(202)
  const token = fakeToken()
  expect(snippet(`deploy with token ${token} today`, query('deploy'))).toBe(`deploy with token ${tag('github-token')} today`)
  expect(snippet(`the key is ${token}`, query(token))).toBe(undefined)
  // A megabyte tool result: only whole lines near the match are scrubbed; a secret there is still hidden.
  const big = `${'x'.repeat(1_000_000)}\nhere ${token} nftables\n${'y'.repeat(1_000_000)}`
  const near = snippet(big, query('nftables'))!
  expect(near).toContain(`here ${tag('github-token')} nftables`)
  expect(near.startsWith('…')).toBe(true)
})

test('a regex match longer than the snippet shows its two ends', () => {
  const text = `before sanction ${'z'.repeat(50_000)} round after`
  const cut = snippet(text, query('/sanction.*round/'))!
  expect(cut.length).toBeLessThanOrEqual(203)
  expect(cut.startsWith('…sanction')).toBe(true)
  expect(cut.endsWith('round…')).toBe(true)
  expect(snippet('sanction round', query('/sanction.*round/'))).toBe('sanction round')
})

test('redaction keeps the name and hides the value', () => {
  const name = ['API', 'KEY'].join('_')
  expect(scrub(`${name}=abcdefghijklmnop`)).toBe(`${name}=${tag('secret-value')}`)
  expect(scrub(`${name}=your-example-key-here`)).toBe(`${name}=your-example-key-here`)
})

test('the title is the first prompt typed, not a command or text Claude Code added', () => {
  const lines = [
    user('<command-name>/clear</command-name>'),
    user('Caveat: local commands', { isMeta: true }),
    user([{ type: 'image', source: {} }, { type: 'text', text: 'why is   this skipped?' }]),
  ]
  expect(titleFrom(lines)).toBe('why is this skipped?')
  expect(titleFrom([user([{ type: 'tool_result', content: 'x' }])])).toBe(undefined)
})

test('results are grouped by session with id, dates, folder, title and timestamped snippets', () => {
  const sessions = new Map<string, SessionHit>()
  collect(sessions, '/r/p/s1.jsonl', user('open the nftables port'), options('nftables'))
  collect(sessions, '/r/p/s1.jsonl', assistant([{ type: 'tool_use', name: 'Bash', input: { command: 'sudo nftables-restore' } }], { timestamp: '2026-11-09T08:00:00.000Z' }), options('nftables'))
  const shown = ranked(sessions, query('nftables')).map(session => ({ session, title: 'open the port' }))
  const text = renderResults(shown, 1, query('nftables'), { files: 12, ms: 1500, includeResults: false, tool: 'rg', problems: [] })
  expect(text).toContain('1 session match nftables (12 transcripts in 1.5 s with rg, tool results not searched).')
  expect(text).toContain('1. s1 · 2026-11-08 to 2026-11-09 · /home/me/projects/app · 2 matches')
  expect(text).toContain('Title: open the port')
  expect(text).toContain('[2026-11-08T10:00:00.000Z user] open the nftables port')
  expect(text).toContain('[2026-11-09T08:00:00.000Z tool Bash] sudo nftables-restore')
  expect(renderResults([], 0, query('zzz'), { ms: 10, includeResults: true, tool: 'grep', problems: ['/x (not found)'] })).toBe('No session matches zzz (searched in 0.0 s with grep).\n\nNot searched: /x (not found)')
})

test('read_session anchors on a timestamp prefix or the longest plain piece of a snippet', () => {
  expect(anchorNeedles('2026-11-08T10:00:00.000Z')).toEqual([
    '"timestamp":"2026-11-08T10:00:00.000Z',
    '"timestamp":"2026-11-08T10:00:00',
    '"timestamp":"2026-11-08T10:00',
    '"timestamp":"2026-11-08T10',
    '"timestamp":"2026-11-08',
  ])
  const needles = anchorNeedles(`…the "nftables" ruleset was saved to /etc/nftables.conf and reloaded… ${tag('jwt')} x`)
  expect(needles[0]).toBe('the \\"nftables\\" ruleset was saved to /etc/nftables.conf and reloaded')
  expect(needles.at(-1)!.length).toBeGreaterThanOrEqual(12)
  // A tool input's JSON sits in the line as an object, not as an escaped string.
  expect(anchorNeedles('{"file_path":"/etc/nftables.conf"}')).toContain('{"file_path":"/etc/nftables.conf"}')
})

test('records render like the continue-session skill: blocks joined, 300 characters, results left out', () => {
  const record = parseRecord(assistant([{ type: 'text', text: 'Reading it.' }, { type: 'tool_use', name: 'Read', input: { file_path: '/etc/nftables.conf' } }]))!
  expect(renderRecord(record)).toBe('[2026-11-08T10:00:00.000Z assistant] Reading it. | Read: /etc/nftables.conf')
  expect(renderRecord(parseRecord(user('x'.repeat(400)))!)!.length).toBe('[2026-11-08T10:00:00.000Z user] '.length + 300)
  expect(renderRecord(parseRecord(user([{ type: 'tool_result', content: 'out' }]))!)).toBe(undefined)
})

test('secrets are hidden before lines are folded, prefixed or cut', () => {
  const name = ['API', 'KEY'].join('_')
  const command = parseRecord(assistant([{ type: 'tool_use', name: 'Bash', input: { command: `export ${name}=abcdefghijklmnop123` } }]))!
  expect(renderRecord(command)).toBe(`[2026-11-08T10:00:00.000Z assistant] Bash: export ${name}=${tag('secret-value')}`)
  const pasted = parseRecord(user(`here:\nDB_HOST=x\nDB_${['PASS', 'WORD'].join('')}=abcdefghijklmnop123`))!
  expect(renderRecord(pasted)).toContain(tag('secret-value'))
  expect(titleFrom([user(`${'x'.repeat(100)} ${fakeToken()}`)])).toContain(tag('github-token'))
})

test('numbered rg and grep lines parse, and the window holds count records each way around the anchor', () => {
  expect(parseNumbered('/r/s1.jsonl\u000012:{"a":1}')).toEqual({ file: '/r/s1.jsonl', number: 12, isMatch: true, text: '{"a":1}' })
  expect(parseNumbered('C:\\r\\s1.jsonl\u00003-{"a":1}')?.isMatch).toBe(false)
  expect(parseNumbered('--')).toBe(undefined)
  const lines = [1, 2, 3, 4, 5, 6, 7].map(number => ({ number, text: number === 3 ? '{"type":"queue-operation"}' : user(`m${number}`) }))
  expect(nearby(lines, 4, 2)).toEqual([
    '  [2026-11-08T10:00:00.000Z user] m1',
    '  [2026-11-08T10:00:00.000Z user] m2',
    '> [2026-11-08T10:00:00.000Z user] m4',
    '  [2026-11-08T10:00:00.000Z user] m5',
    '  [2026-11-08T10:00:00.000Z user] m6',
  ])
  expect(nearby(lines, 1, 0)).toEqual(['> [2026-11-08T10:00:00.000Z user] m1'])
  // An anchor line that shows nothing marks the next record that does; the start of a session marks nothing.
  expect(nearby(lines, 3, 1)).toEqual(['  [2026-11-08T10:00:00.000Z user] m2', '> [2026-11-08T10:00:00.000Z user] m4', '  [2026-11-08T10:00:00.000Z user] m5'])
  expect(nearby(lines, 1, 1, false)[0]).toBe('  [2026-11-08T10:00:00.000Z user] m1')
})

test('a subagent transcript leads to its session file in the same spelling', () => {
  expect(mainTranscript('/r/p/s1/subagents/agent-a.jsonl')).toBe('/r/p/s1.jsonl')
  expect(mainTranscript('C:\\r\\p\\s1\\subagents\\agent-a.jsonl')).toBe('C:\\r\\p\\s1.jsonl')
  expect(mainTranscript('/r/p/s1.jsonl')).toBe('/r/p/s1.jsonl')
})

test('the commands are the same search for rg and grep', () => {
  expect(prefilterArgv('rg', true, ['a', 'b'], ['/r'])).toContain('-F')
  expect(prefilterArgv('rg', false, ['(?<!re)deploy'], ['/r']).join(' ')).toContain('--engine auto')
  expect(prefilterArgv('grep', false, ['a(b)'], ['/r'])).toEqual(['grep', '-a', '-r', '-s', '-Z', '-H', '-n', '-i', '-P', '--include=*.jsonl', '--exclude-dir=chunks', '--exclude=transcript.jsonl', '-e', 'a(b)', '--', '/r'])
  expect(prefilterArgv('rg', true, ['a'], ['/r'])).toContain('!**/.system_generated/logs/chunks/**')
  expect(contextArgv('grep', 'x', 40, ['/r/s1.jsonl'])).toContain('-C')
})

test('options fall back on anything unusable', () => {
  expect(countOption('20', 10, 50)).toBe(20)
  expect(countOption(500, 10, 50)).toBe(50)
  expect(countOption('x', 10, 50)).toBe(10)
  expect(countOption(0, 10, 50)).toBe(10)
  expect(rootsOption(' /mnt/c/Users/me/.claude/projects ; \\\\wsl.localhost\\Ubuntu\\home\\me\\.claude\\projects\n')).toEqual(['/mnt/c/Users/me/.claude/projects', '\\\\wsl.localhost\\Ubuntu\\home\\me\\.claude\\projects'])
  expect(rootsOption(undefined)).toEqual([])
})

// Codex and Antigravity lines, in the shapes their real transcripts use (checked 2026-12-03).
const CODEX_ID = '0199aaaa-1111-7222-8333-444455556666'
const codexFile = `/h/.codex/sessions/2026/11/26/rollout-2026-11-26T11-12-44-${CODEX_ID}.jsonl`
const codex = (payload: Record<string, unknown>, extra: Record<string, unknown> = {}) => JSON.stringify({ timestamp: '2026-11-26T03:12:45.501Z', type: 'response_item', payload, ...extra })
const codexText = (role: string, text: string) => codex({ type: 'message', role, content: [{ type: role === 'user' ? 'input_text' : 'output_text', text }] })
const AG_ID = '11111111-2222-4333-8444-555555555555'
const agFile = `/h/.t3/userdata/providers/antigravity/abc/antigravity-acp/brain/${AG_ID}/.system_generated/logs/transcript_full.jsonl`
const ag = (record: Record<string, unknown>) => JSON.stringify({ step_index: 0, source: 'MODEL', status: 'DONE', created_at: '2026-11-19T06:41:09Z', ...record })

test('a transcript format and session id come from its path', () => {
  expect(formatOf('/h/.claude/projects/p/s1.jsonl')).toBe('claude')
  expect(formatOf(codexFile)).toBe('codex')
  expect(formatOf(agFile)).toBe('antigravity')
  expect(formatOf(agFile.replace(/\//g, '\\'))).toBe('antigravity')
  expect(sessionIdFromPath(codexFile)).toBe(CODEX_ID)
  expect(sessionIdFromPath(agFile)).toBe(AG_ID)
  expect(sessionIdFromPath(agFile.replace(/\//g, '\\'))).toBe(AG_ID)
  expect(sessionIdFromPath('/h/.claude/projects/p/s1.jsonl')).toBe('s1')
})

test('Codex records: messages, tool calls and output; its own notes are meta, other lines skipped', () => {
  expect(parseRecord(codexText('user', 'fix the nftables port'), 'codex')).toMatchObject({ timestamp: '2026-11-26T03:12:45.501Z', isMeta: false, entries: [{ role: 'user', text: 'fix the nftables port' }] })
  expect(parseRecord(codexText('user', '# AGENTS.md instructions for /h/p\n\n<INSTRUCTIONS>'), 'codex')?.isMeta).toBe(true)
  expect(parseRecord(codexText('user', '<environment_context>\n  <cwd>/h/p</cwd>'), 'codex')?.isMeta).toBe(true)
  expect(parseRecord(codexText('developer', 'policy'), 'codex')).toBeUndefined()
  expect(parseRecord(codex({ type: 'function_call', name: 'shell', arguments: JSON.stringify({ command: ['bash', '-lc', 'nft list ruleset'] }) }), 'codex')?.entries).toEqual([{ role: 'tool', name: 'shell', text: 'bash -lc nft list ruleset', summary: 'bash -lc nft list ruleset' }])
  expect(parseRecord(codex({ type: 'function_call', name: 'exec_command', arguments: JSON.stringify({ cmd: 'rg -n port', max_output_tokens: 1000 }) }), 'codex')?.entries[0]).toMatchObject({ text: 'rg -n port', summary: 'rg -n port' })
  expect(parseRecord(codex({ type: 'custom_tool_call', name: 'exec', input: 'await tools.exec_command({cmd:"ls"})' }), 'codex')?.entries[0]).toMatchObject({ role: 'tool', name: 'exec', text: 'await tools.exec_command({cmd:"ls"})' })
  expect(parseRecord(codex({ type: 'custom_tool_call_output', output: 'done' }), 'codex')?.entries).toEqual([{ role: 'result', text: 'done' }])
  expect(parseRecord(codex({ type: 'function_call_output', output: [{ type: 'input_text', text: 'ok' }] }), 'codex')?.entries).toEqual([{ role: 'result', text: 'ok' }])
  expect(parseRecord(codex({ type: 'reasoning', summary: [] }), 'codex')).toBeUndefined()
  expect(parseRecord(JSON.stringify({ timestamp: 't', type: 'event_msg', payload: { type: 'user_message', message: 'fix' } }), 'codex')).toBeUndefined()
})

test('Antigravity records: input, replies with tool calls, tool output; system notes skipped', () => {
  expect(parseRecord(ag({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: '<USER_REQUEST>\nfix it\n</USER_REQUEST>' }), 'antigravity')).toMatchObject({ timestamp: '2026-11-19T06:41:09Z', entries: [{ role: 'user' }] })
  expect(parseRecord(ag({ type: 'PLANNER_RESPONSE', content: 'Reading the spec.', tool_calls: [{ name: 'run_command', args: { CommandLine: 'git status', Cwd: '/h/p' } }, { name: 'read_file', args: { Path: '/h/p/a.md' } }] }), 'antigravity')?.entries).toEqual([
    { role: 'assistant', text: 'Reading the spec.' },
    { role: 'tool', name: 'run_command', text: 'git status', summary: 'git status' },
    { role: 'tool', name: 'read_file', text: '/h/p/a.md', summary: '/h/p/a.md' },
  ])
  expect(parseRecord(ag({ type: 'GENERIC', content: 'Showing lines 1-77' }), 'antigravity')?.entries).toEqual([{ role: 'result', text: 'Showing lines 1-77' }])
  expect(parseRecord(ag({ type: 'SYSTEM_MESSAGE', source: 'SYSTEM', content: 'Reminder' }), 'antigravity')).toBeUndefined()
  expect(parseRecord(ag({ type: 'CHECKPOINT', source: 'SYSTEM', content: '# Resuming from a compaction' }), 'antigravity')).toBeUndefined()
})

test('Codex and Antigravity sessions are found and labelled, without the text T3 Code wraps around a prompt', () => {
  const sessions = new Map<string, SessionHit>()
  const wrapped = '<USER_REQUEST>\n<t3_code_instructions>\n## T3 Code orchestration nftables\n</t3_code_instructions>\n<user_request>\nopen the game port\n</user_request><runtime_info>running in T3 Code</runtime_info>\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nnow\n</ADDITIONAL_METADATA>'
  collect(sessions, agFile, ag({ type: 'USER_INPUT', content: wrapped }), options('orchestration'))
  expect(sessions.size).toBe(0)
  collect(sessions, agFile, ag({ type: 'USER_INPUT', content: wrapped }), options('game port'))
  collect(sessions, codexFile, codexText('assistant', 'Opened the game port in nftables.'), options('game port'))
  const found = ranked(sessions, query('game port'))
  // The Antigravity session asked for it in a prompt, so it comes before the newer Codex one that only answered.
  expect(found.map(session => [session.id, session.format, session.cwd])).toEqual([
    [AG_ID, 'antigravity', ''],
    [CODEX_ID, 'codex', ''],
  ])
  const text = renderResults(found.map(session => ({ session })), 2, query('game port'), { ms: 5, includeResults: false, tool: 'rg', problems: [] })
  expect(text).toContain(`1. ${AG_ID} · Antigravity · 2026-11-19 · unknown folder`)
  expect(text).toContain(`2. ${CODEX_ID} · Codex · 2026-11-26`)
  expect(titleFrom([ag({ type: 'USER_INPUT', content: wrapped })], 'antigravity')).toBe('open the game port')
  // In Antigravity, T3's note on who sent the message comes after the wrapper tags.
  const relayed = wrapped.replace('<user_request>\n', '<user_request>\n[T3 Code: the agent in T3 thread "x" sent this message, not the user.]\n\n')
  expect(titleFrom([ag({ type: 'USER_INPUT', content: relayed })], 'antigravity')).toBe('open the game port')
  expect(titleFrom([codexText('user', '# AGENTS.md instructions for /h/p'), codexText('user', '[T3 Code: the agent in T3 thread "x" sent this message, not the user.]\n\nReview the diff')], 'codex')).toBe('Review the diff')
  expect(renderRecord(parseRecord(ag({ type: 'USER_INPUT', content: wrapped }), 'antigravity')!)).toBe('[2026-11-19T06:41:09Z user] open the game port')
})

test('a project filter waits for a Codex folder and leaves out sessions with none', () => {
  const sessions = new Map<string, SessionHit>()
  collect(sessions, codexFile, codexText('user', 'deploy webapp'), options('deploy', { project: 'webapp' }))
  collect(sessions, agFile, ag({ type: 'USER_INPUT', content: 'deploy webapp' }), options('deploy', { project: 'webapp' }))
  const found = ranked(sessions, query('deploy'))
  expect(found).toHaveLength(2)
  found.find(session => session.format === 'codex')!.cwd = codexFolder(JSON.stringify({ timestamp: 't', type: 'session_meta', payload: { id: CODEX_ID, cwd: '/h/projects/shop/webapp' } }))!
  expect(byFolder(found, 'webapp').map(session => session.id)).toEqual([CODEX_ID])
  expect(byFolder(found, undefined)).toHaveLength(2)
  expect(codexFolder(JSON.stringify({ type: 'turn_context', payload: { cwd: '/h/p' } }))).toBe('/h/p')
  expect(codexFolder(codexText('user', 'x'))).toBeUndefined()
})

test('read_session anchors on each format\'s time key and renders its records', () => {
  expect(anchorNeedles('2026-11-19T06:41:09Z', 'antigravity')[0]).toBe('"created_at":"2026-11-19T06:41:09Z')
  expect(anchorNeedles('2026-11-26T03:12:45.501Z', 'codex')[0]).toBe('"timestamp":"2026-11-26T03:12:45.501Z')
  const lines = [codexText('user', '# AGENTS.md instructions'), codexText('user', 'open the port'), codex({ type: 'function_call', name: 'shell', arguments: '{"command":"nft list ruleset"}' })].map((text, index) => ({ number: index + 1, text }))
  expect(nearby(lines, 2, 5, true, 'codex')).toEqual(['> [2026-11-26T03:12:45.501Z user] open the port', '  [2026-11-26T03:12:45.501Z assistant] shell: nft list ruleset'])
})

test('each agent\'s own transcript folders are searched by default', () => {
  expect(defaultRoots('/h', undefined, undefined)).toEqual(['/h/.claude/projects', '/h/.codex/sessions', '/h/.codex/archived_sessions', '/h/.t3/userdata/providers/antigravity', '/h/.gemini/antigravity-cli'])
  expect(defaultRoots('/h', '/c', '/x')).toEqual(['/c/projects', '/x/sessions', '/x/archived_sessions', '/h/.t3/userdata/providers/antigravity', '/h/.gemini/antigravity-cli'])
})

test('a Windows path in a Codex tool call is found and read around, though its arguments are JSON inside JSON', () => {
  const raw = codex({ type: 'function_call', name: 'shell', arguments: JSON.stringify({ command: 'Get-Item C:\\fixture\\local' }) })
  const opts = options('C:\\fixture\\local')
  expect(opts.query.prefilter.patterns.some(pattern => raw.toLowerCase().includes(pattern))).toBe(true)
  const sessions = new Map<string, SessionHit>()
  collect(sessions, codexFile, raw, opts)
  const text = ranked(sessions, opts.query)[0]?.snippets[0]?.text
  expect(text).toBe('Get-Item C:\\fixture\\local')
  expect(anchorNeedles(text!, 'codex').some(needle => raw.includes(needle))).toBe(true)
})

test('a command the user ran in Codex is a tool call, its output a result', () => {
  const shell = codexText('user', '<user_shell_command>\n<command>\ngit status --short\n</command>\n<result>\nExit code: 0\nOutput:\n<b>enabled: true</b>\n</result>\n</user_shell_command>')
  expect(parseRecord(shell, 'codex')?.entries).toEqual([
    { role: 'tool', name: USER_SHELL_NAME, text: 'git status --short', summary: 'git status --short' },
    { role: 'result', text: 'Exit code: 0\nOutput:\n<b>enabled: true</b>\n' },
  ])
  const sessions = new Map<string, SessionHit>()
  collect(sessions, codexFile, shell, options('enabled'))
  expect(sessions.size).toBe(0)
  collect(sessions, codexFile, shell, options('enabled', { includeResults: true }))
  collect(sessions, codexFile, shell, options('short'))
  expect(sessions.get(CODEX_ID)?.hits).toBe(2)
  expect(renderRecord(parseRecord(shell, 'codex')!)).toBe('[2026-11-26T03:12:45.501Z user] user shell: git status --short')
  expect(titleFrom([shell, codexText('user', 'now fix it')], 'codex')).toBe('now fix it')
})

test('T3 Code attachment lists, notes after the request and relay notes are not searched; a relayed prompt says so', () => {
  const note = '[T3 Code: the agent in T3 thread "x" sent this message, not the user.]'
  const content = `<USER_REQUEST>\n<t3_code_instructions>\nrules\n</t3_code_instructions>\n<user_request>\n${note}\n\nopen the game port\n\n<t3_context version="1">\n<context kind="image" id="i1">\nmimeType: image/png\n</context>\n</t3_context>\n</user_request>\n\`t3_feedback\` reports are wanted.\n</USER_REQUEST>`
  const sessions = new Map<string, SessionHit>()
  for (const word of ['mimeType', 't3_feedback', 'T3 thread']) collect(sessions, agFile, ag({ type: 'USER_INPUT', content }), options(`"${word}"`))
  expect(sessions.size).toBe(0)
  collect(sessions, agFile, ag({ type: 'USER_INPUT', content }), options('game port'))
  expect(sessions.get(AG_ID)?.snippets[0]).toMatchObject({ role: 'user', relayed: true, text: 'open the game port' })
  const found = ranked(sessions, query('game port'))
  expect(renderResults(found.map(session => ({ session })), 1, query('game port'), { ms: 5, includeResults: false, tool: 'rg', problems: [] })).toContain('[2026-11-19T06:41:09Z relayed by T3 Code] open the game port')
  expect(renderRecord(parseRecord(ag({ type: 'USER_INPUT', content }), 'antigravity')!)).toBe('[2026-11-19T06:41:09Z relayed by T3 Code] open the game port')
  // Claude Code and Codex prompts carry the same note.
  expect(renderRecord(parseRecord(user(`${note}\n\nReview the diff`))!)).toBe('[2026-11-08T10:00:00.000Z relayed by T3 Code] Review the diff')
  expect(parseRecord(codexText('user', `${note}\n\nReview the diff`), 'codex')?.entries).toEqual([{ role: 'user', text: '\n\nReview the diff', relayed: true }])
})

test("without a project filter, only the shown sessions' heads are read", async () => {
  const sessions = new Map<string, SessionHit>()
  for (let index = 0; index < 12; index++) {
    const id = `0199aaaa-1111-7222-8333-44445555${String(index).padStart(4, '0')}`
    collect(sessions, codexFile.replace(CODEX_ID, id), codexText('assistant', 'opened the port'), options('port'))
  }
  const read: string[] = []
  const headOf = async (session: SessionHit) => {
    read.push(session.id)
    return { title: `title ${session.id.slice(-2)}`, cwd: session.id.endsWith('0') ? '/h/projects/shop/webapp' : '/h/other' }
  }
  const all = ranked(sessions, query('port'))
  const plain = await pickShown(all, undefined, 3, headOf)
  expect([read.length, plain.total, plain.shown.length]).toEqual([3, 12, 3])
  expect(plain.shown.every(shown => shown.session.cwd !== '')).toBe(true)
  for (const session of all) session.cwd = ''
  read.length = 0
  const filtered = await pickShown(all, 'webapp', 10, headOf)
  expect(filtered.total).toBe(2)
  expect(filtered.shown.map(shown => shown.title).sort()).toEqual(['title 00', 'title 10'])
  expect(read.length).toBe(14)
})

test('older Codex rollouts keep items on the line with no time: the file name gives one, the environment note the folder', () => {
  const oldFile = '/h/.codex/sessions/2025/08/17/rollout-2025-08-17T13-05-09-22222222-3333-4444-8555-666666666666.jsonl'
  const message = (role: string, text: string) => JSON.stringify({ type: 'message', id: null, role, content: [{ type: 'input_text', text }] })
  const env = message('user', '<environment_context>\n  <cwd>c:\\Projects\\app</cwd>\n  <shell>pwsh.exe</shell>\n</environment_context>')
  expect(parseRecord(env, 'codex')?.isMeta).toBe(true)
  expect(codexFolder(env)).toBe('c:\\Projects\\app')
  expect(parseRecord(JSON.stringify({ type: 'function_call', id: 'x', name: 'shell', arguments: '{"command":["pwsh","-c","Get-Content src/server.js"]}', call_id: 'c' }), 'codex')?.entries[0]).toMatchObject({ role: 'tool', text: 'pwsh -c Get-Content src/server.js' })
  expect(parseRecord(JSON.stringify({ record_type: 'state' }), 'codex')).toBeUndefined()
  // A command kept as a list of words is shown joined; read_session still finds it by the last word, escaped twice.
  const call = JSON.stringify({ type: 'function_call', name: 'shell', arguments: JSON.stringify({ command: ['pwsh', '-Command', 'cmd /c findstr /N /C:"export class Server" src\\server.js'] }) })
  expect(renderRecord(parseRecord(call, 'codex')!)).toBe('[assistant] shell: pwsh -Command cmd /c findstr /N /C:"export class Server" src\\server.js')
  expect(anchorNeedles('pwsh -Command cmd /c findstr /N /C:"export class Server" src\\server.js', 'codex').some(needle => call.includes(needle))).toBe(true)
  const sessions = new Map<string, SessionHit>()
  collect(sessions, oldFile, message('user', 'Can you explain this server code?'), options('server'))
  expect(sessions.get('22222222-3333-4444-8555-666666666666')).toMatchObject({ first: '2025-08-17T13:05:09', last: '2025-08-17T13:05:09' })
  expect(codexFileTime(codexFile)).toBe('2026-11-26T11:12:44')
  expect(codexFileTime('/h/p/s1.jsonl')).toBe('')
  // Its snippets show no time, so read_session is pointed at their text; `since` allows for the file name's zone.
  const old = sessions.get('22222222-3333-4444-8555-666666666666')!
  expect(old.snippets[0]?.timestamp).toBe('')
  const text = renderResults([{ session: old }], 1, query('server'), { ms: 5, includeResults: false, tool: 'rg', problems: [] })
  expect(text).toContain('   [user] Can you explain this server code?')
  expect(text).toContain('a time and L<line>, or either')
  const later = new Map<string, SessionHit>()
  collect(later, oldFile, message('user', 'Can you explain this server code?'), options('server', { since: Date.parse('2025-08-18T00:00:00Z') }))
  expect(later.size).toBe(1)
  const none = new Map<string, SessionHit>()
  collect(none, oldFile, message('user', 'Can you explain this server code?'), options('server', { since: Date.parse('2025-08-18T02:00:00Z') }))
  expect(none.size).toBe(0)
})

test('a phrase across the words of a Codex command list is found', () => {
  const call = codex({ type: 'function_call', name: 'shell', arguments: JSON.stringify({ command: ['bash', '-lc', 'git status --short'] }) })
  for (const phrase of ['"bash -lc"', '"bash -lc git status"', '"sh -lc git"', '"-lc git"']) {
    expect(query(phrase).prefilter.patterns.some(pattern => call.toLowerCase().includes(pattern))).toBe(true)
    const sessions = new Map<string, SessionHit>()
    collect(sessions, codexFile, call, options(phrase))
    expect(sessions.size).toBe(1)
  }
})

test('T3 Code handoff summaries are not prompts; a literal user_request tag outside its wrapper is kept', () => {
  const handoff = 'Context handoff (full_thread_summary):\nProvider context handoff. Thread: x. Covered app runs: 1-9.'
  expect(parseRecord(user(handoff))?.isMeta).toBe(true)
  expect(parseRecord(ag({ type: 'USER_INPUT', content: `<USER_REQUEST>\n<user_request>\n${handoff}\n</user_request>\n</USER_REQUEST>` }), 'antigravity')?.isMeta).toBe(true)
  expect(titleFrom([user(handoff), user('what next?')])).toBe('what next?')
  const sessions = new Map<string, SessionHit>()
  collect(sessions, '/r/p/s1.jsonl', user(handoff), options('"provider context handoff"'))
  expect(sessions.size).toBe(0)
  expect(parseRecord(user('Keep this prefix: <user_request>example</user_request> and this suffix.'))?.entries[0]?.text).toBe('Keep this prefix: <user_request>example</user_request> and this suffix.')
  expect(typedText('<USER_REQUEST>Compare <user_request>example</user_request> with the original.</USER_REQUEST>').text.trim()).toBe('Compare <user_request>example</user_request> with the original.')
  expect(typedText('<USER_REQUEST>\n<user_request>\nfix it\n</user_request>\n</USER_REQUEST>').text.trim()).toBe('fix it')
  expect(parseRecord(ag({ type: 'USER_INPUT', content: '<USER_REQUEST>\nfix it\n</USER_REQUEST>' }), 'antigravity')?.entries[0]?.text.trim()).toBe('fix it')
})

test('a project filter, even /, leaves out sessions with no known folder', () => {
  expect(matchesProject('', '/')).toBe(false)
  expect(matchesProject('/h/p', '/')).toBe(true)
  expect(matchesProject('', undefined)).toBe(true)
})

test('a phrase that spans list items anywhere is found, and long phrases stay short on the command line', () => {
  const call = codex({ type: 'function_call', name: 'shell', arguments: JSON.stringify({ command: ['printf', '%s\\n', 'north south', 'east west'] }) })
  const spaced = codex({ type: 'function_call', name: 'shell', arguments: '{"command": ["git", "status", "--short"]}' })
  for (const phrase of ['"git status"', '"status --short"']) {
    expect(query(phrase).prefilter.patterns.some(pattern => spaced.toLowerCase().includes(pattern))).toBe(true)
  }
  for (const phrase of ['"north south east"', '"south east"', '"north south east west"', '"printf %s\\n north"']) {
    expect(query(phrase).prefilter.patterns.some(pattern => call.toLowerCase().includes(pattern))).toBe(true)
    const sessions = new Map<string, SessionHit>()
    collect(sessions, codexFile, call, options(phrase))
    expect(sessions.size).toBe(1)
  }
  const long = `"${Array.from({ length: 80 }, (_, index) => `word${index}`).join(' ')}"`
  expect(query(long).prefilter.patterns.join('').length).toBeLessThan(4000)
})

test('snippets carry their line in the session transcript; read_session takes it back with or without the time', () => {
  const sessions = new Map<string, SessionHit>()
  collect(sessions, codexFile, codexText('user', 'open the port'), options('port'), 19)
  collect(sessions, '/r/p/s1/subagents/agent-a1.jsonl', assistant([{ type: 'text', text: 'port opened' }], { isSidechain: true, sessionId: 's1' }), options('port'), 7)
  expect(sessions.get(CODEX_ID)?.snippets[0]?.line).toBe(19)
  expect(sessions.get('s1')?.snippets[0]?.line).toBeUndefined()
  const text = renderResults(ranked(sessions, query('port')).map(session => ({ session })), 2, query('port'), { ms: 5, includeResults: false, tool: 'rg', problems: [] })
  expect(text).toContain('[2026-11-26T03:12:45.501Z L19 user] open the port')
  expect(parseAround('2026-11-26T03:12:45.501Z L19')).toEqual({ time: '2026-11-26T03:12:45.501Z', line: 19 })
  expect(parseAround('[2026-11-26T03:12:45.501Z L19 user] open the port')).toEqual({ time: '2026-11-26T03:12:45.501Z', line: 19 })
  expect(parseAround('L19')).toEqual({ line: 19 })
  expect(parseAround('line 19')).toEqual({ line: 19 })
  expect(parseAround('[L19 assistant] shell: ls')).toEqual({ line: 19 })
  expect(parseAround('2026-11-26T03:12:45.501Z')).toEqual({ time: '2026-11-26T03:12:45.501Z' })
  expect(parseAround('Linux 19 is out')).toEqual({})
  expect(parseAround('line 5 explains the error')).toEqual({})
  expect(parseAround('2026-11-25 was the day it broke')).toEqual({})
  expect(parseAround('2026-11-25')).toEqual({ time: '2026-11-25' })
  expect(parseAround('open the port')).toEqual({})
  // Records that share a time: the line picks the right one.
  const lines = ['first', 'second', 'third'].map((word, index) => ({ number: 17 + index, text: codexText('assistant', word) }))
  expect(nearby(lines, 19, 1, true, 'codex')).toEqual(['  [2026-11-26T03:12:45.501Z assistant] second', '> [2026-11-26T03:12:45.501Z assistant] third'])
})

test('a title says when T3 Code relayed it', () => {
  const note = '[T3 Code: the agent in T3 thread "x" sent this message, not the user.]'
  expect(titleOf([codexText('user', `${note}\n\nReview the diff`)], 'codex')).toEqual({ text: 'Review the diff', relayed: true })
  const sessions = new Map<string, SessionHit>()
  collect(sessions, codexFile, codexText('assistant', 'diff reviewed'), options('diff'))
  const shown = ranked(sessions, query('diff')).map(session => ({ session, title: 'Review the diff', relayed: true }))
  expect(renderResults(shown, 1, query('diff'), { ms: 5, includeResults: false, tool: 'rg', problems: [] })).toContain('   Title (relayed by T3 Code): Review the diff')
})

test('T3 Code\'s restart note is a notice, and a message it held back is classified on its own', () => {
  const note = 'Note: the T3 server restarted, and this background work was cancelled before it finished. Resume what you need:\n- shell: Run tests (id b1)\n'
  expect(parseRecord(user(`${note}\nContinue where you left off.`))?.entries[0]?.notice).toBe(true)
  expect(parseRecord(user(`${note}\nUser message:\nopen the port`))?.entries).toEqual([{ role: 'user', text: 'open the port' }])
  expect(parseRecord(user(`${note}\nUser message:\nDelegated task node:delegated-task:x (review) [completed]: ok`))?.entries[0]).toMatchObject({ text: 'Delegated task node:delegated-task:x (review) [completed]: ok', notice: true })
})

test('a command run with ! in Claude Code is a tool call, and its output a result', () => {
  expect(parseRecord(user('<bash-input>git status</bash-input>'))?.entries).toEqual([{ role: 'tool', name: USER_SHELL_NAME, text: 'git status', summary: 'git status' }])
  expect(parseRecord(user('<bash-stdout></bash-stdout><bash-stderr>Error: no repo</bash-stderr>'))?.entries).toEqual([{ role: 'result', text: 'Error: no repo' }])
  const sessions = new Map<string, SessionHit>()
  collect(sessions, '/r/p/s1.jsonl', user('<bash-stdout></bash-stdout><bash-stderr>Error: no repo</bash-stderr>'), options('error'))
  expect(sessions.size).toBe(0)
})

test('a Codex subagent\'s turns do not rank as the user\'s prompts', () => {
  const meta = JSON.stringify({ timestamp: '2026-11-26T03:12:44.000Z', type: 'session_meta', payload: { id: CODEX_ID, cwd: '/w', source: { subagent: { thread_spawn: { parent_thread_id: 'p', depth: 1 } } } } })
  const sessions = new Map<string, SessionHit>()
  collect(sessions, codexFile, meta, options('discord'))
  collect(sessions, codexFile, codexText('user', 'fix the discord alert'), options('discord'))
  collect(sessions, '/r/p/s1.jsonl', user('discord?', { timestamp: '2026-11-01T00:00:00Z' }), options('discord'))
  expect(ranked(sessions, query('discord')).map(session => session.id)).toEqual(['s1', CODEX_ID])
  expect(sessions.get(CODEX_ID)?.snippets[0]?.isSidechain).toBe(true)
  // The marker line alone is no hit.
  const none = new Map<string, SessionHit>()
  collect(none, codexFile, meta, options('discord'))
  expect(ranked(none, query('discord'))).toEqual([])
  // A copy under another root that holds only the marker does not become the session's file.
  const copies = new Map<string, SessionHit>()
  const copy = `/archive${codexFile}`
  collect(copies, codexFile, meta, options('discord'))
  collect(copies, copy, meta, options('discord'))
  collect(copies, copy, codexText('user', 'fix the discord alert'), options('discord'))
  expect(copies.get(CODEX_ID)).toMatchObject({ file: copy, isSubagent: true })
  // Codex's own helpers, such as its approval guardian, are subagents too; a plain session is not.
  const guardian = JSON.stringify({ type: 'session_meta', payload: { id: CODEX_ID, source: { subagent: { other: 'guardian' } } } })
  expect([meta, guardian].every(line => line.includes(CODEX_SUBAGENT_NEEDLE) && isCodexSubagentMeta(line))).toBe(true)
  expect(isCodexSubagentMeta(JSON.stringify({ type: 'session_meta', payload: { id: CODEX_ID, source: 'vscode' } }))).toBe(false)
})

test('snippets keep the strongest, and the earliest among equals, in the order they came', () => {
  const sessions = new Map<string, SessionHit>()
  const opts = options('alpha beta gamma')
  const texts = ['alpha 1', 'alpha 2', 'alpha 3', 'alpha beta 4', 'alpha beta 5', 'alpha beta 6', 'alpha beta gamma 7']
  for (const [index, text] of texts.entries()) collect(sessions, '/r/p/s.jsonl', assistant([{ type: 'text', text }], { sessionId: 's' }), opts, index + 1)
  expect(sessions.get('s')?.snippets.map(snip => snip.line)).toEqual([4, 5, 7])
})
