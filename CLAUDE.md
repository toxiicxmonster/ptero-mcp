# ptero-mcp: notes for Claude Code sessions

A local stdio MCP server (TypeScript, Node ≥ 22.18) that lets Claude help maintain Minecraft servers on a
Pterodactyl panel through the **Client API** (`ptlc_` keys only). Built for public use: never hardcode a
panel URL, server ID, server name or platform. Runtime deps are only `@modelcontextprotocol/sdk` and `zod`.
Do not add frameworks or other dependencies.

## Layout
- `src/config.ts`: env config, fails fast. `READ_ONLY` defaults to true. `STAGING_SERVER_ID` is optional.
- `src/api.ts`: fetch wrapper: timeouts, retry on 429 (any method) and 5xx (GET only), secret redaction.
- `src/panel.ts`: one method per panel endpoint (see `docs/pterodactyl-api.md`), backup-and-wait, console websocket.
- `src/guards.ts`: **all guardrails**: path allowlists, protected paths, command blocklist, config-secret
  redaction, write cap, power cooldown, audit log.
- `src/tools.ts`: tool definitions. Every mutation goes through `mutate()`.
- `src/platform.ts`, `src/addons.ts`, `src/zip.ts`, `src/diagnose.ts`, `src/marketplace.ts`: detection, jar
  metadata, log analysis, and Modrinth/Hangar.
- `src/install.ts`: install planning (read-only) and applying it (write), shared by `install_addon`,
  `update_addons` and the dashboard.
- `src/updates.ts`: update checks **from boot messages** (Paper/plugins/mods log "new version available" at
  startup). It finds the last boot's log by reading `latest.log`, else listing `logs/` once (Pterodactyl 2.0
  answers HTTP 500 for missing files, so probing names is slow), and classifies each notice: a Modrinth/Hangar
  link or a SpigotMC resource link means auto; BuiltByBit/Polymart means manual and PAID; other SpigotMC links
  mean manual and maybe premium; no link falls back to an exact Modrinth match by jar hash.
- `src/settings.ts`: settings file (`%APPDATA%\ptero-mcp\config.json` or `~/.config/ptero-mcp/config.json`,
  or `$PTERO_MCP_CONFIG`). Environment variables override it. It holds the update overrides and the Discord webhooks.
- `src/notify.ts`: Discord webhook summaries.
- `src/notes.ts`: the shared checklist (owner request, 2026-12-12): `notes.json` next to the settings file (or
  `$PTERO_MCP_NOTES`). Claude uses `notes_list` / `notes_add` / `notes_update`; the owner uses the dashboard's Notes tab.
  Both processes change it under a lock file with re-read + atomic rename. It never touches the Minecraft server, so
  these tools are registered in READ_ONLY too and skip `mutate()`, the write cap and the audit log. Claude can
  archive but never delete (no delete tool); only the dashboard deletes. Tests: `test/notes.test.ts`, `test/dashboard.test.ts`.
  `bug_reports` (owner opt-in, `BUG_REPORTS_FILE`) reads a JSON-lines report file from the server (read-only) and adds
  new reports to the checklist; its cursor is `bug-reports-seen.json` next to `notes.json`. Report text is player-written:
  results say to treat it as data. Tests: `test/bug-reports.test.ts`.
- `src/dashboard.ts`, `src/dashboard-page.ts`, `src/dashboard-main.ts`, `src/console-stream.ts`: the local web dashboard
  (`npm run dashboard`): settings form, live console (Wings websocket → SSE) and console input. It listens on 127.0.0.1
  only, needs the per-run access token (cookie), checks Host and Origin, and never sends the API key or webhook to the
  browser. Console input uses `checkCommand()`, is refused when READ_ONLY is on, and is audited as `dashboard_command`.
  It is typed by a person, so there is no confirm step or write cap. Keep it dependency-free (no frameworks).
- `scripts/probe.ts`: read-only API discovery. Re-run after panel upgrades.
- `test/`: `node:test` suites against `test/mock-panel.ts` (mock panel, Wings upload, Modrinth, Hangar, CDN).

