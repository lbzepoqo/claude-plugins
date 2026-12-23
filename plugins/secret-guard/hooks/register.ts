import type { EngineInterface, Register, ToolCallResult } from 'claude-code'
import { commandPipelines, FILE_READER, pathWords, quotedWords, scriptLiterals, shellWords, withoutDataHeredocs, withoutJqFilter, withoutProseOptions, writesFile } from './shell-read'

// Derived from gitleaks' default rules, loosened where key formats change.
const SECRET_RULES: readonly [string, RegExp][] = [
  ['private-key', /-----BEGIN[ A-Z0-9_-]{0,100}PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END[ A-Z0-9_-]{0,100}PRIVATE KEY(?: BLOCK)?-----|$)/g],
  ['aws-key', /\b(?:A3T[A-Z0-9]|AKIA|ASIA|ABIA|ACCA)[A-Z2-7]{16}\b/g],
  ['github-token', /\b(?:gh[pousr]_[0-9A-Za-z]{36}|github_pat_\w{82})\b/g],
  ['slack-token', /\bxox[abpers]-[0-9A-Za-z-]{10,}/g],
  ['slack-webhook', /hooks\.slack\.com\/(?:services|workflows|triggers)\/[A-Za-z0-9+/]{43,56}/g],
  ['stripe-key', /\b[sr]k_(?:test|live|prod)_[0-9A-Za-z]{10,99}\b/g],
  ['google-api-key', /\bAIza[\w-]{35}(?![\w-])/g],
  ['anthropic-key', /\bsk-ant-[\w-]{20,}/g],
  ['openai-key', /\bsk-(?:proj|svcacct|admin)-[\w-]{20,}/g],
  ['jwt', /\bey[A-Za-z0-9_-]{17,}\.ey[A-Za-z0-9_-]{17,}\.[A-Za-z0-9_-]{10,}/g],
]

