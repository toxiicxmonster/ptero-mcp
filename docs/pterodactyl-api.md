# Pterodactyl Client API: what ptero-mcp relies on

Verified with `scripts/probe.ts` against a **Pterodactyl 2.0 beta (2.0-develop)** panel in December 2026,
using a `ptlc_` client key on a Paper server. Re-run the probe after panel upgrades:
`npm run probe` (staging) or `npm run probe -- --live` (read-only, only when no staging is configured).

All paths below are relative to `/api/client`. Responses use the 1.x envelope
`{ object, attributes }` for single items and `{ object: "list", data: [...], meta }` for lists.
**No path or payload used by the tools changed from 1.x.**

| Purpose | Request | Notes |
|---|---|---|
| Key check | `GET /account` | `attributes.admin` tells you whether the key is an admin's. |
| Server list | `GET /` | Owned and subuser servers only. **Admin accounts see other people's servers only with `?type=admin`.** |
| Server details | `GET /servers/{id}?include=egg` | `relationships.egg.attributes.name` gives the egg name (e.g. "Paper"), which is a strong platform hint. `feature_limits.backups` is the backup cap. 2.0 adds `server_identifier`, `internal_id`, `__deprecated_uuid_short`, `egg_tags` and `is_node_under_maintenance`; `identifier` is still the short ID. |
| Status | `GET /servers/{id}/resources` | `current_state`, `resources.{memory_bytes,cpu_absolute,disk_bytes,uptime}` (uptime in ms). |
| Startup vars | `GET /servers/{id}/startup` | `data[].attributes.{env_variable,server_value}`. Version vars are often `"latest"`, so they're not reliable for the MC version. |
| List dir | `GET /servers/{id}/files/list?directory=/x` | `attributes.{name,size,is_file,is_symlink,mimetype,modified_at}`. Large dirs are slow (`logs/` with ~500 files took 9s): never list `logs/`. |
| Read file | `GET /servers/{id}/files/contents?file=/x` | Returns raw bytes, binary included (jars work). |
| Download | `GET /servers/{id}/files/download?file=/x` → `attributes.url` | Signed URL on the Wings node. Fetch it **without** the API key. |
| Upload | `GET /servers/{id}/files/upload` → `attributes.url` | Signed Wings URL. Upload is a multipart POST of field `files`, with `&directory=/target` appended. |
| Backups | `GET /servers/{id}/backups` | `attributes.{uuid,name,is_successful,is_locked,checksum,bytes,created_at,completed_at}`; `meta.backup_count`. `completed_at` is null while running. |
| Console | `GET /servers/{id}/websocket` → `data.{token,socket}` | Connect with `Origin: <panel url>`, send `{"event":"auth","args":[token]}`. On `auth success`, `send logs` replays recent console output and `send stats` streams stats. Events seen: `auth success`, `status`, `stats`, `console output`. |

## Gotchas found by the probe
- **`logs/latest.log` rotates daily.** On a long-running server it may hold only a few lines and **no boot
  lines**. Platform detection must not depend on it; boot lines are only a fallback.
- **Backups have a per-server cap** (`feature_limits.backups`), and locked backups are never rotated.
  Creating a backup at the cap fails, and `backup_then_restart` must report that clearly.
- **Not verified, because the probe is read-only:** backup creation (`POST /servers/{id}/backups`),
  power actions, file writes and uploads, and sending console commands. These are exercised by the mock
  panel tests and should be confirmed on staging when they are first used.
