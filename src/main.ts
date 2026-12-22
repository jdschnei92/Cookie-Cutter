import './style.css';
import { bitmapToImageData, Gray, loadBitmap, Mask, Pt, toGray } from './imgutil';
import { alphaMask, guessKind, inkMask, Kind, Trace, traceShape, WORK } from './trace';
import { buildCutter, Built, CutterParams, DEFAULTS, initGeom, toSTL } from './cutter';
import { removeBackground } from './ai';
import { drawSample } from './sample';
import type { Preview } from './preview';

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

const BED = 180; // Bambu A1 Mini bed, mm
const BED_MARGIN = 5;
const MM_PER_IN = 25.4;

const store = {
  get<T>(k: string, d: T): T {
    try {
      const v = localStorage.getItem('cc.' + k);
      return v == null ? d : (JSON.parse(v) as T);
    } catch {
      return d;
    }
  },
  set(k: string, v: unknown) {
    try {
      localStorage.setItem('cc.' + k, JSON.stringify(v));
    } catch {
      /* private mode */
    }
  },
};

const S = {
  img: null as ImageData | null,
  gray: null as Gray | null,
  kind: 'drawing' as Kind,
  alpha: null as Float32Array | null,
  ink: null as { nudge: number; m: Mask } | null,
  smooth: 4,
  gaps: 3,
  inkNudge: 0,
  pick: null as Pt | null,
  inner: store.get<boolean>('inner', false),
  trace: null as Trace | null,
  unit: store.get<'in' | 'mm'>('unit', 'in'),
  sizeMM: store.get<number>('sizeMM', 3 * MM_PER_IN),
  params: { ...DEFAULTS, ...store.get<Partial<CutterParams>>('params', {}) } as CutterParams,
  built: null as Built | null,
  name: 'cookie',
};

// ---------- steps ----------
type Step = 'pic' | 'shape' | 'cut';
function go(step: Step) {
  document.querySelectorAll<HTMLElement>('.screen').forEach((s) => s.classList.toggle('on', s.id === 's-' + step));
  document.querySelectorAll<HTMLButtonElement>('#steps button').forEach((b) => b.classList.toggle('on', b.dataset.step === step));
  window.scrollTo({ top: 0 });
  if (step === 'shape') requestAnimationFrame(drawShape);
  if (step === 'cut') rebuild();
}
document.querySelectorAll<HTMLButtonElement>('#steps button').forEach((b) => b.addEventListener('click', () => !b.disabled && go(b.dataset.step as Step)));
function enableSteps() {
  document.querySelectorAll<HTMLButtonElement>('#steps button').forEach((b) => {
    if (b.dataset.step === 'shape') b.disabled = !S.img;
    if (b.dataset.step === 'cut') b.disabled = !S.trace;
  });
  ($('toCut') as HTMLButtonElement).disabled = !S.trace;
}

let toastT = 0;
function toast(msg: string) {
  const t = $('toast');
  t.textContent = msg;
  t.classList.add('on');
  clearTimeout(toastT);
  toastT = window.setTimeout(() => t.classList.remove('on'), 3500);
}

// ---------- step 1: picture ----------
async function useImage(src: Blob | HTMLCanvasElement, name: string) {
  try {
    const bmp = src instanceof Blob ? await decodePicture(src) : src;
    S.img = bitmapToImageData(bmp, WORK);
    S.gray = toGray(S.img);
    S.kind = guessKind(S.img);
    S.alpha = null;
    S.ink = null;
    S.pick = null;
    S.trace = null;
    $('shapeNote').textContent = '';
    S.name = name.replace(/\.[^.]+$/, '').replace(/[^\w-]+/g, '-').slice(0, 40) || 'cookie';
    setKindButtons();
    go('shape');
    await retrace();
  } catch (e) {
    console.error(e);
    const type = src instanceof Blob ? src.type : '';
    toast(/heic|heif/i.test(type) ? "This phone saved the picture as HEIC, which the browser can't open. Try a screenshot of it, or set the camera to save JPEG." : "Couldn't open that picture. Try another one.");
  }
}
/** Decode a picture file; falls back to an <img> element for formats createImageBitmap refuses. */
async function decodePicture(f: Blob): Promise<ImageBitmap | HTMLCanvasElement> {
  try {
    return await loadBitmap(f);
  } catch {
    const url = URL.createObjectURL(f);
    try {
      const im = new Image();
      im.src = url;
      await im.decode();
      const c = document.createElement('canvas');
      c.width = im.naturalWidth;
      c.height = im.naturalHeight;
      c.getContext('2d')!.drawImage(im, 0, 0);
      return c;
    } finally {
      URL.revokeObjectURL(url);
    }
  }
}

