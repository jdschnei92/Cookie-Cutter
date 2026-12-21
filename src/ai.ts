// Free, on-device background removal: BRIA RMBG-1.4 running in the browser.
// The model (~44 MB) downloads once from Hugging Face, then the browser keeps it, so it also works offline.

const MODEL = 'briaai/RMBG-1.4';
let ready: Promise<{ model: any; processor: any; tf: any }> | null = null;

function load(onProgress?: (pct: number) => void) {
  if (!ready)
    ready = (async () => {
      const tf = await import('@huggingface/transformers');
      tf.env.allowLocalModels = false;
      // the runtime files ship with the app (see vite.config.ts), so nothing comes from a CDN
      if (import.meta.env.PROD) (tf.env.backends.onnx as any).wasm.wasmPaths = new URL('ort/', location.href).href;
      const files: Record<string, [number, number]> = {};
      const progress_callback = (e: any) => {
        if (e.status === 'progress' && e.file) {
          files[e.file] = [e.loaded || 0, e.total || 0];
          let a = 0, b = 0;
          for (const [l, t] of Object.values(files)) (a += l), (b += t);
          if (b) onProgress?.(Math.round((100 * a) / b));
        }
      };
      const hasGPU = 'gpu' in navigator && !!(await (navigator as any).gpu?.requestAdapter?.().catch(() => null));
      const opts = (gpu: boolean) => ({ config: { model_type: 'custom' }, device: gpu ? 'webgpu' : 'wasm', dtype: gpu ? 'fp16' : 'q8', progress_callback } as any);
      let model;
      try {
        model = await tf.AutoModel.from_pretrained(MODEL, opts(hasGPU));
      } catch (e) {
        if (!hasGPU) throw e;
        model = await tf.AutoModel.from_pretrained(MODEL, opts(false));
      }
      const processor = await tf.AutoProcessor.from_pretrained(MODEL, {
        config: {
          do_normalize: true,
          do_pad: false,
          do_rescale: true,
          do_resize: true,
          image_mean: [0.5, 0.5, 0.5],
          feature_extractor_type: 'ImageFeatureExtractor',
          image_std: [1, 1, 1],
          resample: 2,
          rescale_factor: 0.00392156862745098,
          size: { width: 1024, height: 1024 },
        },
      } as any);
      return { model, processor, tf };
    })().catch((e) => {
      ready = null;
      throw e;
    });
  return ready;
}

/** Subject alpha (0..1) for an RGBA picture, at the same size. */
export async function removeBackground(img: ImageData, onProgress?: (pct: number) => void): Promise<Float32Array> {
  const mock = (globalThis as any).__mockAlpha as ((img: ImageData) => Float32Array) | undefined;
  if (mock) return mock(img);
  const { model, processor, tf } = await load(onProgress);
  const raw = new tf.RawImage(new Uint8ClampedArray(img.data), img.width, img.height, 4).rgb();
  const { pixel_values } = await processor(raw);
  const { output } = await model({ input: pixel_values });
  const t = output[0]; // [1, 1024, 1024], 0..1
  const [, mh, mw] = t.dims;
  const md = t.data as Float32Array;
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
