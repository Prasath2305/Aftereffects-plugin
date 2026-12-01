/*
 * FestCut × Claude Code. Rates clips by running the local Claude Code CLI (`claude -p`),
 * so it uses whatever account is logged in to Claude Code on this PC (Pro/Max subscription).
 * No API key is used: ANTHROPIC_API_KEY / ANTHROPIC_AUTH_TOKEN are removed from the child process.
 *
 *   FestClaude.check(opts)                    -> Promise<{ ok, version }>
 *   FestClaude.rateClips(clips, opts, onProg) -> Promise<{ [clipId]: { energy, best:[s], bad:[s], tags } }>
 *     clips: [{ id, name, path, duration, still }]
 *     opts:  { claudePath, ffmpegPath, model, batchSize }
 */
(function (root) {
  'use strict';
  var req = typeof require === 'function' ? require : (root.cep_node && root.cep_node.require);
  var cp = req('child_process'), fs = req('fs'), os = req('os'), path = req('path');
  var WIN = process.platform === 'win32';
  var FRAMES = 6;

  function cleanEnv() {
    var env = {}, k;
    for (k in process.env) env[k] = process.env[k];
    delete env.ANTHROPIC_API_KEY;      // force the logged-in subscription, never API billing
    delete env.ANTHROPIC_AUTH_TOKEN;
    delete env.CLAUDECODE;             // in case AE was started from inside a Claude Code session
    return env;
  }

  // Run the CLI. Arguments are plain tokens (no quotes or special characters), so using
  // the shell on Windows (needed for claude.cmd from npm) is safe. The prompt goes in on stdin.
  function runClaude(args, input, o) {
    return new Promise(function (resolve, reject) {
      var bin = (o && o.claudePath) || 'claude';
      if (WIN && /\s/.test(bin)) bin = '"' + bin + '"';        // shell needs quotes around paths with spaces
      var child = cp.spawn(bin, args, {
        cwd: (o && o.cwd) || os.tmpdir(), env: cleanEnv(), shell: WIN, windowsHide: true
      });
      var out = '', err = '', done = false;
      var timer = setTimeout(function () {
        if (done) return; done = true;
        try { child.kill(); } catch (e) {}
        reject(new Error('Claude Code took too long (over ' + Math.round(((o && o.timeout) || 300000) / 1000) + ' s).'));
      }, (o && o.timeout) || 300000);
      child.stdout.on('data', function (d) { out += d; });
      child.stderr.on('data', function (d) { err += d; });
      child.on('error', function (e) {
        if (done) return; done = true; clearTimeout(timer);
        reject(new Error('Could not start Claude Code (' + e.message + '). Is it installed?'));
      });
      child.on('close', function (code) {
        if (done) return; done = true; clearTimeout(timer);
        if (code !== 0 && !out) {
          var msg = (err || '').trim();
          if (/not recognized|not found|ENOENT/i.test(msg)) msg = 'Claude Code is not installed or not on PATH. Set its path in Settings.';
          else if (/log ?in|auth|credential/i.test(msg)) msg = 'Claude Code is not logged in. Open a terminal, run "claude" and log in with your Claude account.';
          return reject(new Error(msg || ('Claude Code exited with code ' + code)));
        }
        resolve(out);
      });
      if (input) child.stdin.write(input);
      child.stdin.end();
    });
  }

  function check(o) {
    return runClaude(['--version'], '', { claudePath: o && o.claudePath, timeout: 20000 }).then(function (out) {
      return { ok: true, version: out.trim().split(/\s+/)[0] };
    });
  }

  // One strip image per clip: FRAMES frames side by side, frame k at k*duration/FRAMES seconds.
  function makeStrip(clip, dir, ffmpegPath) {
    var file = path.join(dir, 'clip_' + clip.id + '.jpg');
    var vf = 'scale=320:320:force_original_aspect_ratio=decrease';
    var args = ['-v', 'error', '-y', '-i', clip.path];
    var times = [0];
    if (!clip.still) {
      var fps = FRAMES / Math.max(0.1, clip.duration);
      vf = 'fps=' + fps.toFixed(5) + ',' + vf + ',tile=' + FRAMES + 'x1';
      times = [];
      for (var k = 0; k < FRAMES; k++) times.push(Math.round(k * clip.duration / FRAMES * 100) / 100);
    }
    args.push('-vf', vf, '-frames:v', '1', file);
    return new Promise(function (resolve, reject) {
      cp.execFile(ffmpegPath || 'ffmpeg', args, { windowsHide: true }, function (e, so, se) {
        if (e) return reject(new Error('ffmpeg could not read ' + clip.name + ': ' + (se || e.message)));
        resolve({ id: clip.id, file: path.basename(file), times: times });
      });
    });
  }

  function buildPrompt(strips, clipsById) {
    var lines = strips.map(function (s) {
      var c = clipsById[s.id];
      return '- id ' + s.id + ': ' + s.file + ' (' + c.name + ', ' + (c.still ? 'still image' : c.duration.toFixed(1) + ' s') +
        ', ' + s.times.length + ' frame' + (s.times.length > 1 ? 's' : '') + ')';
    });
    return [
      'You are the assistant editor on a fast, beat-cut music montage (event recap / hype reel).',
      'The current folder has one image per clip. Each image shows frames from the clip left to right: frame 0 is the start, the last frame is near the end.',
      'Read every image listed below, then judge each clip as montage material.',
      '',
      'Clips:',
      lines.join('\n'),
      '',
      'Reply with ONLY this JSON, no other text:',
      '{"clips":[{"id":<id>,"energy":<0..1, how exciting the shot is: crowd, dancing, lights, movement = high; static, empty, plain = low>,' +
        '"best":[<frame indexes of the strongest moments, best first>],' +
        '"bad":[<frame indexes that are blurry, too dark, mid-pan, or boring>],' +
        '"tags":[<2-4 short words, e.g. "crowd","stage","closeup","wide","logo">]}]}',
      'Include every clip id exactly once.'
    ].join('\n');
  }

  function extractJson(text) {
    var a = text.indexOf('{'), b = text.lastIndexOf('}');
    if (a < 0 || b <= a) throw new Error('no JSON in reply');
    return JSON.parse(text.slice(a, b + 1));
  }

  // works on the old Node versions inside AE 2019/2020 panels (no recursive mkdir / rmSync there)
  function mkdirs(d) { if (fs.existsSync(d)) return; mkdirs(path.dirname(d)); fs.mkdirSync(d); }
  function rmDir(d) {
    if (!fs.existsSync(d)) return;
    fs.readdirSync(d).forEach(function (f) { try { fs.unlinkSync(path.join(d, f)); } catch (e) {} });
    try { fs.rmdirSync(d); } catch (e) {}
  }
  var mem = {};
  var store = typeof localStorage !== 'undefined' ? localStorage
    : { getItem: function (k) { return k in mem ? mem[k] : null; }, setItem: function (k, v) { mem[k] = v; } };

  function cacheKey(c) {
    try { var st = fs.statSync(c.path); return 'festcut-ai:' + c.path + '|' + st.size + '|' + st.mtimeMs; }
    catch (e) { return null; }
  }

  async function rateBatch(batch, o, dir) {
    var byId = {};
    batch.forEach(function (c) { byId[c.id] = c; });
    var strips = [];
    for (var i = 0; i < batch.length; i++) strips.push(await makeStrip(batch[i], dir, o.ffmpegPath));
    var args = ['-p', '--output-format', 'json', '--tools', 'Read', '--no-session-persistence',
      '--strict-mcp-config', '--disable-slash-commands', '--model', o.model || 'sonnet'];
    var prompt = buildPrompt(strips, byId), parsed = null, lastErr;
    for (var attempt = 0; attempt < 2 && !parsed; attempt++) {
      try {
        var raw = await runClaude(args, prompt + (attempt ? '\n\nYour last reply was not valid JSON. Reply with the JSON only.' : ''),
          { claudePath: o.claudePath, cwd: dir, timeout: 120000 + batch.length * 20000 });
        var env = JSON.parse(raw);
        if (env.is_error) throw new Error(env.result || env.subtype || 'Claude Code reported an error');
        parsed = env.structured_output || extractJson(String(env.result || ''));
      } catch (e) { lastErr = e; }
    }
    if (!parsed) throw new Error('Claude did not return usable ratings: ' + (lastErr && lastErr.message));

    var out = {};
    (parsed.clips || []).forEach(function (r) {
      var s = strips.filter(function (x) { return x.id === r.id; })[0];
      if (!s) return;
      var toTimes = function (idx) {
        return (idx || []).map(Number).filter(function (k) { return k >= 0 && k < s.times.length; })
          .map(function (k) { return s.times[k]; });
      };
      out[r.id] = {
        energy: Math.max(0, Math.min(1, Number(r.energy) || 0.5)),
        best: toTimes(r.best), bad: toTimes(r.bad),
        tags: (r.tags || []).slice(0, 4).map(String)
      };
    });
    return out;
  }

  async function rateClips(clips, o, onProgress) {
    o = o || {};
    var results = {}, todo = [];
    clips.forEach(function (c) {
      if (!c.path) return;                                    // comps etc. have no file
      var key = cacheKey(c), hit = key && store.getItem(key);
      if (hit) { try { results[c.id] = JSON.parse(hit); return; } catch (e) {} }
      todo.push(c);
    });
    if (!todo.length) return results;

    var dir = path.join(os.tmpdir(), 'festcut', String(Date.now()));
    mkdirs(dir);
    var size = o.batchSize || 12;
    try {
      for (var i = 0; i < todo.length; i += size) {
        var batch = todo.slice(i, i + size);
        if (onProgress) onProgress('Claude is watching clips ' + (i + 1) + '–' + (i + batch.length) + ' of ' + todo.length + '…');
        var r = await rateBatch(batch, o, dir);
        batch.forEach(function (c) {
          if (!r[c.id]) return;
          results[c.id] = r[c.id];
          var key = cacheKey(c);
          if (key) store.setItem(key, JSON.stringify(r[c.id]));
        });
      }
    } finally {
      rmDir(dir);
    }
    return results;
  }

  root.FestClaude = { check: check, rateClips: rateClips, buildPrompt: buildPrompt, _runClaude: runClaude, _makeStrip: makeStrip };
  if (typeof module !== 'undefined' && module.exports) module.exports = root.FestClaude;
})(typeof window !== 'undefined' ? window : global);