for (const id of ['inCamera', 'inGallery']) {
  const inp = $<HTMLInputElement>(id);
  inp.addEventListener('change', () => {
    const f = inp.files?.[0];
    if (f) useImage(f, f.name || 'photo');
    inp.value = '';
  });
}
$('btnSample').addEventListener('click', () => useImage(drawSample(), 'gingerbread'));

// ---------- step 2: shape ----------
function setKindButtons() {
  document.querySelectorAll<HTMLButtonElement>('#lines button').forEach((b) =>
  b.addEventListener('click', () => {
    const v = b.dataset.lines === 'inner';
    if (v === S.inner || S.kind !== 'drawing') return;
    S.inner = v;
    store.set('inner', v);
    setKindButtons();
    retrace();
  }),
);
document.querySelectorAll<HTMLButtonElement>('#kind button').forEach((b) => b.classList.toggle('on', b.dataset.kind === S.kind));
  $('gapsCtl').hidden = S.kind !== 'drawing';
  document.querySelectorAll<HTMLButtonElement>('#lines button').forEach((b) => {
    b.classList.toggle('on', (b.dataset.lines === 'inner') === (S.inner && S.kind === 'drawing'));
    b.disabled = S.kind !== 'drawing' && b.dataset.lines === 'inner';
  });
  $('linesNote').textContent =
    S.kind === 'drawing'
      ? S.inner
        ? 'Lines inside the outline become lower walls that press a pattern into the dough without cutting through.'
        : ''
      : 'Inside lines work with drawings on paper.';
  $('inkCtl').hidden = S.kind !== 'drawing';
}
document.querySelectorAll<HTMLButtonElement>('#kind button').forEach((b) =>
  b.addEventListener('click', () => {
    if (S.kind === b.dataset.kind) return;
    S.kind = b.dataset.kind as Kind;
    S.pick = null;
    setKindButtons();
    retrace();
  }),
);

function bindRange(id: string, key: 'smooth' | 'gaps' | 'inkNudge') {
  const r = $<HTMLInputElement>(id);
  const out = $(id + 'V');
  r.value = String(S[key]);
  out.textContent = r.value;
  let t = 0;
  r.addEventListener('input', () => {
    S[key] = +r.value;
    out.textContent = r.value;
    clearTimeout(t);
    t = window.setTimeout(retrace, 120);
  });
}
bindRange('smooth', 'smooth');
bindRange('gaps', 'gaps');
bindRange('ink', 'inkNudge');

let traceRun = 0;
async function retrace() {
  if (!S.img || !S.gray) return;
  const run = ++traceRun;
  const busy = $('shapeBusy');
  const note = $('shapeNote');
  busy.hidden = false;
  busy.textContent = 'Tracing…';
  await new Promise((r) => setTimeout(r, 20));
  try {
    let raw: Mask;
    if (S.kind === 'photo') {
      if (!S.alpha) {
        busy.textContent = 'Cutting out the subject…';
        note.textContent = 'Finding the main subject. The first time, this downloads a free AI model (about 44 MB), then it works offline.';
        S.alpha = await removeBackground(S.img, (msg) => (busy.textContent = msg));
        if (run !== traceRun) return;
        busy.textContent = 'Tracing…';
        await new Promise((r) => setTimeout(r, 20));
      }
      raw = alphaMask(S.alpha, S.img.width, S.img.height);
    } else {
      if (!S.ink || S.ink.nudge !== S.inkNudge) S.ink = { nudge: S.inkNudge, m: inkMask(S.gray, S.inkNudge) };
      raw = S.ink.m;
    }
    S.trace = traceShape(raw, { kind: S.kind, smooth: S.smooth, gaps: S.gaps, ink: S.inkNudge, pick: S.pick, inner: S.inner && S.kind === 'drawing' });
    if (run !== traceRun) return;
    if (!S.trace) {
      note.textContent =
        S.kind === 'drawing'
          ? "Couldn't find a closed shape. Try raising \"Close gaps\", or switch to \"Photo or picture\"."
          : "Couldn't find a main subject. Try \"Drawing on paper\" instead, or a picture with one clear subject.";
    } else {
      const many = S.trace.candidates > 1 ? ` Found ${S.trace.candidates} separate shapes: tap the one you want.` : '';
      const inner = S.inner && S.kind === 'drawing' ? (S.trace.inner.length ? ' Inside lines are shown in yellow.' : ' No inside lines found.') : '';
      note.textContent = `Outline has ${S.trace.points} points.${many}${inner}`;
    }
  } catch (e) {
    console.error(e);
    note.textContent = S.kind === 'photo' ? "The AI cut-out didn't work here (it needs internet the first time). Try \"Drawing on paper\"." : 'Something went wrong tracing this picture.';
    S.trace = null;
  } finally {
    if (run === traceRun) busy.hidden = true;
  }
  enableSteps();
  drawShape();
}

