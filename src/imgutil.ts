// Image helpers, adapted from Sketch to Cast.
export type Pt = [number, number];

export interface Gray {
  w: number;
  h: number;
  d: Float32Array; // 0..1
}

export interface Mask {
  w: number;
  h: number;
  d: Uint8Array; // 0/1
}


export async function loadBitmap(file: Blob): Promise<ImageBitmap> {
  try {
    return await createImageBitmap(file, { imageOrientation: 'from-image' } as ImageBitmapOptions);
  } catch {
    return await createImageBitmap(file);
  }
}

/** Draw a bitmap to an ImageData no larger than maxSide. */
export function bitmapToImageData(bmp: ImageBitmap | HTMLCanvasElement, maxSide = 1600): ImageData {
  const s = Math.min(1, maxSide / Math.max(bmp.width, bmp.height));
  const w = Math.max(1, Math.round(bmp.width * s));
  const h = Math.max(1, Math.round(bmp.height * s));
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const g = c.getContext('2d', { willReadFrequently: true })!;
  g.drawImage(bmp, 0, 0, w, h);
  return g.getImageData(0, 0, w, h);
}

export function toGray(img: ImageData): Gray {
  const { width: w, height: h, data } = img;
  const d = new Float32Array(w * h);
  for (let i = 0, j = 0; i < d.length; i++, j += 4) {
    d[i] = (0.299 * data[j] + 0.587 * data[j + 1] + 0.114 * data[j + 2]) / 255;
  }
  return { w, h, d };
}

export function otsu(values: Float32Array, step = 1): number {
  const hist = new Float64Array(256);
  let n = 0;
  for (let i = 0; i < values.length; i += step) {
    hist[Math.max(0, Math.min(255, Math.round(values[i] * 255)))]++;
    n++;
  }
  let sum = 0;
  for (let i = 0; i < 256; i++) sum += i * hist[i];
  let sumB = 0,
    wB = 0,
    best = 0,
    th = 128;
  for (let t = 0; t < 256; t++) {
    wB += hist[t];
    if (!wB) continue;
    const wF = n - wB;
    if (!wF) break;
    sumB += t * hist[t];
    const mB = sumB / wB,
      mF = (sum - sumB) / wF;
    const v = wB * wF * (mB - mF) * (mB - mF);
    if (v > best) {
      best = v;
      th = t;
    }
  }
  return th / 255;
}

/** Divide out the paper's lighting so shadows and gradients vanish. */
export function flatten(g: Gray): Gray {
  const { w, h } = g;
  const f = Math.max(4, Math.round(Math.max(w, h) / 60));
  const sw = Math.ceil(w / f),
    sh = Math.ceil(h / f);
  let bg = new Float32Array(sw * sh);
  for (let y = 0; y < sh; y++)
    for (let x = 0; x < sw; x++) {
      // high percentile in the block (max, but robust to specks)
      let m1 = 0,
        m2 = 0;
      for (let yy = y * f; yy < Math.min(h, (y + 1) * f); yy++)
        for (let xx = x * f; xx < Math.min(w, (x + 1) * f); xx++) {
          const v = g.d[yy * w + xx];
          if (v > m1) (m2 = m1), (m1 = v);
          else if (v > m2) m2 = v;
        }
      bg[y * sw + x] = m2 || m1;
    }
  // dilate (max) once to bridge over thick ink, then box blur twice
  const dil = new Float32Array(bg.length);
  for (let y = 0; y < sh; y++)
    for (let x = 0; x < sw; x++) {
      let m = 0;
      for (let dy = -1; dy <= 1; dy++)
        for (let dx = -1; dx <= 1; dx++) {
          const xx = x + dx,
            yy = y + dy;
          if (xx >= 0 && yy >= 0 && xx < sw && yy < sh) m = Math.max(m, bg[yy * sw + xx]);
        }
      dil[y * sw + x] = m;
    }
  bg = dil;
  for (let pass = 0; pass < 2; pass++) {
    const o = new Float32Array(bg.length);
    for (let y = 0; y < sh; y++)
      for (let x = 0; x < sw; x++) {
        let s = 0,
          n = 0;
        for (let dy = -1; dy <= 1; dy++)
          for (let dx = -1; dx <= 1; dx++) {
            const xx = x + dx,
              yy = y + dy;
            if (xx >= 0 && yy >= 0 && xx < sw && yy < sh) (s += bg[yy * sw + xx]), n++;
          }
        o[y * sw + x] = s / n;
      }
    bg = o;
  }
  const d = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    const fy = Math.min(sh - 1.001, Math.max(0, (y + 0.5) / f - 0.5));
    const y0 = Math.floor(fy),
      ty = fy - y0;
    for (let x = 0; x < w; x++) {
      const fx = Math.min(sw - 1.001, Math.max(0, (x + 0.5) / f - 0.5));
      const x0 = Math.floor(fx),
        tx = fx - x0;
      const i = y0 * sw + x0;
      const b =
        (bg[i] * (1 - tx) + bg[Math.min(i + 1, bg.length - 1)] * tx) * (1 - ty) +
        (bg[Math.min(i + sw, bg.length - 1)] * (1 - tx) + bg[Math.min(i + sw + 1, bg.length - 1)] * tx) * ty;
      d[y * w + x] = Math.min(1, g.d[y * w + x] / Math.max(0.08, b));
    }
  }
  return { w, h, d };
}
// ---------- mask helpers ----------

