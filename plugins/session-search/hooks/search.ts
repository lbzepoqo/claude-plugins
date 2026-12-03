// The parts of session-search that need no engine: the query, the transcript records, snippets, grouping and the text
// the model reads. register.ts streams the lines in through ripgrep or grep.
import { scrub } from './redact'

export type Query = {
  /** The query as shown back to the model. */
  label: string
  /** Lowercased terms; every one must occur somewhere in a session. Empty for a regex. */
  terms: string[]
  regex?: RegExp
  /** What the line prefilter looks for in the raw JSON line: any of `patterns`, literal when `fixed`. */
  prefilter: { fixed: boolean; patterns: string[] }
}

/** The term as it is spelled inside a JSON string, so the prefilter finds `"quoted"` or `C:\path` in the raw line. */
export const jsonEscape = (text: string) => JSON.stringify(text).slice(1, -1)

/**
 * Each spelling of the text in a raw line: inside a JSON string, and inside a JSON string that is itself in a JSON
 * string, as Codex keeps a tool call's arguments (`C:\path` is `C:\\\\path` there).
 */
export const rawSpellings = (text: string): string[] => [...new Set([jsonEscape(text), jsonEscape(jsonEscape(text))])]

/**
 * A phrase as it is in a Codex command kept as a list of words (`["bash","-lc","ls -la"]`), which is shown joined with
 * spaces. A phrase that spans list items holds at least one pair of neighbouring words with the list's `","` (or
 * `", "`, as some rollouts write it) between them, so two spellings per pair find every such line for the full check
 * on the parsed text; one within a single item is found by its plain spelling. Only in the arguments' JSON inside a
 * JSON string, the one place such lists are.
 */
export const argvSpellings = (phrase: string): string[] => {
  const words = phrase.split(' ')
  const spellings: string[] = []
  for (let index = 0; index + 1 < words.length; index++) {
    for (const boundary of ['","', '", "']) spellings.push(jsonEscape(`${jsonEscape(words[index]!)}${boundary}${jsonEscape(words[index + 1]!)}`))
  }
  return spellings
}

