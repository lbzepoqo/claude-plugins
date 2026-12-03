import type { EngineInterface, Register } from 'claude-code'
import {
  anchorNeedles,
  CODEX_SUBAGENT_NEEDLE,
  isCodexSubagentMeta,
  codexFolder,
  collect,
  FORMAT_NAMES,
  formatOf,
  parseAround,
  parseNumbered,
  parseQuery,
  parseSince,
  nearby,
  pickShown,
  ranked,
  renderLine,
  renderResults,
  sessionIdFromPath,
  timeKey,
  titleOf,
  type Format,
  type Head,
  type SessionHit,
} from './search'

// Kept short: with `loadTools` on, both descriptions and schemas go with every request.
export const SEARCH_DESCRIPTION =
  'Searches past agent sessions on this machine (Claude Code, Codex, Antigravity; not this one) by their transcripts. Query: words that must all occur in a session, a "quoted phrase", or /regex/. Lists matching sessions, those whose own prompts hold the most of the words first, then the newest, with id, dates, folder, first prompt and snippets.'
export const READ_DESCRIPTION = 'Shows the messages of a past session around a line, timestamp or snippet that search_sessions returned, 300 characters each.'

const searchSchema = {
  type: 'object',
  properties: {
    query: { type: 'string' },
    project: { type: 'string', description: 'Folder the session ran in: a path prefix, or a name any part of the path contains' },
    since: { type: 'string', description: 'ISO date, or 7d / 12h' },
    limit: { type: 'number', description: 'Sessions shown, default 10' },
    includeResults: { type: 'boolean', description: 'Also search tool results (slower, noisier)' },
  },
  required: ['query'],
}

const readSchema = {
  type: 'object',
  properties: {
    id: { type: 'string', description: 'Session id' },
    around: { type: 'string', description: "A snippet's bracketed time and L<line>, or its text; absent, the start" },
    count: { type: 'number', description: 'Messages before and after, default 5' },
  },
  required: ['id'],
}

/** A whole number from the settings or the call within [1, max], else the default. */
export const countOption = (value: unknown, fallback: number, max: number): number => {
  const parsed = Math.floor(Number(value))
  return Number.isFinite(parsed) && parsed >= 1 ? Math.min(parsed, max) : fallback
}

/** `extraRoots` from the settings: folders separated by `;` or new lines. */
export const rootsOption = (value: unknown): string[] =>
  typeof value === 'string' ? value.split(/[;\n]/).map(root => root.trim()).filter(Boolean) : []

type Searcher = 'rg' | 'grep'

/**
 * The prefilter's command line: every line of every transcript holding any pattern, as `path\0N:line`. `-a` everywhere:
 * some transcripts hold bytes that make grep call them binary and print only "binary file matches".
 */
export const prefilterArgv = (searcher: Searcher, fixed: boolean, patterns: string[], roots: string[]): string[] => {
  const each = patterns.flatMap(pattern => ['-e', pattern])
  // Antigravity writes each transcript three times: transcript_full.jsonl, a shorter transcript.jsonl, and chunks/.
  return searcher === 'rg'
    ? // A regex: `--engine auto` switches to PCRE2 for lookaround and backreferences, as grep -P takes them.
      ['rg', '--no-config', '-a', '--no-ignore', '--hidden', '--no-messages', '--stats', '--null', '--with-filename', '-n', '--no-heading', '--color', 'never', '-i', ...(fixed ? ['-F'] : ['--engine', 'auto']), '-g', '*.jsonl', '-g', '!**/.system_generated/logs/chunks/**', '-g', '!**/.system_generated/logs/transcript.jsonl', ...each, '--', ...roots]
    : ['grep', '-a', '-r', '-s', '-Z', '-H', '-n', '-i', fixed ? '-F' : '-P', '--include=*.jsonl', '--exclude-dir=chunks', '--exclude=transcript.jsonl', ...each, '--', ...roots]
}

/**
 * Numbered lines around the first line of each file holding the needle, or around every such line when not `firstOnly`,
 * as `path\0N:line` (match) or `path\0N-line`.
 */
export const contextArgv = (searcher: Searcher, needle: string, lines: number, paths: string[], firstOnly = true): string[] => {
  const first = firstOnly ? ['-m', '1'] : []
  return searcher === 'rg'
    ? ['rg', '--no-config', '-a', '--no-ignore', '--hidden', '--no-messages', '--null', '--with-filename', '-n', '--color', 'never', '-i', '-F', ...first, '-C', String(lines), '-g', '*.jsonl', '-e', needle, '--', ...paths]
    : ['grep', '-a', '-r', '-s', '-Z', '-H', '-n', '-i', '-F', ...first, '-C', String(lines), '--include=*.jsonl', '-e', needle, '--', ...paths]
}

