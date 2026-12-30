// What a spec starts and must not leave behind: processes and throwaway databases. A test that times out is abandoned
// where it stands, its `finally` blocks and all, so the cleanup also belongs to a fixture: Playwright runs a fixture's
// teardown after a timeout too, with the limit it has here. A spec that owns something imports `test` from this file.
import type { ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { test as base } from '@playwright/test';

/** How long a process has to leave after SIGTERM before it is killed. */
const GRACE_MS = 3_000;

/** A worker runs one test at a time, so what is here belongs to the test that is running. */
const owned: (() => Promise<unknown>)[] = [];

/**
 * Hands a cleanup to the running test's teardown. Returns it as a function that runs it once, for the test that gets
 * that far to clean up where it always did.
 */
export function own(close: () => Promise<unknown>) {
    let closing: Promise<unknown> | undefined;
    const run = () => (closing ??= close());
    owned.push(run);
    return run;
}

/** A loopback port for a test that starts its own server. */
export async function freePort() {
    const socket = createServer().listen(0, '127.0.0.1');
    await once(socket, 'listening');
    const address = socket.address();
    if (!address || typeof address === 'string') throw new Error('No loopback port');
    await new Promise<void>((done) => socket.close(() => done()));
    return String(address.port);
}

/** Ends a process, by force when it does not leave in time. */
export async function stop(child: ChildProcess) {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const exit = once(child, 'exit');
    child.kill();
    const force = setTimeout(() => child.kill('SIGKILL'), GRACE_MS);
    try {
        await exit;
    } finally {
        clearTimeout(force);
    }
}

export const test = base.extend<{ cleanup: void }>({
    cleanup: [
        // Playwright reads what a fixture depends on from this pattern: it has to be one, and this one needs nothing.
        // oxlint-disable-next-line no-empty-pattern
        async ({}, use) => {
            await use();
            // The newest first, and all of them: one that fails does not keep the others.
            const failed: unknown[] = [];
            for (const close of owned.splice(0).reverse()) await close().catch((error) => failed.push(error));
            if (failed.length) throw new AggregateError(failed, 'the cleanup failed');
        },
        // Its own time, so that a test that used up its own still gets its processes and databases removed.
        { auto: true, timeout: 30_000 },
    ],
});