function drawShape() {
  const cv = $<HTMLCanvasElement>('shapeCv');
  if (!S.img) return;
  const { width: w, height: h } = S.img;
  const scale = 2;
  cv.width = w * scale;
  cv.height = h * scale;
  const g = cv.getContext('2d')!;
  const tmp = document.createElement('canvas');
  tmp.width = w;
  tmp.height = h;
  tmp.getContext('2d')!.putImageData(S.img, 0, 0);
  g.imageSmoothingQuality = 'high';
  g.drawImage(tmp, 0, 0, cv.width, cv.height);
  const tr = S.trace;
  if (!tr) {
    g.fillStyle = '#0006';
    g.fillRect(0, 0, cv.width, cv.height);
    return;
  }
  const path = new Path2D();
  tr.loop.forEach(([x, y], i) => (i ? path.lineTo((x + 0.5) * scale, (y + 0.5) * scale) : path.moveTo((x + 0.5) * scale, (y + 0.5) * scale)));
  path.closePath();
  // dim everything outside the cookie
  g.save();
  const outside = new Path2D();
  outside.rect(0, 0, cv.width, cv.height);
  outside.addPath(path);
  g.fillStyle = '#1a0f0acc';
  g.fill(outside, 'evenodd');
  g.restore();
  if (tr.inner.length) {
    const ip = new Path2D();
    for (const l of tr.inner) {
      l.forEach(([x, y], i) => (i ? ip.lineTo((x + 0.5) * scale, (y + 0.5) * scale) : ip.moveTo((x + 0.5) * scale, (y + 0.5) * scale)));
      ip.closePath();
    }
    g.fillStyle = '#ffc928';
    g.fill(ip, 'evenodd');
    g.lineWidth = Math.max(1.5, cv.width / 700);
    g.strokeStyle = '#7a4d00';
    g.stroke(ip);
  }
  g.lineJoin = 'round';
  g.lineWidth = Math.max(4, cv.width / 220);
  g.strokeStyle = '#fff';
  g.stroke(path);
  g.lineWidth = Math.max(2, cv.width / 450);
  g.strokeStyle = '#e0457b';
  g.stroke(path);
}

$('shapeCv').addEventListener('click', (e) => {
  if (!S.img) return;
  const cv = e.currentTarget as HTMLCanvasElement;
  const r = cv.getBoundingClientRect();
  // the canvas is drawn with object-fit: contain
  const ar = cv.width / cv.height;
  let dw = r.width, dh = r.width / ar;
  if (dh > r.height) (dh = r.height), (dw = r.height * ar);
  const ox = r.left + (r.width - dw) / 2, oy = r.top + (r.height - dh) / 2;
  const u = (e.clientX - ox) / dw, v = (e.clientY - oy) / dh;
  if (u < 0 || v < 0 || u > 1 || v > 1) return;
  S.pick = [u, v];
  retrace();
});

$('toCut').addEventListener('click', () => S.trace && go('cut'));

// ---------- step 3: cutter ----------
let preview: Preview | null = null;
async function getPreview() {
  if (!preview) {
    const { Preview } = await import('./preview');
    preview = new Preview($('viewer'));
    const pv = preview;
    document.querySelectorAll<HTMLButtonElement>('.views button').forEach((b) =>
      b.addEventListener('click', () => (b.dataset.view === 'iso' ? pv.fit() : pv.view(b.dataset.view as 'front' | 'back'))),
    );
  }
  return preview;
}