/** Exact Euclidean distance (px) from every pixel to the nearest pixel where feature=1. */
export function edt(feature: Uint8Array, w: number, h: number): Float32Array {
  const INF = 1e20;
  const f = new Float64Array(Math.max(w, h));
  const dOut = new Float64Array(Math.max(w, h));
  const v = new Int32Array(Math.max(w, h));
  const z = new Float64Array(Math.max(w, h) + 1);
  const grid = new Float64Array(w * h);
  for (let i = 0; i < w * h; i++) grid[i] = feature[i] ? 0 : INF;
  const pass = (n: number) => {
    let k = 0;
    v[0] = 0;
    z[0] = -INF;
    z[1] = INF;
    for (let q = 1; q < n; q++) {
      let s = (f[q] + q * q - (f[v[k]] + v[k] * v[k])) / (2 * q - 2 * v[k]);
      while (s <= z[k]) {
        k--;
        s = (f[q] + q * q - (f[v[k]] + v[k] * v[k])) / (2 * q - 2 * v[k]);
      }
      k++;
      v[k] = q;
      z[k] = s;
      z[k + 1] = INF;
    }
    k = 0;
    for (let q = 0; q < n; q++) {
      while (z[k + 1] < q) k++;
      dOut[q] = (q - v[k]) * (q - v[k]) + f[v[k]];
    }
  };
  for (let x = 0; x < w; x++) {
    for (let y = 0; y < h; y++) f[y] = grid[y * w + x];
    pass(h);
    for (let y = 0; y < h; y++) grid[y * w + x] = dOut[y];
  }
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) f[x] = grid[y * w + x];
    pass(w);
    for (let x = 0; x < w; x++) grid[y * w + x] = dOut[x];
  }
  const out = new Float32Array(w * h);
  for (let i = 0; i < w * h; i++) out[i] = Math.sqrt(grid[i]);
  return out;
}

export function dilate(m: Mask, r: number): Mask {
  if (r <= 0) return m;
  const dd = edt(m.d, m.w, m.h);
  const d = new Uint8Array(m.d.length);
  for (let i = 0; i < d.length; i++) d[i] = dd[i] <= r ? 1 : 0;
  return { w: m.w, h: m.h, d };
}

export function erode(m: Mask, r: number): Mask {
  if (r <= 0) return m;
  const inv = new Uint8Array(m.d.length);
  for (let i = 0; i < inv.length; i++) inv[i] = m.d[i] ? 0 : 1;
  const dd = edt(inv, m.w, m.h);
  const d = new Uint8Array(m.d.length);
  for (let i = 0; i < d.length; i++) d[i] = m.d[i] && dd[i] > r ? 1 : 0;
  return { w: m.w, h: m.h, d };
}

