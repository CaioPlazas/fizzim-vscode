import { defaultDocument } from '../fzm/model';
import type { FzmDocument, Point } from '../fzm/model';
import { parseFzm } from '../fzm/parser';
import { serializeFzm } from '../fzm/serializer';
import { AttrLabelTarget, computeBounds, hitAttrLabel, render, transitionOnPage } from './render';
import { crossPageSide, CurveHandle, hitTest, normRect, objectsInBox, Selection, StateHandle, stateHandleAt, transitionHandleAt } from './hitTest';
import { adjustStubAnchor, adjustStubTip, moveTransition, nearestBorderPoint, recomputeLoopback, recomputeStub, restaggerCrossPage, translateCrossPage, translateTransitionOnly, updatePageConnectors } from './geometry';
import {
  applyAttributeEdits,
  colorIntToHex,
  createLoopback,
  createState,
  createText,
  createTransition,
  deletePage,
  deleteSelection,
  duplicateState,
  hexToColorInt,
  moveStatesToPage,
  moveTextToPage,
  reconcileTransitionOutputs,
  reconnectLoopback,
  reconnectTransition,
  renameState,
  renameTransition,
  resizeState,
  sanitizeLocalOutputTypes,
  setResetState,
  setTransitionStub,
  snap,
  transitionDialogAttributes,
} from './edit';
import { showContextMenu } from './contextMenu';
import { anyModalOpen } from './modal';
import { promptText } from './textInput';
import { Field, showConfirm, showForm, showMessage } from './formDialog';
import { showAttributeDialog } from './attributeDialog';
import { showGlobalEditor } from './globalEditor';

declare global {
  interface Window {
    __FZM_TEXT__?: string;
  }
}
declare function acquireVsCodeApi(): { postMessage(msg: unknown): void };

type DragState =
  | {
      kind: 'state';
      index: number;
      startMouseX: number;
      startMouseY: number;
      origX0: number;
      origY0: number;
      origX1: number;
      origY1: number;
    }
  | {
      kind: 'resize';
      index: number;
      handle: StateHandle;
      startMouseX: number;
      startMouseY: number;
      origX0: number;
      origY0: number;
      origX1: number;
      origY1: number;
    }
  | { kind: 'curve'; index: number; handle: CurveHandle }
  | { kind: 'attrLabel'; target: AttrLabelTarget; startMouseX: number; startMouseY: number; origX2: number; origY2: number }
  | { kind: 'text'; index: number; startMouseX: number; startMouseY: number; origX: number; origY: number }
  | { kind: 'marquee'; startMouseX: number; startMouseY: number }
  | {
      kind: 'group';
      startMouseX: number;
      startMouseY: number;
      orig: { sel: Selection; ox: number; oy: number; ow: number; oh: number }[];
    };

// Applies a transition/loopback handle drag: endpoints re-snap to the relevant
// state's border (36 points), control points move freely (like Java's
// StateTransitionObj.adjustShapeOrPosition).
function applyCurveHandle(doc: FzmDocument, t: FzmDocument['transitions'][number], handle: CurveHandle, x: number, y: number): void {
  // Every other drag site rounds (F2): these points are ints in Java's reader,
  // and at any zoom != 100% toCanvasCoords hands back fractions. The serializer
  // rounds on write, so the file was never at risk - but the live document
  // differed from the same document saved and reloaded, and the fractions fed
  // the stub's stored length/angle, which is now load-bearing geometry.
  x = Math.round(x);
  y = Math.round(y);
  const byName = new Map(doc.states.map((s) => [s.name, s]));
  // Stub: the tip (pageS) moves freely, then the anchor re-derives its
  // border index/position from the tip's outward angle (F16's adjustStubTip).
  if (handle === 'stubTip') {
    if (t.kind === 'transition') {
      const st = byName.get(t.startState);
      if (st) adjustStubTip(t, st, x, y);
    }
    return;
  }
  // Stub: dragging the anchor re-snaps it to the border, then re-derives the
  // tip's outward angle from the state's center through the new anchor
  // (F15's adjustStubAnchor) so the arrow keeps pointing outward instead of
  // preserving its old absolute direction.
  if (handle === 'start' && t.kind === 'transition' && t.stub) {
    const st = byName.get(t.startState);
    if (!st) return;
    adjustStubAnchor(t, st, x, y);
    return;
  }
  if (handle === 'startCtrl') {
    t.startCtrlPt = { x, y };
    return;
  }
  if (handle === 'endCtrl') {
    t.endCtrlPt = { x, y };
    return;
  }
  // Cross-page connector handles move freely (Java's PAGES/PAGESC/PAGEE/PAGEEC).
  if (t.kind === 'transition') {
    if (handle === 'pageS') {
      t.pageS = { x, y };
      return;
    }
    if (handle === 'pageSC') {
      t.pageSC = { x, y };
      return;
    }
    if (handle === 'pageE') {
      t.pageE = { x, y };
      return;
    }
    if (handle === 'pageEC') {
      t.pageEC = { x, y };
      return;
    }
  }
  const stateName = t.kind === 'loopback' ? t.state : handle === 'start' ? t.startState : t.endState;
  const st = byName.get(stateName);
  if (!st) return;
  const { point, index } = nearestBorderPoint(st, x, y);
  if (handle === 'start') {
    t.startPt = point;
    t.startStateIndex = index;
  } else {
    t.endPt = point;
    t.endStateIndex = index;
  }
}

// Applies a "Move to <page>" to a whole selection in one go. Every state goes
// through moveStatesToPage together, so a transition between two of them is
// never seen as half-moved and keeps its hand-drawn curve; free text has no
// cascade and just changes page.
function moveSelectionToPage(doc: FzmDocument, movers: Selection[], targetPage: number): void {
  const stateIndices: number[] = [];
  for (const m of movers) {
    if (m.kind === 'state') stateIndices.push(m.index);
    else if (m.kind === 'text') moveTextToPage(doc, m.index, targetPage);
  }
  if (stateIndices.length > 0) moveStatesToPage(doc, stateIndices, targetPage);
}

// `movingNames`, when given, is every state moving together in this drag step
// (a group drag's members) - when BOTH of a transition's endpoints are in it,
// Java's moveEndPts never recomputes (StateTransitionObj.java:450's
// unconditional "or if multiple states selected" override), since the two
// states' relative geometry doesn't change during a rigid group move.
// `baselines`, when given, anchors moveTransition's flip check to the
// transition's position at drag-start rather than the previous mousemove.
function updateAttachedTransitions(
  doc: FzmDocument,
  movedName: string,
  movingNames?: Set<string>,
  baselines?: Map<number, { startPt: Point; endPt: Point }>
): void {
  const byName = new Map(doc.states.map((s) => [s.name, s]));
  doc.transitions.forEach((t, i) => {
    if (t.kind === 'loopback') {
      if (t.state === movedName) {
        const state = byName.get(t.state);
        if (state) recomputeLoopback(t, state);
      }
    } else if (t.stub) {
      // A stub is anchored on its start state only; re-anchor when that moves.
      if (t.startState === movedName) {
        const startState = byName.get(t.startState);
        if (startState) recomputeStub(t, startState);
      }
    } else if (t.startState === movedName || t.endState === movedName) {
      const startState = byName.get(t.startState);
      const endState = byName.get(t.endState);
      if (startState && endState) {
        // Cross-page connectors travel with the state that moved instead of
        // re-docking to the page edge; see translateCrossPage's comment for
        // why this one spot departs from Java's moveEndPts.
        if (startState.page !== endState.page) translateCrossPage(t, startState, endState);
        else if (movingNames && movingNames.has(t.startState) && movingNames.has(t.endState)) {
          translateTransitionOnly(t, startState, endState);
        } else moveTransition(t, startState, endState, baselines?.get(i));
      }
    }
  });
}

// Font families offered by the Preferences pickers (nobody remembers font names).
// Fizzim stores a Java font name in the .fzm, so whatever the file already has is
// kept as an option — opening a file with an unlisted font won't silently change it.
const FONT_CHOICES = [
  'Arial', 'Helvetica', 'Verdana', 'Tahoma', 'Trebuchet MS',
  'Times New Roman', 'Georgia', 'Courier New', 'Consolas', 'Lucida Console',
  'Comic Sans MS', 'Impact', 'SansSerif', 'Serif', 'Monospaced',
];
const fontOptions = (current: string): string[] =>
  current && !FONT_CHOICES.includes(current) ? [current, ...FONT_CHOICES] : FONT_CHOICES;