const fmtIn = (mm: number) => `${(mm / MM_PER_IN).toFixed(2).replace(/\.?0+$/, '')} in`;
const fmtMM = (mm: number) => `${Math.round(mm)} mm`;
const both = (mm: number) => (S.unit === 'in' ? `${fmtIn(mm)} (${fmtMM(mm)})` : `${fmtMM(mm)} (${fmtIn(mm)})`);

function maxCookie() {
  return BED - BED_MARGIN * 2 - 2 * S.params.rimWidth;
}

function syncSizeInput() {
  const inp = $<HTMLInputElement>('size');
  inp.step = S.unit === 'in' ? '0.25' : '1';
  inp.min = S.unit === 'in' ? '0.5' : '12';
  const v = S.unit === 'in' ? S.sizeMM / MM_PER_IN : S.sizeMM;
  inp.value = S.unit === 'in' ? String(Math.round(v * 100) / 100) : String(Math.round(v));
  $<HTMLSelectElement>('unit').value = S.unit;
}
syncSizeInput();

$('size').addEventListener('change', () => {
  const v = parseFloat($<HTMLInputElement>('size').value);
  if (!(v > 0)) return syncSizeInput();
  S.sizeMM = S.unit === 'in' ? v * MM_PER_IN : v;
  S.sizeMM = Math.max(12, S.sizeMM);
  store.set('sizeMM', S.sizeMM);
  rebuild();
});
$('unit').addEventListener('change', () => {
  S.unit = $<HTMLSelectElement>('unit').value as 'in' | 'mm';
  store.set('unit', S.unit);
  syncSizeInput();
  showFacts();
});

const PARAM_IDS: [string, keyof CutterParams][] = [
  ['pHeight', 'height'],
  ['pEdge', 'edge'],
  ['pBase', 'base'],
  ['pRimW', 'rimWidth'],
  ['pRimT', 'rimThick'],
  ['pDrop', 'creaseDrop'],
  ['pCMin', 'creaseMin'],
  ['pBEvery', 'bridgeEvery'],
  ['pBWidth', 'bridgeWidth'],
];
function syncParams() {
  for (const [id, k] of PARAM_IDS) $<HTMLInputElement>(id).value = String(S.params[k]);
}
syncParams();
for (const [id, k] of PARAM_IDS)
  $(id).addEventListener('change', () => {
    const inp = $<HTMLInputElement>(id);
    const v = parseFloat(inp.value);
    const lo = parseFloat(inp.min), hi = parseFloat(inp.max);
    if (!(v >= lo && v <= hi)) {
      inp.value = String(S.params[k]);
      toast(`Use a value from ${lo} to ${hi} mm.`);
      return;
    }
    S.params[k] = v;
    if (S.params.rimThick > S.params.height - 3) S.params.rimThick = Math.max(0.6, S.params.height - 3);
    store.set('params', S.params);
    syncParams();
    rebuild();
  });
$('pReset').addEventListener('click', () => {
  S.params = { ...DEFAULTS };
  store.set('params', {});
  syncParams();
  rebuild();
});

/** Cookie outline in mm (y up, centred), scaled so the longest side is `size`. */
function outlineMM(tr: Trace, size: number): { pts: Pt[]; w: number; h: number; inner: Pt[][]; strokeMM: number } {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const [x, y] of tr.loop) (x0 = Math.min(x0, x)), (y0 = Math.min(y0, y)), (x1 = Math.max(x1, x)), (y1 = Math.max(y1, y));
  const s = size / Math.max(x1 - x0, y1 - y0);
  const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2;
  const tf = ([x, y]: Pt) => [(x - cx) * s, (cy - y) * s] as Pt;
  return { pts: tr.loop.map(tf), w: (x1 - x0) * s, h: (y1 - y0) * s, inner: tr.inner.map((l) => l.map(tf)), strokeMM: tr.strokePx * s };
}