/** Label 4-connected components of value 1. Returns labels (-1 = background) and sizes. */
export function components(m: Mask): { lab: Int32Array; sizes: number[] } {
  const { w, h, d } = m;
  const lab = new Int32Array(w * h).fill(-1);
  const sizes: number[] = [];
  const st: number[] = [];
  for (let i = 0; i < d.length; i++) {
    if (!d[i] || lab[i] >= 0) continue;
    const id = sizes.length;
    let n = 0;
    lab[i] = id;
    st.push(i);
    while (st.length) {
      const p = st.pop()!;
      n++;
      const x = p % w;
      if (x > 0 && d[p - 1] && lab[p - 1] < 0) (lab[p - 1] = id), st.push(p - 1);
      if (x < w - 1 && d[p + 1] && lab[p + 1] < 0) (lab[p + 1] = id), st.push(p + 1);
      if (p >= w && d[p - w] && lab[p - w] < 0) (lab[p - w] = id), st.push(p - w);
      if (p < d.length - w && d[p + w] && lab[p + w] < 0) (lab[p + w] = id), st.push(p + w);
    }
    sizes.push(n);
  }
  return { lab, sizes };
}
/** Gaussian-ish blur (3 box passes) of a mask, re-thresholded at 0.5. */
export function smoothMask(m: Mask, r: number): Mask {
  if (r < 0.75) return m;
  const { w, h } = m;
  let a = new Float32Array(m.d.length);
  for (let i = 0; i < a.length; i++) a[i] = m.d[i];
  const k = Math.max(1, Math.round(r * 0.8));
  const tmp = new Float32Array(a.length);
  for (let pass = 0; pass < 3; pass++) {
    for (let y = 0; y < h; y++) {
      let s = 0;
      const row = y * w;
      for (let x = -k; x <= k; x++) s += a[row + Math.min(w - 1, Math.max(0, x))];
      for (let x = 0; x < w; x++) {
        tmp[row + x] = s / (2 * k + 1);
        s += a[row + Math.min(w - 1, x + k + 1)] - a[row + Math.max(0, x - k)];
      }
    }
    for (let x = 0; x < w; x++) {
      let s = 0;
      for (let y = -k; y <= k; y++) s += tmp[Math.min(h - 1, Math.max(0, y)) * w + x];
      for (let y = 0; y < h; y++) {
        a[y * w + x] = s / (2 * k + 1);
        s += tmp[Math.min(h - 1, y + k + 1) * w + x] - tmp[Math.max(0, y - k) * w + x];
      }
    }
  }
  const d = new Uint8Array(m.d.length);
  for (let i = 0; i < d.length; i++) d[i] = a[i] >= 0.5 ? 1 : 0;
  return { w, h, d };
}


export function floodOutside(closed: Mask): Mask {
  const { w, h } = closed;
  const n = w * h;
  const outside = new Uint8Array(n);
  const st: number[] = [];
  const push = (i: number) => {
    if (!outside[i] && !closed.d[i]) {
      outside[i] = 1;
      st.push(i);
    }
  };
  for (let x = 0; x < w; x++) push(x), push((h - 1) * w + x);
  for (let y = 0; y < h; y++) push(y * w), push(y * w + w - 1);
  while (st.length) {
    const q = st.pop()!;
    const x = q % w;
    if (x > 0) push(q - 1);
    if (x < w - 1) push(q + 1);
    if (q >= w) push(q - w);
    if (q < n - w) push(q + w);
  }
  const d = new Uint8Array(n);
  for (let i = 0; i < n; i++) d[i] = outside[i] ? 0 : 1;
  return { w, h, d };
}

// ---------- contours ----------