let detected: Promise<Searcher | undefined> | undefined

/** ripgrep when it runs, else grep: both read the multi-megabyte lines and the files over 4 MiB that `$.fs.read` cannot. */
const searcher = ($: EngineInterface) =>
  (detected ??= (async () => {
    for (const command of ['rg', 'grep'] as const) {
      const works = await $.process.run([command, '--version'], { timeoutMs: 5000 }).then(result => result.exitCode === 0, () => false)
      if (works) return command
    }
    return undefined
  })())

const requireSearcher = async ($: EngineInterface): Promise<Searcher> => {
  const tool = await searcher($)
  if (!tool) throw new Error('neither rg (ripgrep) nor grep runs here; install ripgrep')
  return tool
}

/**
 * Runs a command and hands its standard output over line by line. `onLine` returning false ends the loop, which kills
 * the child. Resolves the exit code (null when stopped early) and the start of standard error.
 */
const eachLine = async ($: EngineInterface, argv: string[], onLine: (line: string) => boolean | void) => {
  const stream = $.process.spawn({ argv })
  // Leaving the loop early rejects `result`; nothing waits on it then.
  stream.result.catch(() => undefined)
  let buffer = ''
  let stderr = ''
  let isStopped = false
  for await (const chunk of stream) {
    if (chunk.stream === 'stderr') {
      if (stderr.length < 2000) stderr += chunk.text
      continue
    }
    buffer += chunk.text
    let start = 0
    let newline: number
    while ((newline = buffer.indexOf('\n', start)) >= 0) {
      const line = buffer.slice(start, newline)
      start = newline + 1
      if (onLine(line.endsWith('\r') ? line.slice(0, -1) : line) === false) {
        isStopped = true
        break
      }
    }
    if (isStopped) break
    buffer = buffer.slice(start)
  }
  if (isStopped) return { code: null, stderr }
  if (buffer) onLine(buffer)
  const result = await stream.result.catch(() => undefined)
  return { code: result?.code ?? null, stderr }
}

const firstLine = (text: string) => text.trim().split('\n')[0]?.slice(0, 200) ?? ''

/**
 * Where this machine's agents keep their transcripts: Claude Code's projects folder, Codex's live and archived sessions,
 * and Antigravity's brain folders under T3 Code and under Google's agy CLI.
 */
export const defaultRoots = (home: string | undefined, claudeConfigDir: string | undefined, codexHome: string | undefined): string[] => {
  const claude = claudeConfigDir || (home ? `${home}/.claude` : undefined)
  const codex = codexHome || (home ? `${home}/.codex` : undefined)
  return [
    ...(claude ? [`${claude}/projects`] : []),
    ...(codex ? [`${codex}/sessions`, `${codex}/archived_sessions`] : []),
    ...(home ? [`${home}/.t3/userdata/providers/antigravity`, `${home}/.gemini/antigravity-cli`] : []),
  ]
}

async function transcriptRoots($: EngineInterface, extraRoots: string[]) {
  // The order of Node's os.homedir(): USERPROFILE exists only on Windows, where HOME is usually unset.
  const home = (await $.env.get('USERPROFILE')) || (await $.env.get('HOME'))
  const own = defaultRoots(home, await $.env.get('CLAUDE_CONFIG_DIR'), await $.env.get('CODEX_HOME'))
  const found: string[] = []
  const missing: string[] = []
  for (const [index, root] of [...own, ...extraRoots].entries()) {
    // `$.fs` rejects a network path such as \\wsl.localhost\...; the search command reads it, so it stays in.
    const exists = await $.fs.exists(root).catch(() => true)
    // Another agent's folder that is missing means that agent is not used here: not worth a mention.
    if (exists) found.push(root)
    else if (index === 0 || index >= own.length) missing.push(root)
  }
  // With no root, rg and grep would search the working directory instead.
  if (!found.length) throw new Error(`no transcript folder found: ${missing.join(', ') || 'no home or CLAUDE_CONFIG_DIR'}`)
  return { roots: found, missing }
}