/** Terms (a "quoted phrase" is one term), or `/regex/`. Returns an error text when the query is unusable. */
export const parseQuery = (raw: unknown): Query | string => {
  const text = typeof raw === 'string' ? raw.trim() : ''
  if (!text) return 'query is empty'
  // `/x/` is a regex only without another unescaped slash inside: `/etc/nginx/` is a path, searched as a word.
  const slashed = /^\/((?:[^/\\]|\\.)+)\/$/s.exec(text)
  if (slashed?.[1]) {
    try {
      return { label: text, terms: [], regex: new RegExp(slashed[1], 'i'), prefilter: { fixed: false, patterns: [slashed[1]] } }
    } catch (error) {
      return `not a valid regex: ${error instanceof Error ? error.message : String(error)}`
    }
  }
  const terms = [...new Set([...text.matchAll(/"([^"]+)"|(\S+)/g)].map(match => (match[1] ?? match[2] ?? '').toLowerCase()).filter(Boolean))]
  if (!terms.length) return 'query is empty'
  return { label: text, terms, prefilter: { fixed: true, patterns: [...new Set(terms.flatMap(term => [...rawSpellings(term), ...argvSpellings(term)]))] } }
}

export type Entry = {
  /** `user` and `assistant` text, a `tool` call's input, a tool `result`. */
  role: 'user' | 'assistant' | 'tool' | 'result'
  /** The tool's name, for `tool`. */
  name?: string
  text: string
  /** For `tool`: the command, path or pattern read_session shows. */
  summary?: string
  /** For `user`: T3 Code relayed it from another agent or a scheduled task; the user did not type it. */
  relayed?: boolean
  /**
   * For `user`: a program sent it in the user's place and it is no prompt: a plugin's or a background task's message
   * (Claude Code records their `origin`), or T3 Code's report that a delegated task finished.
   */
  notice?: boolean
}

export type TranscriptRecord = {
  sessionId: string
  timestamp: string
  cwd: string
  /** A subagent's record, from `<session>/subagents/*.jsonl`. */
  isSidechain: boolean
  /** A record Claude Code wrote itself into the user's turn (skill text, image notes, compaction summaries). */
  isMeta: boolean
  entries: Entry[]
}

type Block = { type?: unknown; text?: unknown; name?: unknown; input?: unknown; content?: unknown }

const resultText = (content: unknown): string => {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map(block => (typeof (block as Block)?.text === 'string' ? (block as Block).text : '')).filter(Boolean).join('\n')
}

const stringsIn = (value: unknown, found: string[] = []): string[] => {
  if (typeof value === 'string') found.push(value)
  else if (Array.isArray(value)) for (const item of value) stringsIn(item, found)
  else if (value && typeof value === 'object') for (const item of Object.values(value)) stringsIn(item, found)
  return found
}

/** The command a tool input runs: Claude's `command`, Codex's `cmd` or `command` list, Antigravity's `CommandLine`. */
const commandOf = (input: unknown): string | undefined => {
  if (!input || typeof input !== 'object') return undefined
  const fields = input as Record<string, unknown>
  for (const key of ['command', 'cmd', 'CommandLine']) {
    const value = fields[key]
    if (typeof value === 'string') return value
    if (Array.isArray(value) && value.length && value.every(part => typeof part === 'string')) return value.join(' ')
  }
  return undefined
}

/**
 * The searchable text of a tool input: the command when there is one, else its string values as written. Not its JSON:
 * there a Windows path has doubled backslashes, which a query term does not.
 */
export const toolInputText = (input: unknown): string => commandOf(input) ?? stringsIn(input).join(' · ')

/** A tool input for display: the command, path or pattern it names, else its searchable text. */
export const toolSummary = (input: unknown): string => {
  const command = commandOf(input)
  if (command !== undefined) return command
  if (input && typeof input === 'object') {
    const fields = input as Record<string, unknown>
    for (const key of ['file_path', 'path', 'Path', 'pattern', 'query', 'url', 'description', 'prompt']) if (typeof fields[key] === 'string') return fields[key] as string
  }
  return toolInputText(input)
}

/** Which agent wrote a transcript, told by its path: Codex names its files `rollout-…`, Antigravity keeps `brain/<id>/.system_generated/logs/transcript_full.jsonl`. */
export type Format = 'claude' | 'codex' | 'antigravity'

export const formatOf = (file: string): Format => {
  if (/[\\/]\.system_generated[\\/]logs[\\/][^\\/]+\.jsonl$/.test(file)) return 'antigravity'
  if (/(^|[\\/])rollout-[^\\/]*\.jsonl$/.test(file)) return 'codex'
  return 'claude'
}

export const FORMAT_NAMES: Record<Format, string> = { claude: 'Claude Code', codex: 'Codex', antigravity: 'Antigravity' }

/** The key a format's records keep their time under. */
export const timeKey = (format: Format) => (format === 'antigravity' ? 'created_at' : 'timestamp')

const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

/**
 * Text a harness adds inside a user's turn: Claude Code's reminders and local command output, and the instructions,
 * runtime note, attachment list and metadata T3 Code and Antigravity wrap around a prompt. Tags may carry attributes.
 */
const ADDED_TAGS = 'system-reminder|local-command-stdout|local-command-caveat|t3_code_instructions|runtime_info|t3_context|ADDITIONAL_METADATA|USER_SETTINGS_CHANGE'
const ADDED_TEXT = new RegExp(`<(${ADDED_TAGS})(?:\\s[^>]*)?>[\\s\\S]*?</\\1>`, 'g')
/** A slash command's own message and arguments, which a title leaves out too. */
const COMMAND_TEXT = /<(command-message|command-args)>[\s\S]*?<\/\1>/g
/** T3 Code's `<user_request>` inside Antigravity's envelope: first in it, or right after T3 Code's instructions. */
const T3_WRAPPER = /^\s*<USER_REQUEST>\s*(?:<t3_code_instructions>[\s\S]*?<\/t3_code_instructions>\s*)?<user_request>([\s\S]*)<\/user_request>/
/** T3 Code's note on who sent a relayed message, which opens the prompt once the wrapping above is gone. */
const T3_NOTE = /^\s*\[T3 Code: [^\]\n]*\]/

/**
 * What a user's turn says once harness text is gone, and whether T3 Code relayed it. Antigravity wraps a prompt in
 * `<USER_REQUEST>`; when T3 Code wraps it again in `<user_request>` inside, only that inside counts: T3 Code's notes
 * follow it untagged. The tags are dropped only there, so a prompt that quotes them keeps them.
 */
export const typedText = (raw: string): { text: string; relayed: boolean } => {
  const isEnvelope = /^\s*<USER_REQUEST>/.test(raw)
  const wrapped = isEnvelope ? T3_WRAPPER.exec(raw)?.[1] : undefined
  const inner = wrapped ?? (isEnvelope ? raw.replace(/<\/?USER_REQUEST>/g, ' ') : raw)
  const text = inner.includes('<') ? inner.replace(ADDED_TEXT, ' ') : inner
  const note = T3_NOTE.exec(text)
  return note ? { text: text.slice(note[0].length), relayed: true } : { text, relayed: false }
}

/** T3 Code's report, sent as a user message, that a task it delegated has finished. */
const DELEGATED_REPORT = /^\s*Delegated task node:delegated-task:/

/** T3 Code's note, after it restarted, listing background work it cancelled; a message it held back follows `User message:`. */
const T3_RESTART = /^\s*Note: the T3 server restarted, [^\n]*\n(?:[ \t]*- [^\n]*(?:\n|$))*/
const HELD_MESSAGE = /^\s*User message:\n/

const userEntry = (raw: string, isNotice = false): Entry => {
  let { text, relayed } = typedText(raw)
  let notice = isNotice
  const restart = T3_RESTART.exec(text)
  if (restart) {
    // The note is T3 Code's; the message after it is classified as if it came alone, and without one the turn is a notice.
    const rest = text.slice(restart[0].length)
    const held = HELD_MESSAGE.exec(rest)
    if (held) ({ text, relayed } = typedText(rest.slice(held[0].length)))
    else notice = true
  }
  notice ||= DELEGATED_REPORT.test(text)
  return { role: 'user', text, ...(relayed ? { relayed } : {}), ...(notice ? { notice } : {}) }
}

/** Codex user messages it writes itself: AGENTS.md, the environment and plugin notes. */
const CODEX_ADDED = /^\s*(?:# AGENTS\.md instructions|<environment_context>|<recommended_plugins>|<user_instructions>)/
/** A command the user ran with `!` in Codex, recorded as a user message with its output; the output can hold any tag. */
const USER_SHELL = /^\s*<user_shell_command>\s*<command>\s*([\s\S]*?)\s*<\/command>(?:\s*<result>\s*([\s\S]*)<\/result>)?/
/** The tool name a command the user ran shows under. */
export const USER_SHELL_NAME = 'user shell'
/**
 * A command the user ran with `!` in Claude Code, recorded as a user turn, or its output, recorded as the next one: the
 * command shows as a tool call and the output as its result, like Codex's above.
 */
const claudeShell = (text: string): Entry[] | undefined => {
  const trimmed = text.trim()
  const input = /^<bash-input>([\s\S]*)<\/bash-input>$/.exec(trimmed)
  if (input) {
    const command = input[1]!.trim()
    return [{ role: 'tool', name: USER_SHELL_NAME, text: command, summary: command }]
  }
  if (!/^<bash-(?:stdout|stderr)>/.test(trimmed) || !/<\/bash-(?:stdout|stderr)>$/.test(trimmed)) return undefined
  const output = trimmed.replace(/<\/?bash-(?:stdout|stderr)>/g, '\n').trim()
  return output ? [{ role: 'result', text: output }] : []
}
/** Items older rollouts keep on the line itself, with no time, instead of in a `response_item` record. */
const CODEX_ITEMS = new Set(['message', 'function_call', 'function_call_output', 'custom_tool_call', 'custom_tool_call_output'])

/** A Codex rollout line: messages, tool calls and their output from `response_item` records; the rest repeats them or is state. */
const parseCodex = (parsed: Record<string, unknown>): TranscriptRecord | undefined => {
  const isOld = typeof parsed.type === 'string' && CODEX_ITEMS.has(parsed.type) && !('payload' in parsed)
  const payload = (isOld ? parsed : parsed.type === 'response_item' ? parsed.payload : undefined) as Record<string, unknown> | undefined
  if (!payload) return undefined
  const entries: Entry[] = []
  let isMeta = false
  if (payload.type === 'message' && (payload.role === 'user' || payload.role === 'assistant')) {
    const role = payload.role
    const texts = Array.isArray(payload.content) ? payload.content.map(block => (block as Block)?.text).filter((text): text is string => typeof text === 'string') : []
    if (role === 'user' && texts.some(text => CODEX_ADDED.test(text))) isMeta = true
    for (const text of texts) {
      const shell = role === 'user' ? USER_SHELL.exec(text) : null
      if (shell) {
        const command = shell[1] ?? ''
        entries.push({ role: 'tool', name: USER_SHELL_NAME, text: command, summary: command })
        if (shell[2]?.trim()) entries.push({ role: 'result', text: shell[2] })
      } else entries.push(role === 'user' ? userEntry(text) : { role, text })
    }
  } else if (payload.type === 'function_call' || payload.type === 'custom_tool_call') {
    const raw = payload.type === 'function_call' ? payload.arguments : payload.input
    const input = typeof raw === 'string' && payload.type === 'function_call' ? (parseJson(raw) ?? raw) : raw
    const name = typeof payload.name === 'string' ? payload.name : 'tool'
    entries.push({ role: 'tool', name, text: typeof input === 'string' ? input : toolInputText(input), summary: typeof input === 'string' ? input : toolSummary(input) })
  } else if (payload.type === 'function_call_output' || payload.type === 'custom_tool_call_output') {
    entries.push({ role: 'result', text: resultText(payload.output) })
  } else return undefined
  return { sessionId: '', timestamp: typeof parsed.timestamp === 'string' ? parsed.timestamp : '', cwd: '', isSidechain: false, isMeta, entries }
}

/** An Antigravity step: the user's input, the model's reply and tool calls, and tool output (`GENERIC`). System notes are skipped. */
const parseAntigravity = (parsed: Record<string, unknown>): TranscriptRecord | undefined => {
  const entries: Entry[] = []
  const content = typeof parsed.content === 'string' ? parsed.content : ''
  if (parsed.type === 'USER_INPUT') entries.push(userEntry(content))
  else if (parsed.type === 'PLANNER_RESPONSE') {
    if (content) entries.push({ role: 'assistant', text: content })
    for (const call of Array.isArray(parsed.tool_calls) ? parsed.tool_calls : []) {
      const { name, args } = (call ?? {}) as { name?: unknown; args?: unknown }
      entries.push({ role: 'tool', name: typeof name === 'string' ? name : 'tool', text: toolInputText(args), summary: toolSummary(args) })
    }
  } else if (parsed.type === 'GENERIC') entries.push({ role: 'result', text: content })
  else return undefined
  return { sessionId: '', timestamp: typeof parsed.created_at === 'string' ? parsed.created_at : '', cwd: '', isSidechain: false, isMeta: false, entries }
}

/**
 * The summary of an earlier thread, or of what changed since, that T3 Code hands a provider as a prompt: harness text,
 * like a compaction summary.
 */
const HANDOFF = /^\s*Context handoff \([\w-]+\):/

/** One line of a transcript, or undefined when it is not a user or assistant message (titles, API logs, attachments). */
export const parseRecord = (line: string, format: Format = 'claude'): TranscriptRecord | undefined => {
  const record = parseLine(line, format)
  if (record && !record.isMeta && record.entries.some(entry => entry.role === 'user' && HANDOFF.test(entry.text))) record.isMeta = true
  return record
}

const parseLine = (line: string, format: Format): TranscriptRecord | undefined => {
  if (format !== 'claude') {
    const parsed = parseJson(line)
    if (!parsed || typeof parsed !== 'object') return undefined
    return format === 'codex' ? parseCodex(parsed as Record<string, unknown>) : parseAntigravity(parsed as Record<string, unknown>)
  }
  // Most lines are other record types, and API logs repeat whole requests: skip those before parsing.
  if (line.startsWith('{"type":"') && !/^\{"type":"(?:user|assistant)"/.test(line)) return undefined
  let parsed: Record<string, unknown>
  try {
    parsed = JSON.parse(line)
  } catch {
    return undefined
  }
  const type = parsed.type
  if (type !== 'user' && type !== 'assistant') return undefined
  const message = parsed.message as { content?: unknown } | undefined
  const content = message?.content
  const isMeta = parsed.isMeta === true || parsed.isCompactSummary === true
  // Claude Code records who sent a user message; anyone but the user (a plugin, a background task) sent a notice.
  const origin = parsed.origin as { kind?: unknown } | undefined
  const isNotice = typeof origin?.kind === 'string' && origin.kind !== 'human'
  const entries: Entry[] = []
  const blocks: Block[] = typeof content === 'string' ? [{ type: 'text', text: content }] : Array.isArray(content) ? content : []
  for (const block of blocks) {
    if (block?.type === 'text' && typeof block.text === 'string') {
      const shell = type === 'user' ? claudeShell(block.text) : undefined
      if (shell) entries.push(...shell)
      else entries.push(type === 'user' ? userEntry(block.text, isNotice) : { role: type, text: block.text })
    }
    else if (block?.type === 'tool_use') entries.push({ role: 'tool', name: typeof block.name === 'string' ? block.name : 'tool', text: toolInputText(block.input), summary: toolSummary(block.input) })
    else if (block?.type === 'tool_result') entries.push({ role: 'result', text: resultText(block.content) })
  }
  return {
    sessionId: typeof parsed.sessionId === 'string' ? parsed.sessionId : '',
    timestamp: typeof parsed.timestamp === 'string' ? parsed.timestamp : '',
    cwd: typeof parsed.cwd === 'string' ? parsed.cwd : '',
    isSidechain: parsed.isSidechain === true,
    isMeta,
    entries,
  }
}

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i

/**
 * The session id a transcript's path holds: `<dir>/<id>.jsonl` → `<id>`; for Codex the id that ends `rollout-<time>-<id>.jsonl`,
 * for Antigravity the `brain/<id>` folder.
 */
export const sessionIdFromPath = (file: string) => {
  const format = formatOf(file)
  if (format === 'antigravity') return /([^\\/]+)[\\/]\.system_generated[\\/]logs[\\/][^\\/]+$/.exec(file)?.[1] ?? file
  const name = file.replace(/^.*[\\/]/, '').replace(/\.jsonl$/, '')
  if (format === 'codex') return new RegExp(`(${UUID.source})$`, 'i').exec(name)?.[1] ?? name
  return name
}

/**
 * When a Codex session started, from its file name, for the session dates of older rollouts whose records carry no
 * time. The name holds the writer's local time, without a zone.
 */
export const codexFileTime = (file: string): string => {
  const match = /rollout-(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})/.exec(file.replace(/^.*[\\/]/, ''))
  return match ? `${match[1]}T${match[2]}:${match[3]}:${match[4]}` : ''
}

/**
 * The entries a search looks at: no text a harness wrote into the user's turn (meta records; parsing already took the
 * wrapping out of a typed one), tool results only when asked.
 */
export const searchable = (record: TranscriptRecord, includeResults: boolean): Entry[] =>
  record.entries.filter(entry => (entry.role === 'result' ? includeResults : !(record.isMeta && entry.role === 'user')) && entry.text.trim())

/** Where the query occurs in the text: the position and length of each term found, or of the first regex match. */
export const findIn = (text: string, query: Query): { index: number; length: number; terms: number } | undefined => {
  if (query.regex) {
    const match = query.regex.exec(text)
    return match ? { index: match.index, length: match[0].length, terms: 1 } : undefined
  }
  const lower = text.toLowerCase()
  let first: { index: number; length: number } | undefined
  let count = 0
  for (const term of query.terms) {
    const index = lower.indexOf(term)
    if (index < 0) continue
    count++
    if (!first) first = { index, length: term.length }
  }
  return first ? { ...first, terms: count } : undefined
}

/** The terms of the query the text contains, for the every-term-in-the-session rule. */
export const termsIn = (text: string, query: Query): string[] => {
  if (query.regex) return query.regex.test(text) ? [query.label] : []
  const lower = text.toLowerCase()
  return query.terms.filter(term => lower.includes(term))
}

const flatten = (text: string) => text.replace(/\s+/g, ' ').trim()

/** How far past the snippet's edges the text is scrubbed: longer than any secret the rules know. */
const SCRUB_MARGIN = 2000

/**
 * About `width` characters around the first match, secrets hidden. The text is scrubbed before it is cut, so a key cut
 * in half at the edge cannot slip past the rules; only a window of SCRUB_MARGIN around the match, since a tool result
 * can be megabytes. Undefined when the match was itself a secret.
 */
export const snippet = (text: string, query: Query, width = 200): string | undefined => {
  const raw = findIn(text, query)
  if (!raw) return undefined
  const from = Math.max(0, raw.index - SCRUB_MARGIN)
  const to = Math.min(text.length, raw.index + raw.length + SCRUB_MARGIN)
  // A window that starts mid-line would hide a .env line's start from its rule; widen it to whole lines.
  const lineStart = from > 0 ? text.lastIndexOf('\n', from) + 1 : 0
  const lineEnd = to < text.length ? (text.indexOf('\n', to) + 1 || text.length) : text.length
  const clean = scrub(text.slice(lineStart, lineEnd))
  const found = findIn(clean, query)
  if (!found) return undefined
  // A regex such as /a.*b/ can match thousands of characters: show the match's two ends, not all of it.
  if (found.length > width) {
    const half = Math.floor(width / 2)
    const head = clean.slice(found.index, found.index + half)
    const tail = clean.slice(found.index + found.length - half, found.index + found.length)
    const isCutBefore = found.index > 0 || lineStart > 0
    const isCutAfter = found.index + found.length < clean.length || lineEnd < text.length
    return `${isCutBefore ? '…' : ''}${flatten(head)}…${flatten(tail)}${isCutAfter ? '…' : ''}`
  }
  const room = Math.max(0, width - found.length)
  let start = Math.max(0, found.index - Math.floor(room / 2))
  const end = Math.min(clean.length, start + Math.max(width, found.length))
  start = Math.max(0, Math.min(start, end - width))
  const isCutBefore = start > 0 || lineStart > 0
  const isCutAfter = end < clean.length || lineEnd < text.length
  return `${isCutBefore ? '…' : ''}${flatten(clean.slice(start, end))}${isCutAfter ? '…' : ''}`
}

/** Normalized for comparing paths from either OS: forward slashes, no trailing slash, lowercase. */
const normalPath = (path: string) => path.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()

/** A path with a separator matches a cwd it is a prefix of; a bare name matches any cwd containing it. */
export const matchesProject = (cwd: string, project: string | undefined): boolean => {
  if (!project?.trim()) return true
  // An unknown folder is in no project, not even `/`.
  if (!cwd.trim()) return false
  const wanted = normalPath(project.trim())
  const actual = normalPath(cwd)
  if (!/[\\/]/.test(project)) return actual.includes(wanted)
  return actual === wanted || actual.startsWith(`${wanted}/`)
}

/** `since` as epoch milliseconds: an ISO date or time, or `<n>d` / `<n>h` before now. Undefined when absent; NaN when unreadable. */
export const parseSince = (since: unknown, now: number): number | undefined => {
  if (typeof since !== 'string' || !since.trim()) return undefined
  const relative = /^(\d+)\s*([dh])$/i.exec(since.trim())
  if (relative) return now - Number(relative[1]) * (relative[2]?.toLowerCase() === 'd' ? 86_400_000 : 3_600_000)
  return Date.parse(since.trim())
}

export type Snip = {
  timestamp: string
  /** The line in the session's own transcript; absent for a subagent's, which read_session finds by time. */
  line?: number
  role: Entry['role']
  name?: string
  relayed?: boolean
  notice?: boolean
  isSidechain: boolean
  text: string
  score: number
}

export type SessionHit = {
  id: string
  format: Format
  /** The transcript the first hit came from; a subagent's leads to its session's own file. */
  file: string
  cwd: string
  first: string
  last: string
  hits: number
  terms: Set<string>
  /** The terms found in the session's own prompts: a user turn, typed or relayed, not a notice or a subagent's. */
  promptTerms: Set<string>
  /** A Codex rollout of a subagent another agent spawned: its user turns are that agent's, so none counts as a prompt. */
  isSubagent?: boolean
  snippets: Snip[]
}

export type SearchOptions = { query: Query; project?: string; since?: number; includeResults: boolean; exclude: string }

/** The session's own transcript for a subagent's file: `<dir>/<session>/subagents/agent-x.jsonl` → `<dir>/<session>.jsonl`. */
export const mainTranscript = (file: string): string => {
  const match = /^(.*)[\\/]([^\\/]+)[\\/]subagents[\\/][^\\/]+$/.exec(file)
  return match ? `${match[1]}${file.includes('\\') && !file.includes('/') ? '\\' : '/'}${match[2]}.jsonl` : file
}

const MAX_SNIPPETS = 3

/**
 * Text only the `session_meta` line of a Codex subagent's rollout holds, whether another agent spawned it (`thread_spawn`)
 * or Codex runs it itself (`other`, such as its approval `guardian`); the prefilter looks for it as well as the query.
 */
export const CODEX_SUBAGENT_NEEDLE = '"source":{"subagent"'

/** Whether a Codex line is the `session_meta` of a subagent's rollout. */
export const isCodexSubagentMeta = (line: string): boolean => {
  if (!line.includes(CODEX_SUBAGENT_NEEDLE)) return false
  const parsed = parseJson(line) as { type?: unknown; payload?: { source?: unknown } } | undefined
  const source = parsed?.type === 'session_meta' ? parsed.payload?.source : undefined
  return typeof source === 'object' && source !== null && 'subagent' in source
}

/** Per search, the Codex rollouts whose `session_meta` says another agent spawned them: by file, since a copy may differ. */
const subagentFiles = new WeakMap<Map<string, SessionHit>, Set<string>>()

const newHit = (id: string, format: Format, file: string, cwd: string, when: string): SessionHit => ({
  id,
  format,
  file: mainTranscript(file),
  cwd,
  first: when,
  last: when,
  hits: 0,
  terms: new Set(),
  promptTerms: new Set(),
  snippets: [],
})

/** Adds one prefiltered line, the `number`th of its file, to the sessions found so far. */
export const collect = (sessions: Map<string, SessionHit>, file: string, line: string, options: SearchOptions, number?: number): void => {
  const format = formatOf(file)
  if (format === 'codex' && isCodexSubagentMeta(line)) {
    // The first line of the rollout, so it comes before the lines of that file that match.
    let files = subagentFiles.get(sessions)
    if (!files) subagentFiles.set(sessions, (files = new Set()))
    files.add(file)
    return
  }
  const isSubagentFile = format === 'codex' && subagentFiles.get(sessions)?.has(file) === true
  const record = parseRecord(line, format)
  if (!record) return
  const id = record.sessionId || sessionIdFromPath(file)
  if (id === options.exclude) return
  // Codex and Antigravity lines carry no folder; byFolder filters those sessions once their folder is known.
  if (format === 'claude' && !matchesProject(record.cwd, options.project)) return
  // Older Codex records carry no time: the session's dates come from its file name, and its snippets show no time.
  const isUntimed = !record.timestamp && format === 'codex'
  const when = isUntimed ? codexFileTime(file) : record.timestamp
  if (options.since !== undefined) {
    // A local time is at most 12 hours behind UTC: keep every session that may have run after `since`.
    const instant = isUntimed ? Date.parse(`${when}Z`) + 12 * 3_600_000 : Date.parse(when)
    if (!(instant >= options.since)) return
  }
  for (const entry of searchable(record, options.includeResults)) {
    const found = termsIn(entry.text, options.query)
    if (!found.length) continue
    let session = sessions.get(id)
    if (!session) sessions.set(id, (session = newHit(id, format, file, record.cwd, when)))
    session.hits++
    if (isSubagentFile) session.isSubagent = true
    const isSidechain = record.isSidechain || isSubagentFile
    const isPrompt = entry.role === 'user' && !entry.notice && !isSidechain
    for (const term of found) {
      session.terms.add(term)
      if (isPrompt) session.promptTerms.add(term)
    }
    if (when && (!session.first || when < session.first)) session.first = when
    if (when > session.last) session.last = when
    if (!record.isSidechain && session.cwd !== record.cwd && record.cwd) session.cwd = record.cwd
    // Keep the snippets that show the most terms, a prompt's before others with as many (it is why the session ranks
    // where it does), the earliest first among equals: a stronger one drops the latest of the weakest. The list stays in
    // the order the hits came, so the last of the equally weak is the latest.
    const score = found.length + (isPrompt ? 0.5 : 0)
    const weakest = session.snippets.reduce<number>((low, snip, index) => (low < 0 || snip.score <= session.snippets[low]!.score ? index : low), -1)
    if (session.snippets.length < MAX_SNIPPETS || (weakest >= 0 && score > session.snippets[weakest]!.score)) {
      const text = snippet(entry.text, options.query)
      if (text === undefined) continue
      const isOwn = mainTranscript(file) === file
      const snip: Snip = { timestamp: record.timestamp, line: isOwn ? number : undefined, role: entry.role, name: entry.name, relayed: entry.relayed, notice: entry.notice, isSidechain, text, score }
      if (session.snippets.length >= MAX_SNIPPETS) session.snippets.splice(weakest, 1)
      session.snippets.push(snip)
    }
  }
}

/**
 * The sessions that hold every term: first those whose own prompts hold the most terms, then the newest activity. A word
 * that hooks or habits put into many answers (a quota note, say) would otherwise bury the one session that asked about it.
 */
export const ranked = (sessions: Map<string, SessionHit>, query: Query): SessionHit[] => {
  const needed = query.regex ? 1 : query.terms.length
  return [...sessions.values()]
    .filter(session => session.terms.size >= needed)
    .sort((a, b) => promptCount(b) - promptCount(a) || (a.last < b.last ? 1 : a.last > b.last ? -1 : b.hits - a.hits))
}

const promptCount = (session: SessionHit) => (session.isSubagent ? 0 : session.promptTerms.size)

/** The sessions whose folder is within `project`; one whose folder is unknown (Antigravity records none) is left out. */
export const byFolder = (sessions: SessionHit[], project: string | undefined): SessionHit[] =>
  project?.trim() ? sessions.filter(session => matchesProject(session.cwd, project)) : sessions

/** A session's first typed prompt, whether T3 Code relayed it, and for Codex its folder: what the head of its transcript says. */
export type Head = { title?: string; relayed?: boolean; cwd?: string }

/** `each` over the sessions, 8 at a time: up to 50 children at once over a network share would crowd it. */
const inBatches = async <T>(sessions: SessionHit[], each: (session: SessionHit) => Promise<T>): Promise<T[]> => {
  const done: T[] = []
  for (let start = 0; start < sessions.length; start += 8) done.push(...(await Promise.all(sessions.slice(start, start + 8).map(each))))
  return done
}

/**
 * The sessions to show, with titles, and how many match. Codex keeps a session's folder only in its first lines: with a
 * project filter, every Codex session found is placed first; without one, only the shown sessions' heads are read.
 */
export const pickShown = async (found: SessionHit[], project: string | undefined, limit: number, headOf: (session: SessionHit) => Promise<Head>) => {
  if (project?.trim()) await inBatches(found.filter(session => session.format === 'codex' && !session.cwd), async session => void (session.cwd = (await headOf(session)).cwd ?? ''))
  const all = byFolder(found, project)
  const shown = await inBatches(all.slice(0, limit), async (session): Promise<Rendered> => {
    const head = await headOf(session)
    if (!session.cwd && head.cwd) session.cwd = head.cwd
    return { session, title: head.title, relayed: head.relayed }
  })
  return { shown, total: all.length }
}

/**
 * The folder a Codex session ran in, from its `session_meta` or `turn_context` line, or in older rollouts from the
 * `<cwd>` of the environment note in its first user message.
 */
export const codexFolder = (line: string): string | undefined => {
  const parsed = parseJson(line) as { type?: unknown; payload?: { cwd?: unknown } } | undefined
  if ((parsed?.type === 'session_meta' || parsed?.type === 'turn_context') && typeof parsed.payload?.cwd === 'string') return parsed.payload.cwd
  if (!line.includes('environment_context')) return undefined
  const texts = parseRecord(line, 'codex')?.entries.map(entry => entry.text) ?? []
  for (const text of texts) {
    const cwd = /<environment_context>[\s\S]*?<cwd>\s*([^<]*?)\s*<\/cwd>/.exec(text)?.[1]
    if (cwd) return cwd
  }
  return undefined
}

/** The first prompt of a transcript's head, and whether T3 Code relayed it: no command output, no text a harness wrote. */
export const titleOf = (lines: Iterable<string>, format: Format = 'claude'): { text: string; relayed: boolean } | undefined => {
  for (const line of lines) {
    const record = parseRecord(line, format)
    if (!record || record.isMeta || record.isSidechain) continue
    const entry = record.entries.find(entry => entry.role === 'user' && !entry.notice)
    if (!entry?.text) continue
    // Scrubbed before it is flattened and cut: the .env rule needs its line starts, and a cut key is too short to match.
    const flat = flatten(scrub(entry.text.replace(COMMAND_TEXT, ' ')))
    if (!flat || /^<command-name>/.test(flat)) continue
    return { text: flat, relayed: entry.relayed === true }
  }
  return undefined
}

/** The first prompt the user typed, from the head of a transcript. */
export const titleFrom = (lines: Iterable<string>, format: Format = 'claude'): string | undefined => titleOf(lines, format)?.text

const cut = (text: string, length: number) => (text.length > length ? `${text.slice(0, length - 1)}…` : text)

/** How read_session and the snippets name a prompt T3 Code relayed from another agent or a scheduled task. */
const RELAYED = 'relayed by T3 Code'

/** How they name a user message that a program sent in the user's place. */
const NOTICE = 'notice'

const label = (snip: Snip) => `${snip.isSidechain ? 'subagent ' : ''}${snip.role === 'tool' ? `tool ${snip.name}` : snip.notice ? NOTICE : snip.relayed ? RELAYED : snip.role}`

export type Rendered = { session: SessionHit; title?: string; relayed?: boolean }

/** The tool's answer: one block per session, its id, dates, folder, title and snippets. */
export const renderResults = (
  shown: Rendered[],
  total: number,
  query: Query,
  stats: { files?: number; ms: number; includeResults: boolean; tool: string; problems: string[] },
): string => {
  // rg counts the files it read; grep does not, and a second pass to count them costs as much as the search.
  const scope = `${stats.files !== undefined ? `${stats.files} transcripts` : 'searched'} in ${(stats.ms / 1000).toFixed(1)} s with ${stats.tool}${stats.includeResults ? '' : ', tool results not searched'}`
  const head = total
    ? `${total} session${total === 1 ? '' : 's'} match ${query.label} (${scope})${total > shown.length ? `; shown: the ${shown.length} whose own prompts hold the most of the query, then the newest` : ''}.`
    : `No session matches ${query.label} (${scope}).`
  const blocks = shown.map(({ session, title, relayed }, index) => {
    const dates = session.first.slice(0, 10) === session.last.slice(0, 10) ? session.first.slice(0, 10) : `${session.first.slice(0, 10)} to ${session.last.slice(0, 10)}`
    const agent = session.format === 'claude' ? '' : ` · ${FORMAT_NAMES[session.format]}`
    const lines = [`${index + 1}. ${session.id}${agent} · ${dates} · ${session.cwd || 'unknown folder'} · ${session.hits} match${session.hits === 1 ? '' : 'es'}`]
    if (title) lines.push(`   Title${relayed ? ` (${RELAYED})` : ''}: ${cut(title, 120)}`)
    const snippets = [...session.snippets].sort((a, b) => (a.timestamp !== b.timestamp ? (a.timestamp < b.timestamp ? -1 : 1) : (a.line ?? 0) - (b.line ?? 0)))
    for (const snip of snippets) lines.push(`   [${[snip.timestamp, snip.line ? `L${snip.line}` : '', label(snip)].filter(Boolean).join(' ')}] ${snip.text}`)
    return lines.join('\n')
  })
  const tail = stats.problems.length ? [`Not searched: ${stats.problems.join('; ')}`] : []
  const hint = shown.length ? ['Read around a match with read_session: pass the id and, as around, what a snippet shows in brackets before its role (a time and L<line>, or either).'] : []
  return [head, ...blocks, ...tail, ...hint].join('\n\n')
}

/**
 * The time and line a snippet shows in its brackets (`2026-11-25T01:01:20.123Z L45`), as read_session gets them back:
 * alone, together, or as the whole pasted snippet line, brackets first. Empty for anything else, such as snippet text
 * that starts with a date.
 */
export const parseAround = (around: string): { time?: string; line?: number } => {
  const text = around.trim()
  const ANCHOR = /^(\d{4}-\d{2}-\d{2}(?:[T ][\d:.]+Z?)?)?\s*(?:(?:L|line\s*)(\d+))?/i
  const inside = /^\[([^\]]*)\]/.exec(text)?.[1]?.trim()
  const match = inside !== undefined ? ANCHOR.exec(inside) : new RegExp(`${ANCHOR.source}$`, 'i').exec(text)
  const time = match?.[1]?.replace(' ', 'T')
  const line = match?.[2] ? Number(match[2]) : undefined
  return { ...(time ? { time } : {}), ...(line ? { line } : {}) }
}

/** How read_session finds its place: a timestamp's prefixes from exact to the day, or a snippet's text, longest first. */
export const anchorNeedles = (around: string, format: Format = 'claude'): string[] => {
  const text = around.trim()
  if (/^\d{4}-\d{2}-\d{2}(?:[T ][\d:.]+Z?)?$/.test(text)) {
    const iso = text.replace(' ', 'T')
    return [...new Set([iso, iso.slice(0, 19), iso.slice(0, 16), iso.slice(0, 13), iso.slice(0, 10)])].filter(prefix => prefix.length >= 10).map(prefix => `"${timeKey(format)}":"${prefix}`)
  }
  // A snippet from search_sessions: its ellipses, folded spaces and redaction tags are not in the file, so use the longest
  // plain piece, then shorter heads of it, then its tails: a command kept as a list of words (Codex) is joined with
  // spaces for display, so only its last word, usually the script, is in the file as shown. Each as a JSON string holds
  // it, as a JSON string inside one does (Codex tool arguments), and as it is when it was a tool input's JSON.
  const pieces = text.split(/…|\[secret-guard: [\w-]+\]/).map(piece => piece.trim()).sort((a, b) => b.length - a.length)
  const longest = pieces[0] ?? ''
  const heads: string[] = []
  const tails: string[] = []
  for (let length = Math.min(longest.length, 80); length >= 12; length = Math.floor(length / 2)) {
    heads.push(longest.slice(0, length).trim())
    tails.push(longest.slice(-length).trim())
  }
  if (!heads.length && longest) heads.push(longest)
  return [...new Set([...heads, ...tails].flatMap(piece => [...rawSpellings(piece), piece]))]
}

/** One record as read_session shows it, the way the continue-session skill does: its blocks joined, capped at `cap`. */
export const renderRecord = (record: TranscriptRecord, cap = 300): string | undefined => {
  if (record.isMeta) return undefined
  const parts = record.entries
    .filter(entry => entry.role !== 'result')
    // Each part scrubbed as written, before the tool name goes in front and its lines are folded: the .env rule needs its
    // line starts.
    .map(entry => (entry.role === 'tool' ? `${entry.name}: ${flatten(scrub(entry.summary ?? entry.text))}` : flatten(scrub(entry.text))))
    .filter(part => part && !part.endsWith(': '))
  if (!parts.length) return undefined
  const typed = record.entries.find(entry => entry.role === 'user' || entry.name === USER_SHELL_NAME)
  const role = !typed ? 'assistant' : typed.notice ? NOTICE : typed.relayed ? RELAYED : 'user'
  // Older Codex records have no time.
  const labels = [record.timestamp, record.isSidechain ? 'subagent' : '', role].filter(Boolean).join(' ')
  return `[${labels}] ${cut(parts.join(' | '), cap)}`
}

/** A raw transcript line as read_session shows it, or undefined when it shows nothing. */
export const renderLine = (line: string, format: Format = 'claude'): string | undefined => {
  const record = parseRecord(line, format)
  return record ? renderRecord(record) : undefined
}

/** Lines with their numbers, from `rg`/`grep -n --null` output: `path\0N:line` for a match, `path\0N-line` for context. */
export const parseNumbered = (raw: string): { file: string; number: number; isMatch: boolean; text: string } | undefined => {
  const nul = raw.indexOf('\0')
  if (nul < 0) return undefined
  const match = /^(\d+)([:-])/.exec(raw.slice(nul + 1, nul + 13))
  if (!match?.[1]) return undefined
  return { file: raw.slice(0, nul), number: Number(match[1]), isMatch: match[2] === ':', text: raw.slice(nul + 1 + match[0].length) }
}

/**
 * The ±`count` shown records nearest the anchor line, from numbered lines of one file, in file order. With `mark`, the
 * anchor's record is marked with `>`, or the first shown record after it when the anchor line itself shows nothing (an
 * API log or attachment with the same timestamp).
 */
export const nearby = (lines: { number: number; text: string }[], anchor: number, count: number, mark = true, format: Format = 'claude'): string[] => {
  const shown = lines
    .map(line => ({ number: line.number, text: renderLine(line.text, format) }))
    .filter((line): line is { number: number; text: string } => line.text !== undefined)
    .sort((a, b) => a.number - b.number)
  const before = count > 0 ? shown.filter(line => line.number < anchor).slice(-count) : []
  const after = shown.filter(line => line.number >= anchor).slice(0, count + 1)
  const marked = mark ? after[0]?.number : undefined
  return [...before, ...after].map(line => `${line.number === marked ? '>' : ' '} ${line.text}`)
}
