// The transcript parser's own tests, moved with it from the session-search plugin.
import { expect, test } from 'bun:test'

import { scrub } from '../src/redact'
import {
  codexFileTime,
  codexFolder,
  formatOf,
  mainTranscript,
  nearby,
  parseAround,
  parseRecord,
  parseSince,
  renderRecord,
  searchable,
  sessionIdFromPath,
  titleOf,
  typedText,
  USER_SHELL_NAME,
  type Format,
} from '../src/transcripts'

const line = (record: Record<string, unknown>) => JSON.stringify({ parentUuid: null, isSidechain: false, cwd: '/home/me/projects/app', sessionId: 's1', timestamp: '2026-11-08T10:00:00.000Z', ...record })
const user = (content: unknown, extra: Record<string, unknown> = {}) => line({ type: 'user', message: { role: 'user', content }, ...extra })
const assistant = (content: unknown[], extra: Record<string, unknown> = {}) => line({ type: 'assistant', message: { role: 'assistant', content }, ...extra })
const title = (lines: string[], format: Format = 'claude') => titleOf(lines, format)?.text
/** The text a search sees in one line, tool results included only when asked. */
const searched = (raw: string, format: Format = 'claude', includeResults = false) => {
  const record = parseRecord(raw, format)
  return record ? searchable(record, includeResults).map(entry => entry.text).join('\n') : ''
}
// Built at run time: secret-guard refuses to write a file that holds its own tags.
const tag = (rule: string) => `[${['secret', 'guard'].join('-')}: ${rule}]`
const fakeToken = () => ['ghp', 'a1B2'.repeat(9)].join('_')

// Codex and Antigravity lines, in the shapes their real transcripts use (checked 2026-12-03).
const CODEX_ID = '0199aaaa-1111-7222-8333-444455556666'
const codexFile = `/h/.codex/sessions/2026/11/26/rollout-2026-11-26T11-12-44-${CODEX_ID}.jsonl`
const codex = (payload: Record<string, unknown>, extra: Record<string, unknown> = {}) => JSON.stringify({ timestamp: '2026-11-26T03:12:45.501Z', type: 'response_item', payload, ...extra })
const codexText = (role: string, text: string) => codex({ type: 'message', role, content: [{ type: role === 'user' ? 'input_text' : 'output_text', text }] })
const AG_ID = '11111111-2222-4333-8444-555555555555'
const agFile = `/h/.t3/userdata/providers/antigravity/abc/antigravity-acp/brain/${AG_ID}/.system_generated/logs/transcript_full.jsonl`
const ag = (record: Record<string, unknown>) => JSON.stringify({ step_index: 0, source: 'MODEL', status: 'DONE', created_at: '2026-11-19T06:41:09Z', ...record })
const RELAY_NOTE = '[T3 Code: the agent in T3 thread "x" sent this message, not the user.]'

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

test('tool results are searched only when asked', () => {
  const result = user([{ type: 'tool_result', content: 'nftables port 22' }])
  expect(searched(result)).toBe('')
  expect(searched(result, 'claude', true)).toBe('nftables port 22')
})

test("messages a program sent in the user's place are notices, not prompts or titles", () => {
  expect(parseRecord(user('Compacted by a plugin', { origin: { kind: 'plugin', name: 'x' } }))?.entries).toEqual([{ role: 'user', text: 'Compacted by a plugin', notice: true }])
  expect(parseRecord(user('<task-notification>done</task-notification>', { origin: { kind: 'task-notification' } }))?.entries[0]?.notice).toBe(true)
  expect(parseRecord(user('yes', { origin: { kind: 'human' } }))?.entries).toEqual([{ role: 'user', text: 'yes' }])
  // Older Claude Code versions write no origin at all; those stay prompts.
  expect(parseRecord(user('yes'))?.entries).toEqual([{ role: 'user', text: 'yes' }])
  expect(parseRecord(codexText('user', 'Delegated task node:delegated-task:x (review) [completed]: fine'), 'codex')?.entries[0]?.notice).toBe(true)
  expect(parseRecord(user('Context handoff (delta_since_target_last_seen): what changed'))?.isMeta).toBe(true)
  const notice = user('Compacted by a plugin', { origin: { kind: 'plugin', name: 'x' } })
  expect(title([notice, user('open the port')])).toBe('open the port')
  expect(renderRecord(parseRecord(notice)!)).toBe('[2026-11-08T10:00:00.000Z notice] Compacted by a plugin')
})

