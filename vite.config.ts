import { defineConfig, Plugin } from 'vite';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const version = new Date().toISOString().slice(0, 16).replace(/[-:T]/g, '');

// Emits sw.js that precaches every built file, so the app works offline after one visit.
// The page itself is fetched fresh when online (cached copy only offline), so updates show on the next open.
function serviceWorker(): Plugin {
  return {
    name: 'sw',
    apply: 'build',
    generateBundle(_, bundle) {
      // the AI cut-out engine is big: it is cached the first time it is used, not up front
      const files = ['./', ...Object.keys(bundle).filter((f) => !/ort-wasm|ort\/|transformers/.test(f)).map((f) => './' + f), './manifest.webmanifest', './icon-192.png', './icon-512.png'];
      const src = `const C='ccut-${version}';const F=${JSON.stringify(files)};
self.addEventListener('install',e=>{e.waitUntil(caches.open(C).then(c=>c.addAll(F.map(f=>new Request(f,{cache:'reload'})))).then(()=>self.skipWaiting()))});
self.addEventListener('activate',e=>{e.waitUntil(caches.keys().then(ks=>Promise.all(ks.filter(k=>k.startsWith('ccut-')&&k!==C).map(k=>caches.delete(k)))).then(()=>self.clients.claim()))});
self.addEventListener('fetch',e=>{const r=e.request;if(r.method!=='GET')return;
if(r.mode==='navigate'){e.respondWith(fetch(r,{cache:'no-cache'}).then(res=>{if(res.ok){const cp=res.clone();caches.open(C).then(c=>c.put('./',cp))}return res}).catch(()=>caches.match('./')));return}
e.respondWith(caches.match(r,{ignoreSearch:true}).then(m=>m||fetch(r).then(res=>{if(res.ok&&(new URL(r.url).origin===location.origin||r.url.startsWith('https://fonts.'))){const cp=res.clone();caches.open(C).then(c=>c.put(r,cp))}return res}).catch(()=>caches.match('./'))))});`;
      this.emitFile({ type: 'asset', fileName: 'sw.js', source: src });
    },
  };
}

// Ship the AI runtime files with the app instead of loading them from a CDN.
function ortFiles(): Plugin {
  return {
    name: 'ort-files',
    apply: 'build',
    generateBundle() {
      // the copy @huggingface/transformers uses (hoisted to the top-level node_modules)
      const dir = fileURLToPath(new URL('./node_modules/onnxruntime-web/dist/', import.meta.url));
      for (const f of ['ort-wasm-simd-threaded.asyncify.mjs', 'ort-wasm-simd-threaded.asyncify.wasm'])
        this.emitFile({ type: 'asset', fileName: 'ort/' + f, source: readFileSync(dir + f) });
    },
  };
}

export default defineConfig({
  base: './',
  define: { __APP_VERSION__: JSON.stringify(version) },
  build: { target: 'es2020', assetsInlineLimit: 0, chunkSizeWarningLimit: 2000 },
  plugins: [ortFiles(), serviceWorker()],
});
