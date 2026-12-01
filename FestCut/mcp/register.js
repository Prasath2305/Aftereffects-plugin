#!/usr/bin/env node
/*
 * Register the FestCut MCP server with the AI tools installed on this PC:
 *   Claude Code   -> `claude mcp add --scope user festcut -- node <server.js>`
 *   Antigravity   -> `agy mcp add festcut node <server.js>`
 *   Claude Desktop-> adds "festcut" to claude_desktop_config.json (only if the app is installed)
 *
 *   node register.js            register everywhere it can
 *   node register.js --remove   unregister everywhere
 */
'use strict';
const cp = require('child_process'), fs = require('fs'), os = require('os'), path = require('path');

const remove = process.argv.includes('--remove');
const server = path.join(__dirname, 'server.js');
const node = process.execPath;                     // the node that runs this script
const WIN = process.platform === 'win32';

function run(cmd, args) {
  // shell on Windows so claude.cmd (npm) resolves; arguments are quoted for cmd.exe
  const q = (a) => (WIN && /[\s"]/.test(a) ? '"' + a.replace(/"/g, '\\"') + '"' : a);
  const r = cp.spawnSync(WIN ? [cmd].concat(args).map(q).join(' ') : cmd, WIN ? [] : args,
    { shell: WIN, encoding: 'utf8', windowsHide: true, timeout: 60000 });
  return { ok: r.status === 0, out: ((r.stdout || '') + (r.stderr || '')).trim() };
}
function exists(cmd) { return run(cmd, ['--version']).ok; }

function findAgy() {
  if (exists('agy')) return 'agy';
  const p = path.join(os.homedir(), '.gemini', 'bin', WIN ? 'agy.exe' : 'agy');
  return fs.existsSync(p) ? p : null;
}

const results = [];

// --- Claude Code
if (exists('claude')) {
  run('claude', ['mcp', 'remove', '--scope', 'user', 'festcut']);
  if (remove) results.push('Claude Code: removed');
  else {
    const r = run('claude', ['mcp', 'add', '--scope', 'user', 'festcut', '--', node, server]);
    results.push('Claude Code: ' + (r.ok ? 'registered' : 'FAILED ' + r.out));
  }
} else results.push('Claude Code: not installed (skipped)');

// --- Antigravity (CLI and IDE share this config)
const agy = findAgy();
if (agy) {
  if (remove) { const r = run(agy, ['mcp', 'remove', 'festcut']); results.push('Antigravity: ' + (r.ok ? 'removed' : r.out)); }
  else {
    const r = run(agy, ['mcp', 'add', 'festcut', node, server]);
    results.push('Antigravity: ' + (r.ok ? 'registered' : 'FAILED ' + r.out));
  }
} else results.push('Antigravity: not installed (skipped)');

// --- Claude Desktop
const desktopDir = WIN ? path.join(process.env.APPDATA || '', 'Claude')
  : process.platform === 'darwin' ? path.join(os.homedir(), 'Library', 'Application Support', 'Claude') : null;
if (desktopDir && fs.existsSync(desktopDir)) {
  const f = path.join(desktopDir, 'claude_desktop_config.json');
  let cfg = {};
  try { cfg = JSON.parse(fs.readFileSync(f, 'utf8') || '{}'); } catch (e) {
    if (fs.existsSync(f)) { results.push('Claude Desktop: config is not valid JSON, left it alone'); cfg = null; }
  }
  if (cfg) {
    if (fs.existsSync(f)) fs.copyFileSync(f, f + '.bak');
    cfg.mcpServers = cfg.mcpServers || {};
    if (remove) delete cfg.mcpServers.festcut;
    else cfg.mcpServers.festcut = { command: node, args: [server] };
    fs.writeFileSync(f, JSON.stringify(cfg, null, 2));
    results.push('Claude Desktop: ' + (remove ? 'removed' : 'registered (restart the app)'));
  }
} else results.push('Claude Desktop: not installed (skipped)');

console.log(results.map((r) => '  ' + r).join('\n'));
if (!remove) console.log('\nOpen After Effects with the FestCut panel, then ask your AI tool: "check FestCut status".');
