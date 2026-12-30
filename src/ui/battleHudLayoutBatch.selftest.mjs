import assert from 'node:assert/strict';
import { createHudWriteBatch, createTransientLayoutCache, CROSS_PASS_STEADY, setRowsGuarded } from './battleHudLayoutBatch.ts';
import { installBattleHudLayout } from './battleHudLayout.ts';

const makeStyle = () => {
  const map = new Map();
  let writes = 0;
  return {
    map,
    get writes() { return writes; },
    resetWrites() { writes = 0; },
    getPropertyValue: (k) => map.get(k) ?? '',
    setProperty: (k, v) => { writes++; map.set(k, v); },
    removeProperty: (k) => { writes++; map.delete(k); },
  };
};

const makeEl = (classes = [], box = null) => {
  const set = new Set(classes);
  const attrs = {};
  const dataset = {};
  const style = makeStyle();
  return {
    dataset,
    attrs,
    style,
    hidden: false,
    children: [],
    childElementCount: 0,
    offsetWidth: box?.width ?? 0,
    offsetHeight: box?.height ?? 0,
    scrollWidth: box?.width ?? 0,
    clientWidth: box?.width ?? 0,
    classList: {
      set,
      contains: (c) => set.has(c),
      add: (c) => set.add(c),
      remove: (c) => set.delete(c),
      toggle(c, on) { const want = on ?? !set.has(c); if (want) set.add(c); else set.delete(c); return want; },
    },
    getAttribute(k) { return k === 'class' ? [...set].join(' ') : (attrs[k] ?? null); },
    hasAttribute(k) { return k in attrs; },
    toggleAttribute(k, on) { const want = on ?? !(k in attrs); if (want) attrs[k] = ''; else delete attrs[k]; return want; },
    matches(sel) { return sel.split(',').some((p) => { const t = p.trim(); return t.startsWith('.') && set.has(t.slice(1)); }); },
    checkVisibility() { return true; },
    getClientRects() { return box ? [box] : []; },
    getBoundingClientRect() { return box ?? { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 }; },
    querySelector() { return null; },
    querySelectorAll() { return []; },
  };
};

// 1. Unit checks for createHudWriteBatch
{
  const body = makeEl();
  const root = makeEl(['cot-hud']);
  const panelVars = makeStyle();
  const panelSet = new Set(['left-height', 'chat-height']);
  const moves = new Set(['systems-top']);
  const batch = createHudWriteBatch();

  batch.bodyVar('--hud-left-height', '120px');
  batch.bodyVar('--hud-toast-height', '26px');
  batch.bodyVar('--hud-right-top', '120px');
  batch.bodyVar('--hud-right-height', '200px');
  batch.bodyVar('--hud-report-width', '280px');
  batch.rootClass('tight-shot-report', true);
  batch.rootClass('micro-shot-report', true);
  batch.bodyData('hudNoticeTiers', 'd2 a2 c? m?');
  batch.rootData('toastRows', '1');
  assert.equal(batch.hasStructuralChanges(body, panelVars, panelSet, root, false), false,
    'transient-only vars, shot-report vars/classes and diagnostic data are non-structural when scope vision is closed');
  assert.equal(batch.hasStructuralChanges(body, panelVars, panelSet, root, true), true,
    'left-lane/report vars and toastRows become structural when scope vision is open');
  assert.equal(CROSS_PASS_STEADY.has('.cot-vehicle-status:not([hidden])'), false,
    'vehicle-status strip is never cached across passes');

  batch.bodyVar('--hud-systems-top', '600px');
  assert.equal(batch.hasStructuralChanges(body, panelVars, panelSet, root, false), true,
    'systems-top is structural');
  const first = batch.flush(body, panelVars, panelSet, root, moves);
  assert.equal(first.planMoved, true);
  assert.equal(panelVars.getPropertyValue('--hud-left-height'), '120px', 'panel vars route to panelVars');
  assert.equal(body.style.getPropertyValue('--hud-left-height'), '', 'body never gets panel vars');
  assert.equal(body.style.getPropertyValue('--hud-systems-top'), '600px');

  // Re-flushing identical values writes nothing
  const beforeBody = body.style.writes;
  const beforePanel = panelVars.writes;
  batch.bodyVar('--hud-left-height', '120px');
  batch.bodyVar('--hud-systems-top', '600px');
  const second = batch.flush(body, panelVars, panelSet, root, moves);
  assert.equal(second.changed, 0);
  assert.equal(second.planMoved, false);
  assert.equal(body.style.writes, beforeBody);
  assert.equal(panelVars.writes, beforePanel);

  // removeEmpty removes property instead of setting ''
  batch.bodyVar('--hud-roster-top-right', '40px', true);
  batch.flush(body, panelVars, panelSet, root, moves);
  assert.equal(body.style.getPropertyValue('--hud-roster-top-right'), '40px');
  batch.bodyVar('--hud-roster-top-right', '', true);
  batch.flush(body, panelVars, panelSet, root, moves);
  assert.equal(body.style.map.has('--hud-roster-top-right'), false);
}

