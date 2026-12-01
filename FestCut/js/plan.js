/*
 * FestCut edit planner. Turns a beat analysis + a clip list into a complete edit
 * decision list that host.jsx simply executes. Pure JS so it can be tested in Node.
 *
 *   planEdit(analysis, clips, options) -> {
 *     start, duration, bpm,
 *     segments: [{ a, b, clipId, srcIn, stretch, ramp }],   // comp time, seconds
 *     cuts:     [{ t, kind: 'cut'|'whip'|'whipV'|'zoom'|'flash', impact }]
 *   }
 */
(function (root) {
  'use strict';

  // Park-Miller PRNG; host.jsx uses the same one, so a seed always gives the same edit.
  function rng(seed) {
    var s = Math.floor(Math.abs(seed || 1)) % 2147483647 || 1;
    return function () { s = (s * 16807) % 2147483647; return (s - 1) / 2147483646; };
  }

  function percentile(arr, p) {
    if (!arr.length) return 0;
    var a = arr.slice().sort(function (x, y) { return x - y; });
    return a[Math.min(a.length - 1, Math.max(0, Math.round((a.length - 1) * p)))];
  }

  function pickWeighted(mix, r) {
    var keys = Object.keys(mix), total = 0, i;
    for (i = 0; i < keys.length; i++) total += Math.max(0, mix[keys[i]] || 0);
    if (total <= 0) return 'cut';
    var x = r() * total;
    for (i = 0; i < keys.length; i++) { x -= Math.max(0, mix[keys[i]] || 0); if (x <= 0) return keys[i]; }
    return keys[keys.length - 1];
  }

  var DEFAULTS = {
    start: 0,             // where in the song the edit starts (s); snapped to the next beat
    maxDuration: 30,      // longest edit (s); ends on a beat
    rhythm: 'adaptive',   // 1 | 2 | 4 | 'adaptive' (cut faster when the song is louder)
    minSegment: 0.3,      // never cut faster than this (s)
    mix: { cut: 35, whip: 25, whipV: 10, zoom: 20, flash: 10 },
    impacts: true,        // flash + shake on the hardest hits
    impactShare: 0.12,    // top share of hits treated as impacts
    rampChance: 0.25,     // share of longer shots that get a speed ramp
    order: 'shuffle',     // 'shuffle' | 'name' | 'selection'
    seed: 7
  };

  function planEdit(analysis, clips, o) {
    var opt = {}, k;
    for (k in DEFAULTS) opt[k] = DEFAULTS[k];
    for (k in (o || {})) if (o[k] !== undefined && o[k] !== null && o[k] !== '') opt[k] = o[k];
    var r = rng(opt.seed);

    if (!clips || !clips.length) throw new Error('No clips to edit.');
    var all = analysis.beats;
    var first = -1, i;
    for (i = 0; i < all.length; i++) if (all[i].t >= opt.start - 0.02) { first = i; break; }
    if (first < 0) throw new Error('No beats after the chosen start time.');
    var start = all[first].t, beats = [];
    for (i = first; i < all.length && all[i].t - start <= opt.maxDuration + 1e-6; i++) beats.push(all[i]);
    if (beats.length < 3) throw new Error('Not enough beats in the chosen range.');

    // --- choose which beats become cuts ---
    var energy = beats.map(function (b, idx) {           // loudness smoothed over 4 beats
      var s = 0, c = 0;
      for (var j = Math.max(0, idx - 2); j <= Math.min(beats.length - 1, idx + 1); j++) { s += beats[j].e; c++; }
      return s / c;
    });
    var eHi = percentile(energy, 0.7), eLo = percentile(energy, 0.3);
    function stepAt(idx) {
      if (opt.rhythm !== 'adaptive') return Math.max(1, parseInt(opt.rhythm, 10) || 2);
      if (energy[idx] >= eHi) return 1;
      if (energy[idx] <= eLo) return 4;
      return 2;
    }
    var bounds = [0], cur = 0;
    while (true) {
      var nx = cur + stepAt(cur);
      while (nx < beats.length && beats[nx].t - beats[cur].t < opt.minSegment) nx++;
      if (nx >= beats.length) break;
      bounds.push(nx); cur = nx;
    }
    if (bounds.length < 2) bounds.push(beats.length - 1);

    // --- transitions on each cut ---
    var cutStrength = bounds.slice(1).map(function (bi) { return beats[bi].s; });
    var impactLevel = percentile(cutStrength, 1 - opt.impactShare);
    var cuts = [];
    for (i = 1; i < bounds.length - 1; i++) {        // the last bound is the end of the edit, not a cut
      var b = beats[bounds[i]];
      cuts.push({
        t: round(b.t - start),
        kind: pickWeighted(opt.mix, r),
        impact: !!opt.impacts && b.s >= impactLevel && b.s > 0.5
      });
    }

    // --- clip order ---
    var order = clips.slice();
    if (opt.order === 'name') order.sort(function (x, y) { return x.name < y.name ? -1 : x.name > y.name ? 1 : 0; });
    else if (opt.order === 'shuffle') {
      for (i = order.length - 1; i > 0; i--) { var j = Math.floor(r() * (i + 1)); var tmp = order[i]; order[i] = order[j]; order[j] = tmp; }
    }

    // --- Claude ratings (clip.ai = { energy, best:[s], bad:[s] }) ---
    // Drop the weakest clips, and feed high-energy clips to the louder parts of the song.
    var pools = null, segMed = 0;
    var rated = order.filter(function (c) { return !!c.ai; });
    if (rated.length) {                       // unrated clips count as medium energy (0.5)
      var keep = order.filter(function (c) { return !c.ai || c.ai.energy >= 0.2; });
      if (keep.length >= Math.min(3, order.length)) order = keep;
      var eMed = percentile(order.map(function (c) { return c.ai ? c.ai.energy : 0.5; }), 0.5);
      pools = {
        hi: order.filter(function (c) { return (c.ai ? c.ai.energy : 0.5) >= eMed; }),
        lo: order.filter(function (c) { return (c.ai ? c.ai.energy : 0.5) < eMed; })
      };
      if (!pools.lo.length) pools.lo = pools.hi;
      segMed = percentile(bounds.slice(0, -1).map(function (bi) { return energy[bi]; }), 0.5);
    }
    var ptr = { all: 0, hi: 0, lo: 0 }, prevId = null;
    function nextClip(segIdx) {
      var key = 'all', list = order;
      if (pools) { key = energy[bounds[segIdx]] >= segMed ? 'hi' : 'lo'; list = pools[key]; }
      var c = list[ptr[key]++ % list.length];
      if (c.id === prevId && list.length > 1) c = list[ptr[key]++ % list.length];   // never the same clip twice in a row
      prevId = c.id;
      return c;
    }

    // --- segments ---
    var segments = [], uses = {};
    for (i = 0; i < bounds.length - 1; i++) {
      var a = round(beats[bounds[i]].t - start), bEnd = round(beats[bounds[i + 1]].t - start), len = bEnd - a;
      var clip = nextClip(i);
      var useN = uses[clip.id] = (uses[clip.id] || 0) + 1;
      var ramp = len >= 0.7 && r() < opt.rampChance && !clip.still;
      var seg = { a: a, b: bEnd, clipId: clip.id, srcIn: 0, stretch: 100, ramp: false };
      if (!clip.still) {
        var need = ramp ? len * 1.6 : len;
        if (clip.duration < need + 0.05 && ramp) { ramp = false; need = len; }
        if (clip.duration >= need + 0.05) {
          // skip the shaky first 10% of phone clips; each reuse of a clip takes a different part of it
          if (clip.ai && clip.ai.best && clip.ai.best.length) {
            // start a little before one of Claude's best moments; each reuse takes the next one
            var centre = clip.ai.best[(useN - 1) % clip.ai.best.length];
            seg.srcIn = round(Math.max(0, Math.min(clip.duration - need, centre - need * 0.3)));
          } else {
            var lo = Math.min(clip.duration * 0.1, clip.duration - need);
            var span = clip.duration - need - lo;
            var slot = ((useN - 1) * 0.37 + r() * 0.3) % 1;
            seg.srcIn = round(lo + span * slot);
          }
          seg.ramp = ramp;
        } else {
          seg.stretch = Math.ceil(len / clip.duration * 102);   // too short: slow it down to fill
        }
      }
      segments.push(seg);
    }

    return {
      start: start,
      duration: round(beats[bounds[bounds.length - 1]].t - start),
      bpm: analysis.bpm,
      usedRatings: !!pools,
      segments: segments,
      cuts: cuts
    };
  }

  function round(v) { return Math.round(v * 1000) / 1000; }

  var api = { planEdit: planEdit, DEFAULTS: DEFAULTS, rng: rng };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.FestPlan = api;
})(typeof window !== 'undefined' ? window : this);
