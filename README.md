# claude-plugins

Plugins for Claude Code.

## Output styles

An output style changes how Claude writes its replies. It is text only: nothing runs, and it costs no extra model calls. Pick it with `/config` after installing.

| Plugin | What it does |
|---|---|
| [grounded](plugins/grounded) | Replies open with the answer, keep every figure, do the next step when Claude can, and say what was checked |

## Skills

A skill is a set of instructions Claude loads when your request matches its description. Text only: nothing runs, and it costs no extra model calls.

| Plugin | What it does |
|---|---|
| [working-method](plugins/working-method) | Four skills for how Claude works: hard multi-step tasks, CLAUDE.md upkeep, surviving a usage limit, git worktrees |
| [frontend](plugins/frontend) | Two skills for UI work: design a screen with HTML mockups before building it, then build, audit the task flow and check it in a browser (bundled Playwright checker, which runs only when Claude runs it) |

## Session plugins

These run code inside Claude Code and change how a session behaves: when it compacts, what it shows you after a prompt.

| Plugin | What it does | Adds | Model calls |
|---|---|---|---|
| [compact-timing](https://github.com/lbzepoqo/compact-timing) | Compacts at task boundaries instead of at a fixed token count | A `mark` tool for the model, a toast when a compaction is skipped or fails | None besides the compaction it triggers |
| [compact-timing-code-mode](https://github.com/lbzepoqo/compact-timing#code-mode) | compact-timing for Code Mode, which stays on: the model sets the mark with a skill. Enable only one of the two | A `mark` skill for the model | None besides the compaction it triggers |
| [skill-hints](plugins/skill-hints) | Shows which installed skill fits each prompt you type | Toast, status line, `/skill-hints` pane | One Haiku call per prompt |
| [secret-guard](plugins/secret-guard) | Hides API keys and private keys before Claude reads them, and blocks credential files and commands that print secrets (fork of arasovic/claude-code-mods) | Status light under the prompt | None |
| [quality-nudge](plugins/quality-nudge) | Reminds Claude to run code-review after a commit no review saw (30+ code lines, or any guard code) | A note in the commit's tool result | None |
| [topic-nudge](plugins/topic-nudge) | Reminds you to `/clear` when a prompt starts a different topic | Toast | One Haiku call per prompt after the first |
| [auto-effort](plugins/auto-effort) | Raises a turn's effort above the session's level when the request needs it, so you can leave the session at medium | Status line | One Haiku call per prompt |
| [memory-hints](plugins/memory-hints) | Points Claude to the saved memory notes that match each prompt you type | A note in the prompt's context | None |
| [plugin-updates](plugins/plugin-updates) | Tells you when installed plugins or copied skills fall behind upstream, without updating them | Status line, toast, `/plugin-updates` list | None |

## MCP servers

Local MCP servers shared across harnesses (Claude Code, Codex, Antigravity via T3 Code).

| Server | What it does | Tools | Model calls |
|---|---|---|---|
| [session-memory](mcp/session-memory) | Incremental `bun:sqlite` + Porter FTS5 + structured `sessions` index over immutable Claude Code, Codex, and Antigravity transcripts across `pc-wsl`, `pc-windows`, and `squad-host` | `search_sessions`, read-only `query_memory` (SQL), `read_session` | None |

session-memory replaced the session-search plugin, which was removed on 2026-12-03. An installed copy of session-search keeps working but gets no more updates; uninstall it with `claude plugin uninstall session-search@lbzepoqo`.

## Install

```sh
claude plugin marketplace add lbzepoqo/claude-plugins
claude plugin install <plugin>@lbzepoqo
```

Restart Claude Code after installing. Each plugin works on its own; install only the ones you want.

## Developing

Each plugin's `tsconfig.json` reads the Claude Code API types from its `.claude-plugin/types/` (gitignored). Claude Code rewrites them only when an interactive session loads the plugin; `claude -p` and `claude plugin test` leave them as they are. After a Claude Code update, start one in the plugin's folder and quit before typechecking, then check that the first line of `.claude-plugin/types/claude-code/index.d.ts` names the version `claude --version` prints. A folder Claude Code does not trust yet stops at the trust prompt instead.

```sh
cd plugins/<plugin>
tmux new -d -s types 'claude --plugin-dir .'; sleep 5; tmux kill-session -t types
head -1 .claude-plugin/types/claude-code/index.d.ts
```
