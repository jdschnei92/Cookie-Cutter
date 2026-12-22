// Runs the background-removal model off the main thread, so the page stays responsive on phones.
const MODEL = 'briaai/RMBG-1.4';
let ready: Promise<{ model: any; processor: any; tf: any; gpu: boolean }> | null = null;

const post = (m: unknown) => (self as unknown as Worker).postMessage(m);

async function loadModel(tf: any, gpu: boolean) {
  const files: Record<string, [number, number]> = {};
  const progress_callback = (e: any) => {
    if (e.status === 'progress' && e.file) {
      files[e.file] = [e.loaded || 0, e.total || 0];
      let a = 0, b = 0;
      for (const [l, t] of Object.values(files)) (a += l), (b += t);
      if (b) post({ type: 'progress', pct: Math.round((100 * a) / b) });
    }
  };
  return tf.AutoModel.from_pretrained(MODEL, { config: { model_type: 'custom' }, device: gpu ? 'webgpu' : 'wasm', dtype: gpu ? 'fp16' : 'q8', progress_callback } as any);
}

function load(ortBase: string | null, allowGPU: boolean) {
  if (!ready)
    ready = (async () => {
      const tf: any = await import('@huggingface/transformers');
      tf.env.allowLocalModels = false;
      if (ortBase) tf.env.backends.onnx.wasm.wasmPaths = ortBase;
      const hasGPU = allowGPU && 'gpu' in navigator && !!(await (navigator as any).gpu?.requestAdapter?.().catch(() => null));
      let model, gpu = hasGPU;
      try {
        model = await loadModel(tf, hasGPU);
      } catch (e) {
        if (!hasGPU) throw e;
        gpu = false;
        model = await loadModel(tf, false);
      }
      const processor = await tf.AutoProcessor.from_pretrained(MODEL, {
        config: {
          do_normalize: true, do_pad: false, do_rescale: true, do_resize: true,
          image_mean: [0.5, 0.5, 0.5], feature_extractor_type: 'ImageFeatureExtractor', image_std: [1, 1, 1],
          resample: 2, rescale_factor: 0.00392156862745098, size: { width: 1024, height: 1024 },
        },
      } as any);
      return { model, processor, tf, gpu };
    })().catch((e) => {
      ready = null;
      throw e;
    });
  return ready;
}

async function run(data: Uint8ClampedArray, w: number, h: number, ortBase: string | null, allowGPU: boolean) {
  const { model, processor, tf, gpu } = await load(ortBase, allowGPU);
  post({ type: 'status', text: 'running' });
  const raw = new tf.RawImage(data, w, h, 4).rgb();
  const { pixel_values } = await processor(raw);
  const { output } = await model({ input: pixel_values });
  const t = output[0];
  const [, mh, mw] = t.dims;
  const md = Float32Array.from(t.data as ArrayLike<number>);
  // some phone GPUs return garbage in half precision: check, and fall back to the CPU
  let lo = Infinity, hi = -Infinity, bad = false;
  for (let i = 0; i < md.length; i += 7) {
    const v = md[i];
    if (!Number.isFinite(v)) { bad = true; break; }
    if (v < lo) lo = v;
    if (v > hi) hi = v;
  }
  if (gpu && (bad || hi - lo < 0.05)) {
    ready = null;
    return run(data, w, h, ortBase, false);
  }
  return { md, mw, mh };
}

self.onmessage = async (e: MessageEvent) => {
  const { id, data, w, h, ortBase } = e.data;
  try {
    const r = await run(data, w, h, ortBase, true);
    post({ type: 'done', id, ...r });
  } catch (err) {
    post({ type: 'error', id, message: String((err as Error)?.message || err) });
  }
};
