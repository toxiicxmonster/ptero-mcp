# Pterodactyl Client API: what ptero-mcp relies on

Verified with `scripts/probe.ts` and in use against a **Pterodactyl 2.0 beta (2.0-develop)** panel in December 2026,
using a `ptlc_` client key on a Paper server. Re-run the probe after panel upgrades:
`npm run probe` (staging) or `npm run probe -- --live` (read-only, only when no staging is configured).

All paths below are relative to `/api/client`. Responses use the 1.x envelope
`{ object, attributes }` for single items and `{ object: "list", data: [...], meta }` for lists.
**No path or payload used by the tools changed from 1.x**, but some error codes did (see below).

| Purpose | Request | Notes |
|---|---|---|
| Key check | `GET /account` | `attributes.admin` tells you whether the key is an admin's. |
| Server list | `GET /` | Owned and subuser servers only. **Admin accounts see other people's servers only with `?type=admin`.** |
| Server details | `GET /servers/{id}?include=egg` | `relationships.egg.attributes.name` gives the egg name (e.g. "Paper"), which is a strong platform hint. `feature_limits.backups` is the backup cap. 2.0 adds `server_identifier`, `internal_id`, `__deprecated_uuid_short`, `egg_tags` and `is_node_under_maintenance`; `identifier` is still the short ID. |
| Status | `GET /servers/{id}/resources` | `current_state`, `resources.{memory_bytes,cpu_absolute,disk_bytes,uptime}` (uptime in ms). |
| Startup vars | `GET /servers/{id}/startup` | `data[].attributes.{env_variable,server_value}`. Version vars are often `"latest"`, so they're not reliable for the MC version. |
| List dir | `GET /servers/{id}/files/list?directory=/x` | `attributes.{name,size,is_file,is_symlink,mimetype,modified_at}`. Large dirs are slow (`logs/` with ~500 files took 9s), so list them at most once per call. |
| Read file | `GET /servers/{id}/files/contents?file=/x` | Raw bytes, binary included. **Files over the editor size cap answer HTTP 400 `FileSizeTooLargeException`**: use the signed download instead (`Panel.readBytes` does). |
| Download | `GET /servers/{id}/files/download?file=/x` → `attributes.url` | Signed URL on the Wings node. Fetch it **without** the API key. |
| Upload | `GET /servers/{id}/files/upload` → `attributes.url` | Signed Wings URL. Upload is a multipart POST of field `files`, with `&directory=/target` appended. |
| Write / rename | `POST /files/write?file=/x`, `PUT /files/rename` `{root, files:[{from,to}]}` | Rename also moves (a `to` with a folder in it). |
| Backups | `GET/POST /servers/{id}/backups`, `DELETE /backups/{uuid}` | `attributes.{uuid,name,is_successful,is_locked,checksum,bytes,created_at,completed_at}`. `completed_at` is null while running. |
| Power | `POST /servers/{id}/power` `{signal}` | `start`, `stop`, `restart`, `kill`. |
| Rename server | `POST /servers/{id}/settings/rename` `{name, description}` | 204. |
| Activity | `GET /servers/{id}/activity` | Who did what (panel users and API keys), e.g. file deletes done in the web UI. |
| Console | `GET /servers/{id}/websocket` → `data.{token,socket}` | Connect with `Origin: <panel url>`, send `{"event":"auth","args":[token]}`. On `auth success`, `send logs` replays recent console output and `send stats` streams stats. Events seen: `auth success`, `status`, `stats`, `console output`. |

## Gotchas (2.0 beta)
- **A missing file or folder answers HTTP 500 `DaemonConnectionException`, not 404.** Check existence by
  listing the parent folder (`Panel.exists`) instead of retrying 500s, and never probe many guessed names.
- **`logs/latest.log` rotates daily.** On a long-running server it may hold no boot lines. The update check
  reads `latest.log` first, otherwise lists `logs/` once and reads the archives dated around the boot.
- **Backups have a per-server cap** (`feature_limits.backups`) and a **rate limit of 2 backups per 10 minutes**
  (HTTP 429 `TooManyRequestsHttpException`). Creating a backup at the cap fails, and `backup_then_restart`
  reports that clearly; locked backups are never rotated.
- **Response bodies can be slow** (large jars over Wings): the timeout has to cover reading the body, and GETs
  are retried on timeouts as well as 429/5xx.