async function searchSessions($: EngineInterface, input: Record<string, unknown>, extraRoots: string[]): Promise<string> {
  const query = parseQuery(input.query)
  if (typeof query === 'string') throw new Error(query)
  const started = await $.clock.now()
  const since = parseSince(input.since, started)
  if (Number.isNaN(since)) throw new Error(`since "${String(input.since)}" is neither an ISO date nor 7d / 12h`)
  const limit = countOption(input.limit, 10, 50)
  const includeResults = input.includeResults === true
  const tool = await requireSearcher($)
  const [{ roots, missing }, exclude] = await Promise.all([transcriptRoots($, extraRoots), $.session.id()])
  const problems = missing.map(root => `${root} (not found)`)
  const options = { query, project: typeof input.project === 'string' ? input.project : undefined, since, includeResults, exclude }
  const sessions = new Map<string, SessionHit>()
  let files: number | undefined
  // Also the line that marks a Codex rollout a subagent's, so its turns do not rank as the user's prompts. grep -P takes one
  // pattern only, so there the marker and the regex become one alternation, the marker first: a regex can end inside a
  // quote (`\Q`) that would swallow anything after it.
  const { fixed, patterns: own } = query.prefilter
  const marker = fixed ? CODEX_SUBAGENT_NEEDLE : CODEX_SUBAGENT_NEEDLE.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const patterns = fixed || tool === 'rg' ? [...own, marker] : [`${marker}|${own.join('|')}`]
  const outcome = await eachLine($, prefilterArgv(tool, fixed, patterns, roots), line => {
    const found = parseNumbered(line)
    if (!found) {
      const searched = /^(\d+) files searched$/.exec(line)
      if (searched) files = Number(searched[1])
      return
    }
    collect(sessions, found.file, found.text, options, found.number)
  })
  if (outcome.code === 2 && !sessions.size) {
    const reason = firstLine(outcome.stderr)
    if (!query.prefilter.fixed) throw new Error(`${tool} rejected the regex${reason ? `: ${reason}` : ''}`)
    if (reason) problems.push(reason)
  }
  const heads = new Map<string, Promise<Head>>()
  const headOf = (session: SessionHit) => {
    let found = heads.get(session.file)
    if (!found) heads.set(session.file, (found = head($, tool, session.file, session.format)))
    return found
  }
  const { shown, total } = await pickShown(ranked(sessions, query), options.project, limit, headOf)
  const ms = (await $.clock.now()) - started
  return renderResults(shown, total, query, { files, ms, includeResults, tool, problems })
}

/** What a format's first user lines look like, and for Codex the line that holds the folder. */
const HEAD_NEEDLES: Record<Format, string[]> = {
  claude: ['"type":"user"'],
  codex: ['"type":"session_meta"', '"role":"user"'],
  antigravity: ['"type":"USER_INPUT"'],
}

/** The session's first typed prompt, from the first user lines of its transcript, and a Codex session's folder. */
async function head($: EngineInterface, tool: Searcher, file: string, format: Format): Promise<Head> {
  const each = HEAD_NEEDLES[format].flatMap(needle => ['-e', needle])
  // Claude Code also records tool results and notices as user lines, so the first typed prompt can come late; reading
  // stops at it, and the cap only bounds a session that has none.
  const argv = tool === 'rg' ? ['rg', '--no-config', '-a', '--no-filename', '--no-line-number', '-F', '-m', '1000', ...each, '--', file] : ['grep', '-a', '-h', '-F', '-m', '1000', ...each, '--', file]
  const found: Head = {}
  await eachLine($, argv, line => {
    if (format === 'codex') found.cwd ??= codexFolder(line)
    if (found.title === undefined) {
      const title = titleOf([line], format)
      if (title) Object.assign(found, { title: title.text }, title.relayed ? { relayed: true } : {})
    }
    if (found.title && (format !== 'codex' || found.cwd)) return false
  }).catch(() => undefined)
  return found
}

/** The first line of a transcript, or '' when it has none. */
async function transcriptFirstLine($: EngineInterface, tool: Searcher, file: string): Promise<string> {
  let first = ''
  const argv = tool === 'rg' ? ['rg', '--no-config', '-a', '--no-filename', '--no-line-number', '-m', '1', '', '--', file] : ['grep', '-a', '-h', '-m', '1', '', '--', file]
  await eachLine($, argv, line => {
    first = line
    return false
  })
  return first
}

