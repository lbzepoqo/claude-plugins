// ponytail: split on shell operators outside quotes; sh -c, eval, globs, scripts the model writes and a quote left open across lines
// pass through. Output scrubbing is the net for those.
// A name right before `(` is a function call (`mock.env(on)`), not a file. Quoted text stays one segment, so `grep "(export )?"` is not
// read as `export`; `$(` and backticks still run a command inside double quotes, so they split there too.
export const commandSegments = (command: string): string[] => commandPipelines(command).flat()

// The same segments, grouped by the pipelines they form: `env | cut -d= -f1; ls` is [['env', 'cut -d= -f1'], ['ls']].
export const commandPipelines = (command: string): string[][] => {
  const text = command.replace(/[\w.-]+\(/g, '(')
  const pipelines: string[][] = []
  let pipeline: string[] = []
  const resumeQuotes: ('"' | null)[] = []
  let current = ''
  let quote: '"' | "'" | "$'" | null = null
  let isBacktickInQuote = false
  const endSegment = (isPiped = false) => {
    pipeline.push(current)
    current = ''
    if (isPiped) return
    pipelines.push(pipeline)
    pipeline = []
  }
  for (let index = 0; index < text.length; index++) {
    const char = text[index] ?? ''
    const pair = text.slice(index, index + 2)
    if (quote === "'") {
      if (char === "'") quote = null
      current += char
      continue
    }
    // In `$'…'` a backslash escapes the next character, so `$'it\'s'` closes on its last quote.
    if (quote === "$'") {
      if (char === "'") quote = null
      current += char === '\\' ? pair : char
      if (char === '\\') index++
      continue
    }
    if (char === '\\') {
      // A backslash-newline joins two lines into one, as bash does.
      if (pair !== '\\\n') current += pair
      index++
      continue
    }
    if (quote === '"') {
      if (pair === '$(') {
        endSegment()
        resumeQuotes.push('"')
        quote = null
        index++
      } else if (char === '`') {
        endSegment()
        isBacktickInQuote = true
        quote = null
      } else {
        if (char === '"') quote = null
        current += char
      }
      continue
    }
    if (char === '#' && /^$|[\s;&|()`<>]/.test(text[index - 1] ?? '')) {
      // A comment runs to the end of the line, so a quote in it (`# don't`) opens nothing.
      const end = text.indexOf('\n', index)
      const stop = end === -1 ? text.length : end
      current += text.slice(index, stop)
      index = stop - 1
    } else if (pair === "$'") {
      quote = "$'"
      current += pair
      index++
    } else if (char === "'" || char === '"') {
      quote = char
      current += char
    } else if (pair === '&&' || pair === '||') {
      endSegment()
      index++
    } else if (pair === '$(' || char === '(') {
      endSegment()
      resumeQuotes.push(null)
      if (pair === '$(') index++
    } else if (char === ')') {
      endSegment()
      quote = resumeQuotes.pop() ?? null
    } else if (char === '`') {
      endSegment()
      if (isBacktickInQuote) quote = '"'
      isBacktickInQuote = false
    } else if (';|\n'.includes(char)) {
      endSegment(char === '|')
    } else {
      current += char
    }
  }
  endSegment()
  return pipelines
    .map(stages => stages.map(part => part.trim().replace(/^(sudo|command|exec|time|nohup)\s+/, '')).filter(Boolean))
    .filter(stages => stages.length > 0)
}

// `cat` or `tee` writing a heredoc out is data, but only with a quoted delimiter: in a `<<EOF` body `$(…)` and backticks still run.
// That command comes last on the opener line, after steps that end in `&&` or `;`, so in `cat <<'EOF' | sh` the body is still read
// as commands. A step or a file name may be quoted (`cd "/my dir"`, `"$DIR/a.md"`), but not hold a bracket, a backtick or another
// heredoc, and a trailing `# comment` is allowed. `\x60` is a backtick, which String.raw cannot hold.
const QUOTED = String.raw`'[^']*'|"(?:[^"\x60\\$]|\$(?!\())*"`
const STEPS = String.raw`(?:[^<'"\x60\\()#]|<(?!<)|${QUOTED})*(?:&&|;)`
const FILE_NAME = String.raw`(?:[^\s<>|;&'"\x60\\()#]|${QUOTED})+`
const heredocOpener = (writer: string) =>
  new RegExp(String.raw`^(?:${STEPS})?\s*(?:${writer})\s*<<-?\s*(['"])([\w.-]+)\1(?:\s*>>?\s*${FILE_NAME})?(?:\s+#.*)?\s*$`)
const DATA_HEREDOC = heredocOpener(String.raw`cat(?:\s*>>?\s*${FILE_NAME})?|tee\s+(?:-a\s+)?${FILE_NAME}`)
// A python or node script from a quoted heredoc is not shell, so a command name in its text does not run, unless the script
// starts a process. The spawn words are matched anywhere in the body, so `spawnOptions` keeps it checked too.
// A file name such as `retention-system.md` and SQL's `cursor.execute` do not.
// `-` reads the script from the heredoc, and the words after it are its arguments. They stay on the opener line, which is checked.
const SCRIPT_HEREDOC = heredocOpener(String.raw`(?:python3?(?:\s+-[BEIsSu]+)*|node)(?:\s+-(?:\s+${FILE_NAME})*)?`)
const SPAWNS = /(?<![\w-])system|popen|subprocess|spawn|exec(?!ute\b)|(?<!\.)execute\b|child_process|\bpty\b/i
const HEREDOC = /(?<!<)<<(?!<)-?\s*\\?(['"]?)([\w.-]+)\1/g
// ponytail: counts brackets without reading quotes, so a stray `)` in an earlier quote can hide a group; a parser if that matters.
// A loop or condition is a group too: `for x in 1; do cat <<'EOF' … done | sh` sends the output of `cat` to a shell.
const COMMAND_START = String.raw`(?:^|[;&|]|\b(?:do|then|else)[ \t])[ \t]*`
const BLOCK_START = new RegExp(String.raw`${COMMAND_START}(?:if|for|while|until|case|select)\b`, 'gm')
const BLOCK_END = new RegExp(String.raw`${COMMAND_START}(?:fi|done|esac)\b`, 'gm')
// Quoted text and comments hold no loop or condition (`echo 'Setup; if needed'`).
const NOT_KEYWORDS = /'[^']*'|"(?:[^"\\]|\\[\s\S])*"|\\[\s\S]|(?<![^\s;&|()])#.*/g
const isGrouped = (text: string) => {
  const code = text.replace(NOT_KEYWORDS, match => (match.startsWith('#') || match === '\\\n' ? '' : '_'))
  const count = (source: string, pattern: RegExp) => source.match(pattern)?.length ?? 0
  return count(text, /[({]/g) > count(text, /[)}]/g) || count(code, BLOCK_START) > count(code, BLOCK_END)
}

// Drops data heredoc bodies. Any other body is kept, and no line in it opens a data heredoc. Inside an open `{`, `(`, `<(`, `$(` or loop the
// output of `cat` can go to bash (`{ cat <<'EOF' … } | bash`), so a body there is not data. With `dropScripts`, script bodies that
// start no process go too. Both views read the lines the same way and differ only in what is returned.
export const withoutDataHeredocs = (command: string, { dropScripts = false } = {}): string => {
  const { kept, scriptLines } = readHeredocs(command)
  return kept.filter((_, index) => !dropScripts || !scriptLines.has(index)).join('\n')
}

const STRING_LITERAL = /(['"`])((?:(?!\1)[^\\\n]|\\.)*)\1/g

// The string literals on the script lines that withoutDataHeredocs drops. A script names the files it opens in strings, so
// these are what is left to check once its code is no longer read as shell.
export const scriptLiterals = (command: string): string[] => {
  const { raw, scriptLines } = readHeredocs(command)
  return [...scriptLines].flatMap(index => literalsIn(raw[index] ?? ''))
}
// SQL can open a file it names in its own quotes (`db.execute("SELECT * FROM read_text('.env')")`), so those are read too.
const SQL = /^\s*(?:select|with|from|copy|insert|create|attach|load|install|pragma)\b/i
const literalsIn = (text: string): string[] =>
  [...text.matchAll(STRING_LITERAL)].map(match => match[2] ?? '').flatMap(literal => (SQL.test(literal) ? [literal, ...literalsIn(literal)] : [literal]))

// The command's lines without data heredoc bodies: `kept` with the quotes in other bodies blanked, `raw` as written, and the
// indexes of the script body lines that start no process.
const readHeredocs = (command: string) => {
  const kept: string[] = []
  const raw: string[] = []
  const scriptLines = new Set<number>()
  let endings: string[] = []
  let isDataBody = false
  // The lines outside heredoc bodies: a bracket or a word in a body opens and closes no group.
  const shellLines: string[] = []
  let scriptStart = -1
  for (const line of command.split('\n')) {
    if (endings.length > 0) {
      if (line.trim() === endings[0]) {
        endings.shift()
        if (scriptStart >= 0 && !SPAWNS.test(kept.slice(scriptStart).join('\n')))
          for (let index = scriptStart; index < kept.length; index++) scriptLines.add(index)
        scriptStart = -1
      } else if (isDataBody) continue
      // A body is not read with shell quotes: in `<<EOF` they are plain text around a running `$(…)`, and python's `'''it's'''`
      // is an odd count. So quotes and `#` there must not hide what follows.
      kept.push(line.replace(/['"#]/g, ' '))
      raw.push(line)
      continue
    }
    // After a trailing `\` the line continues the one before it, so its heredoc can belong to another command.
    const isOpenerAlone = line.includes('<<') && !kept.at(-1)?.endsWith('\\') && !isGrouped([...shellLines, line].join('\n'))
    const opener = isOpenerAlone ? DATA_HEREDOC.exec(line) : null
    const script = isOpenerAlone && !opener ? SCRIPT_HEREDOC.exec(line) : null
    isDataBody = opener !== null
    endings = opener ? [opener[2] ?? ''] : script ? [script[2] ?? ''] : [...line.matchAll(HEREDOC)].map(match => match[2] ?? '')
    kept.push(line)
    raw.push(line)
    shellLines.push(line)
    scriptStart = script ? kept.length : -1
  }
  return { kept, raw, scriptLines }
}

// Splits a segment into the words the path check reads. Whitespace, `<`, `>` and `=` split even inside quotes,
// because a quoted string can hold a command (`bash -c "cat .env"`). Quotes are removed. A backslash outside
// quotes escapes the next character, so `\.env` is `.env`; inside single quotes it stays, so `'\.env'` is a pattern.
export const pathWords = (segment: string): string[] => {
  const words: string[] = []
  let current = ''
  let quote: '"' | "'" | null = null
  for (let index = 0; index < segment.length; index++) {
    const char = segment[index] ?? ''
    const next = segment[index + 1] ?? ''
    if (/[\s<>=]/.test(char)) {
      if (current) words.push(current)
      current = ''
    } else if (quote === null && (char === "'" || char === '"')) {
      quote = char
    } else if (char === quote) {
      quote = null
    } else if (char === '\\' && (quote === null || (quote === '"' && '$`"\\'.includes(next)))) {
      current += next
      index++
    } else {
      current += char
    }
  }
  if (current) words.push(current)
  return words
}

// Splits a segment into shell words, keeping their quotes. An operator such as `<`, `2>`, `<>` or `&` is a token of its own,
// as it is in bash. Undefined when a quote is left open.
const SHELL_TOKEN = /\d*[<>&|;()]+|(?:[^\s'"\\<>&|;()]|\\[\s\S]|'[^']*'|"(?:[^"\\]|\\[\s\S])*")+/g
const OPERATOR = /^\d*[<>&|;()]/
const shellTokens = (segment: string): string[] | undefined =>
  segment.replace(SHELL_TOKEN, '').trim() === '' ? (segment.match(SHELL_TOKEN) ?? []) : undefined

const QUOTED_PART = /'([^']*)'|"((?:[^"\\]|\\[\s\S])*)"/g

// Whether a segment sends output to a file. `/dev/null` and a copy to another output (`2>&1`) do not count, and a quote left
// open does, since it can hide one.
export const writesFile = (segment: string): boolean => {
  const tokens = shellTokens(segment)
  if (!tokens) return true
  return tokens.some((token, index) => OPERATOR.test(token) && token.includes('>') && !token.endsWith('&') && tokens[index + 1] !== '/dev/null')
}

// The shell words of a segment with their quotes removed; undefined when a quote is left open.
export const shellWords = (segment: string): string[] | undefined =>
  shellTokens(segment)?.map(token => token.replace(QUOTED_PART, (_, single, double) => single ?? double))

// The shell words whose quotes hold whitespace, quotes removed, as one string each: `"User Data/Default/Login Data"` is
// one path, which pathWords splits. A quoted command (`bash -c "cat 'a b/Login Data'"`) is read again for its own words.
export const quotedWords = (segment: string): string[] => {
  const words: string[] = []
  for (const token of shellTokens(segment) ?? []) {
    if (!/['"]/.test(token)) continue
    const word = token.replace(QUOTED_PART, (_, single, double) => single ?? double)
    if (/\s/.test(word)) words.push(word)
    for (const [, single, double] of token.matchAll(QUOTED_PART)) words.push(...quotedWords(single ?? double ?? ''))
  }
  return words
}

// An option whose value is text for people names files without reading them (`--note "any word.key is refused"`). Only a quoted
// value with a space in it counts, and only before `--`, after which every word is an operand. None counts when a word of the
// segment is a command that joins its arguments into a new shell command, as `ssh host x --note "a; cat .env"` does, or one that
// reads the files it is given and has no such option (`grep -e --note 'my server.key'`).
const PROSE_OPTION = /^--(?:note|notes|message|body|title|description|comment|reason|summary)$/
const PROSE_VALUE = /^(?:"(?=[^"]*\s)(?:[^"\\$\x60]|\\.)*"|'(?=[^']*\s)[^']*')$/
const JOINS_ARGUMENTS = /^(?:\S*\/)?(?:(?:auto)?ssh|mosh|eval|watch|xargs|parallel|su|shell|(?:ba|z|da|k|fi)?sh|(?:wsl|cmd|powershell|pwsh)(?:\.exe)?)$/i
export const FILE_READER = /^(?:\S*\/)?(?:cat|tac|nl|head|tail|less|more|bat|batcat|source|\.|cp|mv|base64|xxd|od|hexdump|strings)$/
const SEARCHER = /^(?:\S*\/)?(?:[ef]?grep|rg|sed|g?awk|cut|sort|diff)$/
export const withoutProseOptions = (segment: string): string => {
  const tokens = shellTokens(segment)
  if (!tokens || tokens.some(token => [JOINS_ARGUMENTS, FILE_READER, SEARCHER].some(rule => rule.test(token)))) return segment
  const optionsEnd = tokens.findIndex(token => /^(['"]?)--\1$/.test(token))
  const kept = tokens.filter((token, index) => {
    if (optionsEnd !== -1 && index > optionsEnd) return true
    if (PROSE_OPTION.test(tokens[index - 1] ?? '')) return !PROSE_VALUE.test(token)
    const equals = token.indexOf('=')
    return !(equals > 0 && PROSE_OPTION.test(token.slice(0, equals)) && PROSE_VALUE.test(token.slice(equals + 1)))
  })
  return kept.length < tokens.length ? kept.join(' ') : segment
}

// The jq options that take values, and how many.
const JQ_OPTION_VALUES = new Map([['--indent', 1], ['-L', 1], ['--arg', 2], ['--argjson', 2], ['--slurpfile', 2], ['--rawfile', 2]])

// jq reads its first argument that is not an option as a filter, so `jq '.env.PATH' settings.json` names a key, not a file.
// The filter is dropped and every other word is still read: files, option values and redirect targets. Nothing is dropped with
// `-f` (the filter comes from a file), with a filter that imports a module (that reads a JSON file), or after an operator other
// than a redirect, such as a lone `&` that starts a second command.
export const withoutJqFilter = (segment: string): string => {
  if (!/^(\S*\/)?jq\s/.test(segment)) return segment
  const tokens = shellTokens(segment)
  if (!tokens) return segment
  let isOptionsEnd = false
  for (let index = 1; index < tokens.length; index++) {
    const token = tokens[index] ?? ''
    if (OPERATOR.test(token)) {
      if (!/[<>]/.test(token)) return segment
      index++
    } else if (!isOptionsEnd && token.startsWith('-')) {
      if (token === '--') isOptionsEnd = true
      else if (token === '--from-file' || /^-[a-zA-Z]*f/.test(token)) return segment
      else index += JQ_OPTION_VALUES.get(token) ?? 0
    } else {
      if (/\b(import|include)\b/.test(token)) return segment
      return tokens.filter((_, tokenIndex) => tokenIndex !== index).join(' ')
    }
  }
  return segment
}
