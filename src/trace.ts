// Picture -> filled silhouette mask -> one smooth outline.
import { components, dilate, edt, erode, flatten, floodOutside, Gray, loopArea, Mask, otsu, Pt, simplifyLoop, smoothLoops, smoothMask } from './imgutil';

export const WORK = 700; // long side of the working image, px

export type Kind = 'drawing' | 'photo';

export interface TraceParams {
  kind: Kind;
  smooth: number; // 0..10
  gaps: number; // 0..10, how far apart line ends may be and still count as closed (drawings)
  ink: number; // -5..5, darker/lighter threshold nudge (drawings)
  pick: Pt | null; // normalized tap point choosing which shape to use
  inner: boolean; // also pick up the lines inside the outline (drawings)
}

export interface Trace {
  w: number;
  h: number;
  mask: Mask; // the chosen filled shape
  loop: Pt[]; // outline in working px (y down)
  points: number;
  candidates: number; // how many separate shapes were found
  inner: Pt[][]; // inside-line footprints in working px (closed loops; holes wind the other way)
  strokePx: number; // typical pen line width, px
}

/** Guess whether a picture is a pen drawing on paper (mostly white, colourless middle) or a photo. */
export function guessKind(rgba: ImageData): Kind {
  const { width: w, height: h, data } = rgba;
  let paper = 0, all = 0;
  for (let y = Math.round(h * 0.15); y < h * 0.85; y += 3)
    for (let x = Math.round(w * 0.15); x < w * 0.85; x += 3) {
      const o = (y * w + x) * 4;
      const mx = Math.max(data[o], data[o + 1], data[o + 2]), mn = Math.min(data[o], data[o + 1], data[o + 2]);
      all++;
      if (mx > 120 && mx - mn < 45) paper++;
    }
  return paper / all > 0.6 ? 'drawing' : 'photo';
}

/** Dark-ink mask for a drawing on paper. */
export function inkMask(g: Gray, nudge: number): Mask {
  const flat = flatten(g);
  let t = otsu(flat.d, 2);
  t = Math.max(0.35, Math.min(0.88, t)) + nudge * 0.04;
  const { w, h } = g;
  const d = new Uint8Array(w * h);
  const border = Math.round(Math.max(w, h) * 0.01);
  for (let y = border; y < h - border; y++)
    for (let x = border; x < w - border; x++) d[y * w + x] = flat.d[y * w + x] < t ? 1 : 0;
  return { w, h, d };
}

/** Subject mask from the AI cut-out (alpha 0..1). */
export function alphaMask(alpha: Float32Array, w: number, h: number): Mask {
  const d = new Uint8Array(w * h);
  for (let i = 0; i < d.length; i++) d[i] = alpha[i] >= 0.5 ? 1 : 0;
  return { w, h, d };
}

function fillHoles(m: Mask): Mask {
  return floodOutside(m);
}

/** Which component to keep: the one under the tap, else the biggest. */
function chooseComponent(m: Mask, pick: Pt | null): { mask: Mask; count: number } {
  const { lab, sizes } = components(m);
  const big = sizes.reduce((s, v) => Math.max(s, v), 0);
  const count = sizes.filter((s) => s > big * 0.04 && s > m.w * m.h * 0.0008).length;
  let id = sizes.indexOf(big);
  if (pick) {
    const x = Math.round(pick[0] * m.w), y = Math.round(pick[1] * m.h);
    let best = Infinity;
    // nearest shape pixel to the tap (within a reasonable reach)
    const reach = Math.max(m.w, m.h) * 0.08;
    for (let yy = Math.max(0, Math.floor(y - reach)); yy < Math.min(m.h, y + reach); yy++)
      for (let xx = Math.max(0, Math.floor(x - reach)); xx < Math.min(m.w, x + reach); xx++) {
        const l = lab[yy * m.w + xx];
        if (l < 0) continue;
        const dd = (xx - x) ** 2 + (yy - y) ** 2;
        if (dd < best) (best = dd), (id = l);
      }
  }
  const d = new Uint8Array(m.d.length);
  if (id >= 0) for (let i = 0; i < d.length; i++) d[i] = lab[i] === id ? 1 : 0;
  return { mask: { w: m.w, h: m.h, d }, count };
}

/**
 * Turn a raw mask (ink lines, or AI subject) into one filled, smoothed shape and its outline.
 */
