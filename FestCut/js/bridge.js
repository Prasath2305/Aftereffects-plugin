/*
 * FestCut AI bridge: a tiny HTTP server inside the panel that the MCP server (mcp/server.js)
 * forwards tool calls to. Listens on 127.0.0.1 only and requires a random token that is written
 * to a file only the current user can read (%APPDATA%\FestCut\bridge.json).
 * Browsers can't call it: requests with an Origin header are refused, and the token header
 * can't be sent cross-site without a CORS preflight that this server never approves.
 *
 *   FestBridge.start(deps) -> Promise<{ port }>
 *   deps = {
 *     callHost(fn, args) -> Promise<data>      // runs FestCut.<fn> in After Effects
 *     analyse(path)      -> Promise<analysis>  // beats.js result
 *     makeStrip(clip, dir) -> Promise<{ file, times }>
 *     shrinkImage(path)  -> Promise<{ data, mimeType }>   // base64
 *     allowScripts()     -> boolean
 *     onStatus(text)
 *   }
 */
(function (root) {
  'use strict';
  var req = typeof require === 'function' ? require : (root.cep_node && root.cep_node.require);
  var http = req('http'), fs = req('fs'), os = req('os'), path = req('path'), crypto = req('crypto');
  var VERSION = '0.2.0';

  function bridgeDir() {
    if (process.platform === 'win32') return path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'FestCut');
    if (process.platform === 'darwin') return path.join(os.homedir(), 'Library', 'Application Support', 'FestCut');
    return path.join(os.homedir(), '.festcut');
  }
  function mkdirs(d) { if (fs.existsSync(d)) return; mkdirs(path.dirname(d)); fs.mkdirSync(d); }
  function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

  async function waitForFile(file, timeoutMs) {
    var t0 = Date.now(), last = -1;
    while (Date.now() - t0 < timeoutMs) {
      if (fs.existsSync(file)) {
        var size = fs.statSync(file).size;
        if (size > 0 && size === last) return true;    // size stopped changing = AE finished writing
        last = size;
      }
      await sleep(150);
    }
    return fs.existsSync(file) && fs.statSync(file).size > 0;
  }

  function tmpDir() {
    var d = path.join(os.tmpdir(), 'festcut', 'bridge');
    mkdirs(d);
    return d;
  }

  // ------------------------------------------------------------------ tools
  function makeTools(deps) {
    var H = deps.callHost;

    function beatsBrief(a) {
      return {
        bpm: a.bpm, duration: Math.round(a.duration * 100) / 100, beatCount: a.beats.length,
        beats: a.beats.map(function (b) { return [Math.round(b.t * 100) / 100, Math.round(b.s * 100) / 100]; }),
        note: 'beats are [time in seconds of the song, hit strength 0..1]; strength >= 0.85 is a big hit'
      };
    }

    return {
      status: async function () {
        var p = await H('ping');
        var comp = await H('activeCompInfo', { maxLayers: 0 });
        return { festcut: VERSION, afterEffects: p.app, project: p.project, activeComp: comp, customScripts: !!deps.allowScripts() };
      },
      list_items: function (a) { return H('listItems', { type: a.type, limit: a.limit, includeSolids: a.includeSolids }); },
      get_comp: function (a) { return H('compInfo', { compId: a.compId, maxLayers: a.maxLayers }); },
      open_comp: function (a) { return H('openComp', { compId: a.compId, time: a.time }); },
      import_files: function (a) { return H('importFiles', { paths: a.paths, folder: a.folder }); },

      analyze_music: async function (a) {
        if (!a.path) throw new Error('path is required');
        return beatsBrief(await deps.analyse(a.path));
      },

      clip_frames: async function (a) {
        var items = await H('listItems', { limit: 5000 });
        var it = items.filter(function (x) { return x.id === a.clipId; })[0];
        if (!it) throw new Error('No project item with id ' + a.clipId);
        if (!it.path) throw new Error('Item ' + it.name + ' has no file on disk (comps and solids cannot be previewed this way; use preview_frame).');
        var strip = await deps.makeStrip({ id: it.id, name: it.name, path: it.path, duration: it.duration, still: it.type === 'image' }, tmpDir());
        var img = await deps.shrinkImage(path.join(tmpDir(), strip.file), 1600);
        return {
          text: { clipId: it.id, name: it.name, duration: it.duration, frameTimes: strip.times,
            note: 'The image shows these frames left to right.' },
          images: [img]
        };
      },

      build_edit: async function (a) {
        if (!a.musicPath) throw new Error('musicPath is required');
        var src = { source: 'selection' };
        if (a.clipIds && a.clipIds.length) src = { source: 'ids', ids: a.clipIds };
        else if (a.clipsFolder) src = { source: 'folder', folder: a.clipsFolder };
        var analysis = await deps.analyse(a.musicPath);
        var clips = await H('collectClips', src);
        var rated = 0;
        if (a.ratings) clips.forEach(function (c) {
          var r = a.ratings[c.id] || a.ratings[String(c.id)];
          if (r) { c.ai = { energy: +r.energy || 0.5, best: r.best || [], bad: r.bad || [] }; rated++; }
        });
        var Plan = root.FestPlan || req(path.join(__dirname, 'plan.js'));
        var plan = Plan.planEdit(analysis, clips, {
          start: a.start, maxDuration: a.maxDuration, rhythm: a.rhythm, order: a.order, mix: a.mix,
          impacts: a.impacts, rampChance: a.rampChance, seed: a.seed, minSegment: a.minSegment
        });
        var fmt = { vertical: [1080, 1920], landscape: [1920, 1080], square: [1080, 1080] }[a.format || 'vertical'] || [1080, 1920];
        var res = await H('buildEdit', {
          plan: plan, musicPath: a.musicPath, name: a.name, width: a.width || fmt[0], height: a.height || fmt[1],
          fps: a.fps, transitionFrames: a.transitionFrames, grade: a.grade, vignette: a.vignette
        });
        var names = {};
        clips.forEach(function (c) { names[c.id] = c.name; });
        res.plan = {
          songStart: plan.start, bpm: plan.bpm, usedRatings: plan.usedRatings, ratedClips: rated,
          shots: plan.segments.map(function (s) { return [s.a, s.b, names[s.clipId], s.srcIn, s.ramp ? 'ramp' : '']; }),
          cuts: plan.cuts.map(function (c) { return [c.t, c.kind + (c.impact ? '+impact' : '')]; }),
          note: 'shots are [start, end, clip, clip in-point, ramp]; cuts are [time, transition]; all in comp seconds'
        };
        return res;
      },

      add_effect: function (a) {
        return H('transitionAtPlayhead', { kind: a.kind, t: a.time, frames: a.frames, reverse: a.reverse, shakeAmount: a.amount });
      },

      add_beat_markers: async function (a) {
        var comp = await H('compInfo', {});
        var L = comp.layers.filter(function (x) { return x.index === a.layerIndex; })[0];
        if (!L) throw new Error('No layer ' + a.layerIndex + ' in the active comp');
        if (!L.sourcePath || !L.hasAudio) throw new Error('Layer ' + a.layerIndex + ' (' + L.name + ') is not an audio file layer');
        var an = await deps.analyse(L.sourcePath);
        var r = await H('addBeatMarkers', {
          layerIndex: a.layerIndex,
          beats: an.beats.map(function (b) { return { t: b.t, hit: b.s > 0.85 }; })
        });
        r.bpm = an.bpm;
        return r;
      },

      cut_to_beats: function (a) { return H('cutSelectedToBeats', { layers: a.layers, every: a.every, startTime: a.startTime }); },
      speed_ramp: function (a) { return H('rampSelected', { layers: a.layers }); },
      add_grade: function (a) { return H('addGrade', { vibrance: a.vibrance, contrast: a.contrast, glow: a.glow, vignette: a.vignette }); },

      preview_frame: async function (a) {
        var file = path.join(tmpDir(), 'frame_' + Date.now() + '.png');
        var r = await H('saveFrame', { compId: a.compId, time: a.time, path: file });
        if (!(await waitForFile(file, 30000))) throw new Error('After Effects did not write the frame (is the comp empty or still rendering?)');
        var img = await deps.shrinkImage(file, a.maxSize || 900);
        try { fs.unlinkSync(file); } catch (e) {}
        return { text: { comp: r.comp, time: r.time }, images: [img] };
      },

      run_extendscript: function (a) {
        if (!deps.allowScripts()) throw new Error('Custom scripts are turned off in the FestCut panel (Toolkit > Settings).');
        return H('runScript', { code: String(a.code || '') });
      },

      undo: function () { return H('undo', {}); }
    };
  }

  // ------------------------------------------------------------------ server
  function start(deps) {
    var tools = makeTools(deps);
    var token = crypto.randomBytes(24).toString('hex');
    var file = path.join(bridgeDir(), 'bridge.json');
    var queue = Promise.resolve();                     // one tool at a time: AE is single-threaded anyway

    var server = http.createServer(function (rq, rs) {
      function send(code, obj) {
        var body = JSON.stringify(obj);
        rs.writeHead(code, { 'Content-Type': 'application/json' });
        rs.end(body);
      }
      if (rq.headers.origin) return send(403, { ok: false, error: 'browser requests are not allowed' });
      if (rq.headers['x-festcut-token'] !== token) return send(401, { ok: false, error: 'bad token' });
      if (rq.method !== 'POST' || rq.url !== '/call') return send(404, { ok: false, error: 'not found' });
      var chunks = [], size = 0;
      rq.on('data', function (c) { size += c.length; if (size > 8 * 1024 * 1024) rq.destroy(); else chunks.push(c); });
      rq.on('end', function () {
        var msg;
        try { msg = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch (e) { return send(400, { ok: false, error: 'bad JSON' }); }
        var fn = tools[msg.tool];
        if (!fn) return send(404, { ok: false, error: 'unknown tool ' + msg.tool });
        queue = queue.then(async function () {
          if (deps.onStatus) deps.onStatus('AI: ' + msg.tool + '…');
          try {
            var data = await fn(msg.args || {});
            send(200, { ok: true, data: data });
            if (deps.onStatus) deps.onStatus('AI: ' + msg.tool + ' done.', 'ok');
          } catch (e) {
            send(200, { ok: false, error: e.message || String(e) });
            if (deps.onStatus) deps.onStatus('AI: ' + msg.tool + ' failed: ' + (e.message || e), 'err');
          }
        });
      });
    });

    return new Promise(function (resolve, reject) {
      var port = deps.port || 7823, tries = 0;
      server.on('error', function (e) {
        if (e.code === 'EADDRINUSE' && tries++ < 10) { port++; server.listen(port, '127.0.0.1'); }
        else reject(e);
      });
      server.on('listening', function () {
        mkdirs(path.dirname(file));
        fs.writeFileSync(file, JSON.stringify({ port: port, token: token, pid: process.pid, version: VERSION, started: new Date().toISOString() }));
        try { fs.chmodSync(file, 384); } catch (e) {}   // 0600 where supported
        resolve({ port: port, file: file, stop: function () {
          try { server.close(); } catch (e) {}
          // only remove the file if it is still ours (another AE/panel may have started since)
          try { if (JSON.parse(fs.readFileSync(file, 'utf8')).token === token) fs.unlinkSync(file); } catch (e) {}
        } });
      });
      server.listen(port, '127.0.0.1');
    });
  }

  root.FestBridge = { start: start, bridgeDir: bridgeDir, VERSION: VERSION };
  if (typeof module !== 'undefined' && module.exports) module.exports = root.FestBridge;
})(typeof window !== 'undefined' ? window : global);
