// Reads Claude Code, Codex and Antigravity transcripts one line at a time: each record's messages, tool calls and
// output without the text a harness adds, plus the titles and the rendering read_session shows. Moved here from the
// session-search plugin, which this server replaced.
import { scrub } from './redact'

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

const flatten = (text: string) => text.replace(/\s+/g, ' ').trim()

/** `since` as epoch milliseconds: an ISO date or time, or `<n>d` / `<n>h` before now. Undefined when absent; NaN when unreadable. */
export const parseSince = (since: unknown, now: number): number | undefined => {
  if (typeof since !== 'string' || !since.trim()) return undefined
  const relative = /^(\d+)\s*([dh])$/i.exec(since.trim())
  if (relative) return now - Number(relative[1]) * (relative[2]?.toLowerCase() === 'd' ? 86_400_000 : 3_600_000)
  return Date.parse(since.trim())
}

/** The session's own transcript for a subagent's file: `<dir>/<session>/subagents/agent-x.jsonl` → `<dir>/<session>.jsonl`. */
export const mainTranscript = (file: string): string => {
  const match = /^(.*)[\\/]([^\\/]+)[\\/]subagents[\\/][^\\/]+$/.exec(file)
  return match ? `${match[1]}${file.includes('\\') && !file.includes('/') ? '\\' : '/'}${match[2]}.jsonl` : file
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

const cut = (text: string, length: number) => (text.length > length ? `${text.slice(0, length - 1)}…` : text)

/** How read_session and the snippets name a prompt T3 Code relayed from another agent or a scheduled task. */
const RELAYED = 'relayed by T3 Code'

/** How they name a user message that a program sent in the user's place. */
const NOTICE = 'notice'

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
