/* FestCut panel logic. Runs in the CEP browser with Node enabled (manifest: --enable-nodejs --mixed-context). */
(function () {
  'use strict';

  var nodeRequire = typeof require === 'function' ? require : (window.cep_node && window.cep_node.require);
  var fs = nodeRequire ? nodeRequire('fs') : null;
  var $ = function (id) { return document.getElementById(id); };
  var state = { musicPath: null, folder: null, analysis: null, analysedPath: null };

  // ---------------------------------------------------------------- host bridge
  function host(fn, args) {
    return new Promise(function (resolve, reject) {
      var cep = window.__adobe_cep__;
      if (!cep) return reject(new Error('Not running inside After Effects.'));
      var script = 'FestCut.' + fn + '(' + (args === undefined ? '' : JSON.stringify(JSON.stringify(args))) + ')';
      cep.evalScript(script, function (res) {
        if (res === 'EvalScript error.' || res === undefined) {
          return reject(new Error('host.jsx did not load. Restart After Effects, then open the panel again.'));
        }
        var out;
        try { out = JSON.parse(res); } catch (e) { return reject(new Error(String(res))); }
        if (out.ok) resolve(out.data); else reject(new Error(out.error));
      });
    });
  }

  // ---------------------------------------------------------------- status
  function status(msg, kind) {
    var el = $('status');
    el.textContent = msg;
    el.className = kind || 'muted';
  }
  async function run(btn, label, fn) {
    var buttons = document.querySelectorAll('button');
    buttons.forEach(function (b) { b.disabled = true; });
    status(label + '…');
    try {
      var msg = await fn();
      status(msg || 'Done.', 'ok');
    } catch (e) {
      console.error(e);
      status(e.message || String(e), 'err');
    } finally {
      buttons.forEach(function (b) { b.disabled = false; });
    }
  }

  // ---------------------------------------------------------------- audio
  async function decode(path) {
    if (!fs) throw new Error('Node.js is not enabled for this panel (check manifest.xml).');
    // 1) Chromium's own decoder (WAV, MP3, usually OGG/FLAC)
    try {
      var buf = fs.readFileSync(path);
      var ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
      var ctx = new OfflineAudioContext(1, 1, 22050);
      var audio = await ctx.decodeAudioData(ab);
      var n = audio.length, mono = new Float32Array(n);
      for (var c = 0; c < audio.numberOfChannels; c++) {
        var ch = audio.getChannelData(c);
        for (var i = 0; i < n; i++) mono[i] += ch[i] / audio.numberOfChannels;
      }
      return { samples: mono, sampleRate: audio.sampleRate };
    } catch (e) {
      // 2) ffmpeg (needed for AAC/M4A and video files)
      try {
        return await FestBeats.decodeWithFfmpeg(path, tools().ffmpegPath);
      } catch (e2) {
        throw new Error('Could not read this audio. Convert it to WAV or MP3, or install ffmpeg. (' + e2.message + ')');
      }
    }
  }

  async function analyse(path) {
    if (state.analysis && state.analysedPath === path) return state.analysis;
    status('Analysing beats…');
    var a = await decode(path);
    var res = FestBeats.detectBeats(a.samples, a.sampleRate);
    state.analysis = res; state.analysedPath = path;
    drawBeats(res);
    $('beatInfo').textContent = res.bpm + ' BPM · ' + res.beats.length + ' beats · ' + res.duration.toFixed(1) + ' s';
    return res;
  }

  function drawBeats(res) {
    var cv = $('beatView'), dpr = window.devicePixelRatio || 1;
    cv.width = cv.clientWidth * dpr; cv.height = cv.clientHeight * dpr;
    var g = cv.getContext('2d'), W = cv.width, H = cv.height, env = res.envelope, i;
    g.clearRect(0, 0, W, H);
    var max = Math.max.apply(null, env) || 1;
    g.fillStyle = '#4b4b4b';
    for (i = 0; i < env.length; i++) {
      var h = Math.min(1, env[i] / (max * 0.6)) * H;
      g.fillRect(i / env.length * W, H - h, Math.max(1, W / env.length), h);
    }
    var start = parseFloat($('start').value) || 0, maxD = parseFloat($('maxDuration').value) || 30;
    g.fillStyle = 'rgba(45,140,235,.15)';
    g.fillRect(start / res.duration * W, 0, maxD / res.duration * W, H);
    res.beats.forEach(function (b) {
      g.fillStyle = b.s > 0.85 ? '#ffb347' : 'rgba(45,140,235,.7)';
      g.fillRect(b.t / res.duration * W, 0, dpr, b.s > 0.85 ? H : H * 0.35);
    });
  }

  // ---------------------------------------------------------------- settings
  var SAVED = ['start', 'maxDuration', 'order', 'rhythm', 'mix_cut', 'mix_whip', 'mix_whipV', 'mix_zoom', 'mix_flash',
    'rampChance', 'transitionFrames', 'impacts', 'grade', 'format', 'fps', 'compName', 'seed', 'cutEvery', 'reverse',
    'useClaude', 'claudeModel', 'claudePath', 'ffmpegPath', 'allowScripts'];
  function loadSettings() {
    var s = {};
    try { s = JSON.parse(localStorage.getItem('festcut') || '{}'); } catch (e) {}
    SAVED.forEach(function (id) {
      if (!(id in s)) return;
      var el = $(id);
      if (el.type === 'checkbox') el.checked = s[id]; else el.value = s[id];
    });
  }
  function saveSettings() {
    var s = {};
    SAVED.forEach(function (id) { var el = $(id); s[id] = el.type === 'checkbox' ? el.checked : el.value; });
    localStorage.setItem('festcut', JSON.stringify(s));
  }
  function num(id) { return parseFloat($(id).value); }
  function tools() {
    return { claudePath: $('claudePath').value.trim() || 'claude', ffmpegPath: $('ffmpegPath').value.trim() || 'ffmpeg' };
  }
  function clipSource() { return document.querySelector('input[name=clipSource]:checked').value; }

  // ---------------------------------------------------------------- wiring
  document.querySelectorAll('.tab').forEach(function (t) {
    t.addEventListener('click', function () {
      document.querySelectorAll('.tab').forEach(function (x) { x.classList.toggle('active', x === t); });
      document.querySelectorAll('.pane').forEach(function (p) { p.classList.toggle('active', p.id === 'tab-' + t.dataset.tab); });
    });
  });
  document.querySelectorAll('input[name=clipSource]').forEach(function (r) {
    r.addEventListener('change', function () { $('folderRow').hidden = clipSource() !== 'folder'; });
  });
  $('useClaude').addEventListener('change', function () { $('claudeRow').hidden = !this.checked; });
  document.addEventListener('change', function () {
    saveSettings();
    if (state.analysis) drawBeats(state.analysis);
  });

  function setMusic(path, name) {
    state.musicPath = path;
    $('musicName').textContent = name || path.split(/[\\/]/).pop();
    $('musicName').classList.remove('muted');
    return analyse(path).then(function (r) { return 'Found ' + r.beats.length + ' beats at ' + r.bpm + ' BPM.'; });
  }

  $('btnPickMusic').onclick = function () {
    run(this, 'Choosing music', async function () {
      var p = await host('pickMusic');
      if (!p) return 'Cancelled.';
      return setMusic(p);
    });
  };
  $('btnSelMusic').onclick = function () {
    run(this, 'Reading selection', async function () {
      var a = await host('selectedAudio');
      return setMusic(a.path, a.name);
    });
  };
  $('btnPickFolder').onclick = function () {
    run(this, 'Choosing folder', async function () {
      var p = await host('pickFolder');
      if (!p) return 'Cancelled.';
      state.folder = p;
      $('folderName').textContent = p.split(/[\\/]/).pop();
      $('folderName').classList.remove('muted');
      return 'Folder set.';
    });
  };

  $('btnBuild').onclick = function () {
    run(this, 'Building edit', async function () {
      if (!state.musicPath) throw new Error('Choose the music first.');
      var analysis = await analyse(state.musicPath);
      status('Collecting clips…');
      var clips = await host('collectClips', { source: clipSource(), folder: state.folder });
      var rated = 0;
      if ($('useClaude').checked) {
        var t = tools();
        var ratings = await FestClaude.rateClips(clips, { claudePath: t.claudePath, ffmpegPath: t.ffmpegPath, model: $('claudeModel').value },
          function (msg) { status(msg); });
        clips.forEach(function (c) { if (ratings[c.id]) { c.ai = ratings[c.id]; rated++; } });
      }
      var plan = FestPlan.planEdit(analysis, clips, {
        start: num('start'),
        maxDuration: num('maxDuration'),
        rhythm: $('rhythm').value,
        order: $('order').value,
        mix: { cut: num('mix_cut'), whip: num('mix_whip'), whipV: num('mix_whipV'), zoom: num('mix_zoom'), flash: num('mix_flash') },
        impacts: $('impacts').checked,
        rampChance: num('rampChance') / 100,
        seed: num('seed')
      });
      var wh = $('format').value.split('x');
      status('Building ' + plan.segments.length + ' shots in After Effects…');
      var r = await host('buildEdit', {
        plan: plan, musicPath: state.musicPath, name: $('compName').value,
        width: +wh[0], height: +wh[1], fps: num('fps'),
        transitionFrames: num('transitionFrames'), grade: $('grade').checked
      });
      return 'Built "' + r.comp + '": ' + r.layers + ' shots, ' + r.transitions + ' transitions, ' +
        r.impacts + ' impacts, ' + r.ramps + ' ramps, ' + r.duration.toFixed(1) + ' s' +
        (plan.usedRatings ? ' (Claude rated ' + rated + ' clips)' : '') + '.';
    });
  };

  // ---- toolkit
  $('btnMarkers').onclick = function () {
    run(this, 'Adding beat markers', async function () {
      var a = await host('selectedAudio');
      if (!a.layerIndex) throw new Error('Select the music layer in the timeline (not the Project panel).');
      var res = await analyse(a.path);
      var r = await host('addBeatMarkers', {
        layerIndex: a.layerIndex,
        beats: res.beats.map(function (b) { return { t: b.t, hit: b.s > 0.85 }; })
      });
      return 'Added ' + r.markers + ' markers (' + res.bpm + ' BPM).';
    });
  };
  $('btnCutBeats').onclick = function () {
    run(this, 'Cutting to beats', async function () {
      var r = await host('cutSelectedToBeats', { every: +$('cutEvery').value });
      return 'Cut ' + r.cut + ' layers to the beat.';
    });
  };
  document.querySelectorAll('[data-fx]').forEach(function (b) {
    b.onclick = function () {
      var kind = b.dataset.fx;
      run(b, 'Adding ' + kind, async function () {
        var r = await host('transitionAtPlayhead', { kind: kind, frames: num('transitionFrames'), reverse: $('reverse').checked });
        return 'Added ' + kind + ' at ' + r.t.toFixed(2) + ' s.';
      });
    };
  });
  $('btnRamp').onclick = function () {
    run(this, 'Ramping', async function () { var r = await host('rampSelected'); return 'Ramped ' + r.ramped + ' layer(s).'; });
  };
  $('btnGrade').onclick = function () {
    run(this, 'Adding grade', async function () { await host('addGrade', {}); return 'Grade added on top of the comp.'; });
  };

  $('btnCheck').onclick = function () {
    run(this, 'Checking tools', async function () {
      var t = tools(), parts = [], bad = false;
      try { var c = await FestClaude.check(t); parts.push('Claude Code ' + c.version + ' OK'); }
      catch (e) { parts.push('Claude Code: ' + e.message); bad = true; }
      try {
        await new Promise(function (res, rej) {
          nodeRequire('child_process').execFile(t.ffmpegPath, ['-version'], { windowsHide: true }, function (e) { if (e) rej(e); else res(); });
        });
        parts.push('ffmpeg OK');
      } catch (e) { parts.push('ffmpeg not found (needed for Claude ratings and M4A/AAC music)'); bad = true; }
      if (bad) throw new Error(parts.join(' · '));
      return parts.join(' · ');
    });
  };
  $('btnClearCache').onclick = function () {
    var n = 0;
    Object.keys(localStorage).forEach(function (k) { if (k.indexOf('festcut-ai:') === 0) { localStorage.removeItem(k); n++; } });
    status('Forgot ' + n + ' clip rating(s).', 'ok');
  };

  // ---- AI bridge for MCP clients (Claude Code, Claude Desktop, Antigravity)
  // Downscale a PNG/JPEG on disk to a JPEG data string, so agents get a light image.
  function shrinkImage(file, maxSide) {
    return new Promise(function (resolve, reject) {
      var raw = fs.readFileSync(file), ext = /\.png$/i.test(file) ? 'png' : 'jpeg';
      var img = new Image();
      img.onload = function () {
        var k = Math.min(1, (maxSide || 900) / Math.max(img.width, img.height));
        var cv = document.createElement('canvas');
        cv.width = Math.round(img.width * k); cv.height = Math.round(img.height * k);
        cv.getContext('2d').drawImage(img, 0, 0, cv.width, cv.height);
        resolve({ data: cv.toDataURL('image/jpeg', 0.85).split(',')[1], mimeType: 'image/jpeg' });
      };
      img.onerror = function () { reject(new Error('Could not read image ' + file)); };
      img.src = 'data:image/' + ext + ';base64,' + raw.toString('base64');
    });
  }

  function startBridge() {
    if (!nodeRequire || !window.FestBridge) { $('bridgeInfo').textContent = 'Unavailable (Node.js disabled).'; return; }
    FestBridge.start({
      callHost: host,
      analyse: analyse,
      makeStrip: function (clip, dir) { return FestClaude._makeStrip(clip, dir, tools().ffmpegPath); },
      shrinkImage: shrinkImage,
      allowScripts: function () { return $('allowScripts').checked; },
      onStatus: status
    }).then(function (b) {
      $('bridgeInfo').textContent = 'Listening on 127.0.0.1:' + b.port + ' · agents can connect.';
      $('bridgeInfo').className = 'small ok';
      window.addEventListener('beforeunload', b.stop);
    }).catch(function (e) {
      $('bridgeInfo').textContent = 'Bridge failed: ' + e.message;
      $('bridgeInfo').className = 'small err';
    });
  }

  // ---- start
  loadSettings();
  $('claudeRow').hidden = !$('useClaude').checked;
  startBridge();
  host('ping').then(function (r) { status('Connected to After Effects ' + r.app + '.', 'ok'); })
    .catch(function (e) { status(e.message, 'err'); });
})();
