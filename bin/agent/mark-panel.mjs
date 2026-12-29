/**
 * Mark's actions as the administrators' panel runs them in DEV (`src/support/mark.rs`): a fixed list of commands,
 * each answered with one line of JSON holding known fields only. The work is the other Mark tools'.
 *
 * `status` reads the private state and never signs in, so it can be asked often. Every command takes `--origin`,
 * the running app's `APP_URL`, so that the panel can only drive the app it is a page of.
 */
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import {
    claimMarkLog,
    devFriend,
    markWalkControl,
    noteMarkOfferEnded,
    openMarkBrowser,
    requireMarkOrigin,
    savedMark,
} from './dev-friend.mjs';
import { endedDecision } from './mark-live.mjs';
import { clearStaleLock, lockState, stateLockFile, walkLockFile } from './mark-lock.mjs';
import { activeWalkRoutes } from './mark-walk.mjs';
import { LocalSessionError } from './session.mjs';

/** The fields of a walk's view the panel shows or acts on. Nothing else of it leaves this process. */
const walkFields = ['status', 'route', 'tripId', 'progressPercent'];

const walkOf = (view) =>
    view && Object.fromEntries(walkFields.filter((key) => view[key] !== undefined).map((key) => [key, view[key]]));

/** A press must not fail because the driver is in the middle of a step: it holds the state for a moment at a time. */
const patient = { timeout: 10_000 };

/**
 * A friend command's answer: what was confirmed, or why not. The tools' own next steps name their terminal
 * commands, so the panel gets one in its own words.
 */
async function friend(action, input, sending) {
    const result = await devFriend(action, input, { lockOptions: patient, sending });
    if (result.status === 'incomplete')
        throw Object.assign(new LocalSessionError(result.error ?? 'Could not complete Mark’s peer action.'), {
            next: 'Look at Mark’s friends before pressing again.',
        });
    return { outcome: result.outcome };
}

/**
 * Note that the panel has said an offer ended. If that cannot be written down, the next press is only told again.
 */
const told = (confirmation) => noteMarkOfferEnded(confirmation, patient).catch(() => {});

/**
 * Offer the walk with the request. A press retries the saved decision, which the tool refuses once it has ended,
 * so that a press repeated after a lost reply can never offer the walk anew. Only after a press, or Stop sharing,
 * has said that the decision ended does the next one make a new offer from it. An offer is announced by the press
 * that first confirms it: one that only verifies a confirmed offer is `unchanged`. `by` is the administrator the
 * offer is logged for, once it is known to have been made (`claim`).
 */
async function offerLive({ peer, tripId, by }) {
    const before = savedMark().offer;
    const fresh = Boolean(before?.resolved && before.told);
    const after = fresh ? before.resolved : before?.after;
    let answer;
    let sent; // The decision the tool went to confirm, as it found it under its lock.
    try {
        answer = await friend(
            after ? 'reoffer-live' : 'request-live',
            { peer, liveTripId: tripId, ...(after && { after }) },
            (decision) => {
                sent = decision;
                return by;
            },
        );
    } catch (error) {
        // A step to take only while the decision that was sent still stands.
        error.next =
            sent && !savedMark().offer?.resolved
                ? 'Send again to check the same offer, or stop sharing to withdraw it.'
                : undefined;
        if (before?.resolved && error.message === endedDecision) {
            await told(before.confirmation);
            error.next = 'That offer has ended. Send again to make a new one.';
        }
        throw error;
    }
    if (answer.outcome === 'withdrawn') await told(savedMark().offer?.confirmation);
    // What another had confirmed before this press got Mark's state is theirs, however new it is to the panel.
    if (answer.outcome === 'requested' && !sent.unconfirmed) return { outcome: 'unchanged' };
    return answer;
}

const commands = {
    status() {
        const { setup, walk, unlogged = false } = savedMark();
        const locks = { driver: lockState(walkLockFile), state: lockState(stateLockFile) };
        return { setup, walk: walkOf(walk), routes: activeWalkRoutes, locks, unlogged };
    },
    async setup() {
        // Setup holds Mark's state for longer than a driver waits for it, so not while anyone moves him.
        const result = await devFriend('ensure', {}, { lockOptions: patient, unmoved: true });
        if (result.status === 'moving') return { moving: true };
        if (result.status === 'incomplete')
            throw new LocalSessionError(result.error ?? 'Could not finish preparing Mark’s walks.');
        return {};
    },
    async finish({ by }) {
        const view = await markWalkControl('finish', {}, patient, by);
        return { walk: walkOf(view), ended: !view.unchanged };
    },
    async 'stop-sharing'({ tripId, by }) {
        const view = await markWalkControl('stop-sharing', { tripId }, patient, by);
        // The panel says how the sharing ended, so the next offer may be a new one.
        const { offer } = savedMark();
        if (offer?.resolved) await told(offer.confirmation);
        return { walk: walkOf(view), stopped: view.stopped };
    },
    /** What was pressed and happened and is not logged yet, and by whom; each line is answered once. */
    async claim() {
        return { owed: await claimMarkLog(patient) };
    },
    unlock() {
        return { cleared: [stateLockFile, walkLockFile].filter(clearStaleLock).length };
    },
    /** Sign in as Mark and say which account that was, checked as every tool checks it. */
    async account() {
        const { accountId } = await openMarkBrowser((session) => ({ accountId: session.accountId }), patient);
        return { accountId };
    },
    request: ({ peer }) => friend('request', { peer }),
    accept: ({ peer }) => friend('accept', { peer }),
    decline: ({ peer }) => friend('decline', { peer }),
    cancel: ({ peer }) => friend('cancel', { peer }),
    'request-live': offerLive,
};

/** Run one command of the list for the app at `origin`. */
export async function markPanel(args) {
    const { values, positionals } = parseArgs({
        args,
        options: {
            origin: { type: 'string' },
            'trip-id': { type: 'string' },
            peer: { type: 'string' },
            by: { type: 'string' },
        },
        allowPositionals: true,
    });
    const [command] = positionals;
    if (positionals.length !== 1 || !Object.hasOwn(commands, command))
        throw new LocalSessionError(`Choose ${Object.keys(commands).join(', ')}.`);
    requireMarkOrigin(values.origin);
    const by = /^[1-9]\d{0,14}$/.test(values.by) ? Number(values.by) : undefined;
    return commands[command]({ tripId: values['trip-id'], peer: values.peer, by });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    try {
        console.log(JSON.stringify(await markPanel(process.argv.slice(2))));
    } catch (error) {
        const known = error instanceof LocalSessionError;
        const message = known ? error.message : 'Mark’s tool could not finish.';
        console.log(JSON.stringify({ error: message, ...(known && { next: error.next }) }));
        process.exitCode = 1;
    }
}
