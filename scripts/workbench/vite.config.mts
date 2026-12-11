import { fileURLToPath } from 'node:url';
import vue from '@vitejs/plugin-vue';
import { defineConfig } from 'vite';

export default defineConfig({
  publicDir: false,
  plugins: [vue({ template: { transformAssetUrls: false } })],
  build: {
    outDir: fileURLToPath(new URL('../../assets/workbench-build/', import.meta.url)),
    emptyOutDir: true,
    lib: {
      entry: fileURLToPath(new URL('./main.ts', import.meta.url)),
      name: 'KVaultWorkbenchEntry',
      formats: ['iife'],
      fileName: () => 'index.js'
    },
    rolldownOptions: {
      external: ['vue'],
      output: { globals: { vue: 'Vue' } }
    }
  }
});
