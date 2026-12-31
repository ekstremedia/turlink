// Keep agent runs of the component and browser tests focused. Both test configs check before starting workers.
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

/** More files than this are a suite too, such as those of `tests/components/*.test.ts`. */
export const MOST_FILES = 20;

/** Read the selectors we support without counting a title like "speed.spec.ts" as a file. */
function selection(args: readonly string[]) {
    const files: string[] = [];
    const projects: string[] = [];
    let grep = '';
    let testName = '';
    for (let i = 0; i < args.length; i++) {
        const arg = args[i];
        const [option, value] = arg.split(/=(.*)/s);
        // Playwright takes one name with --project=name and a list with --project name ...
        if (option === '--project') {
            if (value !== undefined) projects.push(value.toLowerCase());
            else while (args[i + 1] && !args[i + 1].startsWith('-')) projects.push(args[++i].toLowerCase());
        } else if (option === '-g' || option === '--grep') grep = value ?? args[++i];
        else if (option === '-t' || option === '--testNamePattern') testName = value ?? args[++i];
        else if (arg === '--last-failed-file') i++;
        else if (!arg.startsWith('-') && /(?:^|\/)[\w-]+\.(test|spec)\b/.test(arg)) files.push(arg);
    }
    return { files, projects, grep, testName };
}

/** A retry must be narrow even if Playwright finds no previous results and ignores --last-failed. */
export function isFocused(args: readonly string[]): boolean {
    if (args.includes('--list')) return true;
    const { files, projects, grep, testName } = selection(args);
    if (files.length > MOST_FILES) return false;
    // A title alone can match big or speed. Their dependencies run all of app, ignoring the title.
    if (!args.includes('--no-deps')) {
        if (projects.some((name) => name !== 'app' && name !== 'webkit')) return false;
        if (files.some((file) => /(^|\/)(big|speed)\.spec\b/i.test(file))) return false;
        if (grep && !files.length && !projects.length && grep !== '@slow-3d') return false;
    }
    if (files.length || grep || testName) return true;
    // The local WebKit check covers seven specs. Each timing project covers one.
    return projects.length > 0 && projects.every((name) => ['webkit', 'big', 'speed'].includes(name));
}

/** Ends the process where an agent has asked for everything. */
export function stopWholeSuite(command: string, args: readonly string[]): void {
    if (isFocused(args)) return;
    const script = fileURLToPath(new URL('./whole-suite.sh', import.meta.url));
    if (spawnSync('sh', [script, command], { stdio: 'inherit' }).status === 1) process.exit(1);
}