let cookie = { w: 0, h: 0 };
let bridgeNote = '';
let buildRun = 0;
async function rebuild() {
  const tr = S.trace;
  if (!tr) return;
  const run = ++buildRun;
  const busy = $('cutBusy');
  busy.hidden = false;
  const warn: string[] = [];
  let size = S.sizeMM;
  const cap = maxCookie();
  if (size > cap) {
    size = S.sizeMM = cap;
    syncSizeInput();
    warn.push(`That's bigger than the A1 Mini bed, so it's capped at ${both(cap)} on the longest side.`);
  }
  if (size < 30) warn.push('Very small cutters are hard to use. Try at least 1.5 in (40 mm).');
  try {
    const [pv] = await Promise.all([getPreview(), initGeom()]);
    await new Promise((r) => setTimeout(r, 10));
    if (run !== buildRun) return;
    bridgeNote = '';
    const o = outlineMM(tr, size);
    cookie = { w: o.w, h: o.h };
    S.built = buildCutter(o.pts, S.params, o.inner.length ? { loops: o.inner, strokeMM: o.strokeMM } : null);
    bridgeNote = S.built.bridges ? `${S.built.bridges} bridge${S.built.bridges > 1 ? 's' : ''} on the rim side ${S.built.bridges > 1 ? 'hold' : 'holds'} the inside lines steady.` : '';
    pv.setMesh(S.built.mesh);
  } catch (e) {
    console.error(e);
    S.built = null;
    warn.push("Couldn't build this cutter. Try more smoothness or a bigger size.");
  } finally {
    if (run === buildRun) busy.hidden = true;
  }
  const wl = $('warn');
  wl.replaceChildren(
    ...warn.map((t) => {
      const li = document.createElement('li');
      li.textContent = t;
      return li;
    }),
  );
  $<HTMLButtonElement>('btnSTL').disabled = !S.built;
  $<HTMLButtonElement>('btnShare').disabled = !S.built;
  showFacts();
}

function showFacts() {
  const b = S.built;
  const f = $('facts');
  if (!b) return f.replaceChildren();
  const cell = (v: string, k: string) => {
    const d = document.createElement('div');
    const bb = document.createElement('b');
    bb.textContent = v;
    const sp = document.createElement('span');
    sp.textContent = k;
    d.append(bb, sp);
    return d;
  };
  const u = (mm: number) => (S.unit === 'in' ? fmtIn(mm).replace(' in', '″') : fmtMM(mm).replace(' mm', ''));
  const unitLbl = S.unit === 'in' ? '' : ' mm';
  f.replaceChildren(
    cell(`${u(cookie.w)} × ${u(cookie.h)}${unitLbl}`, 'Cookie size'),
    cell(`${u(b.size[0])} × ${u(b.size[1])}${unitLbl}`, 'Cutter with rim'),
    cell(`${b.size[2].toFixed(1)} mm`, 'Height'),
    cell(b.size[0] <= BED && b.size[1] <= BED ? 'Yes' : 'No', 'Fits A1 Mini'),
  );
  $('bridgeNote').textContent = bridgeNote;
  $('sizeNote').textContent = `Other side: ${both(cookie.w >= cookie.h ? cookie.h : cookie.w)}. Largest that fits the A1 Mini: ${both(maxCookie())}.`;
}

function stlFile(): File | null {
  if (!S.built) return null;
  const bytes = toSTL(S.built.mesh, S.name);
  const name = `${S.name}-cutter-${Math.round(Math.max(cookie.w, cookie.h))}mm.stl`;
  return new File([bytes as BlobPart], name, { type: 'model/stl' });
}
$('btnSTL').addEventListener('click', () => {
  const f = stlFile();
  if (!f) return;
  const url = URL.createObjectURL(f);
  const a = document.createElement('a');
  a.href = url;
  a.download = f.name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
  $('saveNote').textContent = `Saved ${f.name} to your downloads. Open it in Bambu Studio or Bambu Handy to print.`;
});
const canShareFiles = (() => {
  try {
    return !!navigator.canShare?.({ files: [new File([new Uint8Array(1)], 'a.stl', { type: 'model/stl' })] });
  } catch {
    return false;
  }
})();
$('btnShare').hidden = !canShareFiles;
$('btnShare').addEventListener('click', async () => {
  const f = stlFile();
  if (!f) return;
  try {
    await navigator.share({ files: [f], title: f.name });
  } catch {
    /* cancelled */
  }
});

enableSteps();

// ---------- offline / install ----------
if ('serviceWorker' in navigator && location.protocol === 'https:') {
  window.addEventListener('load', () => navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' }).catch(() => {}));
}
(globalThis as any).__cc = S;