// Only the value is hidden; the name stays so the model knows the key exists.
const ASSIGNMENTS = [
  // .env style: UPPER_CASE name, unquoted or quoted value, not a $reference or <placeholder>
  // AUTH and PASS count only as the last whole word (REDISCLI_AUTH, DB_PASS), so AUTHOR, BYPASS and GOOGLE_OAUTH stay.
  /^(?<head>\s*(?:export\s+)?(?:[A-Z0-9_]*(?:SECRET|TOKEN|PASSWORD|PASSWD|API_?KEY|ACCESS_?KEY|PRIVATE_?KEY|CREDENTIAL)[A-Z0-9_]*|(?:[A-Z0-9_]*_)?(?:AUTH|PASS))\s*=\s*["']?)(?<value>[^\s"'#$<]{12,})/gm,
  // code, JSON, YAML: a quoted literal assigned to a secret-shaped name
  /(?<head>["']?\b[\w.-]*(?:secret|token|password|passwd|api_?key|access_?key|private_?key)["']?\s*[:=]\s*(["']))(?<value>[^"'\s$<{]{12,})(?=\2)/gi,
  // the password in a connection URL: redis://:pass@host, postgres://user:pass@host; it runs to the last @
  /(?<head>\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@]*:)(?<value>[^\s/$<{[][^\s/]{7,})(?=@)/gi,
]

const tag = (rule: string) => `[secret-guard: ${rule}]`
const isExample = (match: string) => /example|dummy|placeholder/i.test(match)
// A variable named as a placeholder (PLACEHOLDER_SECRET, DUMMY_TOKEN). Whole words only, and never the user name of a
// connection URL: words such as mock, sample or example also name real services and accounts.
const isPlaceholderName = (head: string) => !head.includes('://') && /(?:^|[^a-z])(placeholder|dummy)(?:[^a-z]|$)/i.test(head)

export const scrub = (text: string): { text: string; rules: string[] } => {
  const rules: string[] = []
  let out = text
  for (const [rule, pattern] of SECRET_RULES) {
    out = out.replace(pattern, match => {
      // A cut-off private key runs to the end of the text, so the example check would read unrelated words.
      if (rule !== 'private-key' && isExample(match)) return match
      rules.push(rule)
      return tag(rule)
    })
  }
  for (const pattern of ASSIGNMENTS) {
    out = out.replace(pattern, (match, ...args) => {
      const { head, value } = args.at(-1) as { head: string; value: string }
      if (isExample(value) || isPlaceholderName(head) || value.startsWith('[secret-guard')) return match
      rules.push('secret-value')
      return head + tag('secret-value')
    })
  }
  return { text: out, rules }
}

// Rewrites every string inside a value, keeping its shape.
export const scrubDeep = <T>(value: T, found: string[]): T => {
  if (typeof value === 'string') {
    const s = scrub(value)
    found.push(...s.rules)
    return s.text as T
  }
  if (Array.isArray(value)) return value.map(v => scrubDeep(v, found)) as T
  if (value !== null && typeof value === 'object')
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, scrubDeep(v, found)])) as T
  return value
}

// Browser profiles and password-manager data, whose paths can hold spaces (`Application Support`, `User Data`, `Bitwarden CLI`,
// a Windows user name). Local State holds the key that decrypts Chromium's cookies and passwords. A vault folder counts as a
// whole, so `tar` or `cp -r` of it is caught.
const SPACED_PATHS: readonly RegExp[] = [
  /\/library\/(application support|cookies)\/.*\/(login data|cookies|cookies\.sqlite|key4\.db|logins\.json)$/,
  /\/(google-chrome[^/]*|chromium|chrome|brave-browser|bravesoftware|microsoft-edge[^/]*|edge|firefox|mozilla)\/.*\/(login data[^/]*|(extension )?cookies(-journal)?|web data(-journal)?|local state|vpn tokens(-journal)?|cookies\.sqlite(-shm|-wal)?|key4\.db|logins(-backup)?\.(json|db)|formhistory\.sqlite)$/,
  /\/(\.config|appdata\/roaming|library\/application support)\/bitwarden( cli)?(\/|$)/, /\/bitwarden-appdata(\/|$)/,
  /\/packages\/8bitsolutionsllc\.bitwardendesktop_[^/]*(\/|$)/,
  /\/appdata\/local\/1password(\/data)?(\/[^/]*\.sqlite[^/]*)?\/?$/, /\/appdata\/local\/1password\/data\//,
  /\/library\/group containers\/2bua8c4s2c\.com\.(1password|agilebits)(\/|$)/,
]

// Matched against the lowercased path with forward slashes and a leading slash.
const SENSITIVE_PATHS: readonly RegExp[] = [
  // `name.env` files; CODE_ENV holds the code spellings that are not files.
  /\/\.env$/, /\/\.env\.(?!(example|sample|template|defaults|dist)$)[^/]+$/, /\/[^/\\]+\.env$/,
  /\/\.envrc$/, /\/\.dev\.vars(\.[^/]+)?$/, /\/\.flaskenv$/,
  /\/\.(aws|gem|cargo|config\/git)\/credentials(\.toml)?$/, /\/credentials\.json$/, /\/service-account[^/]*\.json$/, /\/\.vault-token$/, /\/\.vault_pass$/,
  // A bare `e.key` or `event.key` in a command is code reading a field (`store.get(e.key)`), not a key file; a path to one still counts.
  /^(?!\/([a-z]|this|self|event|evt|entry|item|node|props|row|pair|kv|obj)\.key$).*\.(key|p12|pfx|jks|keystore|ppk)$/,
  /\/id_(rsa|dsa|ecdsa|ed25519)(_sk)?$/,
  /\/\.ssh\/(?!(known_hosts[^/]*|config|authorized_keys|[^/]+\.pub)$)[^/]+$/,
  /\/\.(npmrc|pypirc|netrc|git-credentials|pgpass|my\.cnf|s3cfg)$/, /\/_netrc$/,
  /\/\.(bash|zsh|sh|python|node_repl|psql|mysql|sqlite)_history$/, /\/\.zhistory$/, /\/fish_history$/,
  /\/\.aws\/(sso|cli)\/cache\//, /\/\.config\/gcloud\/(credentials\.db|access_tokens\.db|application_default_credentials\.json|legacy_credentials\/)/,
  /\/\.azure\/(accesstokens\.json|msal_token_cache[^/]*)$/, /\/\.kube\/config(-[^/]+)?$/, /\/\.docker\/config\.json$/,
  /\/\.config\/gh\/hosts\.yml$/, /\/\.config\/glab-cli\/config\.yml$/, /\/\.config\/rclone\/rclone\.conf$/,
  /\/\.gnupg\/[^/]+/, /\/\.terraform\.d\/credentials\.tfrc\.json$/,
  /\.tfstate(\.backup)?$/, /\/terraform\.tfvars(\.json)?$/, /\.auto\.tfvars(\.json)?$/,
  /\/\.claude\/\.credentials\.json$/, /\/\.codex\/auth\.json$/, /\/\.gemini\/oauth_creds\.json$/,
  /\/library\/keychains\//, ...SPACED_PATHS,
  /\.kdbx$/, /\/(\.password-store|\.config\/1password|\.lastpass|\.bitwarden)(\/|$)/,
  /\/(library\/containers\/com\.bitwarden\.desktop|\.var\/app\/com\.bitwarden\.desktop)(\/|$)/,
  // Any `environ`: in `/proc/$(pgrep x)/environ` the `$(` splits the path, leaving `/environ`.
  /\/environ$/, /\/run\/secrets\//, /\/etc\/shadow$/, /\/etc\/ssh\/ssh_host_[^/]+_key$/,
]

// The code spellings a search names (`grep -rn process.env src`), with the punctuation code puts before them (`...process.env`).
// Only a bare word in this exact case counts: `app/process.env`, `.process.env`, `*process.env` and `bun.env` are files,
// and so is any operand of a command that only reads files (`cat process.env`).
const CODE_ENV = /^(?:[^\w/\\*?}]*(?:[^\w/\\*?}.]|\.{3}))?(?:process|import\.meta|Bun|c)\.env$/

