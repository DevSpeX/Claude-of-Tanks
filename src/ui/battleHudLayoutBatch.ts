/**
 * battleHudLayoutBatch.ts — write-batching, change-only structural detection, and cross-pass
 * steady-geometry caching for battleHudLayout.ts (Phase 2 / Hebel B).
 *
 * Eliminates interleaved DOM reads/writes (layout thrashing) inside relayout() and skips
 * re-measuring steady instruments across transient-only passes (kill rows, toasts, chat,
 * shot log/cards, medals, sixth sense, alerts).
 */

import type { GuidanceBox } from './guidancePlan.ts';

/** Selectors whose layout boxes stay steady across `!planInputs && !touch` transient passes. */
export const CROSS_PASS_STEADY: ReadonlySet<string> = new Set([
  '.cot-top',
  '.cot-pips.show',
  '.cot-minimap',
  '.cot-dp',
  '.cot-drive',
  '.cot-spec.show',
  '.cot-cons',
  '.cot-shells',
  '.cot-vehicle-controls',
  '.cot-net',
  '.cot-mp-status.battle',
  '.cot-mp-status.battle .cot-mp-strip',
  '.cot-ear.l',
  '.cot-ear.r',
  '.cot-scope-vision',
  '.cot-watch:not([hidden])',
  '.cot-prebattle.on',
  '.cot-flight-hud:not([hidden]) .flight-console',
  '.cot-flight-hud:not([hidden]) .gunship-solution',
  '.cot-flight-hud:not([hidden]) .gunship-solution-label',
  '.cot-flight-hud:not([hidden]) .flight-sight',
]);

/** Body custom properties whose change cannot move any element measured by yieldKillRibbon,
 *  seatScopeVision (when closed), publishSightFurniture, or publishBattleBandsNow. */
const NON_STRUCTURAL_BODY_VARS: ReadonlySet<string> = new Set([
  '--hud-kill-left-height',
  '--hud-kill-right-height',
  '--hud-left-top',
  '--hud-left-height',
  '--hud-toast-height',
  '--hud-chat-top',
  '--hud-chat-height',
  '--hud-status-lift',
  '--hud-feed-width',
  '--hud-flight-right-clearance',
  '--hud-tray-x',
  '--hud-score-left',
  '--hud-joy-mid',
  '--hud-right-top',
  '--hud-right-height',
  '--hud-report-width',
]);

/** Subset of NON_STRUCTURAL_BODY_VARS that affect LEFT_LANE or report box measured by seatScopeVision when open. */
const SCOPE_VISION_VARS: ReadonlySet<string> = new Set([
  '--hud-left-top',
  '--hud-toast-height',
  '--hud-chat-top',
  '--hud-left-height',
  '--hud-chat-height',
  '--hud-right-top',
  '--hud-right-height',
  '--hud-report-width',
]);

/** Root classes affecting only the shot report card (structural only when scopeVisionOpen). */
const NON_STRUCTURAL_ROOT_CLASSES: ReadonlySet<string> = new Set([
  'tight-shot-report',
  'micro-shot-report',
]);

/** Diagnostic body data-* attributes with no CSS layout rules. */
const NON_STRUCTURAL_BODY_DATA: ReadonlySet<string> = new Set([
  'hudGuidancePlan',
  'hudNoticeTiers',
]);

/** Root data-* attributes affecting only .cot-si-toasthost visibility (structural when scopeVisionOpen). */
const NON_STRUCTURAL_ROOT_DATA: ReadonlySet<string> = new Set([
  'toastRows',
]);

interface ElAttrWrite { el: Element; name: string; on: boolean }
interface ElClassWrite { el: Element; cls: string; on: boolean }
interface ElDataWrite { el: HTMLElement; key: string; value: string }

