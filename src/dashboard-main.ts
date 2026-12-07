#!/usr/bin/env node
// ptero-mcp dashboard: local web page for settings and the live console.
// Usage: ptero-mcp-dashboard [--port 8765] [--open]   (or: npm run dashboard)
//   --open  also opens the login link in the default browser (Dashboard.bat uses this)

import { spawn } from 'node:child_process';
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
let dash: Awaited<ReturnType<typeof startDashboard>>;
try {
  dash = await startDashboard({ settingsPath: path, defaultAuditPath, port });
} catch (e) {
  if ((e as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw e;
  process.stderr.write(
    `ptero-mcp dashboard: port ${port} is already in use, most likely by a dashboard that is already running.\n` +
      `Use the browser tab it opened, or close its window and start this one again. (Another port: --port <number>.)\n`,
  );
  process.exit(1);
}

process.stdout.write(
  `ptero-mcp dashboard running (local only).\n\n  Open: ${dash.loginUrl}\n\n` +
    `The link holds this run's access token; don't share it. Press Ctrl+C to stop.\n`,
);
if (args.includes('--open')) {
  // The URL is ours (127.0.0.1, port and hex token), so it is safe to hand to the OS opener.
  const [cmd, cmdArgs] =
    process.platform === 'win32' ? ['rundll32', ['url.dll,FileProtocolHandler', dash.loginUrl]]
    : process.platform === 'darwin' ? ['open', [dash.loginUrl]]
    : ['xdg-open', [dash.loginUrl]];
  spawn(cmd, cmdArgs, { detached: true, stdio: 'ignore' }).on('error', () => {
    process.stdout.write('(Could not open a browser; open the link above yourself.)\n');
  }).unref();
}
const stop = () => { void dash.close().then(() => process.exit(0)); };
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
