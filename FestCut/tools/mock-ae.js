// Run every host.jsx function against the fake After Effects.   node tools/mock-ae.js
'use strict';
const P = require('../js/plan.js');
const { createMockAE } = require('./mock-ae-env.js');

(async () => {
  const ae = createMockAE(), H = ae.callHost;
  const clips = [['crowd.mp4', 12], ['stage.mp4', 6], ['dance.mp4', 2.5], ['tiny.mp4', 0.4], ['logo.png', 0]]
    .map(([n, d]) => ae.addFootage('C:/clips/' + n, d, { selected: true }));

  const song = require('path').join(require('os').tmpdir(), 'song.mp3');
  require('fs').writeFileSync(song, '');
  console.log('ping', await H('ping'));
  const info = await H('collectClips', { source: 'selection' });
  const byIds = await H('collectClips', { source: 'ids', ids: [clips[0].id, clips[1].id] });
  if (byIds.length !== 2) throw new Error('ids mode');

  const beats = [];
  for (let t = 0.5; t < 60; t += 0.5) beats.push({ t, s: Math.random(), e: 0.5 + 0.5 * Math.sin(t / 5) });
  info[0].ai = { energy: 0.9, best: [4.2], bad: [] };
  const plan = P.planEdit({ bpm: 120, beats }, info, { maxDuration: 30, rampChance: 0.6, seed: 3 });
  console.log('build', await H('buildEdit', { plan, musicPath: song, width: 1080, height: 1920, fps: 30 }));
  const comp = ae.proj.activeItem;

  for (const k of ['whip', 'whipV', 'zoom', 'flash', 'shake', 'impact']) await H('transitionAtPlayhead', { kind: k, t: 3 });
  const crowdIdx = comp.layersArr.findIndex((L) => L.source && L.source.name === 'crowd.mp4') + 1;
  try { console.log('ramp', await H('rampSelected', { layers: [crowdIdx] })); }
  catch (e) { console.log('ramp (ok if no spare footage):', e.message); }
  console.log('grade', await H('addGrade', {}));

  const ci = await H('compInfo', {});
  const music = ci.layers.find((l) => l.source === 'song.mp3');
  console.log('comp', ci.name, ci.numLayers, 'layers; music layer', music.index, music.sourcePath);
  console.log('markers', await H('addBeatMarkers', { layerIndex: music.index, beats }));
  const vids = ci.layers.filter((l) => /\.mp4$/.test(l.source || '')).slice(0, 4).map((l) => l.index);
  console.log('cutToBeats', await H('cutSelectedToBeats', { layers: vids, every: 2, startTime: 0 }));
  console.log('items', (await H('listItems', {})).map((i) => i.type + ':' + i.name).join(', '));
  console.log('openComp', (await H('openComp', { compId: comp.id, time: 2 })).time);
  const fr = await H('saveFrame', { time: 1, path: require('os').tmpdir() + '/fc_test.png' });
  console.log('saveFrame', require('fs').existsSync(fr.path));
  console.log('runScript', await H('runScript', { code: 'app.project.activeItem.numLayers + " layers in " + app.project.activeItem.name' }));
  try { await H('runScript', { code: 'throw new Error("boom")' }); throw new Error('runScript should have failed'); }
  catch (e) { if (!/boom/.test(e.message)) throw e; console.log('runScript error surfaces:', e.message); }
  console.log('undo', await H('undo'));
  console.log('ALL HOST CALLS OK');
})().catch((e) => { console.error('FAIL', e.stack || e.message); process.exit(1); });
