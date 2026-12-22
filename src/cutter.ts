// Cookie cutter solid built with manifold-3d (WebAssembly), so the STL is always watertight.
import Module from 'manifold-3d';
import wasmUrl from 'manifold-3d/manifold.wasm?url';
import type { CrossSection as CS, Manifold as M } from 'manifold-3d';
import type { Pt } from './imgutil';

type Wasm = Awaited<ReturnType<typeof Module>>;
let wasm: Wasm | null = null;

export async function initGeom(): Promise<void> {
  if (wasm) return;
  const w = await Module({ locateFile: () => wasmUrl });
  w.setup();
  wasm = w;
}

export interface CutterParams {
  height: number; // total height, mm
  edge: number; // wall thickness at the cutting edge, mm
  base: number; // wall thickness where it meets the rim, mm
  rimWidth: number; // rim width measured out from the inside of the wall, mm
  rimThick: number; // rim thickness, mm
  creaseDrop: number; // inside-line walls stop this far below the cutting edge, mm
  creaseMin: number; // thinnest inside-line wall, mm
  bridgeEvery: number; // no part of an inside line is further than this from a bridge or the outline, mm
  bridgeWidth: number; // bridge strut width, mm (they are as thick as the rim)
}

export const DEFAULTS: CutterParams = { height: 13, edge: 0.8, base: 1.4, rimWidth: 3, rimThick: 1.8, creaseDrop: 3, creaseMin: 1, bridgeEvery: 20, bridgeWidth: 3 };

export interface InnerLines {
  loops: Pt[][]; // footprints in mm, y up, same frame as the outline
  strokeMM: number; // pen line width at this size
}

export interface MeshData {
  pos: Float32Array;
  idx: Uint32Array;
}

export interface Built {
  mesh: MeshData;
  size: [number, number, number]; // overall x, y, z in mm
  tris: number;
  creases: number; // inside-line pieces built
  bridges: number; // bars added to hold loose pieces to the rim
}

function signedArea(l: Pt[]) {
  let s = 0;
  for (let i = 0; i < l.length; i++) {
    const [x1, y1] = l[i], [x2, y2] = l[(i + 1) % l.length];
    s += x1 * y2 - x2 * y1;
  }
  return s / 2;
}

/**
 * Build the cutter from the cookie outline (mm, y up). It is laid out for printing:
 * the flat rim sits on the bed and the thin cutting edge points up.
 */
