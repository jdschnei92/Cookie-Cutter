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
}

export const DEFAULTS: CutterParams = { height: 13, edge: 0.8, base: 1.4, rimWidth: 3, rimThick: 1.8 };

export interface MeshData {
  pos: Float32Array;
  idx: Uint32Array;
}

export interface Built {
  mesh: MeshData;
  size: [number, number, number]; // overall x, y, z in mm
  tris: number;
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
export function buildCutter(outline: Pt[], p: CutterParams): Built {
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
