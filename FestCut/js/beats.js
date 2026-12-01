/*
 * FestCut beat detection.
 * Pure JS, no dependencies. Works in the CEP panel (browser + Node) and in plain Node for testing.
 *
 *   detectBeats(Float32Array monoSamples, sampleRate) -> { bpm, duration, beats: [{ t, s, e }], envelope, fps }
 *     t = time in seconds, s = hit strength 0..1, e = loudness around the beat 0..1
 *
 * Method: onset envelope (log-energy flux of a low band + full band) -> tempo by
 * autocorrelation with a 120 BPM prior -> beat positions by dynamic programming
 * (Ellis 2007), so beats follow the music instead of a rigid grid.
 */
(function (root) {
  'use strict';

  function percentile(arr, p) {
    if (!arr.length) return 0;
    var a = Array.prototype.slice.call(arr).sort(function (x, y) { return x - y; });
    var i = Math.min(a.length - 1, Math.max(0, Math.round((a.length - 1) * p)));
    return a[i];
  }

  function detectBeats(x, sr, opt) {
    opt = opt || {};
    var minBpm = opt.minBpm || 70, maxBpm = opt.maxBpm || 190;
    var hop = Math.max(1, Math.round(sr * 0.01));          // 10 ms frames
    var fps = sr / hop;
    var n = Math.floor(x.length / hop);
    if (n < fps * 3) throw new Error('Audio is too short to analyse (need at least 3 seconds).');

    // 1) Frame energies: low band (2x one-pole low-pass ~150 Hz = kick/bass) and full band.
    var a = Math.exp(-2 * Math.PI * 150 / sr), lp1 = 0, lp2 = 0;
    var eLow = new Float64Array(n), eAll = new Float64Array(n);
    var i, j;
    for (i = 0; i < n; i++) {
      var sL = 0, sA = 0, end = (i + 1) * hop;
      for (j = i * hop; j < end; j++) {
        var v = x[j];
        lp1 = (1 - a) * v + a * lp1;
        lp2 = (1 - a) * lp1 + a * lp2;
        sL += lp2 * lp2; sA += v * v;
      }
      eLow[i] = sL / hop; eAll[i] = sA / hop;
    }
    var mLow = 0, mAll = 0;
    for (i = 0; i < n; i++) { mLow += eLow[i]; mAll += eAll[i]; }
    mLow = mLow / n || 1e-12; mAll = mAll / n || 1e-12;

    // 2) Onset envelope: positive log-energy differences.
    var on = new Float64Array(n), pL = Math.log(0.01 + eLow[0] / mLow), pA = Math.log(0.01 + eAll[0] / mAll);
    for (i = 1; i < n; i++) {
      var cL = Math.log(0.01 + eLow[i] / mLow), cA = Math.log(0.01 + eAll[i] / mAll);
      on[i] = Math.max(0, cL - pL) * 1.0 + Math.max(0, cA - pA) * 0.6;
      pL = cL; pA = cA;
    }
    // light smoothing, then remove the local mean (0.5 s window) so loud passages don't dominate
    var sm = new Float64Array(n);
    for (i = 0; i < n; i++) sm[i] = (on[i - 1] || 0) * 0.25 + on[i] * 0.5 + (on[i + 1] || 0) * 0.25;
    var W = Math.round(fps * 0.25), run = 0, cnt = 0, env = new Float64Array(n);
    for (i = 0; i < Math.min(n, W); i++) { run += sm[i]; cnt++; }
    for (i = 0; i < n; i++) {
      if (i + W < n) { run += sm[i + W]; cnt++; }
      if (i - W - 1 >= 0) { run -= sm[i - W - 1]; cnt--; }
      env[i] = Math.max(0, sm[i] - run / cnt);
    }
    var mean = 0, sd = 0;
    for (i = 0; i < n; i++) mean += env[i];
    mean /= n;
    for (i = 0; i < n; i++) sd += (env[i] - mean) * (env[i] - mean);
    sd = Math.sqrt(sd / n) || 1;
    for (i = 0; i < n; i++) env[i] /= sd;

    // 3) Tempo: autocorrelation weighted by a log-Gaussian prior around 120 BPM.
    var minLag = Math.max(2, Math.floor(fps * 60 / maxBpm)), maxLag = Math.ceil(fps * 60 / minBpm);
    var ac = new Float64Array(maxLag + 2), best = -1, bestLag = minLag;
    for (var lag = minLag - 1; lag <= maxLag + 1; lag++) {
      var s = 0;
      for (i = 0; i + lag < n; i++) s += env[i] * env[i + lag];
      ac[lag] = s / (n - lag);
    }
    for (lag = minLag; lag <= maxLag; lag++) {
      var bpm = 60 * fps / lag;
      var oct = Math.log(bpm / (opt.preferBpm || 120)) / Math.LN2;
      var w = ac[lag] * Math.exp(-0.5 * oct * oct / (0.9 * 0.9));
      if (w > best) { best = w; bestLag = lag; }
    }
    // parabolic refinement for a fractional period
    var y0 = ac[bestLag - 1], y1 = ac[bestLag], y2 = ac[bestLag + 1], den = y0 - 2 * y1 + y2;
    var P = bestLag + (den !== 0 ? Math.max(-0.5, Math.min(0.5, 0.5 * (y0 - y2) / den)) : 0);

    // 4) Beat tracking by dynamic programming.
    var tight = opt.tightness || 100;
    var score = new Float64Array(n), back = new Int32Array(n);
    var lo = Math.round(P / 2), hi = Math.round(2 * P);
    for (i = 0; i < n; i++) {
      var bv = -Infinity, bi = -1;
      for (j = i - hi; j <= i - lo; j++) {
        if (j < 0) continue;
        var r = Math.log((i - j) / P), cand = score[j] - tight * r * r;
        if (cand > bv) { bv = cand; bi = j; }
      }
      if (bi >= 0 && bv > 0) { score[i] = env[i] + bv; back[i] = bi; }
      else { score[i] = env[i]; back[i] = -1; }
    }
    // pick the best end point in the last period, then backtrack
    var endBest = -Infinity, t0 = n - 1;
    for (i = Math.max(0, n - Math.round(P)); i < n; i++) if (score[i] > endBest) { endBest = score[i]; t0 = i; }
    var frames = [];
    for (i = t0; i >= 0; i = back[i]) frames.push(i);
    frames.reverse();

    // 5) Describe each beat: strength (onset peak) and loudness.
    var strengths = [], louds = [];
    for (i = 0; i < frames.length; i++) {
      var f = frames[i], pk = 0, ld = 0, c2 = 0;
      for (j = Math.max(0, f - 2); j <= Math.min(n - 1, f + 2); j++) pk = Math.max(pk, env[j]);
      for (j = Math.max(0, f - Math.round(P / 2)); j < Math.min(n, f + Math.round(P / 2)); j++) { ld += eAll[j]; c2++; }
      strengths.push(pk); louds.push(Math.log(1e-6 + ld / Math.max(1, c2)));
    }
    var sTop = percentile(strengths, 0.95) || 1;
    var lMin = percentile(louds, 0.05), lMax = percentile(louds, 0.95);
    var beats = [];
    for (i = 0; i < frames.length; i++) {
      beats.push({
        t: Math.round(frames[i] / fps * 1000) / 1000,
        s: Math.min(1, strengths[i] / sTop),
        e: lMax > lMin ? Math.max(0, Math.min(1, (louds[i] - lMin) / (lMax - lMin))) : 0.5
      });
    }

    // downsampled envelope for drawing (max 1000 points)
    var step = Math.max(1, Math.ceil(n / 1000)), envOut = [];
    for (i = 0; i < n; i += step) {
      var m = 0;
      for (j = i; j < Math.min(n, i + step); j++) m = Math.max(m, env[j]);
      envOut.push(Math.round(m * 100) / 100);
    }

    return {
      bpm: Math.round(60 * fps / P * 10) / 10,
      duration: x.length / sr,
      beats: beats,
      envelope: envOut,
      envelopeStep: step / fps
    };
  }

  // Node-only helper: decode any audio/video file to mono float samples with ffmpeg.
  function decodeWithFfmpeg(path, ffmpegPath, sampleRate) {
    var cp = require('child_process');
    sampleRate = sampleRate || 22050;
    return new Promise(function (resolve, reject) {
      cp.execFile(ffmpegPath || 'ffmpeg',
        ['-v', 'error', '-i', path, '-vn', '-ac', '1', '-ar', String(sampleRate), '-f', 'f32le', '-'],
        { encoding: 'buffer', maxBuffer: 1024 * 1024 * 1024, windowsHide: true },
        function (err, stdout, stderr) {
          if (err) return reject(new Error('ffmpeg failed: ' + (stderr && stderr.toString() || err.message)));
          var copy = new Uint8Array(stdout.length);
          copy.set(stdout);
          resolve({ samples: new Float32Array(copy.buffer, 0, Math.floor(copy.length / 4)), sampleRate: sampleRate });
        });
    });
  }

  var api = { detectBeats: detectBeats, decodeWithFfmpeg: decodeWithFfmpeg, percentile: percentile };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.FestBeats = api;
})(typeof window !== 'undefined' ? window : this);
