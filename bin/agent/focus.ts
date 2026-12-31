// Whether a run of the component or browser tests names what it runs. One that does not is a whole suite, which a coding
// agent leaves to the pipeline: `whole-suite.sh` stops it. Read by `vite.config.ts` and `playwright.config.ts`.
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

/** More files than this are a suite too, such as those of `tests/components/*.test.ts`. */
export const MOST_FILES = 20;
const NAMED = /^(-t|-g|--grep|--testNamePattern|--list|--last-failed)(=|$)/;
/** Playwright runs all of the `app` project before these, unless it is told not to. */
const AFTER_ALL = /(^|\/)(big|speed)\.spec\.ts|^--project=(big|speed)$/;

export function isFocused(args: readonly string[]): boolean {
    const files = args.filter((arg) => !arg.startsWith('-') && /\.(test|spec)\b/.test(arg));
    if (files.length > MOST_FILES) return false;
    if (args.some((arg) => AFTER_ALL.test(arg)) && !args.includes('--no-deps') && !args.includes('--list'))
        return false;
    return files.length > 0 || args.some((arg) => NAMED.test(arg));
}

/** Ends the process where an agent has asked for everything. */
export function stopWholeSuite(command: string, args: readonly string[]): void {
    if (isFocused(args)) return;
    const script = fileURLToPath(new URL('./whole-suite.sh', import.meta.url));
    if (spawnSync('sh', [script, command], { stdio: 'inherit' }).status === 1) process.exit(1);
}