// 2. setRowsGuarded writes only when hidden changes
{
  const items = [{ hidden: false }, { hidden: true }, { hidden: false }];
  let sets = 0;
  const host = {
    children: items.map((it) => ({
      get hidden() { return it.hidden; },
      set hidden(v) { sets++; it.hidden = v; },
    })),
  };
  assert.equal(setRowsGuarded(host, 1), true);
  assert.equal(sets, 1, 'only item[2] needed hiding');
  assert.equal(setRowsGuarded(host, 1), false);
  assert.equal(sets, 1, 're-running with same count performs 0 writes');
}

// 3. Transient cache lifecycle
{
  const cache = createTransientLayoutCache();
  assert.equal(cache.beginPass(true, '1280x720'), false, 'cold cache misses');
  cache.reads.set('.cot-top', { left: 0, top: 0, right: 100, bottom: 60, width: 100, height: 60 });
  cache.valid = true;
  assert.equal(cache.beginPass(true, '1280x720'), true, 'same key hits');
  assert.equal(cache.beginPass(true, '1366x768'), false, 'new context key invalidates');
  assert.equal(cache.reads.size, 0);
  cache.valid = true;
  assert.equal(cache.beginPass(false, '1366x768'), false, 'canUse=false invalidates');
  assert.equal(CROSS_PASS_STEADY.has('.cot-kill-lane.l'), false, 'transient lanes never cached');
  assert.equal(CROSS_PASS_STEADY.has('.cot-mode-status.show'), false, 'mode status never cached');
}

