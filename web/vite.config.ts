import { createHash } from 'node:crypto';
import { createReadStream, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';

// The voice assistant's VAD (src/assistant/engines/vad.ts) loads its model, its AudioWorklet and
// onnxruntime's wasm at run time: they are served from the hub's own origin, which the CSP allows
// ('self', 'wasm-unsafe-eval'), instead of a CDN. Taken from node_modules, not kept in the
// repository: emitted into the build under assets/vad-<hash>/ (the hub caches assets/ for good, and
// the hash changes with the files), and served there by the dev server. The app learns the folder
// from __NB_VAD_BASE__.
const VAD_ASSETS: Record<string, string> = {
  'silero_vad_v5.onnx': '@ricky0123/vad-web/dist/silero_vad_v5.onnx',
  'vad.worklet.bundle.min.js': '@ricky0123/vad-web/dist/vad.worklet.bundle.min.js',
  'ort-wasm-simd-threaded.wasm': 'onnxruntime-web/dist/ort-wasm-simd-threaded.wasm',
  'ort-wasm-simd-threaded.mjs': 'onnxruntime-web/dist/ort-wasm-simd-threaded.mjs',
};
const vadFile = (name: string) => fileURLToPath(new URL(`./node_modules/${VAD_ASSETS[name]}`, import.meta.url));
const vadType = (name: string) =>
  name.endsWith('.wasm') ? 'application/wasm' : name.endsWith('.onnx') ? 'application/octet-stream' : 'text/javascript; charset=utf-8';

const VAD_BASE = (() => {
  const h = createHash('sha256');
  for (const name of Object.keys(VAD_ASSETS).sort()) h.update(name).update(readFileSync(vadFile(name)));
  return `/assets/vad-${h.digest('hex').slice(0, 10)}/`;
})();

function vadAssets(): Plugin {
  return {
    name: 'nextboard-vad-assets',
    configureServer(server) {
      server.middlewares.use(VAD_BASE.slice(0, -1), (req, res, next) => {
        const name = (req.url ?? '').replace(/^\//, '').split('?')[0];
        if (!Object.hasOwn(VAD_ASSETS, name)) return next();
        res.setHeader('Content-Type', vadType(name));
        createReadStream(vadFile(name)).pipe(res);
      });
    },
    generateBundle() {
      for (const name of Object.keys(VAD_ASSETS)) this.emitFile({ type: 'asset', fileName: `${VAD_BASE.slice(1)}${name}`, source: readFileSync(vadFile(name)) });
    },
  };
}

// The Go hub embeds ../internal/webui/dist via go:embed, so the build lands there.
// In dev, /api (HTTP + WebSocket) is proxied to a hub started with `nextboard serve --dev`.
export default defineConfig({
  plugins: [react(), vadAssets()],
  define: { __NB_VAD_BASE__: JSON.stringify(VAD_BASE) },
  resolve: {
    alias: {
      // monaco-vim imports an older Monaco's layout, which this Monaco's exports map turns away
      'monaco-editor/esm/vs/editor/editor.api': 'monaco-editor/editor/editor.api.js',
    },
  },
  // Found late, these would make the dev server reload the page in the middle of unlocking the
  // vault: they only load in a worker, a dialog, or on plain HTTP (src/vault); or in the middle of
  // opening the voice assistant (its VAD, src/assistant/engines/vad.ts).
  optimizeDeps: {
    include: ['hash-wasm', 'zxcvbn', '@scure/bip39/wordlists/english.js', '@noble/ciphers/aes.js', '@noble/hashes/hmac.js', '@noble/hashes/legacy.js', '@noble/hashes/sha2.js', '@ricky0123/vad-web'],
  },
  build: {
    outDir: '../internal/webui/dist',
    emptyOutDir: true,
    chunkSizeWarningLimit: 1500,
    // gui-viewer.html is the page inside desktop app tiles (src/gui/viewer.ts).
    rolldownOptions: {
      input: ['index.html', 'gui-viewer.html'],
    },
  },
  server: {
    port: 5173,
    strictPort: true,
    proxy: {
      '/api': {
        target: process.env.NEXTBOARD_HUB ?? 'http://localhost:12312',
        ws: true,
      },
    },
  },
});