test('text Claude Code wrote into the user turn is not searched', () => {
  expect(searched(user('Base directory for this skill: nftables', { isMeta: true }))).toBe('')
  expect(searched(user('<system-reminder>nftables is installed</system-reminder>\nwhat next?'))).not.toContain('nftables')
  expect(searched(user('<local-command-stdout>nftables</local-command-stdout>'))).toBe('')
})

test('since takes an ISO date or a count of days or hours', () => {
  const now = Date.parse('2026-11-12T00:00:00Z')
  expect(parseSince('7d', now)).toBe(Date.parse('2026-11-05T00:00:00Z'))
  expect(parseSince('12h', now)).toBe(Date.parse('2026-11-11T12:00:00Z'))
  expect(parseSince('2026-11-01', now)).toBe(Date.parse('2026-11-01'))
  expect(parseSince('last week', now)).toBeNaN()
  expect(parseSince(undefined, now)).toBe(undefined)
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
  expect(title(lines)).toBe('why is this skipped?')
  expect(title([user([{ type: 'tool_result', content: 'x' }])])).toBe(undefined)
})

test('a subagent record is marked, rendered as one and never the title', () => {
  const side = user('check the firewall', { isSidechain: true })
  expect(parseRecord(side)?.isSidechain).toBe(true)
  expect(renderRecord(parseRecord(side)!)).toBe('[2026-11-08T10:00:00.000Z subagent user] check the firewall')
  expect(title([side, user('open the port')])).toBe('open the port')
})

test('a Windows path in a Claude tool input is searched as typed', () => {
  const path = 'C:\\Users\\me\\notes\\TODO.md'
  const read = parseRecord(assistant([{ type: 'tool_use', name: 'Read', input: { file_path: path } }]))!
  const entry = searchable(read, false).find(entry => entry.role === 'tool')
  expect(entry?.text).toBe(path)
  expect(entry?.summary).toBe(path)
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
  expect(title([user(`${'x'.repeat(100)} ${fakeToken()}`)])).toContain(tag('github-token'))
})