export const sensitivePath = (path: string, home: string, rules = SENSITIVE_PATHS): boolean => {
  if (CODE_ENV.test(path)) return false
  // `$APPDATA` and `$LOCALAPPDATA` (Git Bash) and their `%…%` forms become Windows paths, so the AppData rules see them.
  const expanded = path.replace(/^(~|\$HOME|\$\{HOME\})(?=\/|$)/, home)
    .replace(/^(\$LOCALAPPDATA|\$\{LOCALAPPDATA\}|%LOCALAPPDATA%)(?=[\\/]|$)/i, 'C:\\AppData\\Local')
    .replace(/^(\$APPDATA|\$\{APPDATA\}|%APPDATA%)(?=[\\/]|$)/i, 'C:\\AppData\\Roaming')
  // A backslash separates directories only in a Windows path; elsewhere it is part of a search pattern (`grep '\.env'`).
  const isWindowsPath = /^(?:[a-z]:\\|\\\\)/i.test(expanded)
  const p = ('/' + (isWindowsPath ? expanded.replace(/\\/g, '/') : expanded)).replace(/\/+/g, '/').toLowerCase()
  return rules.some(r => r.test(p))
}

const SECRET_COMMANDS: readonly RegExp[] = [
  /^(printenv|compgen -v)\b/, /^(env|set|export|export -p|declare -p|declare -x)$/,
  /^security (find-generic-password|find-internet-password|dump-keychain)\b/,
  /^gh auth (token|status .*(-t|--show-token))\b/,
  /^aws (configure (get|export-credentials)|sts get-session-token|secretsmanager get-secret-value|ssm get-parameters?\b.*--with-decryption)/,
  /^gcloud auth (application-default )?print-(access|identity)-token\b/,
  /^az account get-access-token\b/,
  /^kubectl (config view .*--raw|get secrets?\b)/,
  // credential.helper names the helper program, not a secret.
  /^git (credential fill|config .*--get.*credential(?!\.helper\b))/,
  /^(op read|vault (read|kv get)|doppler secrets|heroku auth:token)\b/,
  // Global options can come before the subcommand (`bw --session x list items`), so the words are looked for anywhere.
  // A session key is as good as the vault, so the commands that print one are refused too.
  /^bw\b(?=.* (get|export|receive)\b|.* list\b.* items\b|.* unlock\b)/,
  /^op\b(?=.* (inject|signin\b.* --raw)\b|.* document get\b|.* items? get\b.* --(reveal|otp|format)\b)/,
  /^(echo|printf)\b.*\$\{?[A-Za-z0-9_]*(TOKEN|SECRET|PASSWORD|PASSWD|API_?KEY|ACCESS_?KEY|PRIVATE_?KEY|CREDENTIAL)/i,
]

// Prose names files too (`copy .env.example, then`). Trailing punctuation after a name is dropped, but not after `.` or `/`,
// so `~/.ssh/.` still names the folder.
const withoutTrailingPunctuation = (word: string) => word.replace(/(?<=[^./])[.,;:!?)]+$/, '')

