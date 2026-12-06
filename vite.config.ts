import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';

/**
 * Writes /sw.js from src/web/sw.js with the list of every file in this build (bundle and public/),
 * so the service worker can save them all at install and the app opens offline from the first visit.
 * Its version changes with any built file, so each deploy installs a new service worker.
 */
function serviceWorker(): Plugin {
  return {
    name: 'inkwell-service-worker',
    apply: 'build',
    enforce: 'post',
    generateBundle(_options, bundle) {
      const hash = createHash('sha1');
      const built: string[] = [];
      for (const [name, file] of Object.entries(bundle)) {
        if (name.endsWith('.map')) continue;
        hash.update(name);
        if (name === 'index.html' && file.type === 'asset') hash.update(String(file.source));
        if (name !== 'index.html') built.push(`/${name}`);
      }
      const pub = readdirSync('public').filter((f) => f !== 'sw.js').map((f) => `/${f}`);
      for (const f of pub) hash.update(f).update(readFileSync(`public${f}`));
      const files = ['/', ...built, ...pub].sort();
      const source = readFileSync('src/web/sw.js', 'utf8')
        .replace("'__VERSION__'", JSON.stringify(hash.digest('hex').slice(0, 12)))
        .replace('__PRECACHE__', JSON.stringify(files, null, 2));
      this.emitFile({ type: 'asset', fileName: 'sw.js', source });
    },
  };
}

// `npm run dev` serves the PWA on :5173 and sends /api to a local server (`npm run server`, :8785).
export default defineConfig({
  plugins: [react(), serviceWorker()],
  build: { outDir: 'dist', sourcemap: true },
  server: { proxy: { '/api': process.env.INKWELL_SERVER ?? 'http://localhost:8785' } },
});