/** The transcript files of the session whose id starts with `id`, outside the subagents folders. */
async function locate($: EngineInterface, tool: Searcher, id: string, roots: string[]): Promise<string[]> {
  const files: string[] = []
  // Claude Code files are `<id>.jsonl` and Codex's end in `-<id>.jsonl`; Antigravity's id is a folder, so list those
  // transcripts and match the folder here (grep's --include sees only file names).
  const argv =
    tool === 'rg'
      ? ['rg', '--no-config', '--no-ignore', '--hidden', '--no-messages', '--files', '-g', `*${id}*.jsonl`, '-g', `**/${id}*/.system_generated/logs/transcript_full.jsonl`, '--', ...roots]
      : ['grep', '-a', '-r', '-s', '-l', '-m', '1', `--include=*${id}*.jsonl`, '--include=transcript_full.jsonl', '-e', '', '--', ...roots]
  const wanted = id.toLowerCase()
  await eachLine($, argv, line => {
    const file = line.trim()
    if (!file || /[\\/]subagents[\\/]/.test(file) || /[\\/]chunks[\\/]/.test(file)) return
    if (sessionIdFromPath(file).toLowerCase().startsWith(wanted)) files.push(file)
  })
  return files
}

async function readSession($: EngineInterface, input: Record<string, unknown>, extraRoots: string[]): Promise<string> {
  const id = typeof input.id === 'string' ? input.id.trim() : ''
  if (!/^[0-9a-f][0-9a-f-]{7,35}$/i.test(id)) throw new Error('id must be a session id from search_sessions (at least its first 8 characters)')
  const count = countOption(input.count, 5, 20)
  const around = typeof input.around === 'string' ? input.around.trim() : ''
  const tool = await requireSearcher($)
  const { roots } = await transcriptRoots($, extraRoots)
  const files = await locate($, tool, id, roots)
  const names = [...new Set(files.map(sessionIdFromPath))]
  if (!files.length) throw new Error(`no transcript named ${id}*.jsonl under ${roots.join(', ')}`)
  if (names.length > 1) throw new Error(`the id matches ${names.length} sessions (${names.slice(0, 5).join(', ')}); give more of it`)
  const file = files[0]!
  const format = formatOf(file)
  // Only Claude Code keeps subagents in a folder beside the session.
  const paths = format === 'claude' ? [file, `${file.replace(/\.jsonl$/, '')}/subagents`] : [file]
  // A Codex subagent's rollout says so on its first line; its records do not, so the header does.
  const spawned = format === 'codex' && (await transcriptFirstLine($, tool, file).then(isCodexSubagentMeta, () => false))
  const kind = format === 'claude' ? '' : ` (${FORMAT_NAMES[format]}${spawned ? ' subagent' : ''})`
  const head = `Session ${names[0]}${kind} · ${file}`

  if (!around) {
    const lines: { number: number; text: string }[] = []
    let shown = 0
    const argv = tool === 'rg' ? ['rg', '--no-config', '-a', '--null', '--with-filename', '-n', '--color', 'never', '', '--', file] : ['grep', '-a', '-Z', '-H', '-n', '', '--', file]
    await eachLine($, argv, raw => {
      const line = parseNumbered(raw)
      if (!line) return
      lines.push(line)
      if (renderLine(line.text, format) !== undefined) shown++
      if (shown > count * 2) return false
    })
    return [`${head} · from the start`, ...nearby(lines, lines[0]?.number ?? 1, count * 2, false, format)].join('\n')
  }

  // Context lines include API logs and attachments, so read well past `count` records each way.
  const contextLines = Math.max(40, count * 10)
  const spot = parseAround(around)
  if (spot.line) {
    // The same session can be under two roots (a copy kept elsewhere): with a time, take the copy whose line holds it.
    const timeNeedle = spot.time ? `"${timeKey(format)}":"${spot.time}` : undefined
    let chosen = file
    let lines: { number: number; text: string }[] | undefined
    for (const candidate of timeNeedle ? files : []) {
      lines = await linesAtTime($, tool, candidate, spot.line, contextLines, timeNeedle!)
      if (lines) {
        chosen = candidate
        break
      }
    }
    lines ??= await linesFromStart($, tool, file, spot.line, contextLines)
    const shown = nearby(lines, spot.line, count, true, format)
    if (!shown.length) throw new Error(`line ${spot.line} of session ${names[0]} shows no message; pass a line from a search_sessions snippet`)
    const where = chosen === file ? head : `Session ${names[0]}${kind} · ${chosen}`
    return [`${where} · around line ${spot.line}`, ...shown].join('\n')
  }
  const needles = anchorNeedles(spot.time ?? around, format)
  const timeNeedle = `"${timeKey(format)}":"`
  for (const needle of needles) {
    const byFile = new Map<string, { number: number; text: string; isMatch: boolean }[]>()
    await eachLine($, contextArgv(tool, needle, contextLines, paths), raw => {
      const line = parseNumbered(raw)
      if (!line) return
      const list = byFile.get(line.file) ?? []
      list.push(line)
      byFile.set(line.file, list)
    })
    if (!byFile.size) continue
    // The session's own transcript before a subagent's.
    const target = byFile.has(file) ? file : [...byFile.keys()][0]!
    const lines = byFile.get(target)!
    const anchor = lines.find(line => line.isMatch)?.number ?? lines[0]!.number
    const where = target === file ? '' : ` · in subagent transcript ${sessionIdFromPath(target)}`
    const shown = nearby(lines, anchor, count, true, format)
    if (!shown.length) continue
    // A timestamp found only by a shorter prefix lands on the first record of that minute, hour or day: say so.
    const prefix = needle.startsWith(timeNeedle) && needle !== needles[0] ? needle.slice(timeNeedle.length) : undefined
    const place = prefix ? `${around} not found; the first record at ${prefix}` : `around ${around}`
    return [`${head} · ${place}${where}`, ...shown].join('\n')
  }
  throw new Error(`"${around}" is not in session ${names[0]}; pass the time and L<line> from a search_sessions snippet`)
}

