// A separate build keeps the guide's dynamic import from splitting a shared helper out of every app page.
import { defineConfig } from 'vite-plus';

export default defineConfig({
    publicDir: false,
    build: {
        outDir: 'public/build',
        emptyOutDir: false,
        lib: {
            entry: 'resources/js/sources.ts',
            formats: ['es'],
            fileName: () => 'sources.js',
        },
        rolldownOptions: { output: { chunkFileNames: 'assets/[name]-[hash].js' } },
    },
});
