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

export const DEFAULTS: CutterParams = { height: 13, edge: 0.8, base: 1.4, rimWidth: 3, rimThick: 1.8, creaseDrop: 3, creaseMin: 1, bridgeEvery: 12, bridgeWidth: 3 };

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
      const bridge = (P: Pt, Q: Pt) => {
        const L = Math.hypot(Q[0] - P[0], Q[1] - P[1]) || 1e-6;
        const ux = (Q[0] - P[0]) / L, uy = (Q[1] - P[1]) / L;
        const a: Pt = [P[0] - ux * 1, P[1] - uy * 1], b: Pt = [Q[0] + ux * (p.base + 0.5), Q[1] + uy * (p.base + 0.5)];
        const hw = p.bridgeWidth / 2, nx = -uy * hw, ny = ux * hw;
        const bar = t(new CrossSection([[[a[0] + nx, a[1] + ny], [a[0] - nx, a[1] - ny], [b[0] - nx, b[1] - ny], [b[0] + nx, b[1] + ny]]]));
        parts.push(t(bar.extrude(p.rimThick)));
        bridges++;
      };
      const touch = p.base + 0.3; // within the cutting wall
      for (const c of pieces) {
        creases++;
        parts.push(t(t(c.extrude(topZ - z0)).translate([0, 0, z0])));
        // Bridges: struts on the rim side (away from the dough) from the line to the outline.
        // Sample the piece's edge every ~2 mm; the parts touching the outline already count as held.
        const samples: { P: Pt; d: number; Q: Pt; dir: Pt }[] = [];
        for (const poly of c.toPolygons())
          for (let i = 0; i < poly.length; i++) {
            const [ax, ay] = poly[i], [bx, by] = poly[(i + 1) % poly.length];
            const len = Math.hypot(bx - ax, by - ay);
            const k = Math.max(1, Math.ceil(len / 2));
            const dir: Pt = [(bx - ax) / (len || 1), (by - ay) / (len || 1)];
            for (let j = 0; j < k; j++) {
              const P: Pt = [ax + ((bx - ax) * j) / k, ay + ((by - ay) * j) / k];
              const [d, Q] = nearest(P[0], P[1]);
              samples.push({ P, d, Q, dir });
            }
          }
        if (!samples.length) continue;
        const held = new Float64Array(samples.length).fill(Infinity);
        const hold = (P: Pt) => {
          for (let i = 0; i < samples.length; i++) held[i] = Math.min(held[i], Math.hypot(samples[i].P[0] - P[0], samples[i].P[1] - P[1]));
        };
        for (const sm of samples) if (sm.d <= touch) hold(sm.P);
        // a loose piece: first bridge from its point closest to the outline
        if (held.every((v) => v === Infinity)) {
          let k = 0;
          for (let i = 1; i < samples.length; i++) if (samples[i].d < samples[k].d) k = i;
          bridge(samples[k].P, samples[k].Q);
          hold(samples[k].P);
        }
        // then keep bridging the point furthest from any support until everything is close enough
        for (let n = 0; n < 40; n++) {
          let k = 0;
          for (let i = 1; i < samples.length; i++) if (held[i] > held[k]) k = i;
          if (held[k] <= p.bridgeEvery) break;
          bridge(samples[k].P, nearest(samples[k].P[0], samples[k].P[1], samples[k].dir)[1]);
          hold(samples[k].P);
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