/** Marching squares: closed loops (pixel coords, y down) around mask regions. */
export function contours(m: Mask, field?: Float32Array): Pt[][] {
  const { w, h, d } = m;
  const W = w + 2,
    H = h + 2;
  // with a soft field (0..1), points sit where it crosses 0.5, so the outline follows smooth curves, not pixel steps
  const fv = (x: number, y: number) => (x < 1 || y < 1 || x > w || y > h ? 0 : field![(y - 1) * w + (x - 1)]);
  const at = field
    ? (x: number, y: number) => (fv(x, y) >= 0.5 ? 1 : 0)
    : (x: number, y: number) => (x < 1 || y < 1 || x > w || y > h ? 0 : d[(y - 1) * w + (x - 1)]);
  // edge points keyed by edge id; segments link edge -> edge
  const next = new Map<number, number>();
  const ptOf = (key: number): Pt => {
    const horiz = key % 2 === 0;
    const k = Math.floor(key / 2);
    const x = k % (W + 1),
      y = Math.floor(k / (W + 1));
    // horizontal edge between (x,y)-(x+1,y) in grid-of-samples space
    if (!field) return horiz ? [x, y - 0.5] : [x - 0.5, y];
    // a horizontal key runs from sample (x,y) to (x+1,y), a vertical one from (x,y) to (x,y+1);
    // points are reported half a sample up-left, like the pixel-edge points above
    if (horiz) {
      const a = fv(x, y), b = fv(x + 1, y);
      const t = Math.abs(b - a) > 1e-6 ? Math.max(0, Math.min(1, (0.5 - a) / (b - a))) : 0.5;
      return [x + t - 0.5, y - 0.5];
    }
    const a = fv(x, y), b = fv(x, y + 1);
    const t = Math.abs(b - a) > 1e-6 ? Math.max(0, Math.min(1, (0.5 - a) / (b - a))) : 0.5;
    return [x - 0.5, y + t - 0.5];
  };
  const hk = (x: number, y: number) => (y * (W + 1) + x) * 2; // edge from sample (x,y) to (x+1,y)
  const vk = (x: number, y: number) => (y * (W + 1) + x) * 2 + 1; // edge from sample (x,y) to (x,y+1)
  for (let y = 0; y < H - 1; y++) {
    for (let x = 0; x < W - 1; x++) {
      const a = at(x, y),
        b = at(x + 1, y),
        c = at(x + 1, y + 1),
        e = at(x, y + 1);
      const idx = a * 8 + b * 4 + c * 2 + e;
      if (idx === 0 || idx === 15) continue;
      const T = hk(x, y),
        R = vk(x + 1, y),
        B = hk(x, y + 1),
        L = vk(x, y);
      // orientation: inside on the left when walking (screen coords)
      switch (idx) {
        case 1: next.set(L, B); break;
        case 2: next.set(B, R); break;
        case 3: next.set(L, R); break;
        case 4: next.set(R, T); break;
        case 5: next.set(L, T); next.set(R, B); break;
        case 6: next.set(B, T); break;
        case 7: next.set(L, T); break;
        case 8: next.set(T, L); break;
        case 9: next.set(T, B); break;
        case 10: next.set(T, R); next.set(B, L); break;
        case 11: next.set(T, R); break;
        case 12: next.set(R, L); break;
        case 13: next.set(R, B); break;
        case 14: next.set(B, L); break;
      }
    }
  }
  const loops: Pt[][] = [];
  const seen = new Set<number>();
  for (const start of next.keys()) {
    if (seen.has(start)) continue;
    const loop: Pt[] = [];
    let k: number | undefined = start;
    while (k !== undefined && !seen.has(k)) {
      seen.add(k);
      loop.push(ptOf(k));
      k = next.get(k);
    }
    if (loop.length >= 3) loops.push(loop);
  }
  return loops;
}

function dpSimplify(pts: Pt[], tol: number): Pt[] {
  if (pts.length < 4) return pts;
  const keep = new Uint8Array(pts.length);
  keep[0] = keep[pts.length - 1] = 1;
  const st: [number, number][] = [[0, pts.length - 1]];
  while (st.length) {
    const [a, b] = st.pop()!;
    const [ax, ay] = pts[a],
      [bx, by] = pts[b];
    const dx = bx - ax,
      dy = by - ay;
    const L = Math.hypot(dx, dy) || 1e-9;
    let md = 0,
      mi = -1;
    for (let i = a + 1; i < b; i++) {
      const d = Math.abs((pts[i][0] - ax) * dy - (pts[i][1] - ay) * dx) / L;
      if (d > md) (md = d), (mi = i);
    }
    if (md > tol && mi > 0) {
      keep[mi] = 1;
      st.push([a, mi], [mi, b]);
    }
  }
  return pts.filter((_, i) => keep[i]);
}

/** Simplify a closed loop: split at the far point so DP works on two open halves. */
export function simplifyLoop(loop: Pt[], tol: number): Pt[] {
  if (loop.length < 8) return loop;
  let far = 0,
    fd = 0;
  for (let i = 1; i < loop.length; i++) {
    const d = (loop[i][0] - loop[0][0]) ** 2 + (loop[i][1] - loop[0][1]) ** 2;
    if (d > fd) (fd = d), (far = i);
  }
  const a = dpSimplify(loop.slice(0, far + 1), tol);
  const b = dpSimplify([...loop.slice(far), loop[0]], tol);
  return [...a.slice(0, -1), ...b.slice(0, -1)];
}