export function traceShape(raw: Mask, p: TraceParams): Trace | null {
  const { w, h } = raw;
  const L = Math.max(w, h);
  let m = raw;
  let inkLines: Mask | null = null;
  if (p.kind === 'drawing') {
    // drop pencil specks, then close gaps so a nearly-closed outline still encloses its inside
    // also drop dark areas touching the picture's edge (the table around the paper, shadows)
    const specks = components(m);
    const minSpeck = L * L * 0.00004;
    const edge = new Set<number>();
    const band = Math.round(L * 0.012) + 1;
    for (let y = 0; y < h; y++)
      for (let x = 0; x < w; x++) {
        if (x > band && y > band && x < w - band - 1 && y < h - band - 1) continue;
        const l = specks.lab[y * w + x];
        if (l >= 0) edge.add(l);
      }
    const d = new Uint8Array(m.d);
    for (let i = 0; i < d.length; i++) if (d[i] && (specks.sizes[specks.lab[i]] < minSpeck || edge.has(specks.lab[i]))) d[i] = 0;
    m = { w, h, d };
    // close: grow by r, fill the inside, then shrink back by r.
    // If that encloses nothing much yet, keep trying bigger gaps.
    const lines = m;
    inkLines = m;
    let inkArea = 0;
    for (let i = 0; i < lines.d.length; i++) inkArea += lines.d[i];
    for (let g = p.gaps; ; g += 1.5) {
      const r = 1 + g * L * 0.0025;
      m = erode(fillHoles(dilate(lines, r)), r);
      let area = 0;
      for (let i = 0; i < m.d.length; i++) area += m.d[i];
      if (area > inkArea * 2.5 || g >= 14) break;
    }
  } else {
    m = fillHoles(m);
  }
  const { mask, count } = chooseComponent(m, p.pick);
  let shape = fillHoles(mask);
  const unsmoothed = shape;
  // smoothness: knock off thin spikes and fill narrow notches, then soften
  const r = p.smooth * L * 0.0022;
  if (r >= 1) {
    shape = erode(fillHoles(dilate(shape, r)), r); // fill notches narrower than ~2r
    const opened = dilate(erode(shape, r * 0.7), r * 0.7); // remove spikes thinner than ~1.4r
    if (opened.d.some((v) => v)) shape = opened;
    shape = smoothMask(shape, r * 0.6);
  }
  shape = chooseComponent(shape, null).mask;
  let area = 0;
  for (let i = 0; i < shape.d.length; i++) area += shape.d[i];
  if (area < w * h * 0.0005) return null;
  const loops = smoothLoops(shape, 1 + p.smooth * 0.6)
    .map((l) => ({ l, a: Math.abs(loopArea(l)) }))
    .sort((a, b) => b.a - a.a);
  if (!loops.length) return null;
  // fewer points as it gets smoother; at 0 it stays close to the pixels
  const tol = 0.35 + p.smooth * 0.12;
  const loop = simplifyLoop(loops[0].l, tol);
  let inner: Pt[][] = [];
  let strokePx = 0;
  if (p.inner && inkLines) {
    const r = insideLines(inkLines, shape, unsmoothed, p.smooth, tol);
    inner = r.loops;
    strokePx = r.strokePx;
  }
  return { w, h, mask: shape, loop, points: loop.length, candidates: count, inner, strokePx };
}

/**
 * The pen lines inside the outline (faces, buttons, details), without the outline's own stroke.
 * Lines that run into the outline keep their join, so their crease wall meets the cutting wall.
 */
function insideLines(ink: Mask, shape: Mask, unsmoothed: Mask, smooth: number, tol: number): { loops: Pt[][]; strokePx: number } {
  const { w, h } = ink;
  const n = w * h;
  // pen width: from the distance to the nearest paper pixel, over ink pixels
  const paper = new Uint8Array(n);
  for (let i = 0; i < n; i++) paper[i] = ink.d[i] ? 0 : 1;
  const inInk = edt(paper, w, h);
  const vals: number[] = [];
  for (let i = 0; i < n; i += 2) if (ink.d[i]) vals.push(inInk[i]);
  vals.sort((a, b) => a - b);
  const strokePx = Math.max(2, 2 * (vals[Math.floor(vals.length * 0.8)] || 1));
  // distance from the outside of the cookie, before smoothing filled any dents
  // (so the outline's stroke folding into a dent still counts as outline)
  const out = new Uint8Array(n);
  for (let i = 0; i < n; i++) out[i] = unsmoothed.d[i] ? 0 : 1;
  const inShape = edt(out, w, h);
  const ring = strokePx * 1.4 + 2;
  const seed = new Uint8Array(n);
  for (let i = 0; i < n; i++) seed[i] = ink.d[i] && shape.d[i] && inShape[i] > ring ? 1 : 0;
  // grow the inside lines back along the ink, so a line that touches the outline still reaches it
  const grown = new Uint8Array(seed);
  let front: number[] = [];
  for (let i = 0; i < n; i++) if (seed[i]) front.push(i);
  const steps = Math.ceil(ring + 2);
  for (let s = 0; s < steps && front.length; s++) {
    const next: number[] = [];
    for (const q of front) {
      const x = q % w;
      const nb = [x > 0 ? q - 1 : -1, x < w - 1 ? q + 1 : -1, q - w, q + w];
      for (const k of nb)
        if (k >= 0 && k < n && !grown[k] && ink.d[k] && shape.d[k]) {
          grown[k] = 1;
          next.push(k);
        }
    }
    front = next;
  }
  // drop specks
  const m: Mask = { w, h, d: grown };
  const { lab, sizes } = components(m);
  const minPx = Math.max(6, strokePx * strokePx * 0.8);
  // A piece joined (through the ink) to the outline's own stroke has to reach well inside to count
  // as a drawn line; short ones are the outline folding into a dent (like the top of a heart).
  const inkLab = components(ink).lab;
  const outerInk = new Set<number>();
  for (let i = 0; i < n; i++) if (ink.d[i] && inShape[i] <= ring) outerInk.add(inkLab[i]);
  const deep = new Float64Array(sizes.length), joined = new Uint8Array(sizes.length);
  for (let i = 0; i < n; i++) {
    if (!grown[i]) continue;
    if (seed[i]) deep[lab[i]]++;
    if (outerInk.has(inkLab[i])) joined[lab[i]] = 1;
  }
  const minDeep = Math.max(w, h) * 0.1 * strokePx;
  for (let i = 0; i < n; i++) if (grown[i] && (sizes[lab[i]] < minPx || (joined[lab[i]] && deep[lab[i]] < minDeep))) grown[i] = 0;
  const loops = smoothLoops(m, 0.6 + smooth * 0.15)
    .map((l) => simplifyLoop(l, Math.min(tol, 0.6)))
    .filter((l) => l.length >= 3 && Math.abs(loopArea(l)) > 2);
  return { loops, strokePx };
}

