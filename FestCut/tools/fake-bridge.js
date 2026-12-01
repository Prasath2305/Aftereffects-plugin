// Run the real FestCut bridge on top of the fake After Effects, so MCP clients can be tested
// without After Effects:   node tools/fake-bridge.js <song> <clip1> <clip2> ...
// Then point Claude Code / Antigravity at mcp/server.js as usual. Ctrl+C to stop.
'use strict';
const fs = require('fs'), path = require('path');
const { createMockAE } = require('./mock-ae-env.js');
const B = require('../js/beats.js');
global.FestPlan = require('../js/plan.js');
const C = require('../js/claude.js');
const FestBridge = require('../js/bridge.js');

const [song, ...clipFiles] = process.argv.slice(2);
if (!song || !clipFiles.length) { console.log('usage: node tools/fake-bridge.js <song> <clip> [clip...]'); process.exit(1); }

function probeDuration(file) {
  const r = require('child_process').spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file], { encoding: 'utf8' });
  return parseFloat(r.stdout) || 5;
}

const ae = createMockAE();
clipFiles.forEach((f) => ae.addFootage(path.resolve(f), probeDuration(f)));
const cache = {};

FestBridge.start({
  callHost: ae.callHost,
  analyse: async (p) => cache[p] || (cache[p] = await B.decodeWithFfmpeg(p).then((a) => B.detectBeats(a.samples, a.sampleRate))),
  makeStrip: (clip, dir) => C._makeStrip(clip, dir, 'ffmpeg'),
  shrinkImage: async (file) => ({ data: fs.readFileSync(file).toString('base64'), mimeType: /\.png$/i.test(file) ? 'image/png' : 'image/jpeg' }),
  allowScripts: () => true,
  onStatus: (m) => console.log('[bridge]', m)
}).then((b) => {
  console.log('fake FestCut bridge on port', b.port, '-', clipFiles.length, 'clips loaded; song:', song);
  const stop = () => { b.stop(); process.exit(0); };
  process.on('SIGINT', stop); process.on('SIGTERM', stop);
  if (process.env.FAKE_BRIDGE_SECONDS) setTimeout(stop, +process.env.FAKE_BRIDGE_SECONDS * 1000);
});
