#!/usr/bin/env node
// ptero-mcp dashboard: local web page for settings and the live console.
// Usage: ptero-mcp-dashboard [--port 8765]   (or: npm run dashboard)

import { fileURLToPath } from 'node:url';
import { startDashboard } from './dashboard.ts';
import { readSettings, settingsPath } from './settings.ts';

const args = process.argv.slice(2);
const portArg = args.indexOf('--port');
const path = settingsPath();
let port = 8765;
try {
  port = readSettings(path).dashboard?.port ?? port;
} catch {
  // An invalid settings file is shown (and can be fixed) in the dashboard itself.
}
if (portArg >= 0) port = Number(args[portArg + 1]);
if (!Number.isInteger(port) || port < 1024 || port > 65535) {
  process.stderr.write('ptero-mcp dashboard: --port must be a number from 1024 to 65535.\n');
  process.exit(1);
}

// Same default audit log as the MCP server: <repo>/audit.jsonl (this file runs from <repo>/dist/src/).
const defaultAuditPath = fileURLToPath(new URL('../../audit.jsonl', import.meta.url));
const dash = await startDashboard({ settingsPath: path, defaultAuditPath, port });

process.stdout.write(
  `ptero-mcp dashboard running (local only).\n\n  Open: ${dash.loginUrl}\n\n` +
    `The link holds this run's access token; don't share it. Press Ctrl+C to stop.\n`,
);
const stop = () => { void dash.close().then(() => process.exit(0)); };
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
