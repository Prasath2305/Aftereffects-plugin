// A small fake of the After Effects scripting API that runs jsx/host.jsx in Node.
// It catches script errors (typos, wrong arguments, bad timing math) without After Effects.
// It does NOT check effect matchNames or rendering; that needs the real app.
'use strict';
const fs = require('fs'), path = require('path'), vm = require('vm');

// 1x1 grey PNG
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGNoAAAAggCBd81ytgAAAABJRU5ErkJggg==', 'base64');

function createMockAE() {
  const log = [];
  let nextId = 0;

  class Prop {
    constructor(name, val) {
      this.name = name; this.matchName = name; this.value = val === undefined ? 0 : val;
      this.keysArr = []; this.subs = {}; this.children = []; this.expression = '';
      this.isSpatial = /Position|-0002$/.test(name);
    }
    property(k) {
      if (typeof k === 'number') return this.children[k - 1] || null;
      return this.subs[k] || (this.subs[k] = new Prop(String(k), /Position|-0002$/.test(String(k)) ? [0, 0] : 0));
    }
    get numProperties() { return this.children.length; }
    canAddProperty() { return true; }
    addProperty(m) { log.push(m); const p = new Prop(m); this.children.push(p); return p; }
    setValue(v) { this.value = v; }
    setValueAtTime(t, v) {
      if (typeof t !== 'number' || isNaN(t)) throw new Error('bad key time on ' + this.name);
      this.keysArr.push([t, v]); this.keysArr.sort((a, b) => a[0] - b[0]);
    }
    get numKeys() { return this.keysArr.length; }
    keyTime(i) { return this.keysArr[i - 1][0]; }
    removeKey(i) { this.keysArr.splice(i - 1, 1); }
    setInterpolationTypeAtKey() {}
    setTemporalEaseAtKey(i, a) { if (!a.length) throw new Error('ease needs at least one KeyframeEase'); }
  }

  class Item { constructor(o) { Object.assign(this, { id: ++nextId, name: 'item', parentFolder: null, selected: false }, o); } }
  class FolderItem extends Item {}
  class SolidSource {}
  class PlaceholderSource {}
  class FileSource { constructor(still) { this.isStill = !!still; } }
  class FootageItem extends Item {}

  class Layer {
    constructor(src, comp) {
      this.source = src; this.comp = comp; this._st = 0; this._in = 0; this.stretch = 100;
      this.props = new Prop('layer'); this.enabled = true; this.selected = false; this.adjustmentLayer = false;
      this._out = src && src.duration ? src.duration : comp.duration;
      this.hasAudio = !!(src && src.hasAudio); this.hasVideo = !!(src && src.hasVideo);
      this.canSetTimeRemapEnabled = !!(src && src.mainSource && !src.mainSource.isStill && !(src.mainSource instanceof SolidSource));
      this.timeRemapEnabled = false; this.name = src ? src.name : '';
    }
    get index() { return this.comp.layersArr.indexOf(this) + 1; }
    set startTime(v) { const d = this._out - this._in; this._st = v; this._in = v; this._out = v + d; }
    get startTime() { return this._st; }
    get inPoint() { return this._in; }
    set inPoint(v) { if (v >= this._out) throw new Error('inPoint >= outPoint on ' + this.name); this._in = v; }
    get outPoint() { return this._out; }
    set outPoint(v) { if (v <= this._in) throw new Error('outPoint <= inPoint on ' + this.name); this._out = v; }
    property(k) { return this.props.property(k); }
    moveToBeginning() { const a = this.comp.layersArr; a.splice(a.indexOf(this), 1); a.unshift(this); }
    moveToEnd() { const a = this.comp.layersArr; a.splice(a.indexOf(this), 1); a.push(this); }
  }

  class CompItem extends Item {
    constructor(o) {
      super(o);
      this.layersArr = []; this.time = 0; this.markerProperty = new Prop('compmarkers');
      const c = this;
      this.layers = {
        add(src) { const L = new Layer(src, c); c.layersArr.unshift(L); return L; },
        addSolid(col, name, w, h, pa, dur) {
          const s = new FootageItem({ name, width: w, height: h, mainSource: new SolidSource(), duration: 0, hasVideo: true });
          proj.items.push(s);
          const L = new Layer(s, c); L._out = dur; c.layersArr.unshift(L); return L;
        }
      };
    }
    get selectedLayers() { return this.layersArr.filter((L) => L.selected); }
    get numLayers() { return this.layersArr.length; }
    layer(i) { return this.layersArr[i - 1]; }
    openInViewer() { proj.activeItem = this; }
    saveFrameToPng(t, file) { fs.writeFileSync(file.fsName, PNG); }
  }

  const proj = {
    items: [], file: null, activeItem: null,
    get numItems() { return this.items.length; },
    item(i) { return this.items[i - 1]; },
    get selection() { return this.items.filter((it) => it.selected); },
    importFile(io) {
      const p = io.file.fsName, still = /\.(png|jpe?g|tiff?|psd)$/i.test(p), audio = /\.(mp3|wav|m4a|aac|flac)$/i.test(p);
      const it = new FootageItem({ name: path.basename(p), file: io.file, hasAudio: !still, hasVideo: !audio,
        duration: still ? 0 : (io.file.duration || 30), width: audio ? 0 : 1080, height: audio ? 0 : 1920, pixelAspect: 1,
        mainSource: new FileSource(still) });
      this.items.push(it); return it;
    }
  };
  proj.items.addFolder = (n) => { const f = new FolderItem({ name: n }); proj.items.push(f); return f; };
  proj.items.addComp = (name, w, h, pa, dur, fps) => {
    const c = new CompItem({ name, width: w, height: h, pixelAspect: pa, duration: dur, frameDuration: 1 / fps });
    proj.items.push(c); proj.activeItem = c; return c;
  };

  class MockFile {
    constructor(p) { this.fsName = path.resolve(String(p)); this.name = path.basename(this.fsName); }
    get exists() { return fs.existsSync(this.fsName); }
    remove() { try { fs.unlinkSync(this.fsName); } catch (e) {} return true; }
  }
  const ctx = {
    app: { project: proj, version: 'mock-25.0', beginUndoGroup() {}, endUndoGroup() {}, executeCommand(id) { log.push('command ' + id); } },
    CompItem, FootageItem, FolderItem, SolidSource, PlaceholderSource,
    File: MockFile,
    Folder: class { constructor(p) { this.fsName = p; } getFiles(filter) {
      return fs.readdirSync(this.fsName).map((f) => new MockFile(path.join(this.fsName, f))).filter((f) => filter ? filter(Object.setPrototypeOf(f, MockFile.prototype)) : true); } },
    ImportOptions: class { constructor(f) { this.file = f; } },
    KeyframeEase: class { constructor(s, i) { if (i < 0.1 || i > 100) throw new Error('KeyframeEase influence must be 0.1..100'); } },
    Shape: class {}, MarkerValue: class { constructor(c) { this.comment = c; } },
    BlendingMode: { ADD: 'add' }, FrameBlendingType: { FRAME_MIX: 1 }, KeyframeInterpolationType: { BEZIER: 1 }
  };
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../jsx/host.jsx'), 'utf8'), ctx, { filename: 'host.jsx' });

  // same contract as the panel's host(): resolves data, rejects with the host error
  function callHost(fn, args) {
    return new Promise((resolve, reject) => {
      const raw = vm.runInContext('FestCut.' + fn + '(' + (args === undefined ? '' : JSON.stringify(JSON.stringify(args))) + ')', ctx);
      const out = JSON.parse(raw);
      if (out.ok) resolve(out.data); else reject(new Error(out.error));
    });
  }

  function addFootage(file, duration, opts) {
    const still = /\.(png|jpe?g)$/i.test(file);
    const it = new FootageItem(Object.assign({ name: path.basename(file), file: new MockFile(file), duration: still ? 0 : duration,
      width: 1080, height: 1920, pixelAspect: 1, hasVideo: true, hasAudio: !still, mainSource: new FileSource(still) }, opts || {}));
    proj.items.push(it);
    return it;
  }

  return { ctx, proj, log, callHost, addFootage, Layer };
}

module.exports = { createMockAE };