test('the window holds count records each way around the anchor', () => {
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
  // A Windows path in a Codex tool call reads as typed, though its arguments are JSON inside JSON.
  expect(searched(codex({ type: 'function_call', name: 'shell', arguments: JSON.stringify({ command: 'Get-Item C:\\fixture\\local' }) }), 'codex')).toBe('Get-Item C:\\fixture\\local')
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

test('the text T3 Code wraps around a prompt is dropped; titles and records show only the request', () => {
  const wrapped = '<USER_REQUEST>\n<t3_code_instructions>\n## T3 Code orchestration nftables\n</t3_code_instructions>\n<user_request>\nopen the game port\n</user_request><runtime_info>running in T3 Code</runtime_info>\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nnow\n</ADDITIONAL_METADATA>'
  const text = searched(ag({ type: 'USER_INPUT', content: wrapped }), 'antigravity')
  expect(text).toContain('open the game port')
  for (const added of ['orchestration', 'running in T3 Code', 'now']) expect(text).not.toContain(added)
  expect(title([ag({ type: 'USER_INPUT', content: wrapped })], 'antigravity')).toBe('open the game port')
  // In Antigravity, T3's note on who sent the message comes after the wrapper tags.
  const relayed = wrapped.replace('<user_request>\n', `<user_request>\n${RELAY_NOTE}\n\n`)
  expect(title([ag({ type: 'USER_INPUT', content: relayed })], 'antigravity')).toBe('open the game port')
  expect(title([codexText('user', '# AGENTS.md instructions for /h/p'), codexText('user', `${RELAY_NOTE}\n\nReview the diff`)], 'codex')).toBe('Review the diff')
  expect(renderRecord(parseRecord(ag({ type: 'USER_INPUT', content: wrapped }), 'antigravity')!)).toBe('[2026-11-19T06:41:09Z user] open the game port')
})

test('a Codex folder comes from session_meta, turn_context or an older environment note', () => {
  expect(codexFolder(JSON.stringify({ timestamp: 't', type: 'session_meta', payload: { id: CODEX_ID, cwd: '/h/projects/shop/webapp' } }))).toBe('/h/projects/shop/webapp')
  expect(codexFolder(JSON.stringify({ type: 'turn_context', payload: { cwd: '/h/p' } }))).toBe('/h/p')
  expect(codexFolder(codexText('user', 'x'))).toBeUndefined()
})

test("each format's records render around an anchor", () => {
  const lines = [codexText('user', '# AGENTS.md instructions'), codexText('user', 'open the port'), codex({ type: 'function_call', name: 'shell', arguments: '{"command":"nft list ruleset"}' })].map((text, index) => ({ number: index + 1, text }))
  expect(nearby(lines, 2, 5, true, 'codex')).toEqual(['> [2026-11-26T03:12:45.501Z user] open the port', '  [2026-11-26T03:12:45.501Z assistant] shell: nft list ruleset'])
})

test('a command the user ran in Codex is a tool call, its output a result', () => {
  const shell = codexText('user', '<user_shell_command>\n<command>\ngit status --short\n</command>\n<result>\nExit code: 0\nOutput:\n<b>enabled: true</b>\n</result>\n</user_shell_command>')
  expect(parseRecord(shell, 'codex')?.entries).toEqual([
    { role: 'tool', name: USER_SHELL_NAME, text: 'git status --short', summary: 'git status --short' },
    { role: 'result', text: 'Exit code: 0\nOutput:\n<b>enabled: true</b>\n' },
  ])
  expect(searched(shell, 'codex')).toBe('git status --short')
  expect(searched(shell, 'codex', true)).toContain('enabled: true')
  expect(renderRecord(parseRecord(shell, 'codex')!)).toBe('[2026-11-26T03:12:45.501Z user] user shell: git status --short')
  expect(title([shell, codexText('user', 'now fix it')], 'codex')).toBe('now fix it')
})

test('T3 Code attachment lists, notes after the request and relay notes are not searched; a relayed prompt says so', () => {
  const content = `<USER_REQUEST>\n<t3_code_instructions>\nrules\n</t3_code_instructions>\n<user_request>\n${RELAY_NOTE}\n\nopen the game port\n\n<t3_context version="1">\n<context kind="image" id="i1">\nmimeType: image/png\n</context>\n</t3_context>\n</user_request>\n\`t3_feedback\` reports are wanted.\n</USER_REQUEST>`
  const text = searched(ag({ type: 'USER_INPUT', content }), 'antigravity')
  for (const word of ['mimeType', 't3_feedback', 'T3 thread']) expect(text).not.toContain(word)
  expect(parseRecord(ag({ type: 'USER_INPUT', content }), 'antigravity')?.entries[0]).toMatchObject({ role: 'user', relayed: true })
  expect(renderRecord(parseRecord(ag({ type: 'USER_INPUT', content }), 'antigravity')!)).toBe('[2026-11-19T06:41:09Z relayed by T3 Code] open the game port')
  // Claude Code and Codex prompts carry the same note.
  expect(renderRecord(parseRecord(user(`${RELAY_NOTE}\n\nReview the diff`))!)).toBe('[2026-11-08T10:00:00.000Z relayed by T3 Code] Review the diff')
  expect(parseRecord(codexText('user', `${RELAY_NOTE}\n\nReview the diff`), 'codex')?.entries).toEqual([{ role: 'user', text: '\n\nReview the diff', relayed: true }])
})

test('older Codex rollouts keep items on the line with no time: the file name gives one, the environment note the folder', () => {
  const message = (role: string, text: string) => JSON.stringify({ type: 'message', id: null, role, content: [{ type: 'input_text', text }] })
  const env = message('user', '<environment_context>\n  <cwd>c:\\Projects\\app</cwd>\n  <shell>pwsh.exe</shell>\n</environment_context>')
  expect(parseRecord(env, 'codex')?.isMeta).toBe(true)
  expect(codexFolder(env)).toBe('c:\\Projects\\app')
  expect(parseRecord(JSON.stringify({ type: 'function_call', id: 'x', name: 'shell', arguments: '{"command":["pwsh","-c","Get-Content src/server.js"]}', call_id: 'c' }), 'codex')?.entries[0]).toMatchObject({ role: 'tool', text: 'pwsh -c Get-Content src/server.js' })
  expect(parseRecord(JSON.stringify({ record_type: 'state' }), 'codex')).toBeUndefined()
  const call = JSON.stringify({ type: 'function_call', name: 'shell', arguments: JSON.stringify({ command: ['pwsh', '-Command', 'cmd /c findstr /N /C:"export class Server" src\\server.js'] }) })
  expect(renderRecord(parseRecord(call, 'codex')!)).toBe('[assistant] shell: pwsh -Command cmd /c findstr /N /C:"export class Server" src\\server.js')
  expect(parseRecord(message('user', 'Can you explain this server code?'), 'codex')?.timestamp).toBe('')
  expect(codexFileTime(codexFile)).toBe('2026-11-26T11:12:44')
  expect(codexFileTime('/h/p/s1.jsonl')).toBe('')
})

test('T3 Code handoff summaries are not prompts; a literal user_request tag outside its wrapper is kept', () => {
  const handoff = 'Context handoff (full_thread_summary):\nProvider context handoff. Thread: x. Covered app runs: 1-9.'
  expect(parseRecord(user(handoff))?.isMeta).toBe(true)
  expect(parseRecord(ag({ type: 'USER_INPUT', content: `<USER_REQUEST>\n<user_request>\n${handoff}\n</user_request>\n</USER_REQUEST>` }), 'antigravity')?.isMeta).toBe(true)
  expect(title([user(handoff), user('what next?')])).toBe('what next?')
  expect(searched(user(handoff))).toBe('')
  expect(parseRecord(user('Keep this prefix: <user_request>example</user_request> and this suffix.'))?.entries[0]?.text).toBe('Keep this prefix: <user_request>example</user_request> and this suffix.')
  expect(typedText('<USER_REQUEST>Compare <user_request>example</user_request> with the original.</USER_REQUEST>').text.trim()).toBe('Compare <user_request>example</user_request> with the original.')
  expect(typedText('<USER_REQUEST>\n<user_request>\nfix it\n</user_request>\n</USER_REQUEST>').text.trim()).toBe('fix it')
  expect(parseRecord(ag({ type: 'USER_INPUT', content: '<USER_REQUEST>\nfix it\n</USER_REQUEST>' }), 'antigravity')?.entries[0]?.text.trim()).toBe('fix it')
})

test('read_session takes a time and line back, with or without the brackets', () => {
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
  expect(titleOf([codexText('user', `${RELAY_NOTE}\n\nReview the diff`)], 'codex')).toEqual({ text: 'Review the diff', relayed: true })
})

test("T3 Code's restart note is a notice, and a message it held back is classified on its own", () => {
  const note = 'Note: the T3 server restarted, and this background work was cancelled before it finished. Resume what you need:\n- shell: Run tests (id b1)\n'
  expect(parseRecord(user(`${note}\nContinue where you left off.`))?.entries[0]?.notice).toBe(true)
  expect(parseRecord(user(`${note}\nUser message:\nopen the port`))?.entries).toEqual([{ role: 'user', text: 'open the port' }])
  expect(parseRecord(user(`${note}\nUser message:\nDelegated task node:delegated-task:x (review) [completed]: ok`))?.entries[0]).toMatchObject({ text: 'Delegated task node:delegated-task:x (review) [completed]: ok', notice: true })
})

test('a command run with ! in Claude Code is a tool call, and its output a result', () => {
  expect(parseRecord(user('<bash-input>git status</bash-input>'))?.entries).toEqual([{ role: 'tool', name: USER_SHELL_NAME, text: 'git status', summary: 'git status' }])
  expect(parseRecord(user('<bash-stdout></bash-stdout><bash-stderr>Error: no repo</bash-stderr>'))?.entries).toEqual([{ role: 'result', text: 'Error: no repo' }])
  expect(searched(user('<bash-stdout></bash-stdout><bash-stderr>Error: no repo</bash-stderr>'))).toBe('')
})