/**
 * The file's lines within `lines` of line `number`, read only around the lines holding the record's time (a time can
 * repeat, so the one at `number` is picked). Undefined when line `number` does not hold it.
 */
async function linesAtTime($: EngineInterface, tool: Searcher, file: string, number: number, lines: number, timeNeedle: string) {
  const found: { number: number; text: string; isMatch: boolean }[] = []
  await eachLine($, contextArgv(tool, timeNeedle, lines, [file], false), raw => {
    const line = parseNumbered(raw)
    if (line && Math.abs(line.number - number) <= lines) found.push(line)
  })
  return found.some(line => line.isMatch && line.number === number) ? found : undefined
}

/** The file's lines within `lines` of line `number`, read from the file's start up to the window's end. */
async function linesFromStart($: EngineInterface, tool: Searcher, file: string, number: number, lines: number) {
  const inWindow = (line: { number: number }) => Math.abs(line.number - number) <= lines
  const found: { number: number; text: string }[] = []
  const argv = tool === 'rg' ? ['rg', '--no-config', '-a', '--null', '--with-filename', '-n', '--color', 'never', '', '--', file] : ['grep', '-a', '-Z', '-H', '-n', '', '--', file]
  await eachLine($, argv, raw => {
    const line = parseNumbered(raw)
    if (!line) return
    if (line.number > number + lines) return false
    if (inWindow(line)) found.push(line)
  })
  return found
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error))

export const register: Register = (on, options) => {
  const extraRoots = rootsOption(options.extraRoots)
  // A value set through `--values-stdin` can arrive as the text "true".
  const isLoaded = options.loadTools === true || options.loadTools === 'true'
  const loading = isLoaded ? { isDeferred: false } : {}
  let searchTool = 'mcp__session-search__search_sessions'
  let readTool = 'mcp__session-search__read_session'

  on('session.start', async ($, e, next) => {
    const [search, read] = await Promise.all([
      $.tool.register({ name: 'search_sessions', description: SEARCH_DESCRIPTION, inputSchema: searchSchema, ...loading }),
      $.tool.register({ name: 'read_session', description: READ_DESCRIPTION, inputSchema: readSchema, ...loading }),
    ])
    searchTool = search.tool
    readTool = read.tool
    return next(e)
  })

  on('tool.call', async ($, e, next) => {
    if (e.tool !== searchTool && e.tool !== readTool) return next(e)
    const input = e as unknown as Record<string, unknown>
    try {
      return { result: e.tool === searchTool ? await searchSessions($, input, extraRoots) : await readSession($, input, extraRoots) }
    } catch (error) {
      return { deny: `session-search: ${message(error)}` }
    }
  }).catch(($, e, next) => {
    // Past its 10 s budget of own code (parsing a very common word's matches), say so instead of letting the call fall through.
    if (e.tool !== searchTool && e.tool !== readTool) return next(e)
    return {
      deny:
        next.error.kind === 'timeout'
          ? 'session-search: the search took too long; add words, or narrow it with project or since'
          : `session-search: ${next.error.message ?? 'failed'}`,
    }
  })
}