// A real .fzm always has at least one page tab - the Java GUI can't produce a
// file without one, and defaultDocument() always seeds 'Page 1'. A hand-created
// blank file (e.g. New File in the VS Code explorer, named *.fzm) parses to
// empty machine/state/trans attribute lists too, since there's no header to
// read - and reconcileGlobals (globals.ts) treats every state/transition's own
// attributes as stale extras once the global lists are shorter than them,
// deleting them the first time Global Attributes is used (e.g. to add an
// output). Detect that "no tabs" signature and seed the same header
// defaultDocument() gives New Diagram, instead of trusting a parse that can
// never correspond to a real Fizzim file.
function parseOrDefault(text: string): FzmDocument {
  const parsed = parseFzm(text);
  return parsed.tabs.length === 0 ? defaultDocument() : parsed;
}

function main(): void {
  const canvas = document.getElementById('canvas') as HTMLCanvasElement | null;
  const initialText = window.__FZM_TEXT__;
  if (!canvas || initialText === undefined) return;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;

  const vscode = acquireVsCodeApi();
  let page = 1;
  let doc = parseOrDefault(initialText);
  let selection: Selection | null = null;
  let group: Selection[] = []; // multi-selection (states + text)
  let marquee: { x0: number; y0: number; x1: number; y1: number } | null = null;
  let drag: DragState | null = null;
  let dragMoved = false;
  // Snapshot of every transition's startPt/endPt taken once at the start of a
  // state/resize/group drag (Java's setParentModified(true), called once on
  // mouse-down) - moveTransition's flip check compares against this frozen
  // baseline for the whole drag, not the previous mousemove's result, so a
  // slow drag that gradually crosses a quadrant boundary is still caught.
  // Keyed by index into doc.transitions. Cleared on mouseup.
  let dragTransitionBaseline: Map<number, { startPt: Point; endPt: Point }> | null = null;

  const snapshotTransitionBaseline = () => {
    dragTransitionBaseline = new Map();
    doc.transitions.forEach((t, i) => {
      if (t.kind === 'transition') dragTransitionBaseline!.set(i, { startPt: t.startPt, endPt: t.endPt });
    });
  };
  let nudgeCommitTimer: ReturnType<typeof setTimeout> | null = null;
  let zoom = 1;

  const selKey = (s: Selection) => `${s.kind}:${s.index}`;
  const inGroup = (s: Selection) => group.some((g) => selKey(g) === selKey(s));

  // The diagram canvas uses a fixed white background by default, independent of
  // the VS Code theme (so it looks like paper / the original Fizzim). "Dark mode"
  // (toolbar toggle, persisted to the fizzim.darkMode setting) switches it to a
  // dark palette. render.ts maps default-black shapes to `fg` so they stay visible.
  let darkMode = (window as unknown as { __FZM_DARK__?: boolean }).__FZM_DARK__ === true;
  const themeColors = () => (darkMode ? { fg: '#d4d4d4', bg: '#1e1e1e' } : { fg: '#000000', bg: '#ffffff' });

  // Default colors for newly created objects (Fizzim's Pref defaults). Kept
  // outside the .fzm (app-level, like Fizzim) — seeded from the fizzim.default*
  // settings and editable from the Preferences dialog (persisted via the host).
  const rawDefaults = (window as unknown as { __FZM_DEFAULTS__?: { stateColor?: string; transitionColor?: string; loopbackColor?: string } }).__FZM_DEFAULTS__ ?? {};
  const defaults = {
    stateColor: hexToColorInt(rawDefaults.stateColor ?? '#000000'),
    transitionColor: hexToColorInt(rawDefaults.transitionColor ?? '#000000'),
    loopbackColor: hexToColorInt(rawDefaults.loopbackColor ?? '#000000'),
  };

  // The canvas is laid out at the page resolution (content-expanded) times the
  // zoom factor, in CSS pixels, so it displays 1:1 and scrolls inside
  // #canvas-wrap. The *buffer* is that size times the device pixel ratio: on a
  // HiDPI or fractionally-scaled display a CSS pixel is not a device pixel, and
  // sizing the buffer in CSS pixels made the browser resample every stroke on
  // the way to the screen. render() scales its transform by zoom x dpr to match.
  // Mouse math is unaffected: getBoundingClientRect is CSS pixels either way.
  const dpr = () => window.devicePixelRatio || 1;
  // Chromium refuses a canvas over 16384px a side (16384^2 is also its area
  // cap) and silently draws nothing. A big page at high zoom on a HiDPI screen
  // gets there, so trade a little sharpness for a canvas that still shows.
  const MAX_CANVAS_SIDE = 16384;
  let bufScale = 1;
  // Assigning canvas.width/height wipes the bitmap even when the size is
  // unchanged, so resize() always repaints. A drag release used to call it
  // without redrawing, leaving the canvas blank (the editor background showed
  // through as black) until something else happened to redraw.
  const resize = () => {
    const { width, height } = computeBounds(doc, page);
    const w = Math.round(width * zoom);
    const h = Math.round(height * zoom);
    bufScale = Math.min(dpr(), MAX_CANVAS_SIDE / Math.max(w, 1), MAX_CANVAS_SIDE / Math.max(h, 1));
    canvas.width = Math.round(w * bufScale);
    canvas.height = Math.round(h * bufScale);
    canvas.style.width = `${w}px`;
    canvas.style.height = `${h}px`;
    redraw();
  };
  const countsEl = document.getElementById('counts');
  const updateCounts = () => {
    if (!countsEl) return;
    const s = doc.states.filter((o) => o.page === page).length;
    const t = doc.transitions.filter((o) => o.page === page).length;
    const pageInfo = doc.tabs.length > 1 ? ` · page ${page}/${doc.tabs.length}` : '';
    countsEl.textContent = textUnparseable
      ? '⚠ File text does not parse - showing the last good diagram; edits are not saved until it is fixed'
      : `${s} states, ${t} transitions${pageInfo}`;
  };
  const redraw = () => {
    const { fg, bg } = themeColors();
    render(ctx, doc, page, selection, {
      zoom, fg, bg, dpr: bufScale, group, marquee,
      fontPx: doc.preferences.fontSize,
      fontName: doc.preferences.fontName,
      lineWidth: doc.preferences.lineWidth,
      showTable: doc.preferences.tableVis,
      dragLabel: drag && drag.kind === 'attrLabel' ? drag.target : undefined,
    });
    updateCounts();
  };
  // Coalesces redraws to once per animation frame. High-polling-rate mice can
  // fire mousemove well above 60Hz; without this each event would trigger a
  // full canvas re-render, most of which the screen never has a chance to show.
  let redrawScheduled = false;
  const scheduleRedraw = () => {
    if (redrawScheduled) return;
    redrawScheduled = true;
    requestAnimationFrame(() => {
      redrawScheduled = false;
      redraw();
    });
  };
  // Push the current model back to the extension host, which writes it to the
  // TextDocument (making the tab dirty; Ctrl+S persists it to the .fzm file).
  // While the file's text doesn't parse (half-typed in a text editor beside
  // this one, git conflict markers), the diagram keeps showing the last good
  // version and stays read-only: committing would overwrite the user's text.
  let textUnparseable = false;
  const commit = () => {
    if (textUnparseable) return;
    vscode.postMessage({ type: 'edit', text: serializeFzm(doc) });
  };

  // Page tabs (multi-page diagrams). doc.tabs[i] is the name of page i+1
  // (myPage is 1-indexed). Clicking a tab switches the visible page.
  const pageTabs = document.getElementById('page-tabs');
  const renderPageTabs = () => {
    if (!pageTabs) return;
    pageTabs.innerHTML = '';
    if (doc.tabs.length === 0) doc.tabs.push('Page 1');
    doc.tabs.forEach((name, i) => {
      const tab = document.createElement('button');
      tab.textContent = name || `Page ${i + 1}`;
      tab.className = i + 1 === page ? 'page-tab active' : 'page-tab';
      tab.title = 'Click to switch · double-click to rename';
      tab.addEventListener('click', () => {
        page = i + 1;
        selection = null;
        group = [];
        marquee = null;
        drag = null;
        resize();
        redraw();
        renderPageTabs();
      });
      const del = document.createElement('span');
      del.textContent = ' ×';
      del.title = 'Delete this page';
      del.style.cursor = 'pointer';
      del.addEventListener('click', (ev) => {
        ev.stopPropagation(); // don't also switch to the page
        if (doc.tabs.length <= 1) { void showMessage('Cannot delete the last page.'); return; }
        const pnum = i + 1;
        void showConfirm('Everything on this page will be permanently deleted. Delete page?').then((ok) => {
          if (!ok) return;
          deletePage(doc, pnum);
          if (page > doc.tabs.length) page = doc.tabs.length;
          selection = null;
          group = [];
          resize();
          redraw();
          renderPageTabs();
          commit();
        });
      });
      tab.appendChild(del);
      tab.addEventListener('dblclick', () => {
        void promptText('Page name:', doc.tabs[i]).then((name2) => {
          if (name2 === null) return;
          const trimmed = name2.trim();
          // Page names must be unique and non-empty (Fizzim's renameTab guard).
          if (!trimmed) return void showMessage('Page name cannot be empty.');
          if (doc.tabs.some((t, ti) => ti !== i && t === trimmed)) {
            return void showMessage('Page must have a unique name.');
          }
          doc.tabs[i] = trimmed;
          renderPageTabs();
          commit();
        });
      });
      pageTabs.appendChild(tab);
    });
    // "+" adds a new page and switches to it.
    const add = document.createElement('button');
    add.textContent = '+';
    add.className = 'page-tab';
    add.title = 'Add page';
    add.addEventListener('click', () => {
      doc.tabs.push(`Page ${doc.tabs.length + 1}`);
      page = doc.tabs.length;
      selection = null;
      group = [];
      marquee = null;
      drag = null;
      resize();
      redraw();
      renderPageTabs();
      commit();
    });
    pageTabs.appendChild(add);
  };

  resize();
  redraw();
  renderPageTabs();

  // Re-crisps the canvas when devicePixelRatio changes - e.g. the VS Code
  // window is dragged to a monitor with different display scaling. A
  // matchMedia query for the current ratio fires 'change' the moment it stops
  // matching (i.e. the ratio just changed); resolution match queries are a
  // point-in-time snapshot, so we re-subscribe at the new ratio each time.
  const watchDprChanges = () => {
    const mq = window.matchMedia(`(resolution: ${dpr()}dppx)`);
    mq.addEventListener(
      'change',
      () => {
        resize();
        redraw();
        watchDprChanges();
      },
      { once: true }
    );
  };
  watchDprChanges();

  // The browser can drop the canvas bitmap (GPU reset, sleep/resume, a long
  // time hidden). Nothing else would repaint it until the next interaction.
  canvas.addEventListener('contextrestored', () => redraw());
  document.addEventListener('visibilitychange', () => { if (!document.hidden) redraw(); });

  canvas.tabIndex = 0;
  canvas.style.outline = 'none';
  canvas.focus();

  // Mouse position in model coordinates (undo the zoom scaling). Takes anything
  // with clientX/clientY, so it works for a MouseEvent or a bare point.
  const toCanvasCoords = (e: { clientX: number; clientY: number }) => {
    const rect = canvas.getBoundingClientRect();
    return { x: (e.clientX - rect.left) / zoom, y: (e.clientY - rect.top) / zoom };
  };

  // Zooms while keeping the model point under (clientX, clientY) fixed on
  // screen - the canvas scrolls inside #canvas-wrap, so after resizing the
  // buffer we set the wrap's scroll so that point lands back under the same
  // pixel. Derivation:
  //   canvasLeft = wrapLeft - scrollLeft;  screenX = canvasLeft + mx*zoom
  //   want screenX == clientX  =>  scrollLeft = wrapLeft + mx*zoom - clientX
  const applyZoomAt = (next: number, clientX: number, clientY: number) => {
    const wrap = canvas.parentElement;
    const clamped = Math.min(4, Math.max(0.1, next));
    if (!wrap || clamped === zoom) return;
    const { x: mx, y: my } = toCanvasCoords({ clientX, clientY }); // pre-zoom model point
    zoom = clamped;
    resize();
    const wrapRect = wrap.getBoundingClientRect();
    wrap.scrollLeft = wrapRect.left + mx * zoom - clientX;
    wrap.scrollTop = wrapRect.top + my * zoom - clientY;
    redraw();
  };
  // Button/menu zoom has no cursor to anchor on, so it anchors on the
  // viewport's centre instead.
  const applyZoom = (next: number) => {
    const wrap = canvas.parentElement;
    if (!wrap) { zoom = Math.min(4, Math.max(0.1, next)); resize(); redraw(); return; }
    const r = wrap.getBoundingClientRect();
    applyZoomAt(next, r.left + r.width / 2, r.top + r.height / 2);
  };
  const fitToView = () => {
    const wrap = canvas.parentElement;
    const { width, height } = computeBounds(doc, page);
    if (!wrap || width === 0 || height === 0) return;
    const zx = (wrap.clientWidth - 4) / width;
    const zy = (wrap.clientHeight - 4) / height;
    applyZoom(Math.min(zx, zy));
  };

  // Redraw when the VS Code theme changes (it swaps the body class / CSS vars).
  const themeObserver = new MutationObserver(() => redraw());
  themeObserver.observe(document.body, { attributes: true, attributeFilter: ['class', 'style'] });

  // Cursor feedback for what a click/drag would do here - no new interactions,
  // just an affordance: resize cursors over a selected state's corner handles,
  // a move cursor over a selected transition/loopback's curve handles, pointer
  // over any other draggable object.
  const STATE_HANDLE_CURSOR: Record<StateHandle, string> = {
    tl: 'nwse-resize', br: 'nwse-resize', tr: 'nesw-resize', bl: 'nesw-resize',
  };
  const hoverCursor = (x: number, y: number): string => {
    const tol = 6 / zoom; // ~6px on screen regardless of zoom, matching mousedown's hit tolerance
    if (selection?.kind === 'state') {
      const h = stateHandleAt(doc.states[selection.index], x, y, tol);
      if (h) return STATE_HANDLE_CURSOR[h];
    } else if (selection?.kind === 'transition') {
      const sel = doc.transitions[selection.index];
      const crossSide = sel.kind === 'transition' && !sel.stub && !transitionOnPage(doc, sel, page) ? crossPageSide(doc, sel, page) : null;
      if (transitionHandleAt(sel, x, y, tol, crossSide)) return 'move';
    }
    return hitTest(ctx, doc, page, x, y) ? 'pointer' : 'default';
  };

  canvas.addEventListener('mousedown', (e) => {
    const { x, y } = toCanvasCoords(e);
    dragMoved = false;
    const tol = 6 / zoom; // ~6px on screen regardless of zoom

    // Attribute labels (state name, outputs, equation, priority, …) are grabbed
    // before shapes/handles, matching Java — clicking the text moves just that
    // label via its own x2Obj/y2Obj offset. Drag the shape by any non-text part.
    const labelHit = hitAttrLabel(ctx, doc, page, x, y);
    if (labelHit) {
      const obj = labelHit.kind === 'state' ? doc.states[labelHit.index] : doc.transitions[labelHit.index];
      const a = obj.attributes[labelHit.attrIndex];
      drag = { kind: 'attrLabel', target: labelHit, startMouseX: x, startMouseY: y, origX2: a.x2Obj, origY2: a.y2Obj };
      selection = null;
      group = [];
      redraw();
      return;
    }

    // If something is already selected, its drawn handles take priority so you
    // can grab a corner (resize) or a curve handle (reshape).
    if (selection?.kind === 'state') {
      const h = stateHandleAt(doc.states[selection.index], x, y, tol);
      if (h) {
        const s = doc.states[selection.index];
        snapshotTransitionBaseline();
        drag = { kind: 'resize', index: selection.index, handle: h, startMouseX: x, startMouseY: y, origX0: s.x0, origY0: s.y0, origX1: s.x1, origY1: s.y1 };
        redraw();
        return;
      }
    } else if (selection?.kind === 'transition') {
      const sel = doc.transitions[selection.index];
      // A cross-page transition only exposes the four handles on this page.
      const crossSide = sel.kind === 'transition' && !sel.stub && !transitionOnPage(doc, sel, page) ? crossPageSide(doc, sel, page) : null;
      const h = transitionHandleAt(sel, x, y, tol, crossSide);
      if (h) {
        drag = { kind: 'curve', index: selection.index, handle: h };
        redraw();
        return;
      }
    }

    const hit = hitTest(ctx, doc, page, x, y);

    // Ctrl/Cmd-click toggles a state/text in the multi-selection.
    if ((e.ctrlKey || e.metaKey) && hit && hit.kind !== 'transition') {
      selection = null;
      if (inGroup(hit)) group = group.filter((g) => selKey(g) !== selKey(hit));
      else group = [...group, hit];
      redraw();
      return;
    }

    // Clicking a member of an existing multi-selection drags the whole group.
    if (hit && group.length > 1 && inGroup(hit)) {
      const orig = group.map((sel) => {
        if (sel.kind === 'state') {
          const s = doc.states[sel.index];
          return { sel, ox: s.x0, oy: s.y0, ow: s.x1 - s.x0, oh: s.y1 - s.y0 };
        }
        const t = doc.texts[sel.index];
        return { sel, ox: t.x, oy: t.y, ow: 0, oh: 0 };
      });
      snapshotTransitionBaseline();
      drag = { kind: 'group', startMouseX: x, startMouseY: y, orig };
      redraw();
      return;
    }

    group = [];
    selection = hit;
    if (selection && selection.kind === 'state') {
      const s = doc.states[selection.index];
      snapshotTransitionBaseline();
      drag = { kind: 'state', index: selection.index, startMouseX: x, startMouseY: y, origX0: s.x0, origY0: s.y0, origX1: s.x1, origY1: s.y1 };
    } else if (selection && selection.kind === 'text') {
      const t = doc.texts[selection.index];
      drag = { kind: 'text', index: selection.index, startMouseX: x, startMouseY: y, origX: t.x, origY: t.y };
    } else if (!selection) {
      // Empty space: start a rubber-band box.
      drag = { kind: 'marquee', startMouseX: x, startMouseY: y };
      marquee = { x0: x, y0: y, x1: x, y1: y };
    }
    redraw();
  });

  // Cursor-only feedback, scoped to the canvas (unlike the drag-handling
  // listener below, which is on window so a fast drag can continue past the
  // canvas edge). Skips while a drag is in progress; that mousemove listener
  // owns the cursor then (the browser just shows whatever it was last set to).
  canvas.addEventListener('mousemove', (e) => {
    if (drag) return;
    const { x, y } = toCanvasCoords(e);
    canvas.style.cursor = hoverCursor(x, y);
  });

  window.addEventListener('mousemove', (e) => {
    if (!drag) return;
    // The button was released where we couldn't see it (Alt-Tab, an OS dialog
    // stealing focus): end the drag now rather than let the object follow a
    // cursor with no button held.
    if (e.buttons === 0) { endDrag(); return; }
    const raw = toCanvasCoords(e);
    // Clamp the cursor to non-negative model coordinates before it reaches any
    // drag handler (DrawArea.java:735-748 clamps the same way, cursor-side,
    // before dispatching to an object) - dragging past the top-left otherwise
    // writes negative coordinates that can never be clicked or marquee-
    // selected again (only Ctrl+Z recovers it). Deliberately NOT Java's full
    // [0,maxW]x[0,maxH] clamp: growing the canvas by dragging past the
    // bottom-right is an intentional feature here, and v2's pan/zoom relies on
    // being able to do it.
    const x = Math.max(0, raw.x), y = Math.max(0, raw.y);
    if (drag.kind === 'state') {
      const dx = x - drag.startMouseX, dy = y - drag.startMouseY;
      if (dx !== 0 || dy !== 0) dragMoved = true;
      const s = doc.states[drag.index];
      const w = drag.origX1 - drag.origX0, h = drag.origY1 - drag.origY0;
      if (doc.preferences.grid) {
        s.x0 = snap(drag.origX0 + dx, doc.preferences.gridSize);
        s.y0 = snap(drag.origY0 + dy, doc.preferences.gridSize);
      } else {
        // Java reads x0/y0 as ints (FileParser.java:471-474); at any zoom !=
        // 100% dx/dy are fractional, so round here rather than write a value
        // real Fizzim's parser would choke on.
        s.x0 = Math.round(drag.origX0 + dx);
        s.y0 = Math.round(drag.origY0 + dy);
      }
      s.x1 = s.x0 + w;
      s.y1 = s.y0 + h;
      updateAttachedTransitions(doc, s.name, undefined, dragTransitionBaseline ?? undefined);
    } else if (drag.kind === 'resize') {
      const dx = x - drag.startMouseX, dy = y - drag.startMouseY;
      if (dx !== 0 || dy !== 0) dragMoved = true;
      const s = doc.states[drag.index];
      const h = drag.handle;
      // Snap the dragged edges to the grid when it's on, like state moves.
      const g = doc.preferences.gridSize;
      const sn = (v: number) => (doc.preferences.grid ? snap(v, g) : Math.round(v));
      if (h === 'tl' || h === 'bl') s.x0 = sn(drag.origX0 + dx);
      if (h === 'tr' || h === 'br') s.x1 = sn(drag.origX1 + dx);
      if (h === 'tl' || h === 'tr') s.y0 = sn(drag.origY0 + dy);
      if (h === 'bl' || h === 'br') s.y1 = sn(drag.origY1 + dy);
      if (s.x1 <= s.x0) s.x1 = s.x0 + 5;
      if (s.y1 <= s.y0) s.y1 = s.y0 + 5;
      updateAttachedTransitions(doc, s.name, undefined, dragTransitionBaseline ?? undefined);
    } else if (drag.kind === 'curve') {
      dragMoved = true;
      applyCurveHandle(doc, doc.transitions[drag.index], drag.handle, x, y);
    } else if (drag.kind === 'attrLabel') {
      const dx = x - drag.startMouseX, dy = y - drag.startMouseY;
      if (dx !== 0 || dy !== 0) dragMoved = true;
      const obj = drag.target.kind === 'state' ? doc.states[drag.target.index] : doc.transitions[drag.target.index];
      const a = obj.attributes[drag.target.attrIndex];
      // x2Obj/y2Obj are ints in Java (FileParser.java:656-664); no grid-snap
      // path exists for label drags, so always round.
      a.x2Obj = Math.round(drag.origX2 + dx);
      a.y2Obj = Math.round(drag.origY2 + dy);
    } else if (drag.kind === 'marquee') {
      dragMoved = true;
      if (marquee) {
        marquee.x1 = x;
        marquee.y1 = y;
      }
    } else if (drag.kind === 'group') {
      let dx = x - drag.startMouseX, dy = y - drag.startMouseY;
      if (dx !== 0 || dy !== 0) dragMoved = true;
      // Snap the whole-group delta so the arrangement moves in grid steps and
      // keeps its relative layout (rather than snapping each object). Round
      // even without grid snap - x0/y0/x/y are all ints in Java, and rounding
      // the shared delta once (not each object's origin+delta) keeps every
      // member's relative offset exact.
      if (doc.preferences.grid) {
        dx = snap(dx, doc.preferences.gridSize);
        dy = snap(dy, doc.preferences.gridSize);
      } else {
        dx = Math.round(dx);
        dy = Math.round(dy);
      }
      // The cursor clamp above stops the grab POINT at 0, which is all a single
      // object needs. A group shares one delta, so members to the left of the
      // grab point would still be pushed negative - and computeBounds only ever
      // grows toward +x/+y, so anything there becomes unclickable and
      // unmarqueeable, recoverable only with Ctrl+Z. Java can't hit this: its
      // drag is delta-driven off the already-clamped cursor, so the whole group
      // simply stops. Clamp the shared delta against the group's own drag-start
      // bounding box to get the same effect.
      dx = Math.max(dx, -Math.min(...drag.orig.map((o) => o.ox)));
      dy = Math.max(dy, -Math.min(...drag.orig.map((o) => o.oy)));
      // Every state moving together in this group drag - a transition with
      // both endpoints in here keeps its geometry rigid (Java's unconditional
      // "or if multiple states selected" override), never recomputed.
      const movingNames = new Set(
        drag.orig.filter((o) => o.sel.kind === 'state').map((o) => doc.states[o.sel.index].name)
      );
      for (const o of drag.orig) {
        if (o.sel.kind === 'state') {
          const s = doc.states[o.sel.index];
          s.x0 = o.ox + dx;
          s.y0 = o.oy + dy;
          s.x1 = s.x0 + o.ow;
          s.y1 = s.y0 + o.oh;
          updateAttachedTransitions(doc, s.name, movingNames, dragTransitionBaseline ?? undefined);
        } else if (o.sel.kind === 'text') {
          const t = doc.texts[o.sel.index];
          t.x = o.ox + dx;
          t.y = o.oy + dy;
        }
      }
    } else {
      const dx = x - drag.startMouseX, dy = y - drag.startMouseY;
      if (dx !== 0 || dy !== 0) dragMoved = true;
      const t = doc.texts[drag.index];
      const g = doc.preferences.gridSize;
      // x/y are ints in Java (FileParser.java:375-377).
      t.x = doc.preferences.grid ? snap(drag.origX + dx, g) : Math.round(drag.origX + dx);
      t.y = doc.preferences.grid ? snap(drag.origY + dy, g) : Math.round(drag.origY + dy);
    }
    scheduleRedraw();
  });

  const endDrag = () => {
    if (drag && drag.kind === 'marquee') {
      if (marquee && dragMoved) {
        group = objectsInBox(doc, page, normRect(marquee.x0, marquee.y0, marquee.x1, marquee.y1));
      } else {
        group = []; // a plain click on empty canvas clears the multi-selection
      }
      marquee = null;
      drag = null;
      redraw();
      return;
    }
    // Cleared BEFORE resize() repaints, or the final frame is drawn as if the
    // drag were still on (label drag boxes left behind, hover suppressed).
    const moved = !!drag && dragMoved;
    drag = null;
    dragTransitionBaseline = null;
    if (moved) {
      // Grow (or shrink) the drawing surface to match where things ended up.
      // Without this, dragging an object past the current extent left it
      // unreachable until some unrelated action - a zoom, a page switch -
      // happened to call resize() and made the canvas jump. This does NOT move
      // the page: computeBounds still floors at pageSizeW/H, so an object
      // dragged past the page edge still reads as off-page until Page Setup /
      // Fit Page says otherwise.
      resize();
      commit(); // commit-on-release, like the Java app
    }
  };
  window.addEventListener('mouseup', endDrag);

  const deleteFromMenu = (sel: Selection) => {
    deleteSelection(doc, sel);
    selection = null;
    redraw();
    commit();
  };

  // Deletes the current selection or multi-selection (shared by the Delete key
  // and the Edit → Delete menu item).
  const deleteSelected = () => {
    if (group.length > 0) {
      const names = new Set(group.filter((g) => g.kind === 'state').map((g) => doc.states[g.index].name));
      const textIdx = group.filter((g) => g.kind === 'text').map((g) => g.index).sort((a, b) => b - a);
      // A cross-page transition with exactly one endpoint in the deleted
      // group leaves its sibling group on the OTHER (surviving) endpoint one
      // short (F10) - collect those names before removing anything.
      const otherEndpoints = new Set<string>();
      for (const t of doc.transitions) {
        if (t.kind === 'loopback') continue;
        if (names.has(t.startState) && !names.has(t.endState)) otherEndpoints.add(t.endState);
        else if (names.has(t.endState) && !names.has(t.startState)) otherEndpoints.add(t.startState);
      }
      doc.states = doc.states.filter((s) => !names.has(s.name));
      doc.transitions = doc.transitions.filter((t) =>
        t.kind === 'loopback' ? !names.has(t.state) : !names.has(t.startState) && !names.has(t.endState)
      );
      for (const i of textIdx) if (!doc.texts[i]?.isGlobalTable) doc.texts.splice(i, 1);
      restaggerCrossPage(doc, otherEndpoints);
      group = [];
      selection = null;
      redraw();
      commit();
    } else if (selection) {
      deleteSelection(doc, selection);
      selection = null;
      redraw();
      commit();
    }
  };

  // Opens Fizzim's StateProperties dialog for a state (shared by double-click and
  // the "New State" menu item, which creates then immediately customizes it).
  const openStateDialog = (index: number) => {
    const s = doc.states[index];
    const extras: Field[] = [
      { kind: 'text', key: 'width', label: 'Width', value: String(s.x1 - s.x0) },
      { kind: 'text', key: 'height', label: 'Height', value: String(s.y1 - s.y0) },
      { kind: 'checkbox', key: 'reset', label: 'Reset state', value: s.reset },
      { kind: 'color', key: 'color', label: 'State color', value: colorIntToHex(s.color) },
    ];
    // The name is the Value of the "name" attribute row (Fizzim edits it there).
    const nameIdx = s.attributes.findIndex((a) => a.name === 'name');
    void showAttributeDialog('Edit State Properties', s.attributes, extras).then((res) => {
      if (!res) return;
      // A rejected rename must not discard the rest of this batch of edits
      // (F14; Java's SPOK only refuses to *close* on a bad name - it never
      // throws away edits already made). Apply everything else regardless,
      // and report the rename failure at the end instead of short-circuiting.
      let renameError: string | undefined;
      if (nameIdx >= 0) {
        const r = renameState(doc, index, res.rows[nameIdx].value);
        if (!r.ok) renameError = r.error;
      }
      applyAttributeEdits(s.attributes, res.rows, doc.stateAttrs);
      // Per-object attribute add/delete (Fizzim SPNew/SPDelete).
      for (const name of res.removedNames) {
        const i = s.attributes.findIndex((a) => a.name === name);
        if (i >= 0) s.attributes.splice(i, 1);
      }
      for (const na of res.added) { na.page = s.page; s.attributes.push(na); }
      sanitizeLocalOutputTypes(s.attributes, doc.outputs);
      setResetState(doc, index, Boolean(res.extras.reset));
      const w = Number(res.extras.width), h = Number(res.extras.height);
      if (Number.isFinite(w) && Number.isFinite(h)) resizeState(doc, index, w, h);
      s.color = hexToColorInt(String(res.extras.color));
      redraw();
      commit();
      if (renameError) void showMessage(renameError);
    });
  };

  // Opens the state-transition / loopback property dialog (Fizzim's
  // TransProperties). Shared by double-click and the right-click "Edit …
  // Properties" items and the create flows.
  const openTransitionDialog = (index: number) => {
    const t = doc.transitions[index];
    const isLoop = t.kind === 'loopback';
    // Object-level controls, matching Fizzim's TransProperties: start/end
    // state dropdowns and a Stub? checkbox (normal transitions only), + color.
    const extras: Field[] = [];
    const names = doc.states.map((s) => s.name);
    if (!isLoop) {
      extras.push({ kind: 'select', key: 'start', label: 'Start State', value: t.startState, options: names });
      extras.push({ kind: 'select', key: 'end', label: 'End State', value: t.endState, options: names });
      extras.push({ kind: 'checkbox', key: 'stub', label: 'Stub?', value: t.stub });
    } else {
      // Loopback: a single State dropdown to re-attach it (Fizzim's loopback
      // TransProperties shows "State:" instead of Start/End).
      extras.push({ kind: 'select', key: 'state', label: 'State', value: (t as { state: string }).state, options: names });
    }
    extras.push({ kind: 'color', key: 'color', label: 'Transition color', value: colorIntToHex(t.color) });
    // Show every declared output as a table row so any Mealy output can be set.
    const rowAttrs = transitionDialogAttributes(t, doc.outputs);
    const nameIdx = rowAttrs.findIndex((a) => a.name === 'name');
    const title = isLoop ? 'Edit Loopback Transition Properties' : 'Edit State Transition Properties';
    void showAttributeDialog(title, rowAttrs, extras).then((res) => {
      if (!res) return;
      // A rejected rename/reconnect must not discard the rest of this batch
      // of edits (F14; Java's TPOK only refuses to *close* on a bad name -
      // it never throws away edits already made). Apply everything else
      // regardless, and report failures at the end instead of short-circuiting.
      const errors: string[] = [];
      if (nameIdx >= 0) {
        const rn = renameTransition(doc, index, res.rows[nameIdx].value);
        if (!rn.ok) errors.push(rn.error!);
      }
      if (!isLoop) {
        const rc = reconnectTransition(doc, index, String(res.extras.start), String(res.extras.end));
        if (!rc.ok) errors.push(rc.error!);
        setTransitionStub(doc, t, Boolean(res.extras.stub));
      } else {
        const rl = reconnectLoopback(doc, index, String(res.extras.state));
        if (!rl.ok) errors.push(rl.error!);
      }
      applyAttributeEdits(rowAttrs, res.rows, doc.transAttrs);
      reconcileTransitionOutputs(t, rowAttrs);
      // Per-object attribute add/delete (Fizzim TPNew/TPDelete).
      for (const name of res.removedNames) {
        const i = t.attributes.findIndex((a) => a.name === name);
        if (i >= 0) t.attributes.splice(i, 1);
      }
      for (const na of res.added) { na.page = t.page; t.attributes.push(na); }
      sanitizeLocalOutputTypes(t.attributes, doc.outputs);
      t.color = hexToColorInt(String(res.extras.color));
      redraw();
      commit();
      if (errors.length) void showMessage(errors.join('\n'));
    });
  };

  const openTextDialog = (index: number) => {
    const txt = doc.texts[index];
    if (txt.isGlobalTable) return;
    void showForm('Edit Text', [{ kind: 'text', key: 'text', label: 'Text', value: txt.text ?? '' }]).then((res) => {
      if (!res) return;
      txt.text = String(res.text);
      redraw();
      commit();
    });
  };

  canvas.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    const { x, y } = toCanvasCoords(e);
    const items: { label: string; action: () => void }[] = [];

    // Right-clicking a cross-page transition's label offers to move that label
    // to the transition's other endpoint page (Fizzim's TXT-select "Move to
    // Page", restricted to the two endpoint pages). Checked before shape hits,
    // like Java (attribute text takes priority).
    const labelHit = hitAttrLabel(ctx, doc, page, x, y);
    if (labelHit && labelHit.kind === 'transition') {
      const t = doc.transitions[labelHit.index];
      if (t.kind === 'transition') {
        const sp = doc.states.find((s) => s.name === t.startState)?.page;
        const ep = doc.states.find((s) => s.name === t.endState)?.page;
        if (sp !== undefined && ep !== undefined && sp !== ep) {
          const a = t.attributes[labelHit.attrIndex];
          for (const target of [sp, ep]) {
            if (target === a.page) continue;
            const tabName = doc.tabs[target - 1] || `Page ${target}`;
            items.push({
              label: `Move label to ${tabName}`,
              action: () => { a.page = target; redraw(); commit(); },
            });
          }
          if (items.length > 0) {
            showContextMenu(e.clientX, e.clientY, items);
            return;
          }
        }
      }
    }

    const hit = hitTest(ctx, doc, page, x, y);

    if (!hit) {
      // With a multi-selection active, Java offers "Move to Page" for the whole
      // group instead of the New-object menu.
      if (group.length > 0) {
        doc.tabs.forEach((tabName, ti) => {
          const targetPage = ti + 1;
          if (targetPage === page) return;
          items.push({
            label: `Move to ${tabName || `Page ${targetPage}`}`,
            action: () => {
              const movers = group.filter((g) => g.kind === 'state' || g.kind === 'text');
              moveSelectionToPage(doc, movers, targetPage);
              selection = null;
              group = [];
              redraw();
              commit();
            },
          });
        });
      } else {
      const newState = () =>
        createState(doc, x, y, page, defaults.stateColor, doc.preferences.stateW || undefined, doc.preferences.stateH || undefined);
      // "New State" drops the state then opens its properties to customize it;
      // "Quick New State" just drops it with defaults (Fizzim's two menu items).
      items.push({
        label: 'New State',
        action: () => {
          const s = newState();
          resize();
          redraw();
          commit();
          openStateDialog(doc.states.indexOf(s));
        },
      });
      items.push({
        label: 'Quick New State',
        action: () => {
          newState();
          resize();
          redraw();
          commit();
        },
      });
      // New State Transition / New Loopback Transition (Fizzim's empty-canvas
      // items): create between the last two states / on the last state, then
      // open the property dialog to pick endpoints. Guarded by state count.
      items.push({
        label: 'New State Transition',
        action: () => {
          if (doc.states.length < 2) {
            void showMessage('Must be more than 2 states before a transition can be created');
            return;
          }
          const a = doc.states[doc.states.length - 2];
          const b = doc.states[doc.states.length - 1];
          const t = createTransition(doc, a, b, page, defaults.transitionColor);
          resize();
          redraw();
          commit();
          openTransitionDialog(doc.transitions.indexOf(t));
        },
      });
      items.push({
        label: 'New Loopback Transition',
        action: () => {
          if (doc.states.length < 1) {
            void showMessage('Must be more than 1 states before a loopback transition can be created');
            return;
          }
          const st = doc.states[doc.states.length - 1];
          const lp = createLoopback(doc, st, x, y, page, defaults.loopbackColor);
          resize();
          redraw();
          commit();
          openTransitionDialog(doc.transitions.indexOf(lp));
        },
      });
      items.push({
        label: 'New Free Text',
        action: () => {
          void promptText('Enter text:').then((text) => {
            if (text) {
              createText(doc, x, y, page, text);
              redraw();
              commit();
            }
          });
        },
      });
      }
    } else if (hit.kind === 'state') {
      const state = doc.states[hit.index];
      items.push({ label: 'Edit State Properties', action: () => openStateDialog(hit.index) });
      items.push({
        label: 'Add Loopback Transition',
        action: () => {
          const lp = createLoopback(doc, state, x, y, page, defaults.loopbackColor);
          redraw();
          commit();
          openTransitionDialog(doc.transitions.indexOf(lp));
        },
      });
      for (const other of doc.states) {
        if (other === state) continue;
        items.push({
          label: `Add State Transition to ${other.name}`,
          action: () => {
            const t = createTransition(doc, state, other, page, defaults.transitionColor);
            redraw();
            commit();
            openTransitionDialog(doc.transitions.indexOf(t));
          },
        });
      }
      // Move to another page (also moves the rest of the group if multi-selected).
      doc.tabs.forEach((tabName, ti) => {
        const targetPage = ti + 1;
        if (targetPage === page) return;
        items.push({
          label: `Move to ${tabName || `Page ${targetPage}`}`,
          action: () => {
            // A multi-select group moves states and free text together (Java
            // moves object types 0 and 3); a lone state moves by itself.
            const movers = group.length > 0 && inGroup(hit) ? group.filter((g) => g.kind === 'state' || g.kind === 'text') : [hit];
            moveSelectionToPage(doc, movers, targetPage);
            selection = null;
            group = [];
            redraw();
            commit();
          },
        });
      });
      items.push({
        label: 'Duplicate State',
        action: () => {
          duplicateState(doc, hit.index);
          resize();
          redraw();
          commit();
        },
      });
      items.push({ label: 'Delete State', action: () => deleteFromMenu(hit) });
    } else if (hit.kind === 'transition') {
      const isLoop = doc.transitions[hit.index].kind === 'loopback';
      items.push({
        label: isLoop ? 'Edit Loopback Transition Properties' : 'Edit State Transition Properties',
        action: () => openTransitionDialog(hit.index),
      });
      items.push({ label: isLoop ? 'Delete Loopback' : 'Delete Transition', action: () => deleteFromMenu(hit) });
    } else if (hit.kind === 'text' && !doc.texts[hit.index].isGlobalTable) {
      items.push({ label: 'Edit Text', action: () => openTextDialog(hit.index) });
      // Move a free-text object to another page (whole group if multi-selected).
      doc.tabs.forEach((tabName, ti) => {
        const targetPage = ti + 1;
        if (targetPage === page) return;
        items.push({
          label: `Move to ${tabName || `Page ${targetPage}`}`,
          action: () => {
            const movers = group.length > 0 && inGroup(hit) ? group.filter((g) => g.kind === 'state' || g.kind === 'text') : [hit];
            moveSelectionToPage(doc, movers, targetPage);
            selection = null;
            group = [];
            redraw();
            commit();
          },
        });
      });
      items.push({ label: 'Delete Text', action: () => deleteFromMenu(hit) });
    }

    if (items.length > 0) showContextMenu(e.clientX, e.clientY, items);
  });

  window.addEventListener('keydown', (e) => {
    // A dialog owns the keyboard: Delete/Enter/arrows/Ctrl+Z must not act on
    // the diagram behind it (its OK would then apply to a stale index).
    if (anyModalOpen()) return;
    // Don't hijack keys while typing in a dialog field.
    const el = e.target as HTMLElement | null;
    const inField = !!el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT');

    // Arrow keys nudge the selected state (a convenience; not in original Fizzim).
    const nudge: Record<string, [number, number]> = {
      ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1],
    };
    // Nudges the whole multi-selection when there is one (Ctrl+A then arrow
    // used to do nothing at all), otherwise the single selected state.
    const nudgeTargets: Selection[] =
      group.length > 0 ? group : selection?.kind === 'state' ? [selection] : [];
    if (!inField && nudgeTargets.length > 0 && nudge[e.key]) {
      e.preventDefault();
      const step = e.shiftKey ? doc.preferences.gridSize : 1;
      const [ux, uy] = nudge[e.key];
      const dx = ux * step, dy = uy * step;
      // Same top-left guard as a drag: never walk an object into negative
      // coordinates, which computeBounds can't grow the canvas into.
      const minX = Math.min(...nudgeTargets.map((t) => (t.kind === 'state' ? doc.states[t.index].x0 : t.kind === 'text' ? doc.texts[t.index].x : Infinity)));
      const minY = Math.min(...nudgeTargets.map((t) => (t.kind === 'state' ? doc.states[t.index].y0 : t.kind === 'text' ? doc.texts[t.index].y : Infinity)));
      const ndx = Number.isFinite(minX) ? Math.max(dx, -minX) : dx;
      const ndy = Number.isFinite(minY) ? Math.max(dy, -minY) : dy;
      if (ndx !== 0 || ndy !== 0) {
        // One baseline per burst, not per keypress: moveTransition's +-20px
        // flip check has to measure from where the run started, or 40 separate
        // 1px nudges never trip a recompute that one 40px drag would. The
        // commit debounce below defines the burst, so the baseline is taken
        // when the timer isn't already running and cleared when it fires.
        if (!nudgeCommitTimer) snapshotTransitionBaseline();
        const movingNames = new Set(
          nudgeTargets.filter((t) => t.kind === 'state').map((t) => doc.states[t.index].name)
        );
        for (const t of nudgeTargets) {
          if (t.kind === 'state') {
            const s = doc.states[t.index];
            s.x0 += ndx; s.y0 += ndy; s.x1 += ndx; s.y1 += ndy;
            updateAttachedTransitions(doc, s.name, movingNames, dragTransitionBaseline ?? undefined);
          } else if (t.kind === 'text') {
            doc.texts[t.index].x += ndx;
            doc.texts[t.index].y += ndy;
          }
        }
        resize(); // the canvas has to follow, same as after a drag
        redraw();
      }
      // Debounce the commit so holding an arrow key (which can repeat at
      // >100Hz) doesn't serialize+round-trip the whole document, and create
      // an undo step, on every single pixel of movement.
      if (nudgeCommitTimer) clearTimeout(nudgeCommitTimer);
      nudgeCommitTimer = setTimeout(() => {
        nudgeCommitTimer = null;
        dragTransitionBaseline = null;
        commit();
      }, 300);
      return;
    }

    // Escape clears the current selection / multi-selection.
    if (e.key === 'Escape' && !inField) {
      selection = null;
      group = [];
      marquee = null;
      redraw();
      return;
    }

    // Forward undo/redo to the extension host: when the webview has focus, the
    // keystroke wouldn't otherwise reach VS Code's text-document undo stack.
    if (!inField && (e.ctrlKey || e.metaKey)) {
      const k = e.key.toLowerCase();
      if (k === 'z' && !e.shiftKey) {
        e.preventDefault();
        vscode.postMessage({ type: 'undo' });
        return;
      }
      if (k === 'y' || (k === 'z' && e.shiftKey)) {
        e.preventDefault();
        vscode.postMessage({ type: 'redo' });
        return;
      }
      if (k === 'a') {
        // Select all states + free text on the current page.
        e.preventDefault();
        selection = null;
        group = objectsInBox(doc, page, { x0: -1e9, y0: -1e9, x1: 1e9, y1: 1e9 });
        redraw();
        return;
      }
    }

    if (e.key === 'Delete' && !inField) {
      deleteSelected();
    }
  });

  canvas.addEventListener('dblclick', (e) => {
    const { x, y } = toCanvasCoords(e);
    const hit = hitTest(ctx, doc, page, x, y);
    if (!hit) return;

    if (hit.kind === 'state') openStateDialog(hit.index);
    else if (hit.kind === 'transition') openTransitionDialog(hit.index);
    else if (hit.kind === 'text') openTextDialog(hit.index);
  });

  // File → Generate HDL ▸ <language> (submenu items carry a data-lang).
  document.querySelectorAll<HTMLElement>('[data-lang]').forEach((el) => {
    el.addEventListener('click', () => {
      vscode.postMessage({
        type: 'generate',
        text: serializeFzm(doc),
        language: el.dataset.lang,
        customArgs: doc.preferences.customArgs,
      });
    });
  });

  // Export the current page as an image. Java exports into a fresh image that is
  // always light and always 1:1 (FizzimGui.exportFile), so render offscreen
  // rather than snapshotting the live canvas — otherwise the current zoom and
  // dark mode get baked in. Selection/marquee are excluded too.
  const exportImage = (mime: 'image/png' | 'image/jpeg') => {
    const { width, height } = computeBounds(doc, page);
    const off = document.createElement('canvas');
    off.width = Math.round(width);
    off.height = Math.round(height);
    const offCtx = off.getContext('2d');
    if (!offCtx) return;
    offCtx.fillStyle = '#ffffff';
    offCtx.fillRect(0, 0, off.width, off.height);
    render(offCtx, doc, page, null, {
      zoom: 1,
      fg: '#000000',
      bg: '#ffffff',
      group: [],
      marquee: null,
      fontPx: doc.preferences.fontSize,
      fontName: doc.preferences.fontName,
      lineWidth: doc.preferences.lineWidth,
      showTable: doc.preferences.tableVis,
    });
    const dataUrl = mime === 'image/jpeg' ? off.toDataURL('image/jpeg', 0.92) : off.toDataURL('image/png');
    vscode.postMessage({ type: 'exportImage', dataUrl });
  };
  document.getElementById('export-png-btn')?.addEventListener('click', () => exportImage('image/png'));
  document.getElementById('export-jpg-btn')?.addEventListener('click', () => exportImage('image/jpeg'));

  const prefsBtn = document.getElementById('prefs-btn');
  if (prefsBtn) {
    prefsBtn.addEventListener('click', () => {
      const p = doc.preferences;
      void showForm('Preferences', [
        { kind: 'select', key: 'fontName', label: 'Font', value: p.fontName, options: fontOptions(p.fontName) },
        { kind: 'text', key: 'fontSize', label: 'Font size', value: String(p.fontSize) },
        { kind: 'text', key: 'lineWidth', label: 'Line width', value: String(p.lineWidth) },
        { kind: 'text', key: 'gridSize', label: 'Grid size', value: String(p.gridSize) },
        { kind: 'text', key: 'stateW', label: 'Default state width', value: String(p.stateW) },
        { kind: 'text', key: 'stateH', label: 'Default state height', value: String(p.stateH) },
        { kind: 'checkbox', key: 'tableVis', label: 'Show global table', value: p.tableVis },
        { kind: 'text', key: 'tableSpace', label: 'Table row spacing', value: String(p.tableSpace) },
        { kind: 'select', key: 'tableFontName', label: 'Table font', value: p.tableFontName, options: fontOptions(p.tableFontName) },
        { kind: 'text', key: 'tableFontSize', label: 'Table font size', value: String(p.tableFontSize) },
        { kind: 'color', key: 'tableColor', label: 'Table color', value: colorIntToHex(p.tableColor) },
        { kind: 'color', key: 'defStateColor', label: 'Default state color', value: colorIntToHex(defaults.stateColor) },
        { kind: 'color', key: 'defTransColor', label: 'Default transition color', value: colorIntToHex(defaults.transitionColor) },
        { kind: 'color', key: 'defLoopColor', label: 'Default loopback color', value: colorIntToHex(defaults.loopbackColor) },
        { kind: 'text', key: 'customArgs', label: 'Custom fizzim.pl args (e.g. -encoding onehot)', value: p.customArgs },
      ]).then((res) => {
        if (!res) return;
        // Empty/invalid/non-positive input keeps the previous value: Number('')
        // is 0, and a font size or line width of 0 would render invisibly.
        const num = (v: unknown, fallback: number) => {
          const n = Number(v);
          return Number.isFinite(n) && n > 0 ? n : fallback;
        };
        p.fontName = String(res.fontName).trim() || p.fontName;
        p.fontSize = num(res.fontSize, p.fontSize);
        p.lineWidth = num(res.lineWidth, p.lineWidth);
        p.gridSize = num(res.gridSize, p.gridSize);
        p.stateW = num(res.stateW, p.stateW);
        p.stateH = num(res.stateH, p.stateH);
        p.tableVis = Boolean(res.tableVis);
        p.tableSpace = num(res.tableSpace, p.tableSpace);
        p.tableFontName = String(res.tableFontName).trim() || p.tableFontName;
        p.tableFontSize = num(res.tableFontSize, p.tableFontSize);
        p.tableColor = hexToColorInt(String(res.tableColor));
        p.customArgs = String(res.customArgs).trim();
        // Default new-object colors: app-level (not in the .fzm), so persist them
        // to the fizzim.default* settings via the host rather than committing.
        defaults.stateColor = hexToColorInt(String(res.defStateColor));
        defaults.transitionColor = hexToColorInt(String(res.defTransColor));
        defaults.loopbackColor = hexToColorInt(String(res.defLoopColor));
        vscode.postMessage({
          type: 'setDefaultColors',
          stateColor: String(res.defStateColor),
          transitionColor: String(res.defTransColor),
          loopbackColor: String(res.defLoopColor),
        });
        // keep the toolbar checkboxes in sync with the new values
        if (typeof gridToggle !== 'undefined' && gridToggle) gridToggle.checked = p.grid;
        if (typeof tableToggle !== 'undefined' && tableToggle) tableToggle.checked = p.tableVis;
        resize();
        redraw();
        commit();
      });
    });
  }

  // Global Attributes ▸ <tab>: open the tabbed editor on the chosen tab.
  document.querySelectorAll<HTMLElement>('[data-tab]').forEach((el) => {
    el.addEventListener('click', () => {
      void showGlobalEditor(doc, Number(el.dataset.tab)).then((result) => {
        if (!result) return;
        doc = result;
        selection = null;
        resize();
        redraw();
        commit();
      });
    });
  });

  // File → Page Setup: set the canvas pixel dimensions (Fizzim's Page Setup),
  // stored in the .fzm preferences. Replaces the old inline W×H toolbar inputs;
  // syncPageInputs is now a no-op kept so existing callers don't need changing.
  const syncPageInputs = () => {};
  document.getElementById('menu-pagesetup')?.addEventListener('click', () => {
    const p = doc.preferences;
    void showForm('Page Setup', [
      { kind: 'text', key: 'w', label: 'Page width (px)', value: String(p.pageSizeW) },
      { kind: 'text', key: 'h', label: 'Page height (px)', value: String(p.pageSizeH) },
    ]).then((res) => {
      if (!res) return;
      // Snapshot before applying: the dialog's fields default to the CURRENT
      // page size, so OK-ing it after editing nothing at all must not re-dock
      // anything (updatePageConnectors has no notion of an old value - it just
      // re-derives every cross-page connector from scratch, discarding
      // hand-dragged page-edge handles). Guard at the call site.
      const oldW = p.pageSizeW, oldH = p.pageSizeH;
      const w = Number(res.w), h = Number(res.h);
      if (Number.isFinite(w) && w >= 100) p.pageSizeW = Math.round(w);
      if (Number.isFinite(h) && h >= 100) p.pageSizeH = Math.round(h);
      // Cross-page connectors dock at pageSizeW-50/-70 (geometry.ts) - stale
      // after any page-size change until some endpoint state happens to move
      // (F9; DrawArea.setDASize calls updatePageConn on every resize).
      if (p.pageSizeW !== oldW || p.pageSizeH !== oldH) updatePageConnectors(doc);
      resize();
      redraw();
      commit();
    });
  });

  // --- Menu-bar behaviour: click a title to open its dropdown; while a menu is
  // open, hovering another title switches to it; any leaf click or an outside
  // click closes everything (submenus open on hover, via CSS).
  const menus = Array.from(document.querySelectorAll<HTMLElement>('#menubar .menu'));
  const closeMenus = () => menus.forEach((m) => m.classList.remove('open'));
  menus.forEach((m) => {
    const title = m.querySelector('.menu-title');
    title?.addEventListener('click', (e) => {
      e.stopPropagation();
      const wasOpen = m.classList.contains('open');
      closeMenus();
      if (!wasOpen) m.classList.add('open');
    });
    title?.addEventListener('mouseenter', () => {
      if (menus.some((x) => x.classList.contains('open'))) {
        closeMenus();
        m.classList.add('open');
      }
    });
  });
  // Clicking a submenu parent keeps the menu open (its flyout is hover-driven).
  document.querySelectorAll<HTMLElement>('#menubar .menu-item.has-sub').forEach((it) => {
    it.addEventListener('click', (e) => e.stopPropagation());
  });
  document.addEventListener('click', () => closeMenus());

  // File/Edit/Help items that map to VS Code commands or existing handlers.
  const cmd = (id: string, command: string) =>
    document.getElementById(id)?.addEventListener('click', () => vscode.postMessage({ type: 'command', command }));
  cmd('menu-new', 'fizzim.newDiagram');
  cmd('menu-open', 'workbench.action.files.openFile');
  cmd('menu-save', 'workbench.action.files.save');
  cmd('menu-saveas', 'workbench.action.files.saveAs');
  document.getElementById('menu-viewtext')?.addEventListener('click', () => vscode.postMessage({ type: 'viewAsText' }));
  document.getElementById('menu-undo')?.addEventListener('click', () => vscode.postMessage({ type: 'undo' }));
  document.getElementById('menu-redo')?.addEventListener('click', () => vscode.postMessage({ type: 'redo' }));
  document.getElementById('menu-delete')?.addEventListener('click', () => deleteSelected());
  document.getElementById('menu-about')?.addEventListener('click', () => {
    void showMessage(
      'Fizzim for VS Code — a community port of Fizzim (Zimmer Design Services). ' +
        'Draw finite-state machines and generate synthesizable Verilog/VHDL. GPL-3.0-or-later.'
    );
  });

  // Zoom controls (help with large FSMs that don't fit the viewport).
  document.getElementById('zoom-in-btn')?.addEventListener('click', () => applyZoom(zoom * 1.25));
  document.getElementById('zoom-out-btn')?.addEventListener('click', () => applyZoom(zoom / 1.25));
  document.getElementById('zoom-reset-btn')?.addEventListener('click', () => applyZoom(1));
  document.getElementById('zoom-fit-btn')?.addEventListener('click', () => fitToView());
  document.getElementById('fit-page-btn')?.addEventListener('click', () => {
    // Measure content alone (floorToPage=false): flooring at the current page
    // size would make each click grow the page by the bounds margin.
    const b = computeBounds(doc, page, false);
    const oldW = doc.preferences.pageSizeW, oldH = doc.preferences.pageSizeH;
    doc.preferences.pageSizeW = Math.max(100, Math.round(b.width));
    doc.preferences.pageSizeH = Math.max(100, Math.round(b.height));
    // Same no-op guard as Page Setup: clicking Fit Page twice in a row (the
    // second click is a no-op resize) must not re-dock hand-placed cross-page
    // connectors.
    if (doc.preferences.pageSizeW !== oldW || doc.preferences.pageSizeH !== oldH) {
      updatePageConnectors(doc); // F9, same as Page Setup
    }
    syncPageInputs();
    resize();
    redraw();
    commit();
  });

  // Grid toggle (persists to the .fzm <Grid> preference).
  const tableToggle = document.getElementById('table-toggle') as HTMLInputElement | null;
  if (tableToggle) {
    tableToggle.checked = doc.preferences.tableVis;
    tableToggle.addEventListener('change', () => {
      doc.preferences.tableVis = tableToggle.checked;
      redraw();
      commit();
    });
  }
  const gridToggle = document.getElementById('grid-toggle') as HTMLInputElement | null;
  if (gridToggle) {
    gridToggle.checked = doc.preferences.grid;
    gridToggle.addEventListener('change', () => {
      doc.preferences.grid = gridToggle.checked;
      redraw();
      commit();
    });
  }
  // Dark mode toggle: a view preference (not stored in the .fzm) persisted to the
  // fizzim.darkMode setting via the host, so it isn't a document edit.
  const darkToggle = document.getElementById('dark-toggle') as HTMLInputElement | null;
  if (darkToggle) {
    darkToggle.checked = darkMode;
    darkToggle.addEventListener('change', () => {
      darkMode = darkToggle.checked;
      redraw();
      vscode.postMessage({ type: 'setDarkMode', value: darkMode });
    });
  }

  // Ctrl/Cmd + mouse wheel zooms, like most diagram editors - anchored on the
  // cursor so the point you're pointing at stays put instead of sliding away.
  canvas.addEventListener(
    'wheel',
    (e) => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      if (e.deltaY === 0) return; // horizontal scroll: not a zoom
      // Proportional to the delta, capped at one 10% notch per event: a mouse
      // wheel notch still steps 10%, a trackpad pinch (many tiny deltas) zooms
      // smoothly instead of slamming into the 10%/400% limits.
      const factor = Math.min(1.1, Math.max(1 / 1.1, Math.exp(-e.deltaY * 0.001)));
      applyZoomAt(zoom * factor, e.clientX, e.clientY);
    },
    { passive: false }
  );

  // External edits (e.g. the file changed on disk, or an undo): re-parse and
  // redraw. Selection/drag state is dropped, which is fine for an outside edit.
  window.addEventListener('message', (e) => {
    const msg = e.data;
    if (msg && msg.type === 'externalUpdate' && typeof msg.text === 'string') {
      // A pending nudge commit would write the old doc over this update.
      if (nudgeCommitTimer) { clearTimeout(nudgeCommitTimer); nudgeCommitTimer = null; }
      // parseOrDefault's blank-file fallback is right on open, but here it
      // would swap in a default diagram for text that is merely mid-edit.
      const parsed = parseFzm(msg.text);
      textUnparseable = parsed.tabs.length === 0;
      if (textUnparseable) { drag = null; marquee = null; redraw(); return; }
      doc = parsed;
      if (page > doc.tabs.length) page = 1;
      selection = null;
      group = [];
      marquee = null;
      drag = null;
      syncPageInputs();
      if (gridToggle) gridToggle.checked = doc.preferences.grid;
      if (tableToggle) tableToggle.checked = doc.preferences.tableVis;
      resize();
      redraw();
      renderPageTabs();
    }
  });
}

main();
