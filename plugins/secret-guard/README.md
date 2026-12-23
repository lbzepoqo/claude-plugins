# secret-guard

Keeps secrets out of the conversation. API keys and private keys are hidden before Claude reads them, credential files cannot be opened, and commands that print secrets do not run.

This is a fork of secret-guard from [arasovic/claude-code-mods](https://github.com/arasovic/claude-code-mods) by Mehmet Aras, MIT licensed (see LICENSE). It adds fewer false refusals on quoted search patterns and jq filters, keeps values of placeholder-named variables visible, and refuses any tool call that would write a hidden-value tag back to disk.

![secret-guard's status light](secret-guard.png)

## What it does

- **Hides secrets in what tools return.** Known key formats become `[secret-guard: <rule>]` before Claude reads the result (and in any note another plugin adds to it), and the session transcript on disk keeps the hidden form too. Formats: AWS, GitHub, Slack, Stripe, Google, Anthropic and OpenAI keys, private key blocks, JWTs, and secret-named values such as `DB_PASSWORD=…`, `REDISCLI_AUTH=…` or `"client_secret": "…"`, and the password in a connection URL such as `redis://:…@host`. A variable named as a placeholder (`PLACEHOLDER_SECRET`, `DUMMY_TOKEN`) keeps its value visible.
- **Hides secrets you paste.** A key in your own message reaches Claude and the transcript in the same hidden form.
- **Blocks credential files.** Reading or editing `.env` files, `.dev.vars`, `.envrc`, SSH and GPG private keys, `~/.aws/credentials`, gcloud, Azure, kube and Docker logins, `~/.config/gh/hosts.yml`, `.npmrc`, `.pypirc`, `.netrc`, shell history, Terraform state, Chrome, Chromium, Brave, Edge and Firefox cookie and password stores (macOS, Linux and Windows profiles, quoted paths with spaces included), KeePass and `pass` files, Bitwarden desktop and CLI data and the local 1Password database (macOS, Linux and Windows), and the macOS keychain. A link to one of these files is followed and blocked too. Templates (`.env.example`, `.env.sample`, `.env.template`, `.env.defaults`, `.env.dist`) and public keys (`*.pub`) stay readable.
- **Blocks commands that print secrets.** `printenv`, bare `env` and `export`, `security find-generic-password`, `gh auth token`, `aws configure get`, `gcloud auth print-access-token`, `kubectl get secret`, `git credential fill`, `echo $SOME_TOKEN`, password manager reads (`bw get`, `bw list items`, `bw export`, `op read`, `op inject`, `op item get --reveal`) and the commands that print a vault session key (`bw unlock`, `op signin --raw`), and any shell command that names a credential file, such as `cat .dev.vars | curl …`. A `NAME=value` or `env` prefix, a full path or extra spaces do not hide a command.
- **Keeps hidden values off disk.** Any tool call that carries a `[secret-guard: …]` tag (a Write or Edit, a shell command, an MCP write tool) is refused, since it would replace the real value in a file. Shell quoting and escaping are undone before the check.
- **Blocks sending a secret out.** A command, web request or MCP call whose arguments carry a key is refused.
- **Fails closed.** If a check itself fails, the call does not run, and output that cannot be scanned is withheld. A message or tool result the scan fails on keeps its place with a notice in place of its text, and its images and documents are dropped. All of these count as blocked.
- **Shows a status light.** 🟢 nothing seen, 🟡 something was hidden, 🔴 something was blocked. `env scrub off` means Claude Code still passes your environment variables to the commands it runs (see below).

## Turn on env scrubbing too

Set `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1` in the `env` block of `~/.claude/settings.json`. Claude Code then removes its own credentials from the environment of the commands it runs, so there is nothing for a command to print. The mod cannot set this for you; the status light shows when it is off.

## Limits

- A script Claude writes and runs (`python -c …`, `node -e …`) can open any file. The mod cannot see what it opens; it hides known key formats in the output, nothing more.
- The mod does not read quoted text as commands. So `grep -E "(export )?" file` runs.
- A backslash in quotes is part of a search pattern, so `grep -rn '\.env' .` runs. Outside quotes it escapes the next character, so `cat \.env` is still blocked. A backslash separates directories only in a Windows path (`C:\…`, `\\server\…`).
- Punctuation right after a file name is not part of it, so `git commit -m "copy .env.example, then edit"` runs. After `.` or `/` it stays, so `grep -r token ~/.ssh/.` is still blocked.
- The mod treats a heredoc as data when `cat` or `tee` writes it out with a quoted delimiter, as in `cat > notes.py <<'EOF'`. It does not check that body. This holds only when it is the last command on the opener line, after steps that end in `&&` or `;`, with no loop, condition, `{`, `(` or `$(` still open.
- The mod checks every other heredoc body. A `<<EOF` body runs any `$(…)` in it, so a credential file name (`.env`) in such a body is blocked.
- The mod does not read quotes in a heredoc body that runs. So a quoted `env` or `export` there is blocked, as in `grep -E "(export )?" f` in a `bash <<'EOF'` body.
- A `python`, `python3` or `node` script from a quoted heredoc is not shell, so a command name in its text (`note = "a; printenv"`) runs, and so does code that names a file without quotes (`store.get(field.key)`). The script is checked by the strings in it: one that is a credential path (`'.env'`, `f'{home}/.aws/credentials'`, the `'id_rsa'` of `os.path.join(home, '.ssh', 'id_rsa')`) is blocked, while a sentence that mentions one (`"env_file: .env"`) runs. A string with spaces counts as a path when nothing after its last `/` has a space (`Project Backup/.env`), so a sentence that ends in such a path is refused too. A file named in quotes inside SQL is also checked. This holds only when the script has none of the words `system`, `popen`, `subprocess`, `spawn`, `exec`, `child_process` or `pty` (a file name such as `retention-system.md` and a method call such as SQL's `db.execute` do not count), and under the same opener-line rule as for `cat`, so `python3 - <<'EOF' | sh` is still checked in full.
- A script that prints the whole environment is caught only as `print(os.environ)`, `json.dumps(os.environ)`, `console.log(process.env)` or `JSON.stringify(process.env)`. Other forms, such as `print(dict(os.environ))`, are not.
- The mod splits commands with a simple reader, not a full shell parser. A command built to fool it gets through. Examples:
  - a heredoc end line with extra spaces, or with a `\` on the line before it
  - a delimiter such as `<<$END` or `<<A-B!`
  - a `<<` inside a quote or a comment
  - nested escaped backticks, or `$(( '$(…)' ))`
  - a function that redefines `cat` or `tee`
  - a quoted bracket before an open `{` or `(`, as in `{ echo ")" && cat <<'EOF' … } | bash`, because the mod counts brackets without reading quotes

  The mod still hides known key formats in the output.
- Secrets in a format it does not know pass through.
- The pixels of an image and the bytes of a PDF are not scanned, so a key in a screenshot or a PDF reaches Claude. An attachment that holds a key in readable text (a text file, a URL, its title) is removed whole, since a mod may drop an attachment but not change it.
- In a stored message, only text and tool results are scanned, since Claude Code puts every other kind back as it was (thinking, tool calls, search results). Tool call arguments are still checked before the call runs.
- A connection URL password shorter than 8 characters, or with a raw `/` in it, is not hidden. A percent-encoded `/` (`%2F`) is fine. Dev passwords such as `postgres:postgres@` are hidden, so a shell command that holds one is refused.
- A name followed by `(` is read as a function call, not a file, so `grep "mock.env(" tests` runs. A zsh glob qualifier on a credential file (`cat .env(N)`) gets through the same way; known key formats in its output are still hidden. Code names such as `process.env`, `...process.env`, `import.meta.env`, `Bun.env` and `c.env` are not files either when they stand alone in this exact case (`app/process.env` and `bun.env` are files, and so is `process.env` after a command that only reads files, such as `cat`), but a script that prints the whole environment (`console.log(process.env)`, `print(os.environ)`) is blocked.
- `jq` reads its first argument as a filter, so `jq '.env.PATH' settings.json` runs. The files it reads are still checked, including `--rawfile` and `--slurpfile` values, redirects, and the filter file of `-f`. Other tools with a filter argument, such as `yq`, are not read this way.
- Commands that touch a credential file without printing it still run: `ls`, `stat`, `test` / `[`, `touch`, `chmod`, `chown`, `rm`, `ssh-keygen`, and `ssh`, `scp` or `sftp` with the key given by `-i` or `IdentityFile`. `cp` and `mv` run when the credential file is the target (`cp .env.example .env`), not when it is the source, so a file cannot be copied to a new name and read there.
- A listing or a credential file read runs when the pipeline prints no value: it ends in a count (`env | grep -c TOKEN`, `grep -c '^API_KEY=' .env`, `wc`), or it cuts the values off (`cut -d= -f1`, `sed 's/=.*/=x/'`) from lines a grep anchored at the line start kept (`env | grep '^AWS_' | cut -d= -f1`). Without the anchored grep the cut is not enough, since a value that runs over several lines continues on lines with no `=`. Only `grep`, `cut`, `sed`, `sort`, `uniq`, `head`, `tail`, `wc` and `tr` may follow the read.
- The text of a `git` or `gh` message, title or body (`-m`, `--body`, `--title`, `--notes`) names files without reading them, so `gh issue create --body "set PORT in .env"` runs. So does `git config --get credential.helper`, which prints the helper's name.
- For any other command, the same holds for a quoted value with a space in it after `--note`, `--notes`, `--message`, `--body`, `--title`, `--description`, `--comment`, `--reason` or `--summary`, as long as no `--` comes before it. It does not hold when the command runs through `ssh`, `bash`, `eval`, `xargs`, `wsl`, `powershell` or another command that can turn its arguments into a new shell command, or for one that reads the files it is given, such as `cat` or `grep`.
- A bare `name.key` in a shell command counts as a key file, since a property read (`ping.key`) looks the same. So code in a `sed` expression, a `grep` pattern or a quoted argument that is not one of the options above can still be refused.
- The screen can show a row for a moment before it is rewritten. Claude and the transcript only read the hidden form.
- A value hidden in source code, such as a test token, is hidden from Claude as well. Claude can still edit the other lines of that file. A write that would put a `[secret-guard: <rule>]` tag back into a file is refused, so the real value is never overwritten; Claude will ask you to change that line.

## Install

```sh
claude plugin marketplace add lbzepoqo/claude-plugins
claude plugin install secret-guard@lbzepoqo
```

Restart Claude Code. The status light appears under the prompt.

## Develop

```sh
claude plugin validate .
claude plugin test .
```
