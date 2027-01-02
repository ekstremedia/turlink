// Standalone build for `api.turlink.no/referanse` wrapper script, isolated from the main app bundle.
import { defineConfig } from 'vite-plus';

export default defineConfig({
    publicDir: false,
    build: {
        outDir: 'public/build',
        emptyOutDir: false,
        lib: {
            entry: 'resources/js/api-reference.ts',
            formats: ['es'],
            fileName: () => 'api-reference.js',
        },
    },
});
