// Standalone build for `api.turlink.no/` so its progressive enhancement never touches `manifest.json`.
import { defineConfig } from 'vite-plus';

export default defineConfig({
    publicDir: false,
    build: {
        outDir: 'public/build',
        emptyOutDir: false,
        lib: {
            entry: 'resources/js/api-intro.ts',
            formats: ['es'],
            fileName: () => 'api-intro.js',
        },
        rolldownOptions: { output: { chunkFileNames: 'assets/api-[name]-[hash].js' } },
    },
});
