/** Plan local verification without running builds, tests or commands from a worktree's Makefile. */
import { execFile, execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, readlinkSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { promisify } from 'node:util';
import { areas, pendingReviews } from './guide.mjs';
import { listenerPort, requestLimit, workspace } from './session.mjs';

/**
 * How long Git and Docker have to answer, in ms: on a busy machine one can stall past 2 s. Where Docker does not
 * answer the tools go on without it, so a hung daemon costs this much for every check.
 */
export const probeLimit = 5_000;
/** `lsof` has as long as a request: with less, a busy machine had a healthy app refused. */
export const listenerLimit = requestLimit;

/** The answer of a program for `checkPlan`, which nothing stops midway. */
function probe(program, args) {
    try {
        return execFileSync(program, args, { encoding: 'utf8', stdio: 'pipe', timeout: probeLimit });
    } catch {
        return null;
    }
}

const execute = promisify(execFile);

/**
 * The answer of a program that says who listens, or `null`. It leaves the event loop free, so that a stopped walk
 * driver hears of it at once, and `signal` cuts the question off: several stalled ones in a row outlast the time
 * the server gives that driver. Killed outright, as one that hangs may not heed a request to end.
 */
async function ask(program, args, signal) {
    try {
        const timeout = program === 'lsof' ? listenerLimit : probeLimit;
        const options = { encoding: 'utf8', timeout, killSignal: 'SIGKILL', signal };
        return (await execute(program, args, options)).stdout;
    } catch {
        signal?.throwIfAborted();
        return null;
    }
}

/** Include both sides of renames. NUL separators preserve spaces in filenames. */
function changes() {
    const output = probe('git', ['status', '--porcelain=v1', '-z', '--no-renames', '--untracked-files=all']);
    if (output === null) throw new Error('Git status unavailable. Pass the proposed files to check_plan.');
    return output
        .split('\0')
        .filter(Boolean)
        .map((row) => row.slice(3));
}

/** Check the running app's bind mount. For a published port, identify this specific container run. */
export async function dockerMount(origin, signal) {
    if (existsSync('/.dockerenv')) return 'inside container';
    if (process.env.DOCKER_HOST && !process.env.DOCKER_HOST.startsWith('unix://')) return 'unconfirmed';
    const endpoint = await ask('docker', ['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}'], signal);
    if (!endpoint?.startsWith('unix://')) return 'unconfirmed';
    const mount = '{{range .Mounts}}{{if eq .Destination "/app"}}{{json .Source}}{{end}}{{end}}';
    const ports = origin ? '{{json .NetworkSettings.Ports}}\n' : '';
    const run = origin ? '\n{{.Id}}:{{.State.StartedAt}}' : '';
    const format = '{{if .State.Running}}' + ports + mount + run + '{{end}}';
    const inspected = await ask('docker', ['container', 'inspect', '--format', format, 'turlink'], signal);
    let source;
    try {
        if (origin && inspected) {
            const [published, path = 'null', container] = inspected.split('\n');
            const { port } = new URL(origin);
            const bindings = JSON.parse(published)?.['8140/tcp'];
            if (
                !bindings?.some(
                    (binding) => binding?.HostPort === port && ['127.0.0.1', '0.0.0.0'].includes(binding.HostIp),
                )
            )
                return 'unconfirmed';
            source = path ? JSON.parse(path) : null;
            if (!source || !container || realPath(source) !== realpathSync('.')) return 'another checkout';
            return 'docker:' + container;
        } else source = JSON.parse(inspected);
    } catch {
        return 'unconfirmed';
    }
    if (!source || !existsSync(source)) return 'unconfirmed';
    return realpathSync(source) === realpathSync('.') ? 'this checkout' : 'another checkout';
}

function linuxListener(port, root, binaries) {
    const address = port.toString(16).toUpperCase().padStart(4, '0');
    const sockets = new Set();
    for (const line of readFileSync('/proc/net/tcp', 'utf8').split('\n')) {
        const [, local, , state, , , , , , inode] = line.trim().split(/\s+/);
        if (state === '0A' && ['0100007F:' + address, '00000000:' + address].includes(local))
            sockets.add(`socket:[${inode}]`);
    }
    if (!sockets.size) return false;
    const listeners = [...sockets].sort((a, b) => a.localeCompare(b)).join(',');
    for (const pid of readdirSync('/proc').filter((name) => /^\d+$/.test(name))) {
        const processDir = '/proc/' + pid;
        if (realPath(processDir + '/cwd') !== root || !binaries.has(realPath(processDir + '/exe'))) continue;
        try {
            for (const fd of readdirSync(processDir + '/fd')) {
                try {
                    sockets.delete(readlinkSync(`${processDir}/fd/${fd}`));
                } catch {
                    // A process can close its descriptor while /proc is being read.
                }
            }
        } catch {
            // The process may have exited or deny access to its descriptors.
        }
        if (!sockets.size) return listeners;
    }
    return false;
}

function realPath(path) {
    try {
        return realpathSync(path);
    } catch {
        return undefined;
    }
}

/** Match the listener’s executable and working directory before trusting any served asset hashes. */
export async function nativeListener(origin, signal) {
    const port = listenerPort(origin);
    const root = realpathSync('.');
    const binaries = new Set(
        ['target/release/turlink-web', 'target/debug/turlink-web'].map((path) => resolve(root, path)),
    );
    if (process.platform === 'linux') return linuxListener(port, root, binaries);
    if (process.platform !== 'darwin') return false;
    const listening = await ask('lsof', ['-nP', '-a', `-i4TCP@127.0.0.1:${port}`, '-sTCP:LISTEN', '-t'], signal);
    const pids = listening?.trim().split('\n');
    if (!pids?.length || pids.some((pid) => !/^\d+$/.test(pid))) return false;
    for (const pid of pids) {
        const fields = (await ask('lsof', ['-nP', '-a', '-p', pid, '-d', 'cwd,txt', '-F0n'], signal))?.split('\0');
        const name = (descriptor) => {
            const index = fields?.indexOf(`\nf${descriptor}`) ?? -1;
            return index >= 0 && fields[index + 1]?.startsWith('n') ? fields[index + 1].slice(1) : undefined;
        };
        const cwd = name('cwd');
        // The first text entry is the main executable. The process’s argv can be chosen by its launcher.
        if (!cwd || realPath(cwd) !== root || !binaries.has(name('txt'))) return false;
    }
    return pids.sort().join(',');
}

function prerequisites(missingWasm) {
    const notes = [];
    if (!existsSync('node_modules/.bin/vp')) notes.push('Install this checkout’s dependencies with npm ci.');
    if (missingWasm) notes.push('Run npm run build:wasm before standalone component tests or Mark’s Node tests.');
    if (!existsSync('tests/fixtures/generated/big-spiked.gpx'))
        notes.push('Before component tests run node tests/fixtures/generate.mjs --only big-spiked.');
    if (probe('bash', ['-c', 'command -v psql']) === null)
        notes.push(
            'psql is missing from the MCP PATH. Without it the account browser specs and cargo test --test sync_prod skip without failing. ' +
                'On a Mac host: brew install libpq (keg-only), then run the checks with PATH="/opt/homebrew/opt/libpq/bin:$PATH".',
        );
    if (!process.env.DATABASE_URL && !existsSync('.env.testing'))
        notes.push('No database setting visible to MCP. See docs/testing.md, Databases.');
    if (process.env.TURLINK_URL)
        notes.push(
            'Unset TURLINK_URL to use a disposable browser database. Otherwise tests write to the named server.',
        );
    return notes;
}

/**
 * What Safari can draw otherwise than Chromium: how things come and go, the theme, the map's layout and the front page's
 * changing words and light. A rule that held in Chromium did nothing there, and neither `make verify` nor CI has WebKit.
 */
const safariFiles =
    /^(bin\/make-contour-heart\.mjs$|resources\/(contour-heart\.svg$|css\/|js\/(components\/(ui|map)\/|motion(-places)?\.ts$)|views\/((about|changelog|landing)\.html|partials\/(changing_words|languages|page_contours|summit|theme)\.html)$)|tests\/browser\/(motion-support|(motion|map-layout|theme|front-page|plain-languages)\.spec)\.ts$)/;
const safariCheck = 'TURLINK_WEBKIT=1 npm run test:browser -- --project=webkit';

/** Suggest narrow checks first. The timing projects normally run after the app suite. */
function focused(tests, missingWasm) {
    const checks = new Set();
    // All of Mark's test files but those of his panel and his friends copy or load the core.
    if (missingWasm && [...tests].some((path) => /^tests\/(dev_friend|mark_(?!panel|peer)\w+)\.test\.mjs$/.test(path)))
        checks.add('npm run build:wasm');
    for (const path of tests) {
        if (path.startsWith('crates/')) checks.add('cargo test -p ' + path.split('/')[1]);
        else if (path.endsWith('.rs')) checks.add('cargo test --test ' + path.slice(6, -3));
        else if (path.startsWith('tests/bundle/')) checks.add('npm run build && npm run test:bundle');
        else if (path.endsWith('.mjs')) checks.add('node --test ' + path);
        else if (/\/(big|speed)\.spec\.ts$/.test(path)) checks.add('npm run test:browser -- --no-deps ' + path);
        else if (path.endsWith('.spec.ts')) checks.add('npm run test:browser -- --project=app ' + path);
        else checks.add('npm run test:components -- ' + path);
    }
    return [...checks];
}

/** Language files, icons and shared styles are embedded in the binary. Templates are read at runtime. No build reads Markdown. */
function rebuild(files) {
    const any = (pattern) => files.some((file) => !file.endsWith('.md') && pattern.test(file));
    const steps = [];
    const contours = any(/^bin\/make-contour-heart\.mjs$/);
    if (contours)
        steps.push('Regenerate resources/contour-heart.svg with node bin/make-contour-heart.mjs and review the diff.');
    const shared = contours || any(/^resources\/(icons\.json|contour-heart\.svg)$/);
    if (
        shared ||
        any(
            /^(src\/|database\/|lang\/|crates\/|Cargo\.|build\.rs|resources\/changelog\.json$|resources\/css\/(base|tokens|quiet|summit|theme|landing|about|changelog|legal|tech-stack|contour-message|page-contours)\.css)/,
        )
    )
        steps.push('Rebuild the Rust binary and restart the local server.');
    else if (any(/^resources\/views\//)) steps.push('Restart the server to clear cached templates.');
    if (any(/^docker\/(entrypoint\.sh|supervisor\/)/))
        steps.push('Rebuild the DEV image and recreate the app container after rebuilding the release binary.');
    if (any(/^docker-compose\.yml$/))
        steps.push(
            'Recreate the affected local containers from the checkout that owns Docker to pick up Compose changes.',
        );
    if (any(/^crates\//)) steps.push('Rebuild WebAssembly before testing the browser core.');
    if (any(/^resources\/map\//))
        steps.push('Regenerate styles and sprites with npm run map and review the tracked diff.');
    if (shared || any(/^(resources\/(js|css)\/|crates\/|package(-lock)?\.json|vite\.|bin\/sw-plan)/))
        steps.push('Rebuild frontend assets with npm run build.');
    if (any(/^database\/migrations\//))
        steps.push('Check forward-only migrations, test indexes and review the restricted Postgres MCP grants.');
    return steps;
}

/**
 * Use the repository guard first, including its check of the test role on a server. Never offer Docker for an
 * unverified mount.
 */
export async function checkPlan(input) {
    const { kind } = workspace();
    if (probe('bash', ['-eu', '-c', '. bin/lib/workspace.sh; require_development']) === null)
        return {
            workspace: kind,
            blocked: true,
            reason: 'Resolve the development guard in bin/lib/workspace.sh before building or testing. See docs/getting-started.md.',
        };
    const files = (input ?? changes()).map((path) => path.replace(/^\.\//, ''));
    const matches = Object.entries(areas).filter(([, area]) =>
        files.some(
            (file) =>
                area.code.includes(file) ||
                area.tests.includes(file) ||
                area.docs.some((ref) => ref.startsWith(file + '#')) ||
                area.match.test(file),
        ),
    );
    const tests = new Set(matches.flatMap(([, area]) => area.tests));
    // Only direct test files with ordinary names can be pasted into a focused command.
    for (const file of files) {
        if (
            /^tests\/(?:[\w-]+\.(?:rs|test\.mjs)|(?:unit|components)\/[\w-]+\.test\.ts|browser\/[\w-]+\.spec\.ts)$/.test(
                file,
            ) &&
            existsSync(file)
        )
            tests.add(file);
    }
    const docker = kind === 'DEV' ? await dockerMount() : 'disabled';
    const missingWasm = !existsSync('resources/wasm/turlink_core.wasm');
    const notes = prerequisites(missingWasm);
    if (matches.length) {
        notes.push(
            'Check the affected MCP areas for new entry points or changed advice. Run npm run test:guide before verification.',
        );
    }
    if ([...tests].some((path) => path.endsWith('.spec.ts')))
        notes.push(
            'Before standalone Playwright runs build both npm run build and cargo build --release --locked. Run the selected browser specs without other checks running.',
        );
    if (tests.has('tests/browser/agent-mcp.spec.ts'))
        notes.push('Run the Mark MCP browser test against its disposable database and isolated local listener.');
    const commands = focused(tests, missingWasm);
    // Two framework versions give the application and its weather provider incompatible traits.
    if (files.includes('Cargo.toml') || files.includes('Cargo.lock'))
        commands.unshift('cargo tree --locked -i laravel-rust --depth 1');
    if (files.includes('src/config/app.rs')) commands.unshift('cargo test --locked --lib config::app::tests');
    if (files.some((file) => file.includes('changelog'))) commands.unshift('cargo test --lib handlers::changelog');
    const safari = files.some((file) => safariFiles.test(file));
    if (safari)
        notes.push(
            'For the WebKit check install the engine once (npx playwright install webkit), then build afresh: npm run build and cargo build --release --locked.',
        );
    return {
        workspace: kind,
        review: pendingReviews(),
        docker,
        source: input ? 'proposed paths' : 'git status',
        files: files.length,
        areas: matches.map(([name]) => name),
        rebuild: rebuild(files),
        notes,
        focused: [...commands, ...(safari ? [safariCheck] : [])],
        fullCheckCommand: docker === 'this checkout' ? 'docker compose exec -T turlink make verify' : 'make verify',
        fullCheck: 'Run focused checks by default. Run the full check only when the maintainer explicitly asks.',
    };
}