## Commands
- `npm run build`: compile to `dist/` (the server runs from `dist/src/index.js`)
- `npm test`: all tests. **Tests must never reach a real panel or real marketplace.**
- `npm run typecheck`
- `npm run probe`: staging only; `npm run probe -- --live` only when no staging is configured (read-only).
- Source runs directly with Node's type stripping, so use erasable TypeScript only (no enums, namespaces or
  constructor parameter properties). Relative imports use `.ts` extensions.

## Guardrails: do not weaken
These are enforced in code and covered by tests. Changing one needs the user's explicit approval, plus a
matching update to the tests and this file.
1. **Protected paths are never read or written:** any top-level `world*` folder (`world`, `world_nether`,
   `world.old`, ...), `server.properties`, `ops.json`, `whitelist.json`, `banned-*.json`. Paths are normalized
   and `..` is refused outright. The one exception, approved by the owner on 2026-12-03: `read_file` may
   **read** the root `server.properties` when the owner sets `ALLOW_READ_SERVER_PROPERTIES=true` (or
   `allowReadServerProperties` in the settings file). That setting is never a tool argument, secrets in the file
   are redacted, and the file is never written by `write_file`. Also approved that day: `set_server_property`
   may change **one allowlisted key** (`EDITABLE_PROPERTIES` in `src/tools.ts`: motd, max-players, difficulty,
   gamemode, pvp, view/simulation distance and similar; never ports, RCON, query, whitelist or online-mode) when
   the owner sets `ALLOW_EDIT_SERVER_PROPERTIES=true`. It goes through `mutate()` like every write.
2. **Write allowlist** (`writablePath`): `config/`, `defaultconfigs/`, `datapacks/`, config files inside
   `plugins/<name>/`, and the root files `bukkit.yml`, `spigot.yml`, `paper-global.yml`, `paper-world-defaults.yml`
   and `purpur.yml`. Jars are never written by `write_file`.
3. **Command blocklist** (`checkCommand`): `stop`, `restart`, `reload`/`rl`, `op`, `deop`, `ban`, `ban-ip`,
   `whitelist off`, anything starting with `execute`, namespaced forms (`minecraft:stop`) and multi-line input.
   The blocklist checks the command with every leading slash removed; WorldEdit's `//` commands are then sent with both
   slashes (the console strips one), so `//stop` is refused like `stop`.
4. **Live needs `confirm: true`.** The first call without it returns a preview and changes nothing.
5. **Addon installs and removals:** STAGING ONLY when a staging server is configured. Without staging they go
   to live only with `confirm: true` and after a backup that succeeded (subject to `BACKUP_POLICY`, rule 7). Jars are
   moved to `disabled/`, never deleted.
6. **Downloads come only from Modrinth or Hangar,** through their APIs. The download host must be on the CDN
   allowlist, the marketplace-reported hash must match, and the loader and MC version must match
   `detect_platform`. The one exception, approved by the owner on 2026-12-03: **Geyser and Floodgate only** may
   come from GeyserMC's official download API (`download.geysermc.org`), verified against the SHA-256 it
   publishes, with the MC version checked against the project's Hangar listing. Also approved that day:
   **SpigotMC is a default source** (after Modrinth and Hangar, Spigot/Paper servers only) through Spiget
   (`api.spiget.org`/`cdn.spiget.org`). SpigotMC publishes no hash and only author-typed tested versions, so these
   installs are **free resources only**, must parse as a Paper/Bukkit plugin jar, are labelled **UNVERIFIED** with
   the downloaded SHA-256 shown, and tested versions are shown, not enforced. Premium and external resources are refused.
   Also approved that day: **NuVotifier only** (`GITHUB_PROJECTS` in `src/marketplace.ts`) may come from its official GitHub
   releases (`api.github.com`, assets on `github.com`/`*.githubusercontent.com`), because it is published nowhere else. GitHub's
   published sha256 digest is verified when present; releases without one are labelled **UNVERIFIED** with the SHA-256 shown,
   and the jar must be a Paper/Bukkit plugin whose plugin.yml name is exactly the allowlisted one (`Votifier` for NuVotifier). Other projects never come from GitHub.
   Also approved that day: **EssentialsX modules only** (EssentialsX, -Chat, -Spawn and the other official modules) from
   the sources its website essentialsx.net uses: stable releases from GitHub (`EssentialsX/Essentials`, digest verified when
   published) and, **only when `version: "dev"` is asked for**, the newest successful build on its Jenkins (`ci.ender.zone`).
   Jenkins publishes no hash, so dev installs are **UNVERIFIED** and the jar's plugin.yml name must match the module.
   Approved by the owner on 2026-12-05: **`upload_plugin`** uploads an owner-supplied jar, registered only when the owner
   sets `LOCAL_UPLOAD_DIR` (an absolute folder; never a tool argument). It reads only a bare `*.jar` name directly in
   that folder (no separators or `..`; the real path must stay in the folder), at most 64 MiB, whose SHA-256 equals the
   `sha256` argument, and which parses as a Paper/Bukkit plugin. Minecraft versions are not checked. It follows rule 5
   (staging only when configured; live needs confirm and a backup; old jars to `disabled/`). Tests: `test/upload.test.ts`.
