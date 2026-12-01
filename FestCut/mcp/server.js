#!/usr/bin/env node
/*
 * FestCut MCP server (stdio). Lets Claude Code, Claude Desktop, Antigravity or any MCP client
 * drive After Effects through the FestCut panel. No dependencies: plain Node 16+.
 *
 * The FestCut panel must be open in After Effects; it writes %APPDATA%\FestCut\bridge.json
 * with the local port + token, and this server forwards each tool call there.
 */
'use strict';
const fs = require('fs'), os = require('os'), path = require('path'), http = require('http');

const VERSION = '0.2.0';

function bridgeFile() {
  if (process.platform === 'win32') return path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'FestCut', 'bridge.json');
  if (process.platform === 'darwin') return path.join(os.homedir(), 'Library', 'Application Support', 'FestCut', 'bridge.json');
  return path.join(os.homedir(), '.festcut', 'bridge.json');
}

// ------------------------------------------------------------------ tool catalogue
const num = (d) => ({ type: 'number', description: d });
const int = (d) => ({ type: 'integer', description: d });
const str = (d) => ({ type: 'string', description: d });
const bool = (d) => ({ type: 'boolean', description: d });
const layers = { type: 'array', items: { type: 'integer' }, description: '1-based layer indices in the active comp, in the order to use them. Omit to use the layers selected in the timeline.' };
const obj = (properties, required) => ({ type: 'object', properties, required: required || [], additionalProperties: false });

