# TODO

Open issues found while using ptero-mcp on a real server (2026-12-08).

- **`upload_plugin` fails validation with `GET /download/file 404`** while it reads the installed jars to compare
  against. Likely cause, not yet confirmed: jar names with spaces (e.g. `Some Plugin v1.2.jar`) are not encoded the
  way the panel expects in the `file` query. Reproduce against the mock panel with a spaced jar name, fix, add a test.
- **Backup polling gives up on a transient network error.** `backupAndWait` throws on the first failed
  `GET /backups/<uuid>` (`fetch failed`) even though the backup keeps running on the panel. Retry network errors
  (not only 5xx) while polling, and say so in the result.
- **A full backup cap blocks every change** with "Backup cap reached". Consider a read-only `list_backups` tool
  and showing `used/limit` in `server_status`, so the owner sees it coming. Deleting stays owner-only
  (`BACKUP_ROTATE` or a one-off they approve).
