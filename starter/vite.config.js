import { defineConfig } from 'vite';

export default defineConfig({
  // Relative base so the build works from any sub-path (GitHub Pages, a file share, etc.).
  base: './',
  // three.js alone is ~550 kB minified (~150 kB gzip); that is expected here.
  build: { chunkSizeWarningLimit: 700 },
});