// These touch a credential file without printing what is in it.
// The command a segment runs, as the rules above read it: single spaces, without leading `NAME=value` assignments or
// `env`, and with a path or a package runner reduced to the tool's name (`/usr/bin/bw`, `npx @bitwarden/cli`).
const ASSIGNMENT = String.raw`[A-Za-z_][A-Za-z0-9_]*=(?:'[^']*'|"[^"]*"|\S)*`
const LEADING = new RegExp(String.raw`^(?:${ASSIGNMENT}|env(?: (?:-[iv0]+|-u \S+|--?\S+=\S*|--))*(?= )|sudo|command|exec|time|nohup) `)
export const commandHead = (segment: string): string => {
  let head = segment.replace(/\s+/g, ' ').trim()
  for (let previous = ''; previous !== head; ) {
    previous = head
    head = head.replace(LEADING, '')
  }
  return head.replace(/^(?:(?:npx|bunx|pnpm dlx)(?: -y)? @bitwarden\/cli|\S*\/(?=\S))/, match => (match.includes('@bitwarden') ? 'bw' : ''))
}

// ssh-keygen never prints a private key.
const NON_READING = new Set(['ls', 'stat', 'test', '[', 'touch', 'chmod', 'chown', 'rm', 'ssh-keygen'])
const LISTS_ENVIRONMENT = /^(printenv|env|set|export|export -p|declare -p|declare -x|compgen -v)$/
// ssh and scp read the key file given with -i or IdentityFile, and print none of it.
const SSH_CLIENTS = new Set(['ssh', 'scp', 'sftp'])
const isKeyOption = (word: string | undefined) => word === '-i' || word === 'IdentityFile'
// The text of a message, title or body names files without reading them. Only these commands take one, and in git only -m
// does: `git commit -t` reads a template file, and `git show -m` takes no value.
const GIT_PROSE = /^git (?:commit|tag|merge|notes(?: \S+)?|stash(?: push| save)?)\b/
const GH_PROSE = /^gh (?:issue|pr|release) (?:create|comment|edit|review|close)\b/
const QUOTED_TEXT = String.raw`(?:"(?:[^"\\$\x60]|\\.)*"|'[^']*')`
const GIT_PROSE_OPTION = new RegExp(String.raw`(?<=\s(?:-m|--message)[\s=])${QUOTED_TEXT}`, 'g')
const GH_PROSE_OPTION = new RegExp(String.raw`(?<=\s(?:-b|-t|--body|--title|--notes)[\s=])${QUOTED_TEXT}`, 'g')
const withoutProse = (segment: string, head: string) =>
  GIT_PROSE.test(head) ? segment.replace(GIT_PROSE_OPTION, '""') : GH_PROSE.test(head) ? segment.replace(GH_PROSE_OPTION, '""') : withoutProseOptions(segment)

