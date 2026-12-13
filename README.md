# ptero-mcp

A local [MCP](https://modelcontextprotocol.io) server that lets Claude Code help maintain Minecraft servers on a
[Pterodactyl](https://pterodactyl.io) panel, through the panel's **Client API** only (`ptlc_` keys). It reads
status, logs and configs, finds plugin updates from boot messages, installs addons from Modrinth, Hangar,
SpigotMC (plus NuVotifier and EssentialsX from their official GitHub releases, and EssentialsX dev builds on request), and makes guarded, audited changes. See [CLAUDE.md](CLAUDE.md) for every guardrail.

## Setup

Needs Node 22.18 or newer.

```bash
git clone https://github.com/toxiicxmonster/ptero-mcp
cd ptero-mcp
npm install        # also builds dist/
```

**API key:** in the panel, open *Account → API Credentials* and create a key. Best practice is a key for a
**subuser** that has only the permissions you want Claude to have, not your admin account.

**Settings** come from environment variables, or from a settings file
(`%APPDATA%\ptero-mcp\config.json` on Windows, `~/.config/ptero-mcp/config.json` elsewhere, or `$PTERO_MCP_CONFIG`).
Environment variables win. See [.env.example](.env.example) for all of them:

| Variable | Meaning |
|---|---|
| `PTERO_URL` | Panel URL (https) |
| `PTERO_CLIENT_KEY` | The `ptlc_` key |
| `LIVE_SERVER_ID` | Short ID of the live server (from its panel URL) |
| `STAGING_SERVER_ID` | Optional, recommended: a copy to try changes on first |
| `READ_ONLY` | `true` (default) registers read-only tools only |
| `ALLOW_READ_SERVER_PROPERTIES`, `ALLOW_EDIT_SERVER_PROPERTIES` | Owner switches for `server.properties` |
| `LOCAL_UPLOAD_DIR` | Optional absolute folder on your PC: turns on `upload_plugin` for jars you download yourself |

## Add it to Claude Code

Read-only (safe default):

```bash
claude mcp add ptero -s user -e PTERO_URL=https://panel.example.com -e PTERO_CLIENT_KEY=ptlc_... -e LIVE_SERVER_ID=abcd1234 -- node /path/to/ptero-mcp/dist/src/index.js
```

Maintenance (write tools; every live change still needs `confirm: true`):

```bash
claude mcp add ptero-maint -s user -e PTERO_URL=https://panel.example.com -e PTERO_CLIENT_KEY=ptlc_... -e LIVE_SERVER_ID=abcd1234 -e READ_ONLY=false -- node /path/to/ptero-mcp/dist/src/index.js
```

On Windows use the full path, e.g. `node C:\Users\you\ptero-mcp\dist\src\index.js`.

## Dashboard

A local web page for the settings file, the live console and console input:

```bash
npm run dashboard        # or: ptero-mcp-dashboard [--port 8765] [--open]
```

On Windows you can double-click `Dashboard.bat` instead: it installs dependencies on the first run, rebuilds, starts the
dashboard and opens it in your browser. Close its window to stop it.

Open the link it prints (it carries a per-run access token). It listens on 127.0.0.1 only. The API key and Discord
webhooks are never shown; leave those fields blank to keep them. Console commands follow the same blocklist as
`send_command`, are refused in read-only mode, and are written to the audit log. Claude Code picks up saved settings at
its next start; values passed with `claude mcp add -e ...` override the file.

**Discord** (Settings → Discord): two webhooks. The **staff / dev** webhook (`updates.discordWebhook`) gets
`check_updates` reports and dev posts. The **public updates** webhook (`updates.publicWebhook`) only ever gets posts a
person or Claude writes on purpose, never automatic reports; the two must be different URLs. The **Post update** tab
sends a message to either channel (mentions disabled, long text split). With either webhook set and read-only off,
Claude gets `post_update` (`channel: dev | public`, preview first, then `confirm: true`).

**Max writes per MCP session** (`MAX_WRITES_PER_SESSION`, default 20) caps how many changes Claude can make before the
MCP server restarts. Set a number up to 500, or `unlimited` to remove the cap. Every other guardrail (confirm on live,
backups before addon changes, the command blocklist, the audit log) still applies.

**Forced backups** (`BACKUP_POLICY`): installs, uploads, updates, removals, restarts and promotions take a full panel
backup first. `every-change` (default) backs up before each one; `once-per-session` backs up before the first change per
server in each MCP session; `off` takes none. **Rotate when full** (`BACKUP_ROTATE=true`, default off) deletes the oldest
unlocked backup when the panel's backup cap is full, so the forced backup can still run; locked backups are never deleted.
Every result says whether a backup was taken, skipped or rotated. Note that Pterodactyl also rate-limits backups (by
default 2 per 10 minutes).

## Tools

Read-only: `server_status`, `list_backups`, `detect_platform`, `tail_logs`, `diagnose_errors`, `list_addons`, `list_files`, `read_file`,
`check_updates`, `diff_staging_vs_live` (with staging).

Shared checklist (always registered, even with `READ_ONLY=true`; changes only a local file): `notes_list`,
`notes_add`, `notes_update`. Goals, tasks and decisions live in `notes.json` next to the settings file (or
`$PTERO_MCP_NOTES`), so they survive between Claude sessions. You edit the same list in the dashboard's
**Notes** tab. Claude can check items off and archive them but cannot delete them; only the dashboard deletes.

Bug reports (only when the owner sets `BUG_REPORTS_FILE`, or `bugReportsFile` in the settings file, to a `.jsonl`
file on the server with one report per line, each with an `id`): `bug_reports` returns reports not pulled before and
adds them to the checklist (section "Bug reports"). It only reads the server; the "seen" cursor is kept locally.

Write (only with `READ_ONLY=false`): `send_command`, `write_file`, `set_server_property`, `install_addon`,
`update_addons`, `remove_addon`, `backup_then_restart`, `promote_file` (with staging), `upload_plugin` (with
`LOCAL_UPLOAD_DIR`: a plugin jar from that folder whose SHA-256 matches the hash you give, for plugins that are
not on Modrinth/Hangar/SpigotMC or not listed for your Minecraft version).

`backup_then_restart` always warns players first when anyone is online: a 30-second warning in chat, then a
10-second countdown.

Every attempted, previewed, refused, completed and failed change is logged to `audit.jsonl`.

## Development

```bash
npm test           # mock panel only: tests never reach a real panel or marketplace
npm run typecheck
npm run probe      # read-only API discovery against staging (see docs/pterodactyl-api.md)
```