export function buildCutter(outline: Pt[], p: CutterParams, lines: InnerLines | null = null): Built {
  if (!wasm) throw new Error('geometry engine not ready');
  const { CrossSection, Manifold } = wasm;
  const keep: { delete(): void }[] = [];
  const t = <T extends { delete(): void }>(o: T) => (keep.push(o), o);
  try {
    const loop = signedArea(outline) < 0 ? outline.slice().reverse() : outline;
    const inner = t(new CrossSection([loop.map(([x, y]) => [x, y] as [number, number])]));
    const parts: M[] = [];
    // rim: flat band on the bed
    const rimOuter = t(inner.offset(p.rimWidth, 'Round', 2, 48));
    parts.push(t(t(rimOuter.subtract(inner)).extrude(p.rimThick)));
    // wall: tapers from `base` thick at the rim to `edge` thick at the top, in thin steps
    const z0 = p.rimThick - 0.01;
    const wallH = p.height - z0;
    const steps = Math.max(1, Math.min(24, Math.round(wallH / 0.5)));
    for (let i = 0; i < steps; i++) {
      const za = z0 + (wallH * i) / steps;
      const zb = z0 + (wallH * (i + 1)) / steps;
      const f = (i + 0.5) / steps;
      const th = i === steps - 1 ? p.edge : p.base + (p.edge - p.base) * f;
      const ring: CS = t(t(inner.offset(th, 'Round', 2, 48)).subtract(inner));
      // overlap slabs slightly so they fuse into one solid
      const h = zb - za + (i === steps - 1 ? 0 : 0.02);
      parts.push(t(t(ring.extrude(h)).translate([0, 0, za])));
    }
    let creases = 0, bridges = 0;
    if (lines && lines.loops.length && p.height - p.creaseDrop > p.rimThick + 0.5) {
      // footprints: holes wind opposite to their outer loop; make the outer loops counter-clockwise
      let big = lines.loops[0];
      for (const l of lines.loops) if (Math.abs(signedArea(l)) > Math.abs(signedArea(big))) big = l;
      const flip = signedArea(big) < 0;
      const polys = lines.loops.map((l) => (flip ? l.slice().reverse() : l).map(([x, y]) => [x, y] as [number, number]));
      let foot: CS = t(new CrossSection(polys));
      // even out the pen width: at least creaseMin, at most 2.5 mm
      const target = Math.min(2.5, Math.max(p.creaseMin, lines.strokeMM));
      const delta = (target - lines.strokeMM) / 2;
      if (Math.abs(delta) > 0.02) foot = t(foot.offset(delta, 'Round', 2, 24));
      // keep inside the cookie, overlapping the cutting wall a little so joins fuse
      // a line that stops just short of the outline (a hairline gap would print as a loose piece)
      // is joined to it: within 1 mm of the wall the line is fattened into the wall
      const band = t(t(inner.offset(0.3, 'Round', 2, 24)).subtract(t(inner.offset(-1, 'Round', 2, 24))));
      foot = t(foot.add(t(t(foot.offset(0.8, 'Round', 2, 24)).intersect(band))));
      foot = t(foot.intersect(t(inner.offset(0.3, 'Round', 2, 24))));
      const pieces = foot.decompose().filter((c) => (t(c), c.area() > 0.3));
      const topZ = p.height - p.creaseDrop;
      // closest point on the cookie outline
      // (with a direction, only targets at least ~45 degrees off it: a strut running along the line adds nothing)
      const nearest = (px: number, py: number, dir?: Pt): [number, Pt] => {
        let best = Infinity, Q: Pt = [px, py];
        for (let i = 0; i < loop.length; i++) {
          const [ax, ay] = loop[i], [bx, by] = loop[(i + 1) % loop.length];
          const dx = bx - ax, dy = by - ay;
          const u = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy || 1e-9)));
          const qx = ax + u * dx, qy = ay + u * dy;
          const d = (px - qx) ** 2 + (py - qy) ** 2;
          if (dir && d > 1e-6 && Math.abs(((qx - px) * dir[0] + (qy - py) * dir[1]) / Math.sqrt(d)) > 0.7) continue;
          if (d < best) (best = d), (Q = [qx, qy]);
        }
        if (dir && best === Infinity) return nearest(px, py);
        return [Math.sqrt(best), Q];
      };
      // A strut on the rim side from a line to the outline: a long bar clipped to the inside of the
      // cookie (overlapping the cutting wall slightly, where the rim covers it) and cut back to the
      // line's face, so both ends are flush and it fuses into one body.
      const interior = t(inner.offset(0.3, 'Round', 2, 24));
      const bridge = (piece: CS, P: Pt, Q: Pt, width: number) => {
        const L = Math.hypot(Q[0] - P[0], Q[1] - P[1]) || 1e-6;
        const ux = (Q[0] - P[0]) / L, uy = (Q[1] - P[1]) / L;
        const a: Pt = [P[0] - ux * 4, P[1] - uy * 4], b: Pt = [Q[0] + ux * (p.rimWidth + 3), Q[1] + uy * (p.rimWidth + 3)];
        const hw = width / 2, nx = -uy * hw, ny = ux * hw;
        const bar = t(new CrossSection([[[a[0] + nx, a[1] + ny], [a[0] - nx, a[1] - ny], [b[0] - nx, b[1] - ny], [b[0] + nx, b[1] + ny]]]));
        const cut = t(t(bar.intersect(interior)).subtract(t(piece.offset(-0.2, 'Round', 2, 24))));
        // keep the stretch that runs from the line to the outline at Q
        let keepPart: CS | null = null, bestD = Infinity;
        for (const part of cut.decompose()) {
          t(part);
          for (const poly of part.toPolygons())
            for (const [x, y] of poly) {
              const d = Math.hypot(x - Q[0], y - Q[1]);
              if (d < bestD) (bestD = d), (keepPart = part);
            }
        }
        if (!keepPart) return;
        parts.push(t(keepPart.extrude(p.rimThick)));
        bridges++;
      };
      // a sample is held by the cutting wall only if it really is in it: on or past the wall's inside face
      const inside = (x: number, y: number) => {
        let c = false;
        for (let i = 0, j = loop.length - 1; i < loop.length; j = i++) {
          const [xi, yi] = loop[i], [xj, yj] = loop[j];
          if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) c = !c;
        }
        return c;
      };
      const inWall = (sm: { P: Pt; d: number }) => sm.d < 0.05 || !inside(sm.P[0], sm.P[1]);
      for (const c of pieces) {
        creases++;
        // inside walls stand on the build plate, so the bridges join them along their whole base
        parts.push(t(c.extrude(topZ)));
        // Sample the piece's edge every 1 mm, with the edge direction at each sample.
        const samples: { P: Pt; d: number; Q: Pt; dir: Pt; tip: boolean; poly: number }[] = [];
        const polys = c.toPolygons();
        for (let pi = 0; pi < polys.length; pi++) {
          const poly = polys[pi];
          const n = poly.length;
          const cum = [0];
          for (let i = 0; i < n; i++) cum.push(cum[i] + Math.hypot(poly[(i + 1) % n][0] - poly[i][0], poly[(i + 1) % n][1] - poly[i][1]));
          const per = cum[n];
          if (per < 1) continue;
          const m = Math.max(4, Math.round(per));
          const pts: Pt[] = [];
          let j = 0;
          for (let k = 0; k < m; k++) {
            const tt = (k / m) * per;
            while (j < n - 1 && cum[j + 1] < tt) j++;
            const f = (tt - cum[j]) / Math.max(1e-9, cum[j + 1] - cum[j]);
            const A = poly[j], B = poly[(j + 1) % n];
            pts.push([A[0] + (B[0] - A[0]) * f, A[1] + (B[1] - A[1]) * f]);
          }
          const dirAt = (k: number): Pt => {
            const A = pts[(((k - 1) % m) + m) % m], B = pts[(((k + 1) % m) + m) % m];
            const l = Math.hypot(B[0] - A[0], B[1] - A[1]) || 1;
            return [(B[0] - A[0]) / l, (B[1] - A[1]) / l];
          };
          const span = Math.min(3, Math.floor(m / 4));
          for (let k = 0; k < m; k++) {
            const P = pts[k];
            const [d, Q] = nearest(P[0], P[1]);
            // the rounded end of a line: the edge doubles back within a few mm
            const d1 = dirAt(k - span), d2 = dirAt(k + span);
            const tip = span > 0 && d1[0] * d2[0] + d1[1] * d2[1] < -0.6;
            samples.push({ P, d, Q, dir: dirAt(k), tip, poly: pi });
          }
        }
        if (!samples.length) continue;
        // "How far from support" is measured along the line, not straight across: a ring or a hook
        // held at one spot is as long as the path around it. Samples link to their neighbours along
        // the edge, and across the line's width (to samples within 2.5 mm).
        const N = samples.length;
        const nbr: { j: number; w: number }[][] = samples.map(() => []);
        for (let i = 0; i < N; i++)
          for (let j = i + 1; j < N; j++) {
            const w = Math.hypot(samples[i].P[0] - samples[j].P[0], samples[i].P[1] - samples[j].P[1]);
            if (w <= 2.5) nbr[i].push({ j, w }), nbr[j].push({ j: i, w });
          }
        const held = new Float64Array(N).fill(Infinity);
        const relax = (srcs: number[]) => {
          const done = new Uint8Array(N);
          for (const k of srcs) held[k] = 0;
          for (;;) {
            let u = -1;
            for (let i = 0; i < N; i++) if (!done[i] && held[i] < Infinity && (u < 0 || held[i] < held[u])) u = i;
            if (u < 0) break;
            done[u] = 1;
            for (const { j, w } of nbr[u]) if (held[u] + w < held[j]) held[j] = held[u] + w;
          }
        };
        const hold = (P: Pt) => {
          const srcs: number[] = [];
          let k = 0;
          for (let i = 0; i < N; i++) {
            const d = Math.hypot(samples[i].P[0] - P[0], samples[i].P[1] - P[1]);
            if (d <= p.bridgeWidth / 2 + 0.5) srcs.push(i);
            if (d < Math.hypot(samples[k].P[0] - P[0], samples[k].P[1] - P[1])) k = i;
          }
          relax(srcs.length ? srcs : [k]);
        };
        relax(samples.flatMap((sm, i) => (inWall(sm) ? [i] : [])));
        // Bridges attach only where the line's face is straight for the bar's whole width, so the
        // bar can't hang past the end of a line or round a corner.
        const bb = c.bounds();
        const small = Math.min(bb.max[0] - bb.min[0], bb.max[1] - bb.min[1]);
        const width = Math.min(p.bridgeWidth, Math.max(1, small * 0.8)); // narrower bars for dots
        const reach = Math.ceil(width / 2 + 0.5);
        const good = samples.map((sm, i) => {
          if (sm.tip || sm.d <= p.base + 0.3) return false;
          for (let o = -reach; o <= reach; o++) {
            const q = samples[i + o];
            if (!q || q.poly !== sm.poly || q.tip || q.dir[0] * sm.dir[0] + q.dir[1] * sm.dir[1] < 0.9) return false;
          }
          return true;
        });
        const anyGood = good.some((g) => g);
        // Where on the outline to run a bridge to: short, but not along the line itself (a strut lying
        // on top of a wavy line adds nothing). Score = length, plus a heavy penalty for the share of
        // the strut that sits on this piece.
        const grid = new Map<string, Pt[]>();
        const key = (x: number, y: number) => `${Math.floor(x)},${Math.floor(y)}`;
        for (const sm of samples) {
          const k = key(sm.P[0], sm.P[1]);
          (grid.get(k) || grid.set(k, []).get(k)!).push(sm.P);
        }
        const onPiece = (x: number, y: number) => {
          for (let gx = -1; gx <= 1; gx++)
            for (let gy = -1; gy <= 1; gy++)
              for (const q of grid.get(key(x + gx, y + gy)) || []) if ((q[0] - x) ** 2 + (q[1] - y) ** 2 < 1.44) return true;
          return false;
        };
        const targets: Pt[] = [];
        for (let i = 0; i < loop.length; i++) {
          const [ax, ay] = loop[i], [bx, by] = loop[(i + 1) % loop.length];
          const k = Math.max(1, Math.ceil(Math.hypot(bx - ax, by - ay) / 1.5));
          for (let j = 0; j < k; j++) targets.push([ax + ((bx - ax) * j) / k, ay + ((by - ay) * j) / k]);
        }
        const aim = (P: Pt): Pt => {
          let best = Infinity, Q: Pt = nearest(P[0], P[1])[1];
          for (const T of targets) {
            const L = Math.hypot(T[0] - P[0], T[1] - P[1]);
            if (L >= best) continue;
            let on = 0, n = 0;
            for (let t = 1.8; t < L; t += 0.5, n++) if (onPiece(P[0] + ((T[0] - P[0]) * t) / L, P[1] + ((T[1] - P[1]) * t) / L)) on++;
            const score = L * (1 + 6 * (n ? on / n : 0));
            if (score < best) (best = score), (Q = T);
          }
          return Q;
        };
        const add = (k: number) => {
          const sm = samples[k];
          bridge(c, sm.P, aim(sm.P), width);
          hold(sm.P);
        };
        // a dot (small loose piece): one bridge straight through its middle
        const big = Math.max(bb.max[0] - bb.min[0], bb.max[1] - bb.min[1]);
        if (held.every((v) => v === Infinity) && big < 2 * p.bridgeWidth) {
          const C: Pt = [(bb.min[0] + bb.max[0]) / 2, (bb.min[1] + bb.max[1]) / 2];
          bridge(c, C, aim(C), width);
          hold(C);
        }
        // a loose piece: first bridge from its good point closest to the outline
        if (held.every((v) => v === Infinity)) {
          let k = -1;
          for (let i = 0; i < samples.length; i++) if ((good[i] || !anyGood) && (k < 0 || samples[i].d < samples[k].d)) k = i;
          add(k);
        }
        // then support the point furthest from any support (attaching at the nearest good spot to it)
        // until no part of the line is further than bridgeEvery from support
        for (let n = 0; n < 40; n++) {
          let k = 0;
          for (let i = 1; i < samples.length; i++) if (held[i] > held[k]) k = i;
          if (held[k] <= p.bridgeEvery) break;
          // attach at the good spot nearest to it along the line (so the new bridge really covers it)
          const dk = new Float64Array(N).fill(Infinity), done = new Uint8Array(N);
          dk[k] = 0;
          for (;;) {
            let u = -1;
            for (let i = 0; i < N; i++) if (!done[i] && dk[i] <= p.bridgeEvery * 0.5 && (u < 0 || dk[i] < dk[u])) u = i;
            if (u < 0) break;
            done[u] = 1;
            for (const { j, w } of nbr[u]) if (dk[u] + w < dk[j]) dk[j] = dk[u] + w;
          }
          let g = -1;
          for (let i = 0; i < N; i++) if (good[i] && done[i] && (g < 0 || dk[i] < dk[g])) g = i;
          add(g >= 0 ? g : k);
        }
      }
    }
    const solid: M = t(Manifold.union(parts));
    const bb = solid.boundingBox();
    const moved: M = t(solid.translate([-(bb.min[0] + bb.max[0]) / 2, -(bb.min[1] + bb.max[1]) / 2, -bb.min[2]]));
    const mesh = moved.getMesh();
    const np = mesh.numProp;
    const nv = mesh.vertProperties.length / np;
    const pos = new Float32Array(nv * 3);
    for (let i = 0; i < nv; i++) {
      pos[i * 3] = mesh.vertProperties[i * np];
      pos[i * 3 + 1] = mesh.vertProperties[i * np + 1];
      pos[i * 3 + 2] = mesh.vertProperties[i * np + 2];
    }
    return {
      mesh: { pos, idx: new Uint32Array(mesh.triVerts) },
      size: [bb.max[0] - bb.min[0], bb.max[1] - bb.min[1], bb.max[2] - bb.min[2]],
      tris: mesh.triVerts.length / 3,
      creases,
      bridges,
    };
  } finally {
    for (const o of keep)
      try {
        o.delete();
      } catch {
        /* freed */
      }
  }
}

