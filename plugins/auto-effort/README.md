# auto-effort

Leave the session at medium effort and let each request decide whether it needs more. Before a turn starts, the plugin asks Haiku how hard your request is. A hard one runs at high, and a very hard one at xhigh. Routine requests stay at the session's level.

| Haiku's answer | The turn runs at | Requests like |
|---|---|---|
| routine | the session's level | questions, lookups, status checks, running a command, small or mechanical edits |
| hard | high | changes across several files, debugging an unclear failure, a code review, a design with trade-offs |
| very hard | the **Highest level** setting, xhigh by default | a bug earlier attempts did not fix, security-sensitive changes, architecture across systems |

It reads requests sent from the terminal, the phone app or an Agent SDK host such as T3 Code. Slash commands, background-task notices and messages from other sessions are not read.

The status line shows `effort: high (auto)` while a turn runs above the session's level.

## What it never does

- It never lowers a level: the effort you set is the floor. Set the session to high and only very hard requests go higher.
- It never goes past the **Highest level** setting (`ceiling`, default `xhigh`). Set it to `max` to run very hard requests at max, or to `high` to keep every raised turn at high.
- It leaves subagents alone: they keep the effort their definition or caller gives them.

## When it decides

Once per turn, before the turn's first request. Claude Code ignores a change of effort on the later requests of a turn (the ones that carry tool results), so a turn keeps the level it started with. Measured on Claude Code 2.1.332 with Opus 5.5:

- A turn raised to max at its first request thought as much as a session started at max (about 2,300 output tokens against 600 at medium on the same question).
- Changing the level between turns kept the prompt cache: each turn read the whole earlier conversation from the cache and wrote only its new messages.

Short replies such as "yes, go on", and turns that a background task or a scheduled trigger started, keep the level of the last request Haiku judged. `/clear` and a new session start again at the session's level.

If Haiku fails, names no level, or takes longer than 4 seconds, the turn runs at the session's level. A request another plugin blocks is never sent to Haiku, and Haiku reads a request as the other plugins left it, for example with a secret masked.

## Cost

At most one Haiku call per turn that a request of yours starts, which reads the request cut to 1,500 characters and the previous one cut to 300. Short replies are not sent. A request typed while a turn runs is sent only if it starts a turn of its own: Claude Code may hand it to the running turn instead, and then it keeps that turn's level. The plugin can't tell a request you typed in an Agent SDK host from one the host wrote itself, so in T3 Code both are read. The turn's first request waits for it, up to 4 seconds; in testing Haiku answered in under a second. Measured with Claude Code's own cost estimate, one call costs about $0.00007 for a typical request and about $0.0002 at the longest, so 1,000 requests come to roughly $0.07 to $0.20. On a Claude subscription that counts toward your plan's usage, not a bill. A raised turn costs what that effort level costs, which is far more than the Haiku call. A turn you didn't start, such as a background task's notice or another session's message, keeps the level of your last request.

It does not save usage compared with running at high all the time. In a test of 8 tasks at each level (Opus 5.5, November 2026), routine requests cost about the same at medium and high (2% apart), while xhigh cost about 1.8 times as much as high on hard ones. With the default ceiling (xhigh) that comes to about 9% more than always high; with the ceiling at high, about the same. What it buys is xhigh on the requests that need it without running every turn there.

## Install

```sh
claude plugin marketplace add lbzepoqo/claude-plugins
claude plugin install auto-effort@lbzepoqo
```

Restart Claude Code.

## Develop

```sh
claude plugin validate .
claude plugin test .
```