// 4. End-to-end installBattleHudLayout transient pass: no re-scan, no steady re-read, no read after body write
{
  const saved = new Map(['document', 'window', 'ResizeObserver', 'MutationObserver',
    'requestAnimationFrame', 'getComputedStyle', 'setTimeout', 'clearTimeout']
    .map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  const rect = (left, top, width, height) => ({ left, top, width, height, right: left + width, bottom: top + height, x: left, y: top });
  try {
    let seq = 0;
    let lastBodyWriteSeq = -1;
    let readsAfterBodyWrite = 0;
    let qsaCount = 0;
    let steadyRectReads = 0;
    const frames = new Map();
    let nextFrame = 1;
    let mutationCb = null;
    let resizeCb = null;
    const listeners = new Map();

    const trackRead = (name) => {
      seq++;
      if (lastBodyWriteSeq >= 0) readsAfterBodyWrite++;
      if (name === 'steady') steadyRectReads++;
    };
    const makeTracked = (classes, box, steady = false) => {
      const node = makeEl(classes, box);
      node.getClientRects = () => { trackRead(steady ? 'steady' : 'live'); return box ? [box] : []; };
      node.getBoundingClientRect = () => { trackRead(steady ? 'steady' : 'live'); return box ?? rect(0, 0, 0, 0); };
      return node;
    };

    const body = makeEl();
    const rawSet = body.style.setProperty;
    const rawRem = body.style.removeProperty;
    body.style.setProperty = (k, v) => { seq++; lastBodyWriteSeq = seq; rawSet(k, v); };
    body.style.removeProperty = (k) => { seq++; lastBodyWriteSeq = seq; rawRem(k); };
    const root = makeEl(['cot-hud'], rect(0, 0, 1280, 720));
    const html = makeEl();
    html.clientWidth = 1280;
    const killLeft = makeTracked(['cot-kill-lane', 'l'], rect(0, 120, 260, 26));
    const killRight = makeTracked(['cot-kill-lane', 'r'], rect(1020, 120, 260, 26));
    const steadyMap = {
      '.cot-top': makeTracked(['cot-top'], rect(468, 0, 344, 62), true),
      '.cot-dp': makeTracked(['cot-dp'], rect(16, 520, 160, 184), true),
      '.cot-drive': makeTracked(['cot-drive'], rect(184, 596, 108, 108), true),
      '.cot-minimap': makeTracked(['cot-minimap'], rect(1044, 484, 220, 220), true),
      '.cot-shells': makeTracked(['cot-shells'], rect(424, 640, 432, 64), true),
      '.cot-vehicle-controls': makeTracked(['cot-vehicle-controls'], rect(424, 600, 432, 32), true),
      '.cot-kill-lane.l': killLeft,
      '.cot-kill-lane.r': killRight,
    };
    const matchSel = (sel) => steadyMap[sel] ?? null;
    root.querySelector = matchSel;
    delete body.children;
    const doc = {
      body,
      documentElement: html,
      querySelector: matchSel,
      querySelectorAll(sel) { qsaCount++; return sel === '.cot-kill-lane' ? [killLeft, killRight] : []; },
    };
    globalThis.document = doc;
    const relayoutHandlers = [];
    globalThis.window = {
      innerWidth: 1280, innerHeight: 720, visualViewport: { width: 1280, height: 720, scale: 1 },
      document: doc,
      addEventListener: (t, fn) => { listeners.set(t, fn); if (t === 'cot-hud-relayout') relayoutHandlers.push(fn); },
    };
    globalThis.getComputedStyle = () => ({ visibility: 'visible', opacity: '1', transform: 'none' });
    globalThis.requestAnimationFrame = (fn) => { const id = nextFrame++; frames.set(id, fn); return id; };
    globalThis.setTimeout = () => 0;
    globalThis.clearTimeout = () => {};
    globalThis.ResizeObserver = class { constructor(fn) { resizeCb = fn; } observe() {} };
    globalThis.MutationObserver = class { constructor(fn) { mutationCb = fn; } observe() {} };

    const flush = () => { const work = [...frames.values()]; frames.clear(); for (const fn of work) fn(); };
    installBattleHudLayout(root);
    flush(); // cold structural pass
    assert.equal(body.hasAttribute('data-cot-battle-layout'), true, 'HUD is active on cold pass');
    assert.ok(steadyRectReads > 0, 'cold pass measures steady instruments');
    // Settle any planMoved follow-up pass if initial write moved a plan input
    if (frames.size) flush();
    // Second pass with no changes populates clean steady cache
    mutationCb([{ type: 'childList', target: killLeft }]);
    flush();

    // Reset counters before transient kill-row mutation
    qsaCount = 0;
    steadyRectReads = 0;
    readsAfterBodyWrite = 0;
    lastBodyWriteSeq = -1;

    killLeft.children.push({ hidden: false });
    killLeft.childElementCount = 1;
    mutationCb([{ type: 'childList', target: killLeft }]);
    assert.equal(frames.size, 1);
    flush();

    assert.equal(steadyRectReads, 0, 'transient kill-lane mutation skips re-measuring steady instruments');
    assert.equal(readsAfterBodyWrite, 0, 'transient pass performs 0 geometry reads after any body style write');
    assert.ok(qsaCount < 10, `transient pass skips observe()/guidance query storms (got ${qsaCount} qsa calls)`);

    // Transient cot-hud-relayout (e.g. vehicleStatus concealment flip) preserves cache and skips re-scan
    qsaCount = 0;
    steadyRectReads = 0;
    readsAfterBodyWrite = 0;
    lastBodyWriteSeq = -1;
    const transientEvt = { type: 'cot-hud-relayout', detail: { transient: true } };
    for (const fn of relayoutHandlers) fn(transientEvt);
    assert.equal(frames.size, 1);
    flush();
    assert.equal(steadyRectReads, 0, 'transient cot-hud-relayout preserves steady instrument cache');
    assert.equal(readsAfterBodyWrite, 0, 'transient cot-hud-relayout has 0 reads after body write');
    assert.ok(qsaCount < 10, `transient cot-hud-relayout skips observe() re-scan (got ${qsaCount} qsa calls)`);

    // Structural resize invalidates cache and re-measures steady instruments
    steadyRectReads = 0;
    globalThis.window.innerWidth = 1366;
    globalThis.window.visualViewport.width = 1366;
    html.clientWidth = 1366;
    resizeCb([]);
    flush();
    assert.ok(steadyRectReads > 0, 'structural resize invalidates cache and re-measures steady instruments');
  } finally {
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor); else delete globalThis[key];
    }
  }
}

console.log('battleHudLayoutBatch.selftest: write batching, transient cache, zero thrash and resize invalidation passed');
