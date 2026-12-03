# session-search

Claude Code keeps every session as a transcript under `~/.claude/projects`, but a new session cannot see them. When you ask "what did we decide about X last week?", Claude has to guess, or you have to find the session yourself.

This plugin gives Claude two tools over those transcripts, and over the ones Codex and Antigravity write on the same machine:

- `search_sessions` finds past sessions on this machine that mention your words. It lists first the sessions whose own prompts (typed, or relayed by T3 Code) hold the most of your words, then the newest. Messages a program sent in your place (a plugin's note, a finished task's report, T3 Code's restart note), a subagent's turns and a command you ran yourself do not count as prompts. They are still searched, and their snippets say what they are. Each session comes with its id, the dates of its matches, folder, first prompt and up to 3 short snippets.
- `read_session` shows the messages of one session around a line, timestamp or snippet from a search result, 300 characters each.

Nothing is indexed, summarized or loaded at session start. Each search reads the raw transcripts when Claude calls it.

## How it works

- It searches these folders when they exist: Claude Code's `~/.claude/projects` (or `$CLAUDE_CONFIG_DIR/projects`), Codex's `~/.codex/sessions` and `~/.codex/archived_sessions` (or under `$CODEX_HOME`), and Antigravity's `transcript_full.jsonl` files under `~/.gemini/antigravity-cli` and under `~/.t3/userdata/providers/antigravity` (Antigravity run inside [T3 Code](https://github.com/pingdotgg/t3code)). Results from Codex and Antigravity are marked with the agent's name. Antigravity transcripts record no working folder, so a `project` filter leaves them out. Older Codex transcripts carry no time on their messages: their snippets show only a line, and the session's date comes from its file name. A T3 Code handoff summary that opens a session is not searched as a prompt.
- `search_sessions` runs `rg` (ripgrep) or, when that is missing, `grep` over every `*.jsonl` transcript, including subagent transcripts, and parses only the lines that match. A query is words that must all occur somewhere in one session, a `"quoted phrase"`, or a `/regex/`. A regex is first run over the raw JSON lines, so `^`, `$` and line breaks inside it match nothing; words are the surer form. A query with another `/` inside, such as `/etc/nginx/`, is a path and searched as words; write `\/` for a slash inside a regex. Lookaround and backreferences work with both rg and grep. Optional filters: `project` (a folder prefix or name), `since` (a date, `7d` or `12h`), `limit` (10 by default, at most 50).
- Your prompts, Claude's replies and tool inputs (the commands and paths) are searched. Tool output is searched only with `includeResults`, since logs and file dumps mention almost everything. Text that Claude Code adds to a prompt (skill and hook text, system reminders, local command output) is not searched, nor the instructions, attachment lists and notes Codex, Antigravity and T3 Code wrap around one. A command you ran yourself (with `!` in Claude Code or Codex) counts as a tool call, its output as tool output. A prompt that T3 Code passed on from another agent or a scheduled task is shown as `relayed by T3 Code`, not as yours.
- The current session is left out.
- Each snippet shows the time of its message and its line in the transcript, such as `[2026-11-25T01:01:20.123Z L45 user]`; `read_session` takes either or both back as `around`. The line points at the very message even when several share a time. A subagent's snippet shows only its time.
- `read_session` finds its place with the same search tool, so a 300 MB transcript is never read whole; given a line without a time, it reads the transcript from the start up to that line. It shows the records the way the continue-session skill in [this gist](https://gist.github.com/Tomcc/b7b0f348b1628ad94bdef918e449b330) does: each message's text, and each tool call's command or path, joined and cut at 300 characters. Tool output is not shown. Given only a time, it starts at the first message with that time, so when several share one (Antigravity records times to the second) the `>` mark can land on an earlier one; the line avoids that.
- Secrets in the output are replaced with a tag naming the kind of secret, using the patterns of the [secret-guard](../secret-guard) plugin.

## Options

`extraRoots` (default empty): more transcript folders, separated by `;`. Use it to search the sessions of your other OS too: `/mnt/c/Users/<you>/.claude/projects` from WSL, or `\\wsl.localhost\Ubuntu\home\<you>\.claude\projects` from Windows, and the same OS's `.codex/sessions`, `.codex/archived_sessions` and `.t3/userdata/providers/antigravity` if you use those agents there. A folder's format is told from its file names, so any of them works here.

`loadTools` (default false): put both tools in every request instead of behind tool search.

```sh
echo '{"extraRoots": "/mnt/c/Users/me/.claude/projects"}' | claude plugin configure session-search@lbzepoqo --values-stdin
```

## Cost

No model calls. Behind tool search (the default), the two tool names add about 50 tokens to each request; with `loadTools` the full definitions add about 500 (measured as the change in a request's input tokens). Results are capped: a search shows at most 3 snippets of about 200 characters per session, and `read_session` at most 11 messages of 300 characters by default. Measured: a 10-session search result was 8,700 characters and a default `read_session` result 3,100 (roughly 2,200 and 800 tokens).

Search time on my machine, measured through Claude Code with the files already in the OS cache (runs repeated back to back; a cold first run was not measured):

| Where | Transcripts | Searcher | Time |
|---|---|---|---|
| Windows, own sessions | 140 (about 150 MB) | rg | 0.1 s |
| WSL, own sessions | 891 (1.6 GB) | grep | 1.0 s; 3.0 s for a word in 145 sessions |
| WSL, plus Windows sessions over `/mnt/c` | 1,031 | grep | 2.5 to 2.7 s |
| Windows, plus WSL sessions over `\\wsl.localhost` | 1,031 | rg | 7.2 to 7.4 s |

Reading WSL files from Windows is the slow case; from WSL, both sets take 2.5 s. No index is needed at this size.

Later, with 1,637 Claude Code transcripts (2.4 GB) in WSL, the `grep` scan that finds matching lines took 1.1 s for a rare word, timed on its own; adding 350 Codex and 183 Antigravity transcripts (about 450 MB) raised it to 1.35 s. A search for several common words takes longer, since each matching line is parsed: 7.8 s for four words found in hundreds of sessions.

Requires `rg` or GNU `grep` on the PATH (macOS's grep lacks the options used). Windows has no `grep` on the PATH by default; install ripgrep (`winget install BurntSushi.ripgrep.MSVC`).

## In daily use

I asked 11 questions about my own past sessions of the last four weeks in plain words, such as "Find the session where we got rid of that ban list" or "Did we ever look at that project to see if it clashes with my setup?" (with the real names), through `claude -p` with Haiku and only these two tools. Each answer had to end with the id of one session. In all 11 it was the session I had in mind, after 1 to 6 tool calls and 12 to 31 seconds; in 9 Claude also read part of it.

These are the easy case: I wrote each question from a session's first prompt, so the question shares words with it. There is no semantic search, so a question in words the session never used is found only when Claude guesses words the session did use.

The hard case, measured with version 0.2.0: 12 questions about Claude Code, Codex and Antigravity sessions from Windows and WSL on one PC (about 2,200 transcript files), each written so that none of its telling words appears anywhere in the target session, for example "smurf detection" for a session that says "alt account" instead. All 12 ran from WSL, with a copy of the Windows transcripts on WSL's own disk. Same setup otherwise: Haiku, these two tools, one session id per answer.

- 6 answers named the target, after 7 to 16 tool calls and 44 to 82 seconds. Haiku got there by trying other words until one hit.
- 2 named a different session that had the same first prompt (the same task run twice), after 2 to 4 tool calls and 27 to 33 seconds.
- 4 missed. In none of them did the target appear in any result. In three, none of Haiku's 10 to 18 searches used a word the session contains (one of those questions also described its session poorly). In the fourth, Haiku did try the right word, but 123 sessions contained it because a hook writes it into many sessions, and the target was not among the newest ones shown.
- All 12 runs cost about $0.10 in total.

## Install

```sh
claude plugin marketplace add lbzepoqo/claude-plugins
claude plugin install session-search@lbzepoqo
```

Restart Claude Code.

## Develop

```sh
claude plugin validate .
claude plugin test .
```