export interface HudWriteBatch {
  reset(): void;
  bodyVar(name: string, value: string, removeEmpty?: boolean): void;
  getBodyVar(body: HTMLElement, name: string): string;
  bodyAttr(name: string, on: boolean): void;
  bodyData(key: string, value: string): void;
  rootClass(cls: string, on: boolean): void;
  rootData(key: string, value: string): void;
  elAttr(el: Element | null | undefined, name: string, on: boolean): void;
  elClass(el: Element | null | undefined, cls: string, on: boolean): void;
  elData(el: HTMLElement | null | undefined, key: string, value: string): void;
  hasBodyVarChanges(body: HTMLElement, names: readonly string[]): boolean;
  hasStructuralChanges(
    body: HTMLElement,
    panelVars: CSSStyleDeclaration,
    panelVarNames: ReadonlySet<string>,
    root: HTMLElement,
    scopeVisionOpen: boolean,
  ): boolean;
  hasAnyChanges(
    body: HTMLElement,
    panelVars: CSSStyleDeclaration,
    panelVarNames: ReadonlySet<string>,
    root: HTMLElement,
  ): boolean;
  flush(
    body: HTMLElement,
    panelVars: CSSStyleDeclaration,
    panelVarNames: ReadonlySet<string>,
    root: HTMLElement,
    movesPlanInputs: ReadonlySet<string>,
  ): { planMoved: boolean; changed: number };
}

function targetForVar(
  name: string,
  body: HTMLElement,
  panelVars: CSSStyleDeclaration,
  panelVarNames: ReadonlySet<string>,
): CSSStyleDeclaration {
  const short = name.startsWith('--hud-') ? name.slice(6) : name;
  return panelVarNames.has(short) ? panelVars : body.style;
}

