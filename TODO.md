# TODO

Open issues found while using ptero-mcp on a real server.

All three issues from 2026-12-08 were fixed on 2026-12-12 (branch fix-open-issues):
- `upload_plugin` / `list_addons` failing with `GET /download/file 404`. The cause was not spaces in jar names.
  Wings signed download URLs are **single-use**. A slow transfer (Geyser, 53 MB, took 62 s live; four ran in parallel)
  hit the 120 s timeout, and the client retried the *same* URL, which Wings answers with 404. Now every attempt
  asks the panel for a fresh URL, the timeout grows with the file size, and one unreadable jar is reported
  (`error`) instead of failing the whole listing.
- Backup polling now rides out network errors and 5xx until the deadline and says how many polls failed.
- `list_backups` (read-only) and `server_status.backups` show `used / limit` and warn when the cap is full.

Nothing open right now.
