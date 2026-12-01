// Test beat detection + edit planning without After Effects.
//   node FestCut/tools/test-plan.js <music-or-video-file> [start] [maxDuration]
const path = require('path');
const B = require(path.join(__dirname, '../js/beats.js'));
const P = require(path.join(__dirname, '../js/plan.js'));

(async () => {
  const file = process.argv[2];
  if (!file) { console.log('usage: node test-plan.js <audio file> [start] [maxDuration]'); process.exit(1); }
  const { samples, sampleRate } = await B.decodeWithFfmpeg(file);
  const a = B.detectBeats(samples, sampleRate);
  console.log(`${a.bpm} BPM, ${a.beats.length} beats, ${a.duration.toFixed(1)} s`);

  // fake clips: a mix of long, short and still shots
  const clips = [
    { id: 1, name: 'crowd.mp4', duration: 12, still: false },
    { id: 2, name: 'stage.mp4', duration: 6, still: false },
    { id: 3, name: 'dance.mp4', duration: 2.5, still: false },
    { id: 4, name: 'short.mp4', duration: 0.4, still: false },
    { id: 5, name: 'logo.png', duration: 0, still: true }
  ];
  const plan = P.planEdit(a, clips, { start: +(process.argv[3] || 0), maxDuration: +(process.argv[4] || 30) });

  console.log(`edit starts at ${plan.start}s of the song, ${plan.duration}s long, ${plan.segments.length} shots`);
  const kinds = {};
  plan.cuts.forEach(c => { kinds[c.kind] = (kinds[c.kind] || 0) + 1; });
  console.log('transitions:', kinds, 'impacts:', plan.cuts.filter(c => c.impact).length,
    'ramps:', plan.segments.filter(s => s.ramp).length);

  // sanity checks
  const errs = [];
  plan.segments.forEach((s, i) => {
    const c = clips.find(x => x.id === s.clipId);
    if (s.b <= s.a) errs.push(`shot ${i} has no length`);
    if (i && Math.abs(plan.segments[i - 1].b - s.a) > 1e-6) errs.push(`gap before shot ${i}`);
    if (!c.still && s.stretch === 100 && s.srcIn + (s.b - s.a) * (s.ramp ? 1.6 : 1) > c.duration + 1e-6) errs.push(`shot ${i} runs past the end of ${c.name}`);
    if (!c.still && s.stretch !== 100 && c.duration * s.stretch / 100 < s.b - s.a) errs.push(`shot ${i} stretch too small`);
  });
  if (Math.abs(plan.segments[plan.segments.length - 1].b - plan.duration) > 1e-6) errs.push('last shot does not end at the edit end');
  console.log(plan.segments.slice(0, 8).map(s => `${s.a.toFixed(2)}-${s.b.toFixed(2)} clip${s.clipId} in@${s.srcIn}${s.ramp ? ' RAMP' : ''}${s.stretch !== 100 ? ' x' + s.stretch + '%' : ''}`).join('\n'));
  console.log(errs.length ? 'PROBLEMS:\n' + errs.join('\n') : 'All checks passed.');
  process.exit(errs.length ? 1 : 0);
})();