/** Create a reusable write batch for one battleHudLayout relayout pass. */
export function createHudWriteBatch(): HudWriteBatch {
  const bodyVars = new Map<string, string>();
  const bodyRemovals = new Set<string>();
  const bodyAttrs = new Map<string, boolean>();
  const bodyData = new Map<string, string>();
  const rootClasses = new Map<string, boolean>();
  const rootData = new Map<string, string>();
  const elAttrs: ElAttrWrite[] = [];
  const elClasses: ElClassWrite[] = [];
  const elData: ElDataWrite[] = [];

  const reset = (): void => {
    bodyVars.clear();
    bodyRemovals.clear();
    bodyAttrs.clear();
    bodyData.clear();
    rootClasses.clear();
    rootData.clear();
    elAttrs.length = 0;
    elClasses.length = 0;
    elData.length = 0;
  };

  const hasDiff = (
    body: HTMLElement,
    panelVars: CSSStyleDeclaration,
    panelVarNames: ReadonlySet<string>,
    root: HTMLElement,
    onlyStructural: boolean,
    scopeVisionOpen: boolean,
  ): boolean => {
    for (const [name, value] of bodyVars) {
      if (onlyStructural && NON_STRUCTURAL_BODY_VARS.has(name) && !(scopeVisionOpen && SCOPE_VISION_VARS.has(name))) continue;
      if (targetForVar(name, body, panelVars, panelVarNames).getPropertyValue(name) !== value) return true;
    }
    for (const [name, on] of bodyAttrs) {
      if (body.hasAttribute(name) !== on) return true;
    }
    for (const [key, value] of bodyData) {
      if (onlyStructural && NON_STRUCTURAL_BODY_DATA.has(key)) continue;
      if ((body.dataset[key] ?? '') !== value) return true;
    }
    for (const [cls, on] of rootClasses) {
      if (onlyStructural && !scopeVisionOpen && NON_STRUCTURAL_ROOT_CLASSES.has(cls)) continue;
      if (root.classList.contains(cls) !== on) return true;
    }
    for (const [key, value] of rootData) {
      if (onlyStructural && NON_STRUCTURAL_ROOT_DATA.has(key)) continue;
      if ((root.dataset[key] ?? '') !== value) return true;
    }
    for (let i = 0; i < elAttrs.length; i++) {
      const w = elAttrs[i]!;
      if (typeof w.el.hasAttribute === 'function' && w.el.hasAttribute(w.name) !== w.on) return true;
    }
    for (let i = 0; i < elClasses.length; i++) {
      const w = elClasses[i]!;
      if (w.el.classList?.contains(w.cls) !== w.on) return true;
    }
    for (let i = 0; i < elData.length; i++) {
      const w = elData[i]!;
      if ((w.el.dataset?.[w.key] ?? '') !== w.value) return true;
    }
    return false;
  };

  return {
    reset,
    bodyVar(name, value, removeEmpty = false) {
      bodyVars.set(name, value);
      if (removeEmpty) bodyRemovals.add(name);
      else bodyRemovals.delete(name);
    },
    getBodyVar(body, name) {
      const pending = bodyVars.get(name);
      return pending !== undefined ? pending : body.style.getPropertyValue(name);
    },
    bodyAttr(name, on) { bodyAttrs.set(name, on); },
    bodyData(key, value) { bodyData.set(key, value); },
    rootClass(cls, on) { rootClasses.set(cls, on); },
    rootData(key, value) { rootData.set(key, value); },
    elAttr(el, name, on) { if (el) elAttrs.push({ el, name, on }); },
    elClass(el, cls, on) { if (el) elClasses.push({ el, cls, on }); },
    elData(el, key, value) { if (el) elData.push({ el, key, value }); },
    hasBodyVarChanges(body, names) {
      for (let i = 0; i < names.length; i++) {
        const name = names[i]!;
        const pending = bodyVars.get(name);
        if (pending !== undefined && body.style.getPropertyValue(name) !== pending) return true;
      }
      return false;
    },
    hasStructuralChanges(body, panelVars, panelVarNames, root, scopeVisionOpen) {
      return hasDiff(body, panelVars, panelVarNames, root, true, scopeVisionOpen);
    },
    hasAnyChanges(body, panelVars, panelVarNames, root) {
      return hasDiff(body, panelVars, panelVarNames, root, false, false);
    },
    flush(body, panelVars, panelVarNames, root, movesPlanInputs) {
      let planMoved = false;
      let changed = 0;
      for (const [name, value] of bodyVars) {
        const target = targetForVar(name, body, panelVars, panelVarNames);
        if (target.getPropertyValue(name) !== value) {
          if (!value && bodyRemovals.has(name)) target.removeProperty(name);
          else target.setProperty(name, value);
          changed++;
          if (name.startsWith('--hud-') && movesPlanInputs.has(name.slice(6))) planMoved = true;
        }
      }
      for (const [name, on] of bodyAttrs) {
        if (body.hasAttribute(name) !== on) { body.toggleAttribute(name, on); changed++; }
      }
      for (const [key, value] of bodyData) {
        if ((body.dataset[key] ?? '') !== value) {
          if (value) body.dataset[key] = value;
          else delete body.dataset[key];
          changed++;
        }
      }
      for (const [cls, on] of rootClasses) {
        if (root.classList.contains(cls) !== on) { root.classList.toggle(cls, on); changed++; }
      }
      for (const [key, value] of rootData) {
        if ((root.dataset[key] ?? '') !== value) {
          root.dataset[key] = value;
          changed++;
        }
      }
      for (let i = 0; i < elAttrs.length; i++) {
        const w = elAttrs[i]!;
        if (typeof w.el.toggleAttribute === 'function' && w.el.hasAttribute(w.name) !== w.on) {
          w.el.toggleAttribute(w.name, w.on);
          changed++;
        }
      }
      for (let i = 0; i < elClasses.length; i++) {
        const w = elClasses[i]!;
        if (w.el.classList?.contains(w.cls) !== w.on) {
          w.el.classList.toggle(w.cls, w.on);
          changed++;
        }
      }
      for (let i = 0; i < elData.length; i++) {
        const w = elData[i]!;
        if ((w.el.dataset?.[w.key] ?? '') !== w.value) {
          if (w.value) w.el.dataset[w.key] = w.value;
          else delete w.el.dataset[w.key];
          changed++;
        }
      }
      reset();
      return { planMoved, changed };
    },
  };
}

export interface TransientLayoutCache {
  valid: boolean;
  contextKey: string;
  reads: Map<string, DOMRect | null>;
  fixedBoxes: GuidanceBox[] | null;
  lane: GuidanceBox | null;
  laneTop: number;
  laneTouch: boolean;
  viewControls: DOMRect[] | null;
  cellLeftsKey: string;
  cellLefts: number[] | null;
  systemsNaturalWidth: number;
  objectiveKey: string;
  objectiveSeat: string;
  objectivePlace: { left: number; top: number; width: number } | null;
  sightFurniture: Array<[number, number, number, number]> | null;
  plateObstacles: Array<[number, number, number, number]> | null;
  battleBandsKey: string;
  invalidate(): void;
  beginPass(canUse: boolean, contextKey: string): boolean;
}

