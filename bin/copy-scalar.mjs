// Copies the self-hosted Scalar browser bundle into `public/build/scalar-standalone.js`.
import { copyFileSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

const require = createRequire(import.meta.url);
const distDir = dirname(require.resolve('@scalar/api-reference'));
const source = join(distDir, 'browser/standalone.js');
mkdirSync('public/build', { recursive: true });
copyFileSync(source, 'public/build/scalar-standalone.js');