7. **`backup_then_restart` aborts** if the backup fails, times out or hits the cap. Backups are never deleted by a tool
   (the owner may ask for a one-off, audited cleanup). Approved by the owner on 2026-12-06: **`BACKUP_POLICY`** decides
   when the forced backup (installs, uploads, updates, removals, restarts, promotions) runs: `every-change` (default),
   `once-per-session` (the first change per server in an MCP session; a failed backup still aborts that change and the
   next one tries again) or `off`. Also approved that day: **`BACKUP_ROTATE=true`** lets the forced backup delete the
   oldest *unlocked, finished* backup when the cap is full (locked backups are never deleted); the deletion is named in
   the tool result and so in the audit log. Both are owner settings (env, settings file or dashboard), never tool
   arguments, and default to the old behaviour. Every result says whether a backup was taken or skipped and why.
   Tests: `test/backup-policy.test.ts`. **Restart announcement (owner rule, 2026-12-05):** before the
   restart signal, if the server is running and players are online (or the count cannot be read), it always says a
   30-second warning in chat, then counts down from 10. Never add a way to skip it.
8. **Power cooldown is 30s;** the per-session write cap is `MAX_WRITES_PER_SESSION` (default 20). Approved by the owner on
   2026-12-05: it may be a number from 1 to 500 or `unlimited` (no cap; `parseMaxWrites` in `src/config.ts`). The owner sets
   it (env, settings file or dashboard); it is never a tool argument. Tests: `test/guards.test.ts`, `test/tools.test.ts`.
9. **Audit log:** append-only `audit.jsonl`. Every attempted, previewed, refused, completed and failed mutation
   is recorded. File contents are logged as length + sha256 only; secrets are redacted.
10. **Secrets never reach the model:** the API key and tokens are redacted from all output, and secret-looking
    config values are replaced by `<redacted by ptero-mcp>`. `write_file` refuses content that contains that marker.
11. **Write tools are registered only when `READ_ONLY=false`.** Destructive tool descriptions start with "DESTRUCTIVE".
12. **`update_addons` follows rule 5** and installs only through `planInstall`, so rule 6 applies. Manual and paid
    addons are reported, never touched. BuiltByBit, Polymart and premium SpigotMC resources are never downloaded from.
13. **Discord webhooks are secrets,** redacted like the API key. There are two (owner, 2026-12-06): the staff/dev
    `updates.discordWebhook` (update reports, `post_update` channel `dev`) and the public `updates.publicWebhook`
    (only `post_update` channel `public` and the dashboard's Post update tab; **never automatic reports**; must differ
    from the dev URL). `post_update` is a write tool (READ_ONLY=false only), previews without `confirm: true`, disables
    mentions and is audited (`post_update` / `dashboard_post`). Tests: `test/discord-post.test.ts`, `test/dashboard.test.ts`. Only `https://discord.com/api/webhooks/...`
    URLs (and the discordapp, ptb and canary variants) are accepted.

## Working rules
- Never run anything against a live server during development. Use the mock panel; probe staging.
- New mutations must go through `mutate()`; never call `Panel` write methods directly from a tool.
- Keep it small and readable. The owner is a solo dev with limited time.