/** Create the cross-pass steady geometry cache reused by transient-only desktop relayouts. */
export function createTransientLayoutCache(): TransientLayoutCache {
  const cache: TransientLayoutCache = {
    valid: false,
    contextKey: '',
    reads: new Map(),
    fixedBoxes: null,
    lane: null,
    laneTop: NaN,
    laneTouch: false,
    viewControls: null,
    cellLeftsKey: '',
    cellLefts: null,
    systemsNaturalWidth: -1,
    objectiveKey: '',
    objectiveSeat: '',
    objectivePlace: null,
    sightFurniture: null,
    plateObstacles: null,
    battleBandsKey: '',
    invalidate() {
      this.valid = false;
      this.reads.clear();
      this.fixedBoxes = null;
      this.lane = null;
      this.laneTop = NaN;
      this.viewControls = null;
      this.cellLeftsKey = '';
      this.cellLefts = null;
      this.systemsNaturalWidth = -1;
      this.objectiveKey = '';
      this.objectiveSeat = '';
      this.objectivePlace = null;
      this.sightFurniture = null;
      this.plateObstacles = null;
      this.battleBandsKey = '';
    },
    beginPass(canUse, contextKey) {
      if (!canUse || !this.valid || contextKey !== this.contextKey) {
        this.invalidate();
        this.contextKey = contextKey;
        return false;
      }
      return true;
    },
  };
  return cache;
}

/** Show/hide feed rows only when an item's hidden flag actually changes. */
export function setRowsGuarded(host: Element | null, rows: number): boolean {
  if (!host) return false;
  let mutated = false;
  for (let index = 0; index < host.children.length; index++) {
    const item = host.children[index] as HTMLElement;
    const hide = index >= rows;
    if (item.hidden !== hide) { item.hidden = hide; mutated = true; }
  }
  return mutated;
}

/** Flush buffered layout writes and run post-write publishers with zero read-after-write thrashing on transient passes. */
export function finishBatchedRelayout(opts: {
  batch: HudWriteBatch;
  cache: TransientLayoutCache;
  body: HTMLElement;
  panelVars: CSSStyleDeclaration;
  panelVarNames: ReadonlySet<string>;
  root: HTMLElement;
  movesPlanInputs: ReadonlySet<string>;
  touch: boolean;
  useTransientCache: boolean;
  scopeVisionOpen: boolean;
  bandsKey: string;
  isPlanDirty: () => boolean;
  markPlanDirty: () => void;
  yieldRibbon: () => void;
  seatVision: () => string;
  publishFurniture: (useCached: boolean) => void;
  publishBands: () => void;
}): void {
  const { batch, cache, body, panelVars, panelVarNames, root, movesPlanInputs, touch, useTransientCache, scopeVisionOpen, bandsKey } = opts;
  const structural = batch.hasStructuralChanges(body, panelVars, panelVarNames, root, scopeVisionOpen);
  if (!structural) {
    const prevSeat = body.dataset.scopeVision ?? '';
    opts.yieldRibbon();
    const nextSeat = opts.seatVision();
    const visionMoved = nextSeat !== prevSeat || batch.hasBodyVarChanges(body, ['--hud-vision-rise', '--hud-vision-shift']);
    if (visionMoved) {
      if (batch.flush(body, panelVars, panelVarNames, root, movesPlanInputs).planMoved) opts.markPlanDirty();
      cache.invalidate();
      opts.publishFurniture(false);
      opts.publishBands();
    } else {
      opts.publishFurniture(useTransientCache);
      if (!useTransientCache || cache.battleBandsKey !== bandsKey) { opts.publishBands(); cache.battleBandsKey = bandsKey; }
      if (batch.flush(body, panelVars, panelVarNames, root, movesPlanInputs).planMoved) { opts.markPlanDirty(); cache.invalidate(); }
      else if (!touch && !opts.isPlanDirty()) cache.valid = true;
    }
    return;
  }
  if (batch.flush(body, panelVars, panelVarNames, root, movesPlanInputs).planMoved) opts.markPlanDirty();
  cache.invalidate();
  opts.yieldRibbon();
  opts.seatVision();
  if (batch.hasAnyChanges(body, panelVars, panelVarNames, root)) batch.flush(body, panelVars, panelVarNames, root, movesPlanInputs);
  opts.publishFurniture(false);
  opts.publishBands();
  if (!touch && !opts.isPlanDirty()) { cache.battleBandsKey = bandsKey; cache.valid = true; }
}