export function toSTL(m: MeshData, name = 'cookie cutter'): Uint8Array {
  const nt = m.idx.length / 3;
  const buf = new ArrayBuffer(84 + nt * 50);
  const dv = new DataView(buf);
  const header = `Cookie Cutter - ${name}`.slice(0, 79);
  for (let i = 0; i < header.length; i++) dv.setUint8(i, header.charCodeAt(i) & 0x7f);
  dv.setUint32(80, nt, true);
  let o = 84;
  const p = m.pos;
  for (let k = 0; k < nt; k++) {
    const a = m.idx[k * 3] * 3, b = m.idx[k * 3 + 1] * 3, c = m.idx[k * 3 + 2] * 3;
    const ux = p[b] - p[a], uy = p[b + 1] - p[a + 1], uz = p[b + 2] - p[a + 2];
    const vx = p[c] - p[a], vy = p[c + 1] - p[a + 1], vz = p[c + 2] - p[a + 2];
    let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    const l = Math.hypot(nx, ny, nz) || 1;
    dv.setFloat32(o, nx / l, true);
    dv.setFloat32(o + 4, ny / l, true);
    dv.setFloat32(o + 8, nz / l, true);
    o += 12;
    for (const v of [a, b, c]) {
      dv.setFloat32(o, p[v], true);
      dv.setFloat32(o + 4, p[v + 1], true);
      dv.setFloat32(o + 8, p[v + 2], true);
      o += 12;
    }
    dv.setUint16(o, 0, true);
    o += 2;
  }
  return new Uint8Array(buf);
}