export function loopArea(l: Pt[]): number {
  let s = 0;
  for (let i = 0; i < l.length; i++) {
    const [x1, y1] = l[i],
      [x2, y2] = l[(i + 1) % l.length];
    s += x1 * y2 - x2 * y1;
  }
  return s / 2;
}

/** Contours in mm, y up, origin at bbox centre. */
function blurField(a: Float32Array, w: number, h: number, r: number): Float32Array {
  const t = new Float32Array(a.length);
  let s = new Float32Array(a);
  for (let p = 0; p < 2; p++) {
    for (let y = 0; y < h; y++) {
      let acc = 0, c = 0;
      for (let x = -r; x < w; x++) {
        if (x + r < w) (acc += s[y * w + x + r]), c++;
        if (x - r - 1 >= 0) (acc -= s[y * w + x - r - 1]), c--;
        if (x >= 0) t[y * w + x] = acc / c;
      }
    }
    for (let x = 0; x < w; x++) {
      let acc = 0, c = 0;
      for (let y = -r; y < h; y++) {
        if (y + r < h) (acc += t[(y + r) * w + x]), c++;
        if (y - r - 1 >= 0) (acc -= t[(y - r - 1) * w + x]), c--;
        if (y >= 0) s[y * w + x] = acc / c;
      }
    }
  }
  return s;
}

/**
 * Pixel outlines turned into smooth curves, in pixel coordinates (pixel i's centre is at i).
 * The staircase is resampled evenly, then smoothed without shrinking (Taubin), so edges come out
 * like a vector drawing instead of following the pixel grid.
 */
export function smoothLoops(m: Mask, strength = 1): Pt[][] {
  const out: Pt[][] = [];
  // trace where a softened copy of the mask crosses half-way: this already irons out the pixel steps
  let field: Float32Array | undefined;
  if (strength > 0) {
    const f = new Float32Array(m.d.length);
    for (let i = 0; i < f.length; i++) f[i] = m.d[i];
    field = blurField(f, m.w, m.h, Math.max(1, Math.round(strength * 0.8)));
  }
  for (const raw of contours(m, field)) {
    // contour points are reported half a pixel off the pixel index: shift to pixel-centre coordinates
    let loop: Pt[] = raw.map(([x, y]) => [x - 0.5, y - 0.5] as Pt);
    // even spacing of about 1 px along the loop
    const per: number[] = [0];
    for (let i = 1; i <= loop.length; i++) {
      const a = loop[i - 1], b = loop[i % loop.length];
      per.push(per[i - 1] + Math.hypot(b[0] - a[0], b[1] - a[1]));
    }
    const len = per[per.length - 1];
    if (len < 6) continue;
    // stronger smoothing also samples the outline more coarsely, which irons out small wiggles
    const spacing = 1 + Math.max(0, strength - 1) * 0.5;
    const N = Math.max(8, Math.round(len / spacing));
    const rs: Pt[] = [];
    let j = 0;
    for (let k = 0; k < N; k++) {
      const t = (k / N) * len;
      while (per[j + 1] < t) j++;
      const a = loop[j], b = loop[(j + 1) % loop.length];
      const f = (t - per[j]) / Math.max(1e-9, per[j + 1] - per[j]);
      rs.push([a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f]);
    }
    loop = rs;
    // Taubin smoothing: shrink then grow, so curves smooth out without the shape getting smaller
    const iters = Math.round(Math.max(0, Math.min(80, 10 * strength * Math.min(1, len / (60 * spacing)))));
    const n = loop.length;
    let x = Float64Array.from(loop, (q) => q[0]), y = Float64Array.from(loop, (q) => q[1]);
    let nx = new Float64Array(n), ny = new Float64Array(n);
    for (let it = 0; it < iters * 2; it++) {
      const k = it % 2 === 0 ? 0.5 : -0.53;
      for (let i = 0; i < n; i++) {
        const a = (i + n - 1) % n, b = (i + 1) % n;
        nx[i] = x[i] + k * ((x[a] + x[b]) / 2 - x[i]);
        ny[i] = y[i] + k * ((y[a] + y[b]) / 2 - y[i]);
      }
      [x, nx] = [nx, x];
      [y, ny] = [ny, y];
    }
    out.push(Array.from(x, (v, i) => [v, y[i]] as Pt));
  }
  return out;
}