const TOOLS = [
  { name: 'status', description: 'Check that After Effects and the FestCut panel are connected. Returns the AE version, project name and the active composition (if any).', inputSchema: obj({}) },
  { name: 'list_items', description: 'List items in the After Effects project: id, name, type (comp, video, image, audio, folder), duration, size and file path. Use the ids with other tools.',
    inputSchema: obj({ type: { type: 'string', enum: ['comp', 'video', 'image', 'audio', 'folder'], description: 'Only this type' }, limit: int('Max items (default 500)'), includeSolids: bool('Include solids (default false)') }) },
  { name: 'get_comp', description: 'Describe a composition: size, fps, duration, playhead time, and every layer (index, name, source, in/out points, effects, markers). Defaults to the active comp.',
    inputSchema: obj({ compId: int('Comp item id (default: active comp)'), maxLayers: int('Max layers to describe (default 300)') }) },
  { name: 'open_comp', description: 'Open a composition in the viewer (making it the active comp for the editing tools) and optionally move the playhead.',
    inputSchema: obj({ compId: int('Comp item id'), time: num('Playhead time in seconds') }, ['compId']) },
  { name: 'import_files', description: 'Import files (video, images, audio) into the project by absolute path.',
    inputSchema: obj({ paths: { type: 'array', items: { type: 'string' } }, folder: str('Project folder to put them in') }, ['paths']) },
  { name: 'analyze_music', description: 'Detect tempo and beats of an audio file (absolute path). Returns BPM and every beat as [seconds, strength 0..1]. Strength >= 0.85 marks the big hits (drops, kicks).',
    inputSchema: obj({ path: str('Absolute path to the audio or video file') }, ['path']) },
  { name: 'clip_frames', description: 'See what is in a clip: returns an image strip of 6 frames from the project item and the time of each frame. Use this to judge clips before building an edit (and to fill the ratings of build_edit).',
    inputSchema: obj({ clipId: int('Project item id of a video or image') }, ['clipId']) },
  { name: 'build_edit', description: [
      'Build a complete beat-synced montage in a NEW comp: cuts on the beat, transitions, impacts (flash + shake) on big hits, speed ramps, grade and music with beat markers.',
      'Clips: give clipIds (project item ids), or clipsFolder (absolute path, imported automatically), or nothing to use the Project panel selection.',
      'ratings (optional, recommended): your judgement of each clip after looking at clip_frames, as { "<clipId>": { energy: 0..1, best: [seconds of the best moments], bad: [seconds to avoid] } }. High-energy clips go on the loud parts of the song and shots start near the best moments.',
      'Returns the comp name and the full shot list so you can refine it with the other tools.'].join(' '),
    inputSchema: obj({
      musicPath: str('Absolute path to the song'),
      clipIds: { type: 'array', items: { type: 'integer' } },
      clipsFolder: str('Absolute path to a folder of clips'),
      ratings: { type: 'object', additionalProperties: { type: 'object', properties: { energy: { type: 'number' }, best: { type: 'array', items: { type: 'number' } }, bad: { type: 'array', items: { type: 'number' } } } } },
      start: num('Where in the song to start, seconds (snapped to the next beat). Default 0'),
      maxDuration: num('Maximum edit length in seconds (ends on a beat). Default 30'),
      rhythm: { type: 'string', enum: ['adaptive', '1', '2', '4'], description: 'Beats per shot. adaptive = faster cuts when the song is louder (default)' },
      minSegment: num('Shortest allowed shot in seconds (default 0.3)'),
      mix: { type: 'object', description: 'Relative weights of transition types at each cut, e.g. {"cut":35,"whip":25,"whipV":10,"zoom":20,"flash":10}',
        properties: { cut: { type: 'number' }, whip: { type: 'number' }, whipV: { type: 'number' }, zoom: { type: 'number' }, flash: { type: 'number' } }, additionalProperties: false },
      impacts: bool('Flash + shake on the biggest hits (default true)'),
      rampChance: num('Share of longer shots that get a speed ramp, 0..1 (default 0.25)'),
      order: { type: 'string', enum: ['shuffle', 'name', 'selection'], description: 'Clip order (default shuffle; with ratings, energy matching takes over)' },
      seed: int('Random seed; same seed = same edit (default 7)'),
      format: { type: 'string', enum: ['vertical', 'landscape', 'square'], description: 'Default vertical 1080x1920' },
      fps: num('Frame rate (default 30)'),
      name: str('Comp name'),
      transitionFrames: int('Half-length of whip/zoom transitions in frames (default 6)'),
      grade: bool('Add colour grade + vignette (default true)')
    }, ['musicPath']) },
  { name: 'add_effect', description: 'Add an effect to the ACTIVE comp at a time (seconds; default = playhead). whip/whipV = whip-pan transition (horizontal/vertical), zoom = zoom punch transition, flash = white flash, shake = decaying camera shake, impact = flash + shake. Each is an adjustment layer centred on that time.',
    inputSchema: obj({ kind: { type: 'string', enum: ['whip', 'whipV', 'zoom', 'flash', 'shake', 'impact'] }, time: num('Seconds in the comp'), frames: int('Half-length in frames (default 6)'), reverse: bool('Reverse whip direction'), amount: num('Shake amount in pixels (default 45)') }, ['kind']) },
  { name: 'add_beat_markers', description: 'Detect the beats of an audio layer in the active comp and put a marker on every beat ("hit" on the big ones).',
    inputSchema: obj({ layerIndex: int('1-based index of the audio layer') }, ['layerIndex']) },
  { name: 'cut_to_beats', description: 'Lay clip layers end to end on the beat markers (from add_beat_markers), starting at the first marker after startTime.',
    inputSchema: obj({ layers, every: int('Beats per shot (default 2)'), startTime: num('Seconds; default = playhead') }) },
  { name: 'speed_ramp', description: 'Speed-ramp layers: slow motion for the first half of each shot, then rushing into the next cut. Needs spare footage after the layer (about 1.6x the shot length).',
    inputSchema: obj({ layers }) },
  { name: 'add_grade', description: 'Add a colour grade adjustment layer (vibrance, contrast, glow) and a vignette over the whole active comp.',
    inputSchema: obj({ vibrance: num('Default 35'), contrast: num('Default 18'), glow: num('Glow intensity, default 0.35'), vignette: bool('Default true') }) },
  { name: 'preview_frame', description: 'Render one frame of a comp and return it as an image, so you can check your work. Defaults to the active comp at the playhead.',
    inputSchema: obj({ compId: int('Comp item id'), time: num('Seconds'), maxSize: int('Longest side in pixels (default 900)') }) },
  { name: 'run_extendscript', description: 'Run ExtendScript (ES3 JavaScript) in After Effects for anything the other tools do not cover: text layers, masks, keyframes, effects, render queue. The value of the last expression is returned. Runs as one undo step. Use app.project, CompItem, layer.property("ADBE Transform Group") etc. No JSON object, no let/const/arrow functions.',
    inputSchema: obj({ code: str('ExtendScript source') }, ['code']) },
  { name: 'undo', description: 'Undo the last action in After Effects (same as Edit > Undo).', inputSchema: obj({}) }
];

