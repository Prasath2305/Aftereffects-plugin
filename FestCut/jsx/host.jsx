/*
 * FestCut host script — runs inside After Effects (ExtendScript, ES3: no JSON, no forEach, no let/const).
 * Every public function takes one JSON string and returns a JSON string {ok, data|error}.
 * The panel (js/main.js) does all the planning; this file only builds what the plan says.
 */
var FestCut = (function () {

  // ------------------------------------------------------------------ utils
  function str(v) {
    if (v === null || v === undefined) return 'null';
    var t = typeof v, i, out;
    if (t === 'number') return isFinite(v) ? String(v) : 'null';
    if (t === 'boolean') return v ? 'true' : 'false';
    if (t === 'string') {
      return '"' + v.replace(/[\\"\x00-\x1f]/g, function (c) {
        if (c === '"') return '\\"';
        if (c === '\\') return '\\\\';
        if (c === '\n') return '\\n';
        if (c === '\r') return '\\r';
        if (c === '\t') return '\\t';
        return '\\u' + ('0000' + c.charCodeAt(0).toString(16)).slice(-4);
      }) + '"';
    }
    if (v instanceof Array) {
      out = [];
      for (i = 0; i < v.length; i++) out.push(str(v[i]));
      return '[' + out.join(',') + ']';
    }
    out = [];
    for (var k in v) if (v.hasOwnProperty(k)) out.push(str(k) + ':' + str(v[k]));
    return '{' + out.join(',') + '}';
  }

  function parse(s) { return (s && s.length) ? eval('(' + s + ')') : {}; }

  // Wrap a function: parse args, one undo step, catch errors, return JSON.
  function api(name, fn, noUndo) {
    return function (arg) {
      if (!noUndo) app.beginUndoGroup('FestCut: ' + name);
      try {
        return str({ ok: true, data: fn(parse(arg)) });
      } catch (e) {
        return str({ ok: false, error: String(e.message || e) + (e.line ? ' (host.jsx line ' + e.line + ')' : '') });
      } finally {
        if (!noUndo) app.endUndoGroup();
      }
    };
  }

  function activeComp() {
    var c = app.project.activeItem;
    if (!(c && c instanceof CompItem)) throw new Error('Open a composition first (click in its timeline).');
    return c;
  }

  function itemById(id) {
    for (var i = 1; i <= app.project.numItems; i++) if (app.project.item(i).id === id) return app.project.item(i);
    return null;
  }

  function isVisual(it) {
    if (it instanceof CompItem) return true;
    return (it instanceof FootageItem) && it.hasVideo &&
      !(it.mainSource instanceof SolidSource) && !(it.mainSource instanceof PlaceholderSource);
  }

  function clipInfo(it) {
    var still = (it instanceof FootageItem) && it.mainSource.isStill;
    var file = (it instanceof FootageItem && it.file) ? it.file.fsName : null;
    return { id: it.id, name: it.name, path: file, duration: still ? 0 : it.duration, still: still, width: it.width, height: it.height };
  }

  function getFolder(name) {
    for (var i = 1; i <= app.project.numItems; i++) {
      var it = app.project.item(i);
      if (it instanceof FolderItem && it.name === name) return it;
    }
    return app.project.items.addFolder(name);
  }

  function importFile(path, folder) {
    var f = new File(path);
    if (!f.exists) throw new Error('File not found: ' + path);
    for (var i = 1; i <= app.project.numItems; i++) {        // reuse if already imported
      var it = app.project.item(i);
      if (it instanceof FootageItem && it.file && it.file.fsName === f.fsName) return it;
    }
    var io = new ImportOptions(f);
    var item = app.project.importFile(io);
    if (folder) item.parentFolder = folder;
    return item;
  }

  // --- effects helpers. Properties are looked up by matchName first, then display name, then index.
  function addFx(layer, matchName) {
    var parade = layer.property('ADBE Effect Parade');
    if (!parade.canAddProperty(matchName)) throw new Error('Effect not available: ' + matchName);
    return parade.addProperty(matchName);
  }
  function prop(group, keys) {
    for (var i = 0; i < keys.length; i++) {
      try { var p = group.property(keys[i]); if (p) return p; } catch (e) {}
    }
    return null;
  }
  function setP(group, keys, value) {
    var p = prop(group, keys);
    if (p) { try { p.setValue(value); } catch (e) {} }
    return p;
  }
  function keys(p, list) {                       // list = [[time, value], ...]
    for (var i = 0; i < list.length; i++) p.setValueAtTime(list[i][0], list[i][1]);
  }
  // Strong ease so the motion is fastest in the middle (where the cut is).
  function easeAll(p, influence) {
    var n = p.isSpatial ? 1 : (p.value instanceof Array ? p.value.length : 1), e = [], i;
    for (i = 0; i < n; i++) e.push(new KeyframeEase(0, influence));
    for (i = 1; i <= p.numKeys; i++) {
      try {
        p.setInterpolationTypeAtKey(i, KeyframeInterpolationType.BEZIER, KeyframeInterpolationType.BEZIER);
        p.setTemporalEaseAtKey(i, e, e);
      } catch (err) {}
    }
  }
  function tr(layer, match) { return layer.property('ADBE Transform Group').property(match); }

  function findSolid(name, w, h) {
    for (var i = 1; i <= app.project.numItems; i++) {
      var it = app.project.item(i);
      if (it instanceof FootageItem && it.mainSource instanceof SolidSource &&
          it.name === name && it.width === w && it.height === h) return it;
    }
    return null;
  }
  function place(layer, comp, a, b) {
    a = Math.max(0, a); b = Math.min(comp.duration, b);
    if (b - a < comp.frameDuration) b = a + comp.frameDuration;
    layer.startTime = a;
    layer.outPoint = b;
    layer.inPoint = a;
  }
  // One shared solid per size, so 50 transitions don't create 50 solids in the project.
  function solidLayer(comp, srcName, color, layerName, a, b) {
    var src = findSolid(srcName, comp.width, comp.height), L;
    if (src) L = comp.layers.add(src);
    else {
      L = comp.layers.addSolid(color, srcName, comp.width, comp.height, comp.pixelAspect, comp.duration);
      try { L.source.parentFolder = getFolder('FestCut'); } catch (e) {}
    }
    L.name = layerName;
    place(L, comp, a, b);
    L.moveToBeginning();
    return L;
  }
  function adjLayer(comp, name, a, b) {
    var L = solidLayer(comp, 'FestCut Adjust', [1, 1, 1], name, a, b);
    L.adjustmentLayer = true;
    L.label = 9;
    return L;
  }
  function motionTile(L, wPct, hPct) {
    var fx = addFx(L, 'ADBE Tile');
    setP(fx, ['ADBE Tile-0004', 'Output Width'], wPct);
    setP(fx, ['ADBE Tile-0005', 'Output Height'], hPct);
    setP(fx, ['ADBE Tile-0006', 'Mirror Edges'], 1);
    return fx;
  }

  // ------------------------------------------------------------ transitions
  // Each one is an adjustment layer centred on the cut at time t.

  function fxWhip(comp, t, o) {
    var d = (o.frames || 6) * comp.frameDuration;
    var vertical = !!o.vertical, sign = o.reverse ? -1 : 1;
    var W = comp.width, H = comp.height;
    var L = adjLayer(comp, vertical ? 'FC Whip V' : 'FC Whip', t - d, t + d);
    motionTile(L, vertical ? 100 : 500, vertical ? 500 : 100);
    // Offset by two tile widths: with mirrored tiles the frame lands back exactly where it started.
    var T = addFx(L, 'ADBE Geometry2');
    var pos = prop(T, ['ADBE Geometry2-0002', 'Position']);
    var endPos = vertical ? [W / 2, H / 2 + sign * 2 * H] : [W / 2 + sign * 2 * W, H / 2];
    keys(pos, [[t - d, [W / 2, H / 2]], [t + d, endPos]]);
    easeAll(pos, 85);
    setP(T, ['ADBE Geometry2-0010', 'Use Composition’s Shutter Angle', "Use Composition's Shutter Angle"], 0);
    setP(T, ['ADBE Geometry2-0011', 'Shutter Angle'], 360);
    var blur = addFx(L, 'ADBE Motion Blur');                  // Directional Blur
    setP(blur, ['ADBE Motion Blur-0001', 'Direction'], vertical ? 0 : 90);
    var len = prop(blur, ['ADBE Motion Blur-0002', 'Blur Length']);
    keys(len, [[t - d, 0], [t, o.blur || 140], [t + d, 0]]);
    easeAll(len, 60);
    return L;
  }

  function fxZoom(comp, t, o) {
    var d = (o.frames || 6) * comp.frameDuration;
    var L = adjLayer(comp, 'FC Zoom', t - d, t + d);
    motionTile(L, 300, 300);
    var T = addFx(L, 'ADBE Geometry2');
    var sc = prop(T, ['ADBE Geometry2-0004', 'Scale', 'Scale Height']);
    keys(sc, [[t - d, 100], [t, o.zoom || 230], [t + d, 100]]);
    easeAll(sc, 80);
    setP(T, ['ADBE Geometry2-0010'], 0);
    setP(T, ['ADBE Geometry2-0011', 'Shutter Angle'], 270);
    var rb = addFx(L, 'ADBE Radial Blur');
    setP(rb, ['ADBE Radial Blur-0003', 'Type'], 2);           // 2 = Zoom
    var amt = prop(rb, ['ADBE Radial Blur-0001', 'Amount']);
    keys(amt, [[t - d, 0], [t, 45], [t + d, 0]]);
    easeAll(amt, 60);
    return L;
  }

  function fxFlash(comp, t, o) {
    var f = comp.frameDuration;
    var L = solidLayer(comp, 'FestCut White', [1, 1, 1], 'FC Flash', t - f, t + (o.flashFrames || 4) * f);
    L.blendingMode = BlendingMode.ADD;
    L.label = 2;
    keys(tr(L, 'ADBE Opacity'), [[t - f, 0], [t, o.flashOpacity || 90], [t + (o.flashFrames || 4) * f, 0]]);
    return L;
  }

  function fxShake(comp, t, o) {
    var len = o.shakeLength || 0.45, amp = o.shakeAmount || 45, freq = o.shakeFreq || 16;
    var L = adjLayer(comp, 'FC Shake', t, t + len);
    motionTile(L, 200, 200);
    var T = addFx(L, 'ADBE Geometry2');
    var decay = 'Math.exp(-7*(time-inPoint))';
    prop(T, ['ADBE Geometry2-0002', 'Position']).expression = 'wiggle(' + freq + ', ' + amp + '*' + decay + ');';
    prop(T, ['ADBE Geometry2-0008', 'Rotation']).expression = 'wiggle(' + freq + ', ' + (amp / 18) + '*' + decay + ');';
    prop(T, ['ADBE Geometry2-0004', 'Scale']).expression = 'value + 6*' + decay + ';';
    setP(T, ['ADBE Geometry2-0010'], 0);
    setP(T, ['ADBE Geometry2-0011', 'Shutter Angle'], 180);
    return L;
  }

  function applyTransition(comp, kind, t, o) {
    if (kind === 'whip') return fxWhip(comp, t, o);
    if (kind === 'whipV') { var v = {}; for (var k in o) v[k] = o[k]; v.vertical = true; return fxWhip(comp, t, v); }
    if (kind === 'zoom') return fxZoom(comp, t, o);
    if (kind === 'flash') return fxFlash(comp, t, o);
    if (kind === 'shake') return fxShake(comp, t, o);
    return null;
  }

  // Speed ramp: slow-motion for the first part of the shot, then rush into the next cut.
  function applyRamp(L, a, b, srcIn, srcDur) {
    if (!L.canSetTimeRemapEnabled) return false;
    var len = b - a, m = a + len * 0.55, slow = 0.4;
    var avail = srcDur - srcIn - slow * (m - a);
    var fast = Math.min(4, avail / (b - m));
    if (!(fast >= 1.3)) return false;
    L.timeRemapEnabled = true;
    var p = L.property('ADBE Time Remapping');
    var ts = [a, m, b], vs = [srcIn, srcIn + slow * (m - a), srcIn + slow * (m - a) + fast * (b - m)], i;
    for (i = 0; i < 3; i++) p.setValueAtTime(ts[i], vs[i]);
    for (i = p.numKeys; i >= 1; i--) {                       // drop the default first/last keys
      var kt = p.keyTime(i), mine = false;
      for (var j = 0; j < 3; j++) if (Math.abs(kt - ts[j]) < 0.001) mine = true;
      if (!mine) p.removeKey(i);
    }
    L.outPoint = b; L.inPoint = a;
    L.frameBlendingType = FrameBlendingType.FRAME_MIX;
    return true;
  }

  function fitFill(L, item, W, H) {
    var pa = item.pixelAspect || 1;
    var s = Math.max(W / (item.width * pa), H / item.height) * 100;
    tr(L, 'ADBE Scale').setValue([s, s, 100]);
    tr(L, 'ADBE Position').setValue([W / 2, H / 2, 0]);
  }

  function addGrade(comp, o) {
    var L = adjLayer(comp, 'FC Grade', 0, comp.duration);
    L.label = 11;
    var v = addFx(L, 'ADBE Vibrance');
    setP(v, ['ADBE Vibrance-0001', 'Vibrance', 1], o.vibrance === undefined ? 35 : o.vibrance);
    setP(v, ['ADBE Vibrance-0002', 'Saturation', 2], 8);
    var bc = addFx(L, 'ADBE Brightness & Contrast 2');
    setP(bc, ['ADBE Brightness & Contrast 2-0002', 'Contrast', 2], o.contrast === undefined ? 18 : o.contrast);
    var g = addFx(L, 'ADBE Glo2');
    setP(g, ['ADBE Glo2-0002', 'Glow Threshold'], 68);
    setP(g, ['ADBE Glo2-0003', 'Glow Radius'], 55);
    setP(g, ['ADBE Glo2-0004', 'Glow Intensity'], o.glow === undefined ? 0.35 : o.glow);
    if (o.vignette !== false) addVignette(comp);
    return L;
  }

  function addVignette(comp) {
    var W = comp.width, H = comp.height;
    var L = solidLayer(comp, 'FestCut Black', [0, 0, 0], 'FC Vignette', 0, comp.duration);
    var mask = L.property('ADBE Mask Parade').addProperty('ADBE Mask Atom');
    var cx = W / 2, cy = H / 2, rx = W * 0.62, ry = H * 0.6, k = 0.5523;
    var s = new Shape();
    s.vertices = [[cx, cy - ry], [cx + rx, cy], [cx, cy + ry], [cx - rx, cy]];
    s.inTangents = [[-k * rx, 0], [0, -k * ry], [k * rx, 0], [0, k * ry]];
    s.outTangents = [[k * rx, 0], [0, k * ry], [-k * rx, 0], [0, -k * ry]];
    s.closed = true;
    mask.property('ADBE Mask Shape').setValue(s);
    mask.inverted = true;
    mask.property('ADBE Mask Feather').setValue([W * 0.4, W * 0.4]);
    tr(L, 'ADBE Opacity').setValue(55);
    L.label = 0;
    return L;
  }

  // Layers by 1-based index (in the given order), or the current selection.
  function pickLayers(comp, indices) {
    if (!indices || !indices.length) return comp.selectedLayers;
    var out = [];
    for (var i = 0; i < indices.length; i++) {
      if (indices[i] < 1 || indices[i] > comp.numLayers) throw new Error('No layer ' + indices[i] + ' in "' + comp.name + '"');
      out.push(comp.layer(indices[i]));
    }
    return out;
  }
  function r3(v) { return Math.round(v * 1000) / 1000; }
  function itemType(it) {
    if (it instanceof CompItem) return 'comp';
    if (it instanceof FolderItem) return 'folder';
    if (it instanceof FootageItem) {
      if (it.mainSource instanceof SolidSource) return 'solid';
      if (!it.hasVideo && it.hasAudio) return 'audio';
      return it.mainSource.isStill ? 'image' : 'video';
    }
    return 'other';
  }
  function layerInfo(L) {
    var fx = [], parade = L.property('ADBE Effect Parade'), i;
    if (parade) for (i = 1; i <= parade.numProperties; i++) fx.push(parade.property(i).name);
    var mk = L.property('ADBE Marker'), src = L.source;
    return {
      index: L.index, name: L.name, source: src ? src.name : null, sourceId: src ? src.id : null,
      sourcePath: (src && src instanceof FootageItem && src.file) ? src.file.fsName : null,
      inPoint: r3(L.inPoint), outPoint: r3(L.outPoint), startTime: r3(L.startTime), stretch: L.stretch,
      enabled: L.enabled, selected: L.selected, adjustment: !!L.adjustmentLayer,
      hasVideo: !!L.hasVideo, hasAudio: !!L.hasAudio, timeRemap: !!L.timeRemapEnabled,
      markers: mk ? mk.numKeys : 0, effects: fx
    };
  }
  function compInfo(c, maxLayers) {
    var layers = [], n = Math.min(c.numLayers, maxLayers || 300);
    for (var i = 1; i <= n; i++) layers.push(layerInfo(c.layer(i)));
    return {
      id: c.id, name: c.name, width: c.width, height: c.height, fps: r3(1 / c.frameDuration),
      duration: r3(c.duration), time: r3(c.time), numLayers: c.numLayers, layers: layers,
      truncated: c.numLayers > n
    };
  }
  function compOrActive(id) {
    if (id) {
      var c = itemById(id);
      if (!(c && c instanceof CompItem)) throw new Error('No composition with id ' + id);
      return c;
    }
    return activeComp();
  }
  // Plain data passes through; AE objects are turned into a readable string.
  function plain(v, depth) {
    if (v === null || v === undefined) return null;
    var t = typeof v;
    if (t === 'number' || t === 'string' || t === 'boolean') return v;
    if ((depth || 0) > 4) return String(v);
    var out, k;
    if (v instanceof Array) { out = []; for (k = 0; k < v.length; k++) out.push(plain(v[k], (depth || 0) + 1)); return out; }
    if (v.constructor === Object) { out = {}; for (k in v) if (v.hasOwnProperty(k)) out[k] = plain(v[k], (depth || 0) + 1); return out; }
    try { return String(v) + (v.name !== undefined ? ' "' + v.name + '"' : ''); } catch (e) { return '[object]'; }
  }

  // ------------------------------------------------------------- public API
  return {
    ping: api('ping', function () { return { app: app.version, project: app.project.file ? app.project.file.name : '(unsaved)' }; }, true),

    pickMusic: api('pickMusic', function () {
      var f = File.openDialog('Choose the music track', 'Audio:*.mp3;*.wav;*.m4a;*.aac;*.aif;*.aiff;*.flac;*.mp4;*.mov,All files:*.*');
      return f ? f.fsName : null;
    }, true),

    pickFolder: api('pickFolder', function () {
      var f = Folder.selectDialog('Choose the folder with your clips');
      return f ? f.fsName : null;
    }, true),

    // Audio file of whatever is selected: a project item, or a layer in the active comp.
    selectedAudio: api('selectedAudio', function () {
      var sel = app.project.selection, i;
      for (i = 0; i < sel.length; i++) {
        if (sel[i] instanceof FootageItem && sel[i].hasAudio && sel[i].file) return { path: sel[i].file.fsName, name: sel[i].name };
      }
      var c = app.project.activeItem;
      if (c && c instanceof CompItem) {
        for (i = 0; i < c.selectedLayers.length; i++) {
          var L = c.selectedLayers[i];
          if (L.source && L.source instanceof FootageItem && L.source.hasAudio && L.source.file) {
            return { path: L.source.file.fsName, name: L.source.name, layerIndex: L.index, startTime: L.startTime, stretch: L.stretch };
          }
        }
      }
      throw new Error('Select an audio file in the Project panel or an audio layer in the timeline.');
    }, true),

    // Clips from the Project panel selection, or imported from a folder.
    collectClips: api('collectClips', function (o) {
      var out = [], i;
      if (o.source === 'folder') {
        if (!o.folder) throw new Error('Pick a clips folder first.');
        var files = new Folder(o.folder).getFiles(function (f) {
          return f instanceof File && /\.(mp4|mov|m4v|avi|mxf|mts|m2ts|mkv|webm|jpg|jpeg|png|tif|tiff|psd)$/i.test(f.name);
        });
        if (!files.length) throw new Error('No video or image files in that folder.');
        var folder = getFolder('FestCut Clips');
        for (i = 0; i < files.length; i++) {
          try { var it = importFile(files[i].fsName, folder); if (isVisual(it)) out.push(clipInfo(it)); } catch (e) {}
        }
      } else if (o.source === 'ids') {
        for (i = 0; i < o.ids.length; i++) {
          var byId = itemById(o.ids[i]);
          if (!byId) throw new Error('No project item with id ' + o.ids[i]);
          if (isVisual(byId)) out.push(clipInfo(byId));
        }
        if (!out.length) throw new Error('None of those items are video, image or comp items.');
      } else {
        var sel = app.project.selection;
        for (i = 0; i < sel.length; i++) if (isVisual(sel[i])) out.push(clipInfo(sel[i]));
        if (!out.length) throw new Error('Select your clips in the Project panel (or switch to "Folder").');
      }
      return out;
    }),

    // Build the full edit from a plan made by plan.js.
    buildEdit: api('buildEdit', function (o) {
      var plan = o.plan, W = o.width || 1080, H = o.height || 1920, fps = o.fps || 30, i;
      var root = getFolder('FestCut');
      var music = importFile(o.musicPath, root);
      var comp = app.project.items.addComp(o.name || 'FestCut Edit', W, H, 1, Math.max(1, plan.duration), fps);
      comp.parentFolder = root;
      comp.motionBlur = true;
      comp.frameBlending = true;

      // footage
      var made = 0, ramps = 0;
      for (i = 0; i < plan.segments.length; i++) {
        var s = plan.segments[i], item = itemById(s.clipId);
        if (!item) continue;
        var L = comp.layers.add(item);
        if (L.hasAudio) L.audioEnabled = false;
        fitFill(L, item, W, H);
        if (s.stretch && s.stretch !== 100) L.stretch = s.stretch;
        L.startTime = s.a - s.srcIn * (L.stretch / 100);
        L.outPoint = s.b;
        L.inPoint = s.a;
        L.motionBlur = true;
        if (s.ramp && applyRamp(L, s.a, s.b, s.srcIn, item.duration)) ramps++;
        made++;
      }

      // transitions and impacts
      var fx = { frames: o.transitionFrames || 6, shakeAmount: o.shakeAmount || 45 }, nT = 0, nI = 0;
      for (i = 0; i < plan.cuts.length; i++) {
        var c = plan.cuts[i];
        if (applyTransition(comp, c.kind, c.t, fx)) nT++;
        if (c.impact) {
          if (c.kind !== 'flash') fxFlash(comp, c.t, fx);
          fxShake(comp, c.t, fx);
          nI++;
        }
      }

      if (o.grade !== false) addGrade(comp, o);

      // music at the bottom, starting at the planned point of the song, fading out over the last second
      var M = comp.layers.add(music);
      M.moveToEnd();
      M.startTime = -plan.start;
      M.inPoint = 0;
      M.outPoint = comp.duration;
      try {
        var lv = M.property('ADBE Audio Group').property('ADBE Audio Levels');
        keys(lv, [[Math.max(0, comp.duration - 1), [0, 0]], [comp.duration, [-48, -48]]]);
      } catch (e) {}

      // beat markers on the music layer, so you can keep editing by hand
      if (o.markers !== false) {
        var mk = M.property('ADBE Marker');
        for (i = 0; i < plan.cuts.length; i++) mk.setValueAtTime(plan.cuts[i].t, new MarkerValue(plan.cuts[i].impact ? 'hit' : ''));
      }

      comp.openInViewer();
      return { comp: comp.name, layers: made, transitions: nT, impacts: nI, ramps: ramps, duration: comp.duration };
    }),

    // ---- toolkit: works on the active comp at the playhead (or on selected layers)
    transitionAtPlayhead: api('transition', function (o) {
      var comp = activeComp();
      var t = (o.t === undefined || o.t === null) ? comp.time : o.t;
      if (o.kind === 'impact') { fxFlash(comp, t, o); fxShake(comp, t, o); return { t: t }; }
      if (!applyTransition(comp, o.kind, t, o)) throw new Error('Unknown effect: ' + o.kind);
      return { t: t };
    }),

    rampSelected: api('ramp', function (o) {
      var comp = activeComp(), sel = pickLayers(comp, o.layers), n = 0;
      if (!sel.length) throw new Error('Select one or more footage layers.');
      for (var i = 0; i < sel.length; i++) {
        var L = sel[i];
        if (!L.source || !(L.source instanceof FootageItem || L.source instanceof CompItem)) continue;
        if (L.timeRemapEnabled) continue;
        var srcIn = (L.inPoint - L.startTime) / (L.stretch / 100);
        if (applyRamp(L, L.inPoint, L.outPoint, srcIn, L.source.duration)) n++;
      }
      if (!n) throw new Error('Nothing ramped: the layers need extra source footage past their out point (about 1.6x the shot length).');
      return { ramped: n };
    }),

    addGrade: api('grade', function (o) { addGrade(activeComp(), o); return true; }),

    // Put beat markers on a layer (or on the comp if no layer index is given).
    addBeatMarkers: api('markers', function (o) {
      var comp = activeComp(), mk, offset = 0, rate = 1, n = 0;
      if (o.layerIndex) {
        var L = comp.layer(o.layerIndex);
        mk = L.property('ADBE Marker');
        offset = L.startTime; rate = L.stretch / 100;
      } else {
        mk = comp.markerProperty;
      }
      for (var i = 0; i < o.beats.length; i++) {
        var t = offset + o.beats[i].t * rate;
        if (t < 0 || t > comp.duration) continue;
        mk.setValueAtTime(t, new MarkerValue(o.beats[i].hit ? 'hit' : 'beat'));
        n++;
      }
      return { markers: n };
    }),

    // Lay the selected layers end to end on beat markers, starting at the first marker after the playhead.
    cutSelectedToBeats: api('cutToBeats', function (o) {
      var comp = activeComp(), sel = pickLayers(comp, o.layers), every = Math.max(1, o.every || 2), i, j;
      if (sel.length < 1) throw new Error('Select the clip layers to cut (in the order you want them).');
      var times = [];
      for (i = 1; i <= comp.numLayers && !times.length; i++) {
        var mp = comp.layer(i).property('ADBE Marker');
        if (mp.numKeys > 1) for (j = 1; j <= mp.numKeys; j++) times.push(mp.keyTime(j));
      }
      if (!times.length) { var cm = comp.markerProperty; for (j = 1; j <= cm.numKeys; j++) times.push(cm.keyTime(j)); }
      if (times.length < 2) throw new Error('No beat markers found. Run "Beat markers" first.');
      var k = 0;
      var from = (o.startTime === undefined || o.startTime === null) ? comp.time : o.startTime;
      while (k < times.length && times[k] < from - 0.001) k++;
      var done = 0;
      for (i = 0; i < sel.length; i++) {
        var a = k + i * every, b = a + every;
        if (b >= times.length) break;
        var L = sel[i], srcOff = L.inPoint - L.startTime;
        L.startTime = times[a] - srcOff;
        L.outPoint = times[b];
        L.inPoint = times[a];
        done++;
      }
      return { cut: done };
    }),

    // ---- inspection and control (used by the MCP bridge)
    compInfo: api('compInfo', function (o) { return compInfo(compOrActive(o.compId), o.maxLayers); }, true),

    activeCompInfo: api('activeCompInfo', function (o) {
      var c = app.project.activeItem;
      return (c && c instanceof CompItem) ? compInfo(c, o.maxLayers || 0) : null;
    }, true),

    listItems: api('listItems', function (o) {
      var out = [], limit = o.limit || 500;
      for (var i = 1; i <= app.project.numItems && out.length < limit; i++) {
        var it = app.project.item(i), type = itemType(it);
        if (o.type && o.type !== type) continue;
        if (!o.includeSolids && type === 'solid') continue;
        var e = { id: it.id, name: it.name, type: type, folder: it.parentFolder ? it.parentFolder.name : null, selected: !!it.selected };
        if (type !== 'folder') { e.duration = r3(it.duration); e.width = it.width; e.height = it.height; }
        if (it instanceof FootageItem && it.file) e.path = it.file.fsName;
        out.push(e);
      }
      return out;
    }, true),

    openComp: api('openComp', function (o) {
      var c = compOrActive(o.compId);
      c.openInViewer();
      if (o.time !== undefined && o.time !== null) c.time = Math.max(0, Math.min(c.duration, o.time));
      return compInfo(c, 0);
    }, true),

    importFiles: api('importFiles', function (o) {
      var out = [], folder = o.folder ? getFolder(o.folder) : null;
      for (var i = 0; i < o.paths.length; i++) {
        var it = importFile(o.paths[i], folder);
        out.push({ id: it.id, name: it.name, type: itemType(it), duration: r3(it.duration) });
      }
      return out;
    }),

    // Render one frame of a comp to PNG so an agent can look at its work.
    saveFrame: api('saveFrame', function (o) {
      var c = compOrActive(o.compId);
      var t = (o.time === undefined || o.time === null) ? c.time : o.time;
      var f = new File(o.path);
      if (f.exists) f.remove();
      c.saveFrameToPng(Math.max(0, Math.min(c.duration - c.frameDuration, t)), f);
      return { path: f.fsName, time: t, comp: c.name };
    }, true),

    // Run arbitrary ExtendScript (one undo step). The panel only calls this when the user allows it.
    runScript: api('runScript', function (o) {
      var result = eval(o.code);
      return { result: plain(result) };
    }),

    undo: api('undo', function () { app.executeCommand(16); return true; }, true)
  };
})();
