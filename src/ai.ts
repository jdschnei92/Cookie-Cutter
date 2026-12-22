// Free, on-device background removal: BRIA RMBG-1.4 running in the browser, in a worker.
// The model (~44 MB) downloads once from Hugging Face, then the browser keeps it, so it also works offline.

let worker: Worker | null = null;
let nextId = 1;

/** Subject alpha (0..1) for an RGBA picture, at the same size. */
export async function removeBackground(img: ImageData, onProgress?: (msg: string) => void): Promise<Float32Array> {
  const mock = (globalThis as any).__mockAlpha as ((img: ImageData) => Float32Array) | undefined;
  if (mock) return mock(img);
  if (!worker) worker = new Worker(new URL('./ai.worker.ts', import.meta.url), { type: 'module' });
  const w = worker;
  const id = nextId++;
  // the runtime files ship with the app (see vite.config.ts), so nothing comes from a CDN
  const ortBase = import.meta.env.PROD ? new URL('ort/', location.href).href : null;
  const res = await new Promise<{ md: Float32Array; mw: number; mh: number }>((resolve, reject) => {
    const t0 = Date.now();
    let timer = 0;
    const onMsg = (e: MessageEvent) => {
      const m = e.data;
      if (m.type === 'progress') onProgress?.(`Getting the AI model… ${m.pct}%`);
      else if (m.type === 'status') {
        clearInterval(timer);
        const tick = () => onProgress?.(`Cutting out the subject… ${Math.round((Date.now() - t0) / 1000)} s`);
        tick();
        timer = window.setInterval(tick, 1000);
      } else if (m.id === id) {
        clearInterval(timer);
        w.removeEventListener('message', onMsg);
        if (m.type === 'done') resolve(m);
        else reject(new Error(m.message));
      }
    };
    w.addEventListener('message', onMsg);
    w.addEventListener('error', (e) => (clearInterval(timer), reject(new Error(e.message || 'worker failed'))), { once: true });
    const copy = new Uint8ClampedArray(img.data);
    w.postMessage({ id, data: copy, w: img.width, h: img.height, ortBase }, [copy.buffer]);
  });
  const { md, mw, mh } = res;
  const out = new Float32Array(img.width * img.height);
  for (let y = 0; y < img.height; y++) {
    const sy = Math.min(mh - 1, Math.floor(((y + 0.5) * mh) / img.height));
    for (let x = 0; x < img.width; x++) {
      const sx = Math.min(mw - 1, Math.floor(((x + 0.5) * mw) / img.width));
      out[y * img.width + x] = md[sy * mw + sx];
    }
  }
  return out;
}
