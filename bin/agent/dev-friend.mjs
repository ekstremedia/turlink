/** Set up and inspect the local simulated friend through Mark’s ordinary web session. */
import { randomUUID } from 'node:crypto';
import { closeSync, existsSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { dockerMount, nativeListener } from './checks.mjs';
import {
    hasActiveMarkWalks,
    markHistory,
    markWalkKeys,
    reserveMarkWalk,
    validMarkHash,
    validMarkProgress,
    validMarkReset,
} from './mark-history.mjs';
import { lockContents, lockState, stateLockFile, walkLockFile } from './mark-lock.mjs';
import { acceptMarkRequests, markOptions, markPeer, parseMarkOptions } from './mark-peer.mjs';
import { chooseMarkRoute } from './mark-route.mjs';
import {
    activeWalkCatalog,
    activeWalkOptions,
    activeWalkView,
    offerActiveWalk,
    sharePanelWalk,
    runActiveWalk,
    validActiveWalk,
} from './mark-walk.mjs';
import {
    accountJson,
    devServer,
    frontend,
    LocalSessionError,
    LocalThrottle,
    login,
    markUsername,
    privateFile,
    ready,
    verifyMarkSession,
    workspace,
} from './session.mjs';

export { markWalkKeys } from './mark-history.mjs';
export { markPeerPattern } from './mark-peer.mjs';
export { activeWalkActions, activeWalkRoutes } from './mark-walk.mjs';

/** Actions supported by the shared Mark helper for the MCP interface. */
export const markMcpActions = [
    'status',
    'ensure',
    'demo',
    'request',
    'request-live',
    'reoffer-live',
    'accept',
    'decline',
    'cancel',
    'remove',
    'share',
    'withdraw',
    'inbox',
];

const stateFile = '.env.mark-state';
const stateLimit = 1024 * 1024;
const recovery = 'Restore .env.mark-state from this account’s original worktree or select a fresh disposable database.';
const seedRecovery =
    'Restore .env.agent-mcp from the original worktree or use a fresh disposable database in a fresh worktree.';
const selectWorktree = 'Run the command from the serving worktree or start the app from this checkout.';
const uuidV4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function workingOrigin() {
    const { origin } = workspace();
    if (!origin)
        throw new LocalSessionError('Requires a DEV checkout with a local HTTP APP_URL and explicit port in .env.');
    return origin;
}

/**
 * How long the foreground driver waits for Mark's state while another command holds it. At `start` it outlasts a
 * command the administrators' panel may be running (a minute at most; setup may take three, and is refused while
 * anyone moves Mark), and a `step` outlasts it with room to spare. The server gives a started driver `FIRST_WORD`
 * to report its walk (`src/support/mark.rs`): that wait, and as long again to sign in and walk.
 *
 * Stopping has to fit in the time the server gives a stopped driver (`STOP_GRACE`). One still signing in ends at
 * once: it has nothing to pause. One that has taken its walk pauses it: `pause` after it is stopped, its requests,
 * its questions about who listens and its wait to pause are cut off, and it then pauses in the state alone, waiting `halt` for it.
 */
export const driverPatience = {
    start: 60_000,
    step: 90_000,
    pause: 5_000,
    halt: 3_000,
    statePoll: 100,
    /** How long to wait before taking the state for the next fix. */
    untilStep(nextDueAt, now = Date.now()) {
        // A slow step can run past the next fix. Leave a waiting press a full poll and room to wake up.
        const minimum = 2 * driverPatience.statePoll;
        return Math.max(minimum, Date.parse(nextDueAt) - now || 0);
    },
};

const lockBusy =
    'Mark’s state is locked. Retry when the other command finishes. If it was interrupted, verify that the lock’s PID has exited before removing .env.mark-state.lock.';

async function acquireStateLock({ timeout = 0, signal } = {}) {
    const deadline = performance.now() + timeout;
    while (true) {
        signal?.throwIfAborted();
        try {
            return openSync(stateLockFile, 'wx', 0o600);
        } catch (error) {
            if (error.code !== 'EEXIST') throw error;
            const remaining = deadline - performance.now();
            if (remaining <= 0) throw new LocalSessionError(lockBusy);
            await wait(Math.min(driverPatience.statePoll, remaining), undefined, { signal });
        }
    }
}

async function lockRun(run, options) {
    const lock = await acquireStateLock(options);
    try {
        writeFileSync(lock, lockContents());
        return await run();
    } finally {
        closeSync(lock);
        rmSync(stateLockFile);
    }
}

async function servingOwner(origin, signal) {
    const docker = await dockerMount(origin, signal);
    if (docker === 'another checkout')
        throw new LocalSessionError(`Docker is serving another checkout on the selected port. ${selectWorktree}`);
    if (docker.startsWith('docker:')) return docker;
    const listener = await nativeListener(origin, signal);
    if (!listener)
        throw new LocalSessionError(`Could not verify this checkout owns the native listener. ${selectWorktree}`);
    return listener;
}

/**
 * Remember the process that answered the anonymous probes and check it again before each private request. A
 * `signal` cuts the questions about it off.
 */
export async function pinMarkServer(origin, signal) {
    const owner = await servingOwner(origin, signal);
    return async (target, { signal: stopped } = {}) => {
        if (target !== origin || workingOrigin() !== origin)
            throw new LocalSessionError('APP_URL changed during the check. Run the command again.');
        if ((await servingOwner(origin, stopped)) !== owner)
            throw new LocalSessionError(`The listener changed during the check. ${selectWorktree}`);
    };
}

function object(value) {
    return value && typeof value === 'object' && !Array.isArray(value);
}

function utcTimestamp(value) {
    if (typeof value !== 'string') return false;
    const date = new Date(value);
    return Number.isFinite(date.getTime()) && date.toISOString() === value;
}

function validFixture(fixture) {
    return (
        object(fixture) &&
        typeof fixture.uuid === 'string' &&
        uuidV4.test(fixture.uuid) &&
        utcTimestamp(fixture.reservedAt) &&
        Number.isSafeInteger(fixture.nextSeq) &&
        fixture.nextSeq >= 0 &&
        validMarkProgress(fixture, (uuid) => typeof uuid === 'string' && uuidV4.test(uuid))
    );
}

function validFixtures(fixtures) {
    if (!object(fixtures) || Object.keys(fixtures).length !== markWalkKeys.length) return false;
    const entries = markWalkKeys.map((name) => fixtures[name]);
    if (!entries.every(validFixture)) return false;
    const ids = entries.flatMap(({ uuid, replacing }) => [uuid, ...(replacing ? [replacing.uuid] : [])]);
    return new Set(ids).size === ids.length;
}

function readState() {
    const original = privateFile(stateFile, stateLimit);
    if (!original) return { state: {} };
    try {
        const state = JSON.parse(original);
        if (
            object(state) &&
            Object.values(state).every(
                (entry) =>
                    object(entry) &&
                    Number.isSafeInteger(entry.accountId) &&
                    entry.accountId > 0 &&
                    entry.fixtureVersion === 1 &&
                    utcTimestamp(entry.initializedAt) &&
                    (entry.registrationPending === undefined || entry.registrationPending === true) &&
                    (entry.routeHash === undefined || validMarkHash(entry.routeHash)) &&
                    (entry.owed === undefined || (Array.isArray(entry.owed) && entry.owed.every(validOwed))) &&
                    validFixtures(entry.fixtures) &&
                    validMarkReset(entry.reset, entry.fixtures) &&
                    validActiveWalk(
                        entry.walk,
                        (uuid) => typeof uuid === 'string' && uuidV4.test(uuid),
                        entry.fixtures,
                    ),
            )
        )
            return { state, original };
    } catch {
        // Each diagnostic stays independent of state contents.
    }
    throw new LocalSessionError(`Could not read Mark’s saved state. ${recovery}`);
}

function replacePrivateFile(file, contents) {
    if (contents === undefined) {
        rmSync(file, { force: true });
        return;
    }
    const temp = file + '.' + randomUUID();
    try {
        writeFileSync(temp, contents, { flag: 'wx', mode: 0o600, flush: true });
        renameSync(temp, file);
    } finally {
        rmSync(temp, { force: true });
    }
}

/** A line the panel's log is owed: something an administrator pressed that is known to have happened. */
const validOwed = (line) =>
    ['request-live', 'stop-sharing', 'finish'].includes(line?.action) && Number.isSafeInteger(line.by) && line.by > 0;

/**
 * What the panel set out to do, and is now known to have happened, is owed a line in its log: who pressed is kept
 * beside the walk until then, and moved here by the very save that records it, so that a tool killed before it
 * answers leaves the line behind. The walk forgets its live decision when it finishes and is replaced by the next
 * one. `claimMarkLog` hands the lines out.
 */
function keepOwed(state) {
    for (const entry of Object.values(state)) {
        const { walk } = entry;
        const owe = (action, by) => (entry.owed ??= []).push({ action, by });
        const live = walk?.live;
        if (live?.made && live.by) {
            owe('request-live', live.by);
            delete live.by;
        }
        if (live?.stopBy && live.shared && live.resolved && !live.stopping) {
            owe('stop-sharing', live.stopBy);
            delete live.stopBy;
            delete live.shared;
        }
        if (walk?.finishBy && walk.state === 'finished') {
            owe('finish', walk.finishBy);
            delete walk.finishBy;
        }
    }
}

function saveState(state) {
    keepOwed(state);
    const contents = JSON.stringify(state, null, 2) + '\n';
    if (Buffer.byteLength(contents) > stateLimit)
        throw new LocalSessionError('Mark’s private state exceeds its size limit. The saved file is unchanged.');
    replacePrivateFile(stateFile, contents);
}

async function verifyMarkApp(origin, checkServer, signal) {
    await checkServer(origin, { signal });
    if ((await frontend(origin, { strict: true, signal })) !== 'matches')
        throw new LocalSessionError(`The local frontend does not match the served build. ${selectWorktree}`);
    if (!(await ready(origin, { strict: true, signal })))
        throw new LocalSessionError(
            'Local TurLink did not answer /account/me as expected. Check APP_URL and the development server.',
        );
    await checkServer(origin, { signal });
}

/** A `make mark-map` build replays a simulated walk on the map, so no live walk is offered to be seen there. */
function requireOrdinaryMap() {
    // The dev server's map is always the ordinary one: vite.config.ts allows that mode for a build alone.
    if (devServer()) return;
    const manifest = ['public/build/manifest.json', 'public/build/.vite/manifest.json'].find(existsSync);
    const entries = JSON.parse(readFileSync(manifest, 'utf8'));
    if (Object.keys(entries).some((key) => key.startsWith('resources/js/mark/')))
        throw new LocalSessionError('Build the ordinary map with npm run build before offering Mark’s live walk.');
}

function fixtureSummary(entry, history) {
    if (!entry) return { fixtureCounts: {}, fixtureCountsSource: 'unavailable' };
    const phases = history
        ? Object.values(history)
        : markWalkKeys.map((key) => {
              const fixture = entry.fixtures[key];
              return fixture.replacing ? 'reset-pending' : (fixture.phase ?? 'reserved');
          });
    const fixtureCounts = {};
    for (const phase of phases) fixtureCounts[phase] = (fixtureCounts[phase] ?? 0) + 1;
    return { fixtureCounts, fixtureCountsSource: history ? 'observed' : 'saved' };
}

/**
 * Run the same narrow actions from the CLI or MCP with typed options. `lockOptions` lets a caller wait out a
 * running driver's step instead of being told the state is locked, `sending` hears which live decision is about
 * to be confirmed (`requestMarkLive`), and `unmoved` answers `{ status: 'moving' }`, doing nothing, while a
 * driver holds Mark's walk.
 */
export async function devFriend(
    action,
    input = {},
    { reportSetupProgress = false, lockOptions, sending, unmoved } = {},
) {
    return runMark(action, markOptions(action, input), { reportSetupProgress, lockOptions, sending, unmoved });
}

/**
 * Control the synthetic GPS walk through the shared verified Mark session. `lockOptions` lets a caller wait out
 * a running driver's step instead of being told the state is locked.
 */
export function markWalkControl(action, input = {}, lockOptions, by) {
    const options = activeWalkOptions(action, input);
    if (action === 'routes') return activeWalkCatalog();
    return runMark('walk-control', {}, { walk: { action, options, by }, lockOptions });
}

/**
 * Start or resume one trip under lock, then bind foreground steps to that exact reservation. `took` hears the trip
 * once this driver has set it walking: the only one it may pause on its way out. `cutoff` ends its requests.
 */
export async function startMarkWalkDriver(input, signal, { cutoff, took, panel = false } = {}) {
    const options = activeWalkOptions('start', input);
    return runMark(
        'walk-driver',
        {},
        {
            lockOptions: { timeout: driverPatience.start, signal },
            // Signing in is cut off by a stop. From the walk on, `cutoff` gives its requests time to finish.
            signal,
            async open(session, entry, save) {
                signal.throwIfAborted();
                const { origin, accountId } = session;
                const initializedAt = entry.initializedAt;
                const bounded = { ...session, signal: cutoff };
                const request = (path, requestOptions) => accountJson(origin, bounded, path, requestOptions);
                const control = (action, values, saved = save) => runActiveWalk(action, values, entry, request, saved);
                // Starting and resuming make the walk this driver's as soon as they have saved it walking.
                const take = (action, values) =>
                    control(action, values, () => {
                        save();
                        if (entry.walk.state === 'walking') took?.(entry.walk.uuid);
                    });
                let current = await control('status', {});
                if (current.status === 'idle' || current.status === 'finished') current = await take('start', options);
                else if (current.status === 'conflict') current = await control('advance', {});
                else {
                    if (Object.keys(input).length) current = await control('start', options);
                    if (current.status === 'walking') current = await control('pause', {});
                    if (current.status === 'paused' && !signal.aborted) current = await take('resume', {});
                    if (current.status === 'finishing' && !signal.aborted) current = await control('finish', {});
                }
                const tripId = current.tripId;
                return {
                    current,
                    step(action, waitSignal) {
                        return lockRun(
                            async () => {
                                const { state } = readState();
                                const latest = state[origin];
                                if (
                                    !latest ||
                                    latest.registrationPending ||
                                    latest.accountId !== accountId ||
                                    latest.initializedAt !== initializedAt ||
                                    latest.walk?.uuid !== tripId
                                )
                                    throw new LocalSessionError(
                                        'The saved Mark walk changed. The foreground driver stopped. Check status before restarting.',
                                    );
                                waitSignal?.throwIfAborted();
                                await verifyMarkSession(origin, bounded);
                                waitSignal?.throwIfAborted();
                                const view = await runActiveWalk(
                                    action,
                                    activeWalkOptions(action, {}),
                                    latest,
                                    request,
                                    () => saveState(state),
                                );
                                if (panel && action === 'advance' && view.status === 'walking' && !signal.aborted) {
                                    const friends = await acceptMarkRequests(request, signal);
                                    if (!signal.aborted)
                                        await sharePanelWalk(latest, friends, request, () => saveState(state));
                                }
                                // The panel does not ask `status` while its driver runs.
                                return { ...view, ...(latest.owed?.length && { unlogged: true }) };
                            },
                            {
                                timeout: action === 'pause' ? driverPatience.pause : driverPatience.step,
                                signal: waitSignal,
                            },
                        );
                    },
                };
            },
        },
    );
}

/**
 * What Mark's private state says about this app, read without a lock or a sign-in, so that it can be asked
 * often. The state file is replaced whole, never written in place. `offer` is the walk's live decision, for the
 * panel to answer the next press by: with what it was made after, and whether `noteMarkOfferEnded` has recorded
 * that the panel said it ended. `unlogged` says that `claimMarkLog` has something to hand out.
 */
export function savedMark() {
    const entry = readState().state[workingOrigin()];
    if (!entry || entry.registrationPending) return { setup: false };
    const { walk } = entry;
    const { confirmation, after, resolved, told } = walk?.live ?? {};
    return {
        setup: true,
        walk: walk && activeWalkView(walk),
        offer: walk?.live && { confirmation, after, resolved, told },
        unlogged: Boolean(entry.owed?.length),
    };
}

/**
 * Record that the administrators' panel has said that the live decision `confirmation` ended, while it is still
 * the walk's.
 */
export function noteMarkOfferEnded(confirmation, lockOptions) {
    const origin = workingOrigin();
    return lockRun(() => {
        const { state } = readState();
        const live = state[origin]?.walk?.live;
        if (!confirmation || live?.confirmation !== confirmation) return;
        live.told = true;
        saveState(state);
    }, lockOptions);
}

/**
 * Hand out, and strike off, the lines the panel's log is owed. Struck off before the log rows are written, so that
 * none is written twice.
 */
export function claimMarkLog(lockOptions) {
    const origin = workingOrigin();
    return lockRun(() => {
        const { state } = readState();
        const owed = state[origin]?.owed;
        if (!owed?.length) return [];
        delete state[origin].owed;
        saveState(state);
        return owed;
    }, lockOptions);
}

/**
 * Pause the saved walk in the private state alone, for a driver whose app may already be gone: a restart stops
 * listening before the driver is told to stop. Pausing writes nothing to the server, and resuming checks what the
 * server holds. Answers nothing unless the driver's own walk, `tripId`, was walking.
 */
export function haltMarkWalk(tripId) {
    const origin = workingOrigin();
    return lockRun(
        () => {
            const { state } = readState();
            const walk = state[origin]?.walk;
            if (walk?.state !== 'walking' || walk.uuid !== tripId) return;
            walk.state = 'paused';
            saveState(state);
            return activeWalkView(walk);
        },
        { timeout: driverPatience.halt },
    );
}

/** Refuse unless the app that asks, at `claimed`, is the one `.env` names: the panel drives only its own. */
export function requireMarkOrigin(claimed) {
    if (URL.parse(claimed ?? '')?.origin !== workingOrigin())
        throw new LocalSessionError('APP_URL in .env differs from the running app’s.');
}

/** Prepare a browser handoff under the same guard and lock, for an already set-up Mark only. */
export function openMarkBrowser(open, lockOptions) {
    return runMark('browser-login', {}, { open, lockOptions });
}

async function runMark(action, options, { open, reportSetupProgress, walk, lockOptions, sending, signal, unmoved }) {
    const { peer, apply, cancel } = options;
    const origin = workingOrigin();
    const result = await lockRun(async () => {
        // Under the state's lock: a driver that starts after this waits for it, and moves nobody until then.
        if (unmoved && ['running', 'unproven'].includes(lockState(walkLockFile))) return { status: 'moving' };
        if ((await frontend()) === 'not built')
            throw new LocalSessionError(
                `The frontend has no local build. ${selectWorktree} Run npm run build there if needed.`,
            );
        const checkServer = await pinMarkServer(origin, signal);
        await verifyMarkApp(origin, checkServer, signal);
        if (options.liveTripId) requireOrdinaryMap();
        const provision = action === 'ensure' || action === 'demo';
        const touchesHistory = provision || ['status', 'repair', 'reset'].includes(action);
        let accountRequests = 0;
        let checkingPeerWrite = false;
        const progress = { mutation: 'not-sent' };
        const { state, original } = readState();
        if (action === 'route') {
            const entries = Object.values(state);
            if (entries.some((entry) => entry.reset))
                throw new LocalSessionError(
                    'A fixture reset is pending. Apply it or cancel its preview before choosing another route.',
                );
            if (entries.some(({ walk }) => walk?.route === 'configured' && walk.state !== 'finished'))
                throw new LocalSessionError('Finish the active configured walk before changing its route.');
            if (entries.some(hasActiveMarkWalks))
                throw new LocalSessionError(
                    'Finish or repair the incomplete fixtures in their original app before choosing another route.',
                );
            await checkServer(origin);
            return chooseMarkRoute(async (file, contents) => {
                await verifyMarkApp(origin, checkServer);
                replacePrivateFile(file, contents);
            });
        }
        const saved = state[origin];
        const session = await login(origin, 'mark', {
            provision,
            signal,
            async checkServer(target, options = {}) {
                await checkServer(target, options);
                if (options.openingRequest) {
                    accountRequests++;
                    if (checkingPeerWrite) progress.mutation = 'indeterminate';
                }
            },
            createSeed: provision && Object.keys(state).length === 0,
            beforeRegister() {
                if (!saved || saved.registrationPending) return;
                // The server could create Mark even if this process never gets the response.
                state[origin] = { ...saved, registrationPending: true };
                saveState(state);
            },
            registrationRefused() {
                if (state[origin] === saved) return;
                replacePrivateFile(stateFile, original);
                state[origin] = saved;
            },
        });
        const username = markUsername;
        if (session.error) throw new LocalSessionError(session.error);
        if (session.missingSeed && original) {
            if (action !== 'status') throw new LocalSessionError(seedRecovery);
            return { username, status: 'recovery-required', next: seedRecovery };
        }
        if (session.unverified) {
            const next = 'Run make mark to set up the synthetic account.';
            if (action !== 'status') throw new LocalSessionError(next);
            return { username, status: 'unverified', next };
        }
        const { accountId, created, registrationRace } = session;
        const pending = state[origin]?.registrationPending || registrationRace;
        if (!created && !pending && saved && saved.accountId !== accountId)
            throw new LocalSessionError(`The verified account ID changed without a new registration. ${recovery}`);
        const initialized = !created && saved?.accountId === accountId && !pending;
        if (!initialized && !created) {
            const { status, data } = await accountJson(origin, session, '/account/trips?limit=1');
            if (
                status !== 200 ||
                !Array.isArray(data?.trips) ||
                data.full !== true ||
                !utcTimestamp(data.server_time) ||
                'deleted' in data ||
                (data.trips.length === 0 && 'next_cursor' in data)
            )
                throw new LocalSessionError(`Could not verify Mark’s trip history (HTTP ${status}).`);
            if (data.trips.length > 0) {
                if (action !== 'status')
                    throw new LocalSessionError(`Mark already owns trips without matching local state. ${recovery}`);
                return { username, status: 'recovery-required', next: recovery };
            }
        }
        if (!initialized && !provision) {
            const next = 'Run make mark to initialize the private state.';
            if (action !== 'status') throw new LocalSessionError(next);
            return { username, status: 'needs-setup', next };
        }
        if (!initialized) {
            // Registration replaces the record even when a reset database reuses the old numeric ID.
            const initializedAt = new Date().toISOString();
            const fixtures = Object.fromEntries(markWalkKeys.map((name) => [name, reserveMarkWalk(initializedAt)]));
            state[origin] = { accountId, fixtureVersion: 1, initializedAt, fixtures };
            saveState(state);
        }
        if (open) return open(session, state[origin], () => saveState(state));
        const request = (path, options) => accountJson(origin, session, path, options);
        const entry = state[origin];
        if (walk)
            return {
                username,
                ...(await runActiveWalk(walk.action, walk.options, entry, request, () => saveState(state), {
                    by: walk.by,
                })),
            };
        const setup = provision ? { created, stateCreated: !initialized } : {};
        let history = {};
        if (touchesHistory) {
            const historyProgress = { history: {}, tripRequests: 0, pointsSent: 0 };
            const savedSummary = reportSetupProgress && provision && fixtureSummary(entry);
            try {
                history = await markHistory(
                    provision ? 'ensure' : action,
                    entry,
                    request,
                    () => saveState(state),
                    { apply, cancel },
                    historyProgress,
                );
            } catch (error) {
                if (!savedSummary) throw error;
                const confirmed = Object.keys(historyProgress.history).length > 0;
                return {
                    username,
                    peer,
                    status: 'incomplete',
                    stage: 'setup',
                    outcome: 'incomplete',
                    ...(peer && { mutation: 'not-sent' }),
                    ...setup,
                    ...historyProgress,
                    historyComplete: false,
                    ...(confirmed ? fixtureSummary(entry, historyProgress.history) : savedSummary),
                    httpRequests: accountRequests + 2,
                    error:
                        error instanceof LocalSessionError ? error.message : 'Could not finish preparing Mark’s walks.',
                    next: `Use dev_friend with ${JSON.stringify({ action: 'status', peer })} to check the walks. After resolving the error, run dev_friend ensure to resume setup.`,
                };
            }
        }
        const sendPeer = async (path, options) => {
            if (!options?.method || options.method === 'GET') return request(path, options);
            progress.mutation = 'not-sent';
            checkingPeerWrite = true;
            const recordRefusal = (status) => {
                if (progress.mutation === 'indeterminate' && status >= 400 && status < 500 && status !== 408)
                    progress.mutation = 'refused';
            };
            try {
                const reply = await request(path, options);
                recordRefusal(reply.status);
                return reply;
            } catch (error) {
                if (error instanceof LocalSessionError) recordRefusal(error.status);
                throw error;
            } finally {
                checkingPeerWrite = false;
            }
        };
        let interaction = {};
        if (peer !== undefined || action === 'invites') {
            try {
                interaction = options.liveTripId
                    ? await offerActiveWalk(
                          entry,
                          options.liveTripId,
                          peer,
                          sendPeer,
                          () => saveState(state),
                          options.after,
                          sending,
                      )
                    : await markPeer(action, options, sendPeer, entry, session.markAccount, history.history, progress);
            } catch (error) {
                interaction = {
                    peer,
                    walk: options.walk,
                    ...(progress.relationship && {
                        relationship: progress.relationship,
                        relationshipSource: 'last-observed',
                    }),
                    mutation: progress.mutation,
                    outcome: 'incomplete',
                    error:
                        error instanceof LocalSessionError ? error.message : 'Could not complete Mark’s peer action.',
                    next: options.liveTripId
                        ? 'Check the exact walk with mark_walk status. Retry the exact action and arguments or use stop-sharing with its trip ID. Only reoffer-live makes a fresh decision.'
                        : progress.mutation === 'indeterminate'
                          ? `Check the friendship${peer ? ` with make mark-status peer=${peer}` : ''} and direct shares in TurLink before retrying. The write may have succeeded.`
                          : error instanceof LocalThrottle
                            ? error.message
                            : peer
                              ? `Run make mark-status peer=${peer} to check the relationship before retrying.`
                              : 'Check Mark’s profile in TurLink before retrying.',
                };
            }
        }
        return {
            username,
            status: interaction.outcome === 'incomplete' ? 'incomplete' : 'ready',
            ...setup,
            ...history,
            ...(action === 'demo' && {
                next: `Run make mark-status peer=${peer} to check the relationship and walks.`,
            }),
            ...interaction,
            ...fixtureSummary(entry, history.history),
            // The initial served-build and unauthenticated account probes are separate.
            httpRequests: accountRequests + 2,
        };
    }, lockOptions);
    return { simulated: true, ...result };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    try {
        const [, , action, ...args] = process.argv;
        const result = await devFriend(action, parseMarkOptions(args));
        console.log(JSON.stringify(result, null, 2));
        if (result.status === 'incomplete') {
            if (result.error) console.error(result.error);
            process.exitCode = 1;
        }
    } catch (error) {
        console.error(
            error instanceof LocalSessionError
                ? error.message
                : 'Mark setup could not finish. Check the private state files and the local app.',
        );
        process.exitCode = 1;
    }
}
