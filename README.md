# @openclaw/safe-guard

Auto-backup critical workspace files before agent writes, and warn when sessions end without memory updates.

## What It Does

Three hooks, zero friction:

1. `before_tool_call` — When an agent is about to `write` or `edit` a protected file, Safe Guard copies the current version to a timestamped `.bak-*` file in the same directory. The write is never blocked.

2. `after_tool_call` — Logs whether the protected file write succeeded or failed, so you have an audit trail in `gateway.log`.

3. `agent_end` — Checks if the session modified any files but never wrote to `memory/` or `MEMORY.md`. If so, it logs a warning. This catches the common case where an agent makes changes but forgets to record what it did.

## Default Protected Files

These are protected out of the box:

- `SOUL.md`
- `AGENTS.md`
- `openclaw.json`
- `MEMORY.md`
- `IDENTITY.md`
- `USER.md`
- `HEARTBEAT.md`
- `writing-prompt.txt`

## Configuration

Add extra files to protect via `openclaw.json`:

```json
{
  "plugins": {
    "entries": {
      "safe-guard": {
        "enabled": true,
        "config": {
          "protectedFiles": [
            "cron/jobs.json",
            "my-custom-config.yaml"
          ]
        }
      }
    }
  }
}
```

Extra files are merged with the defaults — you can't remove defaults, only add to them.

## Install

Copy the `safe-guard` directory into `~/.openclaw/extensions/`, then enable it:

```json
{
  "plugins": {
    "entries": {
      "safe-guard": {
        "enabled": true
      }
    }
  }
}
```

Restart the gateway to load the plugin hooks.

## How Backups Work

When `SOUL.md` is about to be written at `2026-03-22T18:30:00`:

```
SOUL.md  →  SOUL.bak-2026-03-22T18-30-00.md
```

Backups are created in the same directory as the original file. They accumulate — clean them up periodically if disk space matters.

## Logs

All activity goes to `gateway.log` with the `[safe-guard]` prefix:

```
[safe-guard] loaded v0.3.0 — protecting 8 file pattern(s)
[safe-guard] protected write detected: edit -> /path/to/SOUL.md (session: abc123)
[safe-guard] backup: /path/to/SOUL.md -> /path/to/SOUL.bak-2026-03-22T18-30-00.md
[safe-guard] protected write OK: /path/to/SOUL.md
[safe-guard] session abc123 modified 3 file(s) without writing memory. Files: foo.md, bar.md, baz.md
```

## Design Decisions

- Never blocks writes — backup only. If you want blocking behavior, fork and return `{ block: true }` from `before_tool_call`.
- Per-session state tracking is in-memory and cleaned up on `agent_end`. No persistence needed.
- `exec` commands are checked best-effort by scanning the command string for protected file names. This catches `cp`, `mv`, `rm` targeting known files but won't catch indirect references.

## License

MIT