const INSTRUCTIONS = [
  'FestCut controls Adobe After Effects for fast, beat-synced montage editing.',
  'Typical flow: status -> list_items (find clips and the song) -> clip_frames for each clip and judge it -> analyze_music -> build_edit with ratings -> preview_frame at a few cut times to check -> refine with add_effect / speed_ramp / run_extendscript.',
  'All times are in seconds. Editing tools work on the active comp; build_edit makes the new comp active. Every change is undoable.'
].join('\n');

// ------------------------------------------------------------------ bridge client
function callBridge(tool, args) {
  return new Promise((resolve, reject) => {
    let info;
    try { info = JSON.parse(fs.readFileSync(bridgeFile(), 'utf8')); }
    catch (e) { return reject(new Error('FestCut is not running. Open After Effects, then Window > Extensions > FestCut (keep the panel open).')); }
    const body = JSON.stringify({ tool, args: args || {} });
    const rq = http.request({ host: '127.0.0.1', port: info.port, path: '/call', method: 'POST', timeout: 15 * 60 * 1000,
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), 'X-FestCut-Token': info.token } }, (rs) => {
      const chunks = [];
      rs.on('data', (c) => chunks.push(c));
      rs.on('end', () => {
        let out;
        try { out = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch (e) { return reject(new Error('Bad reply from the FestCut panel')); }
        if (rs.statusCode === 401) return reject(new Error('The FestCut panel restarted. Try again.'));
        if (!out.ok) return reject(new Error(out.error || 'FestCut error'));
        resolve(out.data);
      });
    });
    rq.on('timeout', () => rq.destroy(new Error('After Effects did not answer in time.')));
    rq.on('error', (e) => reject(e.code === 'ECONNREFUSED'
      ? new Error('FestCut panel is closed. Open After Effects, then Window > Extensions > FestCut.') : e));
    rq.end(body);
  });
}

function toContent(data) {
  // tools that return pictures send { text, images: [{ data, mimeType }] }
  if (data && Array.isArray(data.images)) {
    const content = [{ type: 'text', text: JSON.stringify(data.text === undefined ? {} : data.text) }];
    data.images.forEach((im) => content.push({ type: 'image', data: im.data, mimeType: im.mimeType || 'image/png' }));
    return content;
  }
  return [{ type: 'text', text: typeof data === 'string' ? data : JSON.stringify(data) }];
}

// ------------------------------------------------------------------ JSON-RPC over stdio
function send(msg) { process.stdout.write(JSON.stringify(msg) + '\n'); }
function reply(id, result) { send({ jsonrpc: '2.0', id, result }); }
function fail(id, code, message) { send({ jsonrpc: '2.0', id, error: { code, message } }); }

async function handle(msg) {
  const { id, method, params } = msg;
  const isRequest = id !== undefined && id !== null;
  try {
    switch (method) {
      case 'initialize':
        return reply(id, {
          protocolVersion: (params && params.protocolVersion) || '2025-06-18',
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'festcut', title: 'FestCut for After Effects', version: VERSION },
          instructions: INSTRUCTIONS
        });
      case 'ping': return reply(id, {});
      case 'tools/list': return reply(id, { tools: TOOLS });
      case 'tools/call': {
        const name = params && params.name;
        if (!TOOLS.some((t) => t.name === name)) return fail(id, -32602, 'Unknown tool: ' + name);
        try {
          const data = await callBridge(name, (params && params.arguments) || {});
          return reply(id, { content: toContent(data) });
        } catch (e) {
          return reply(id, { content: [{ type: 'text', text: e.message || String(e) }], isError: true });
        }
      }
      default:
        if (method && method.startsWith('notifications/')) return;     // initialized, cancelled, …
        if (isRequest) return fail(id, -32601, 'Method not found: ' + method);
    }
  } catch (e) {
    if (isRequest) fail(id, -32603, e.message || String(e));
  }
}

if (require.main === module) {
let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buf += chunk;
  let nl;
  while ((nl = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    let msg;
    try { msg = JSON.parse(line); } catch (e) { fail(null, -32700, 'Parse error'); continue; }
    if (Array.isArray(msg)) msg.forEach(handle); else handle(msg);
  }
});
process.stdin.on('end', () => process.exit(0));
}

module.exports = { TOOLS, callBridge, bridgeFile };