// A grep's options and patterns as GNU grep reads them: options may follow the pattern, and `--` ends them. A pattern file
// counts as a pattern that matches anything.
const grepParts = (words: string[]) => {
  const options: string[] = []
  const patterns: string[] = []
  const operands: string[] = []
  let isOptionsEnd = false
  for (let index = 1; index < words.length; index++) {
    const word = words[index] ?? ''
    if (!isOptionsEnd && word === '--') isOptionsEnd = true
    else if (!isOptionsEnd && ['-e', '--regexp', '-f', '--file'].includes(word)) patterns.push(/f/.test(word) ? '' : (words[++index] ?? ''))
    else if (!isOptionsEnd && word.length > 1 && word.startsWith('-')) options.push(word)
    else operands.push(word)
  }
  return { options, patterns: patterns.length > 0 ? patterns : operands.slice(0, 1) }
}

// A pipeline from a listing or a credential file read prints no value when it ends in a count, or when it cuts values off
// at `=` after a grep anchored at the line start kept only `NAME=` lines: a value that runs over several lines continues on
// lines without an `=`, which the cut would print whole. Only stages that pass whole lines may come between, and nothing
// may go to a file.
const COUNT_OPTIONS = /^(?:-[a-zA-Z]*[cqlL]|--(?:count|quiet|silent|files-with(?:out)?-match(?:es)?)$)/
const counts = (words: string[]) => words[0] === 'wc' || (words[0] === 'grep' && grepParts(words).options.some(option => COUNT_OPTIONS.test(option)))
const keepsLines = (words: string[]) => {
  const options = words.slice(1).filter(word => word.startsWith('-'))
  if (words[0] === 'grep') return !grepParts(words).options.some(option => /^-[a-zA-Z]*o|^--only/.test(option))
  if (words[0] === 'sort') return !options.some(option => /^-[a-zA-Z]*o|^--output/.test(option))
  if (words[0] === 'head' || words[0] === 'tail') return !options.some(option => /^-[a-zA-Z]*c|^--bytes/.test(option))
  return words[0] === 'uniq' || words[0] === 'wc'
}
const anchoredGrep = (words: string[]) => {
  if (words[0] !== 'grep') return false
  const { options, patterns } = grepParts(words)
  // -F reads `^` literally; context, inverted and other options can pass lines the pattern did not match.
  return options.every(option => /^-[EiwP]+$|^--(?:ignore-case|extended-regexp)$/.test(option)) && patterns.length > 0 &&
    patterns.every(pattern => pattern.startsWith('^') && !pattern.replace(/\\?\([^()]*\\?\)/g, '').includes('|'))
}
// In sed's replacement `&` and `\0` put the match back, so neither may appear there.
const DROPS_VALUES = /^(?:cut (?!.*--complement)(?=.*-d ?(['"]?)=\1(?: |$))(?=.*-f ?1(?: |$))|sed (?:-[Er] )?(['"]?)s([/#|])=\.\*\$?\3[^'"\s&\\]*\3g?\2$)/
const printsNoValue = (stages: string[]) => {
  if (stages.some(writesFile)) return false
  const heads = stages.map(commandHead)
  const words = heads.map(head => shellWords(head) ?? [])
  const drop = heads.findIndex((head, index) => index > 0 && DROPS_VALUES.test(head))
  if (!words.every((stageWords, index) => index === 0 || index === drop || keepsLines(stageWords))) return false
  return counts(words.at(-1) ?? []) || (drop > 0 && words.slice(0, drop).some(anchoredGrep))
}
// The commands that only print a file, so the pipeline after them is all that decides what shows.
const PLAIN_READERS = new Set(['cat', 'grep', 'head', 'tail'])

export const secretCommand = (command: string, home: string): string | undefined => {
  // A script that prints the whole environment is printenv by another name.
  if (/\b(console\.log|print|JSON\.stringify|json\.dumps)\(\s*(process\.env|os\.environ)\s*\)/.test(withoutDataHeredocs(command)))
    return 'printing the whole environment prints secrets'
  // A python or node script that starts no process is not shell, so only the files it names in strings are checked.
  // One with a space is a path when its last part has none (`Project Backup/.env`); otherwise it is a sentence.
  const literal = scriptLiterals(command).find(word => sensitivePath(word, home, /\s/.test(word) && !/\/[^\s/]+$/.test(word) ? SPACED_PATHS : SENSITIVE_PATHS))
  if (literal) return `${literal} is a credential file`
  for (const pipeline of commandPipelines(withoutDataHeredocs(command, { dropScripts: true }))) {
    for (const [index, segment] of pipeline.entries()) {
      const head = commandHead(segment)
      const isNameOnly = () => printsNoValue(pipeline.slice(index))
      if (SECRET_COMMANDS.some(rule => rule.test(head)) && !(LISTS_ENVIRONMENT.test(head) && isNameOnly()))
        return `\`${head.split(' ').slice(0, 3).join(' ')}\` prints secrets`
      const reads = withoutProse(segment, head)
      const words = pathWords(withoutJqFilter(reads))
      const cmd = words[0] ?? ''
      if (NON_READING.has(cmd)) continue
      // cp and mv read only their sources: a credential file as the target is setup, as the source it could be copied out and read.
      const sources = cmd === 'cp' || cmd === 'mv' ? words.slice(1, -1) : words
      // A word with `|` is a search pattern's alternation (`grep -E 'a|process.env'`) or quoted shell text, so each part is checked.
      // A part that starts with a backslash is a pattern's escape (`'\\.env|env'`), not a UNC path.
      const checked = sources
        .filter((word, wordIndex) => !(SSH_CLIENTS.has(cmd) && (isKeyOption(sources[wordIndex - 1]) || /^-i./.test(word))))
        .flatMap(word => (word.includes('|') ? word.split('|').filter(part => !part.startsWith('\\')) : [word]))
      const token = checked.find(word => sensitivePath((FILE_READER.test(cmd) && CODE_ENV.test(word) ? './' : '') + withoutTrailingPunctuation(word), home))
      if (token && !(PLAIN_READERS.has(cmd) && isNameOnly())) return `${token} is a credential file`
      // A quoted sentence ends like many paths (`-m "~/.ssh/config: add a host"`), so a whole quoted word is held only to
      // the rules for paths with spaces, the ones that need it.
      const quotedPath = quotedWords(reads).find(word => sensitivePath(word, home, SPACED_PATHS))
      if (quotedPath) return `${quotedPath} is a credential file`
    }
  }
  return undefined
}

const FILE_TOOLS: Record<string, string> = { Read: 'file_path', Edit: 'file_path', Write: 'file_path', NotebookEdit: 'notebook_path' }
const LOCAL_WRITES = new Set(['Write', 'Edit', 'NotebookEdit'])

// A tag with its space removed, matched against arguments with quotes, backslashes and whitespace removed.
const EMITTED_TAG = new RegExp(`\\[secret-guard:(${[...SECRET_RULES.map(([rule]) => rule), 'secret-value'].join('|')})\\]`)

// An old_string holding a tag cannot match the file anyway, so checking every field costs nothing. Code joins a
// tag split into pieces ('[secret-guard: ''x]', "[secret-guard: " "x]", a backslash-newline, sed's \[), so the
// pieces are joined here too: JSON escapes such as \n go first, then quotes, backslashes and whitespace.
export const writesPlaceholder = (args: Record<string, unknown>) =>
  EMITTED_TAG.test(JSON.stringify({ ...args, description: undefined }).replace(/\\[nrt]/g, '').replace(/[\\'"\s]/g, ''))

const READ_HINT = 'Do not try another way to read it. Use a template such as .env.example, or ask the user to run the step and share only what is safe.'
const SEND_HINT = 'Take the secret out of the call. If the step needs it, ask the user to run it themselves.'
const WRITE_HINT = 'That would replace the real value in the file. Edit only the lines you need and leave hidden values untouched, or ask the user to make the change.'

// Module state starts over on reload; the counts are this load's.
const tally = { hidden: 0, blocked: 0, scrubOff: true }
let home = ''

export const statusText = (t: typeof tally) => {
  const light = t.blocked > 0 ? '🔴' : t.hidden > 0 ? '🟡' : '🟢'
  const parts = [t.hidden > 0 ? `${t.hidden} hidden` : 'none seen', t.blocked > 0 ? `${t.blocked} blocked` : '']
  return `${light} secrets: ${parts.filter(Boolean).join(', ')}${t.scrubOff ? ' · env scrub off' : ''}`
}

// The status light is a nicety: a host that refuses it must not fail the hook, since a failed hook is skipped.
function show($: EngineInterface) {
  try {
    $.ui.status(statusText(tally))
  } catch {
    // no status line here
  }
}

const deny = ($: EngineInterface, reason: string, hint = READ_HINT) => {
  tally.blocked++
  show($)
  return { deny: `secret-guard: ${reason}. ${hint}` }
}

const FAILED_HINT = 'Do not try another way to run it. Ask the user to run the step and share only what is safe.'
const RAN_HINT = 'The tool did run, so do not run it again. Ask the user to check its output and share only what is safe.'

// An error result is left to session.append, which scrubs every stored row. The context a later hook adds is
// scanned here on every result, since the engine docs do not say it is stored through session.append first.
function scrubOutcome<O extends ToolCallResult>($: EngineInterface, ran: O): O | { result: unknown; context: O['context'] } {
  if (ran.deny !== undefined) return ran
  const found: string[] = []
  const result = ran.isError ? ran.result : scrubDeep(ran.result, found)
  const resultHidden = found.length
  const context = scrubDeep(ran.context, found)
  if (found.length === 0) return ran
  tally.hidden += found.length
  show($)
  // Only the context changed: keep core's own result, with its ref and flags.
  if (resultHidden === 0) return { ...ran, context }
  return { result, context }
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    home = (await $.env.get('HOME')) ?? ''
    tally.scrubOff = (await $.env.get('CLAUDE_CODE_SUBPROCESS_ENV_SCRUB')) !== '1'
    show($)
    return next(e)
  })

  on('tool.call', async ($, e, next) => {
    const args = e as Record<string, unknown>

    const pathKey = FILE_TOOLS[e.tool]
    const path = pathKey ? args[pathKey] : undefined
    if (typeof path === 'string') {
      if (sensitivePath(path, home)) return deny($, `${path} is a credential file`)
      const real = (await $.fs.stat(path, { resolve: true }).catch(() => undefined))?.realPath
      if (real && sensitivePath(real, home)) return deny($, `${path} leads to a credential file`)
    }
    if (e.tool === 'Bash' && typeof args.command === 'string') {
      const reason = secretCommand(args.command, home)
      if (reason) return deny($, reason)
    }
    if (!LOCAL_WRITES.has(e.tool) && scrub(JSON.stringify(args)).rules.length > 0) return deny($, 'this call would send a secret', SEND_HINT)
    // Any tool can write a file (a shell redirect, an MCP write tool), and would put the tag on disk in place of the value.
    if (writesPlaceholder(args)) return deny($, 'this call carries a hidden-value tag', WRITE_HINT)

    return scrubOutcome($, await next(e))
  }).catch(async ($, e, next) => {
    // The engine skips a hook that fails, so without this a crash in a check would let the call run unchecked.
    if (!next.called) return deny($, `the check of this ${e.tool} call failed (${next.error.kind}), so it did not run`, FAILED_HINT)
    // Replayed: what the tool settled to, nothing runs again. A rejection passes through as the engine's own error.
    const ran = await next(e)
    const withheld = () => deny($, `the ${e.tool} output could not be scanned for secrets (${next.error.kind}), so it was withheld`, RAN_HINT)
    // A scan that overran the hook's budget would overrun this handler's shorter grace too, and past it the raw output stands.
    if (next.error.kind === 'timeout') return withheld()
    try {
      return scrubOutcome($, ran)
    } catch {
      return withheld()
    }
  })

  // Every other row: prompts the person pastes, model output, attachments, compaction summaries, error results.
  on('session.append', ($, e, next) => {
    const found: string[] = []
    const content = scrubBlocks(e.message.content, found)
    if (found.length === 0) return next(e)
    tally.hidden += found.length
    show($)
    return next({ ...e, message: { ...e.message, content } })
  }).catch(async ($, e, next) => {
    // Once called, a replay is all next can do: the row was stored as scrubbed, or the engine's refusal passes through.
    if (next.called) return next(e)
    // Only a plugin's own append can be refused, so any other row that could not be scanned keeps its place with a notice.
    if (e.door === 'note') return deny($, 'could not scan this note for secrets, so it was not stored', 'Append it again in smaller pieces.')
    const content = withheldContent(e.message.content, e.door)
    if (content === undefined) return next(e) // nothing in it a hook may change
    const stored = await next({ ...e, message: { ...e.message, content } })
    tally.blocked++
    show($)
    return stored
  })
}

type ContentBlock = { type: string; [field: string]: unknown }

// A hook may rewrite text blocks and a tool_result's content, and drop media; the engine puts every other kind back.
const MEDIA = new Set(['image', 'document'])
const isBlock = (block: unknown): block is ContentBlock => typeof block === 'object' && block !== null
const isMedia = (block: ContentBlock) => MEDIA.has(block.type) || isBinary(block)
const isBinary = (block: ContentBlock) => (block.source as { type?: unknown } | undefined)?.type === 'base64'
const REMOVED = '[secret-guard: an attachment holding a secret was removed]'

// Scans only what a hook can change. Media cannot be changed, so one that holds a key (in its text, URL, title or
// context) is replaced by a marker; base64 data holds no readable key and is not scanned.
export const scrubBlocks = (blocks: ContentBlock[], found: string[]): ContentBlock[] =>
  blocks.map((block): ContentBlock => {
    if (!isBlock(block)) return block
    if (isMedia(block)) {
      if (isBinary(block)) return block
      const rules = scrub(JSON.stringify(block)).rules
      found.push(...rules)
      return rules.length > 0 ? { type: 'text', text: REMOVED } : block
    }
    if (block.type === 'text') return scrubDeep(block, found)
    if (block.type !== 'tool_result' || block.content === undefined) return block
    return { ...block, content: Array.isArray(block.content) ? scrubBlocks(block.content, found) : scrubDeep(block.content, found) }
  })

const WITHHELD = 'secret-guard could not scan this for secrets, so it was withheld.'

export const withheldNotice = (door: string) => {
  if (door === 'prompt') return `${WITHHELD} Send it again in smaller pieces.`
  if (door === 'tool-result') return `${WITHHELD} ${RAN_HINT}`
  if (door === 'compaction') return `${WITHHELD} This was the summary of the conversation so far, so earlier context is gone. Tell the user.`
  return WITHHELD
}

// One notice in place of the row's text, one per tool result (each keeps its tool_use_id and says the tool ran), media
// dropped. Every other kind stays where it was, so a response still opens on its thinking. Undefined when nothing
// could be withheld. Content too broken to walk becomes the notice alone, since this runs when the scan already failed.
export const withheldContent = (blocks: ContentBlock[], door: string): ContentBlock[] | undefined => {
  const notice = withheldNotice(door)
  try {
    let changed = false
    let noticeShown = false
    const kept = blocks.flatMap((block): ContentBlock[] => {
      if (!isBlock(block) || isMedia(block)) {
        changed = true
        return []
      }
      if (block.type === 'tool_result') {
        changed = true
        return [{ ...block, content: `${WITHHELD} ${RAN_HINT}` }]
      }
      if (block.type !== 'text') return [block]
      changed = true
      if (noticeShown) return []
      noticeShown = true
      return [{ type: 'text', text: notice }]
    })
    if (!changed) return undefined
    return noticeShown || kept.some(block => block.type === 'tool_result') ? kept : [...kept, { type: 'text', text: notice }]
  } catch {
    return [{ type: 'text', text: notice }]
  }
}
