# session-memory (MCP server)

Local 3-tier SQLite + FTS5 agent memory engine over your immutable Claude Code, Codex, and Antigravity session transcripts across `pc-wsl`, `pc-windows`, and `squad-host`.

## Architecture

- **L0 (Hot Cache):** Stays in your working context (`compact-timing` pointer mode, `AGENTS.md`, `PROJECTS.md`, GitHub issues).
- **L1 (Index + Information Scent):** Disposable local SQLite database (`~/.cache/session-memory/index.sqlite`) built incrementally by `(path, mtime, byte_offset)` using `bun:sqlite` with Porter-stemmed BM25 FTS5 (`events_fts`, `sessions_fts`) and a zero-LLM `sessions` metadata table (`title`, `last_prompt`, `project`, `files_touched`, `tools_used`, `commands_sample`, `error_count`).
- **L2 (Immutable Event Log):** The raw `.jsonl` transcripts on disk (live folders + `D:\agent-logs`), never modified. Deleting the SQLite DB and running `bun run index` reproduces the index identically.

Parses Claude/Codex/Antigravity transcripts with `src/transcripts.ts` (moved from the retired session-search plugin) and scrubs every indexed row, SQL result, and raw-log read with `src/redact.ts`, a copy of `secret-guard`'s patterns.

## Tools

| Tool | What it does |
|---|---|
| `search_sessions` | Porter-stemmed BM25 search with automatic quorum fallback for reworded queries, plus `agent`, `machine`, `project`, `since`, and `role` filters. Returns ranked sessions with `[ts L<line> role]` pointers |
| `query_memory` | Read-only SQLite `SELECT` / `WITH` queries over `sessions`, `events`, `events_fts`, and `sessions_fts` (`readonly: true`, `PRAGMA query_only = ON`, `PRAGMA trusted_schema = OFF`, row/cell/output caps) |
| `read_session` | Streams exact messages around a line (`L<n>`), timestamp, or snippet directly from the immutable raw `.jsonl` file on disk |

## Usage

```sh
cd mcp/session-memory
bun run index             # incremental sync
bun run index --rebuild   # drop and rebuild from raw logs
bun run stats             # session/event counts by machine and agent
bun test                  # unit, secret-redaction, SQL safety, and MCP tests
bun run typecheck         # strict TypeScript check
```

## Configuration

- `SESSION_MEMORY_DB`: override SQLite database path (default `~/.cache/session-memory/index.sqlite`).
- `SESSION_MEMORY_ROOTS`: override transcript roots (`machine=path;machine=path`).
- `SESSION_MEMORY_WIN_USER`: Windows username when reading `/mnt/c/Users/<user>` from WSL (default `serge`).
