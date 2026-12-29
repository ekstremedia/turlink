/**
 * CLI for Mark's synthetic GPS walk, using the same controls as MCP. `run` is the foreground driver: a terminal
 * runs it (`make mark-walk`), and so does the administrators' panel in DEV, which passes `--parent` and `--origin`,
 * its own `APP_URL`.
 */
import { closeSync, openSync, rmSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { setTimeout as wait } from 'node:timers/promises';
import {
    driverPatience,
    haltMarkWalk,
    markWalkControl,
    requireMarkOrigin,
    startMarkWalkDriver,
} from './dev-friend.mjs';
import { lockContents, walkLockFile } from './mark-lock.mjs';
import { atPercentAfter } from './mark-walk.mjs';
import { LocalSessionError, workspace } from './session.mjs';

const report = (reply) => console.log(JSON.stringify({ simulated: true, ...reply }));
const commandOptions = {
    route: { type: 'string' },
    'at-percent': { type: 'string' },
    'to-percent': { type: 'string' },
    'trip-id': { type: 'string' },
    minutes: { type: 'string' },
    parent: { type: 'string' },
    origin: { type: 'string' },
};

function number(value) {
    return /^\d+(?:\.\d+)?$/.test(value) ? Number(value) : NaN;
}

/**
 * Call `stop` once the process that started this driver is gone: it cannot send a signal then, and its end of the
 * output pipe is closed.
 */
function stopWithParent(parent, stop) {
    process.stdout.on('error', stop);
    process.stderr.on('error', () => {});
    setInterval(() => process.ppid !== parent && stop(), 1000).unref();
}

/** Hold the walk's lock while `run` runs. */
async function holdingTheWalk(run) {
    let lock;
    try {
        lock = openSync(walkLockFile, 'wx', 0o600);
    } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        throw new LocalSessionError(
            'A Mark walk driver already holds the lock. Verify its PID has exited before removing the lock.',
        );
    }
    try {
        writeFileSync(lock, lockContents());
        return await run();
    } finally {
        closeSync(lock);
        rmSync(walkLockFile);
    }
}

async function foreground(options, parent) {
    if (!workspace().origin) throw new LocalSessionError('Requires a DEV checkout with a local HTTP APP_URL.');
    // Heard from before the lock is taken, and until this process ends: a signal with no listener would kill it and
    // leave the lock. More than one arrives when `laravel dev` restarts the app, from its nodemon and from the server.
    const interrupt = new AbortController();
    for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => interrupt.abort());
    // A stopped driver has little time: what still asks the app, or who listens, or waits for Mark's state
    // is cut off.
    const cutoff = new AbortController();
    interrupt.signal.addEventListener('abort', () => {
        setTimeout(() => cutoff.abort(), driverPatience.pause).unref();
    });
    await holdingTheWalk(() => move(options, parent, interrupt, cutoff));
}

/** Move Mark until `interrupt` says stop, or the walk ends. */
async function move(options, parent, interrupt, cutoff) {
    if (parent !== undefined) stopWithParent(parent, () => interrupt.abort());
    let taken; // The walk this driver set walking.
    try {
        const driver = await startMarkWalkDriver(options, interrupt.signal, {
            panel: parent !== undefined,
            cutoff: cutoff.signal,
            took: (tripId) => (taken = tripId),
        });
        let { current } = driver;
        report(current);
        while (!interrupt.signal.aborted && current.status === 'walking') {
            try {
                const delay = Math.max(0, Date.parse(current.nextDueAt) - Date.now());
                await wait(delay, undefined, { signal: interrupt.signal });
                current = await driver.step('advance', interrupt.signal);
                report(current);
            } catch (error) {
                if (!interrupt.signal.aborted || error.name !== 'AbortError') throw error;
            }
        }
        if (interrupt.signal.aborted && current.status === 'walking') report(await driver.step('pause', cutoff.signal));
        if (current.status === 'conflict') process.exitCode = 1;
    } catch (error) {
        // A stopped driver must not leave its walk walking, and neither may the panel's after a failure: the panel
        // is a page away, and a restarting server stops listening before it stops the driver.
        const halted = taken && (interrupt.signal.aborted || parent !== undefined) ? await halt(taken) : undefined;
        if (halted) report(halted);
        // Stopped before it took a walk, a driver has left nothing behind to tell of.
        if (!interrupt.signal.aborted || (taken && !halted && error.name !== 'AbortError')) throw error;
    }
}

/** The pause in the private state alone. A failure here leaves the driver's own error to be reported. */
async function halt(tripId) {
    try {
        return await haltMarkWalk(tripId);
    } catch {
        return undefined;
    }
}

let parent;
try {
    const { values, positionals } = parseArgs({ options: commandOptions, allowPositionals: true });
    if (values.parent !== undefined) parent = number(values.parent);
    if (positionals.length > 1) throw new LocalSessionError('Choose exactly one Mark walk action.');
    const options = {};
    if (values.route !== undefined) options.route = values.route;
    if (values['at-percent'] !== undefined) options.atPercent = number(values['at-percent']);
    if (values['to-percent'] !== undefined) options.toPercent = number(values['to-percent']);
    if (values['trip-id'] !== undefined) options.tripId = values['trip-id'];
    const [action = 'run'] = positionals;
    // The panel's driver must say which app it is for, before anything is locked or asked.
    if (parent !== undefined || values.origin !== undefined) requireMarkOrigin(values.origin);
    if (action === 'run') {
        if (options.toPercent !== undefined || options.tripId !== undefined)
            throw new LocalSessionError('The foreground run accepts only --route, --at-percent and --minutes.');
        if (values.minutes !== undefined) {
            const minutes = number(values.minutes);
            if (!options.route || options.atPercent !== undefined || !(minutes >= 0))
                throw new LocalSessionError('Pass --minutes with --route, instead of --at-percent.');
            options.atPercent = atPercentAfter(options.route, minutes);
        }
        await foreground(options, parent);
    } else report(await markWalkControl(action, options));
} catch (error) {
    const message =
        error instanceof LocalSessionError
            ? error.message
            : 'Mark’s walk could not finish. Check the local app and rerun status.';
    // The panel reads known fields from the output and nothing else.
    if (parent !== undefined) report({ error: message });
    console.error(message);
    process.exitCode = 1;
}
