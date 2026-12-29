/** Act on one exact peer through Mark's verified account session. */
import { markWalkKeys } from './mark-history.mjs';
import { LocalSessionError, LocalThrottle, markUsername } from './session.mjs';

/** The exact TurLink username accepted in a Mark peer lookup. */
export const markPeerPattern = /^[a-z0-9_]{3,24}$/;
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** A local active reservation is identified by the random UUID saved on start. */
export const markReservationPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const defaults = {
    loop: { hide_ends_m: 200, gpx: false },
    'out-and-back': { hide_ends_m: 500, gpx: true },
    private: { hide_ends_m: 200, gpx: false },
};

const transitions = {
    accept: { before: 'incoming', outcome: 'accepted' },
    decline: { before: 'incoming', outcome: 'declined' },
    cancel: { before: 'outgoing', outcome: 'cancelled' },
    remove: { before: 'accepted', outcome: 'removed' },
};
const available = {
    absent: ['request', 'demo', 'block'],
    incoming: ['accept', 'decline', 'request --cross', 'demo', 'block'],
    outgoing: ['cancel', 'block'],
    accepted: ['share', 'withdraw', 'remove', 'demo', 'inbox', 'seen', 'block'],
};

const peerActions = [
    'demo',
    'request',
    'request-live',
    'reoffer-live',
    ...Object.keys(transitions),
    'share',
    'withdraw',
    'inbox',
    'seen',
    'block',
    'unblock',
];
const setupActions = ['ensure', 'status', 'route', 'repair', 'reset'];
const usage = 'Usage: see make help-mark for the simulated Mark commands and their options.';

/** Check typed options before selecting an app or opening a session. */
export function markOptions(action, input) {
    const {
        peer,
        cross = false,
        liveTripId,
        after,
        walk,
        hideEndsM,
        gpx,
        invites,
        apply = false,
        cancel = false,
        ...other
    } = input;
    if (
        Object.keys(other).length ||
        ![...setupActions, ...peerActions, 'invites'].includes(action) ||
        typeof cross !== 'boolean' ||
        (cross && action !== 'request') ||
        (['request-live', 'reoffer-live'].includes(action)
            ? typeof liveTripId !== 'string' || !markReservationPattern.test(liveTripId)
            : liveTripId !== undefined) ||
        (action === 'reoffer-live'
            ? typeof after !== 'string' || !markReservationPattern.test(after)
            : after !== undefined) ||
        typeof apply !== 'boolean' ||
        typeof cancel !== 'boolean' ||
        ((apply || cancel) && action !== 'reset') ||
        (apply && cancel) ||
        (peer !== undefined && !peerActions.includes(action) && action !== 'status') ||
        (peerActions.includes(action) && peer === undefined) ||
        (peer !== undefined && (typeof peer !== 'string' || !markPeerPattern.test(peer))) ||
        (['share', 'withdraw'].includes(action) ? !markWalkKeys.includes(walk) : walk !== undefined) ||
        (hideEndsM !== undefined && (action !== 'share' || !validCut(hideEndsM))) ||
        (gpx !== undefined && (action !== 'share' || typeof gpx !== 'boolean')) ||
        (action === 'invites' ? typeof invites !== 'boolean' : invites !== undefined)
    )
        throw new LocalSessionError(usage);
    if (peer === markUsername) throw new LocalSessionError('The peer is unavailable.');
    return { peer, cross, liveTripId, after, walk, hideEndsM, gpx, invites, apply, cancel };
}

/** Translate the CLI's explicit, uniquely named options to structured inputs. */
export function parseMarkOptions(args) {
    const switches = new Map([
        ['--apply', 'apply'],
        ['--cancel', 'cancel'],
        ['--cross', 'cross'],
    ]);
    const values = new Map([
        ['--peer', 'peer'],
        ['--live-trip-id', 'liveTripId'],
        ['--after', 'after'],
        ['--walk', 'walk'],
        ['--hide-ends-m', 'hideEndsM'],
        ['--gpx', 'gpx'],
        ['--invites', 'invites'],
    ]);
    const options = {};
    for (const arg of args) {
        const [flag, value, excess] = arg.split('=');
        const booleanFlag = switches.get(flag);
        const field = values.get(flag);
        if (excess !== undefined) throw new LocalSessionError(usage);
        if (
            booleanFlag &&
            (value === undefined || (flag === '--cross' && value === '1')) &&
            !Object.hasOwn(options, booleanFlag)
        ) {
            options[booleanFlag] = true;
        } else if (field && value !== undefined && !Object.hasOwn(options, field)) {
            if (field === 'hideEndsM' && !/^\d{1,4}$/.test(value)) throw new LocalSessionError(usage);
            if (field === 'gpx' || field === 'invites') {
                if (!['on', 'off'].includes(value)) throw new LocalSessionError(usage);
                options[field] = value === 'on';
            } else {
                options[field] = field === 'hideEndsM' ? Number(value) : value;
            }
        } else {
            throw new LocalSessionError(usage);
        }
    }
    return options;
}

function id(value) {
    return Number.isSafeInteger(value) && value > 0;
}

function validCut(value) {
    return Number.isSafeInteger(value) && value >= 0 && value <= 2000;
}

function unavailable(response) {
    return response.status === 422 && response.data?.message === 'api.error.friend_unavailable';
}

function unexpected(subject, status) {
    return new LocalSessionError(`Could not check Mark’s ${subject} (HTTP ${status}).`, status);
}

function relationship(row, peer) {
    if (
        !id(row?.id) ||
        row.user?.username !== peer ||
        !['pending', 'accepted'].includes(row.state) ||
        !['incoming', 'outgoing'].includes(row.direction)
    )
        throw unexpected('friendship', 200);
    return { id: row.id, state: row.state === 'accepted' ? 'accepted' : row.direction, direction: row.direction };
}

/** Verify one exact peer and retain only the relationship identity and direction. */
export async function readPeer(request, peer) {
    const { status, data } = await request('/account/friends');
    if (status !== 200 || !Array.isArray(data?.friendships)) throw unexpected('friendships', status);
    const rows = data.friendships.filter((row) => row?.user?.username === peer);
    if (rows.length > 1) throw unexpected('friendship', status);
    return rows.length ? relationship(rows[0], peer) : { state: 'absent' };
}

/** The panel's walking bot answers only verified incoming rows. A cancelled request can wait for the next list. */
export async function acceptMarkRequests(request, signal) {
    const { status, data } = await request('/account/friends');
    if (status !== 200 || !Array.isArray(data?.friendships)) throw unexpected('friendships', status);
    const friends = [];
    for (const row of data.friendships) {
        const peer = row?.user?.username;
        if (typeof peer !== 'string' || !markPeerPattern.test(peer) || peer === markUsername)
            throw unexpected('friendship', status);
        const pair = relationship(row, peer);
        if (pair.state === 'outgoing') continue;
        if (pair.state === 'incoming') {
            signal.throwIfAborted();
            const accepted = await changePair(request, peer, pair, 'accept', undefined, true);
            if (!accepted) continue;
        }
        friends.push(pair.id);
    }
    return friends.sort((a, b) => a - b);
}

async function readBlock(request, peer) {
    const { status, data } = await request('/account/blocks');
    if (status !== 200 || !Array.isArray(data?.blocks)) throw unexpected('blocks', status);
    const rows = data.blocks.filter((row) => row?.user?.username === peer);
    if (rows.length > 1 || (rows.length && !id(rows[0].id))) throw unexpected('block', status);
    return rows[0];
}

async function stale(request, peer, action, attempt) {
    const { state } = await readPeer(request, peer);
    if (attempt) attempt.relationship = state;
    throw new LocalSessionError(
        `Mark could not ${action}. Current relationship: ${state}. Run make mark-status peer=${peer} and retry explicitly.`,
    );
}

async function ask(request, peer, expected, progress) {
    const response = await request('/account/friends/conditional', {
        method: 'POST',
        json: { username: peer, ...(expected && { incoming_id: expected }) },
    });
    if (unavailable(response)) throw new LocalSessionError('The peer is unavailable.');
    if (response.status === 412) return stale(request, peer, 'send the request', progress);
    if (response.status !== 201) throw unexpected('request', response.status);
    const pair = relationship(response.data?.friendship, peer);
    if (pair.state !== (expected ? 'accepted' : 'outgoing') || (expected && pair.id !== expected))
        throw unexpected('request', response.status);
    return pair;
}

async function changePair(request, peer, pair, action, progress, skipGone = false) {
    if (pair.state !== transitions[action].before)
        throw new LocalSessionError(`Mark could not ${action}. Current relationship: ${pair.state}.`);
    const accept = action === 'accept';
    const response = await request(`/account/friends/${pair.id}/conditional${accept ? '/accept' : ''}`, {
        method: accept ? 'POST' : 'DELETE',
        json: { username: peer, ...(!accept && { action }) },
    });
    if (response.status === 412 || response.status === 404)
        return skipGone ? undefined : stale(request, peer, action, progress);
    if (action !== 'accept' && response.status === 204) return { state: 'absent' };
    if (action === 'accept' && response.status === 200) {
        const accepted = relationship(response.data?.friendship, peer);
        if (accepted.id === pair.id && accepted.state === 'accepted') return accepted;
    }
    throw unexpected('friendship change', response.status);
}

function verifiedGrant(grant, status) {
    if (grant === null) return null;
    if (
        typeof grant?.id !== 'string' ||
        !uuidPattern.test(grant.id) ||
        !validCut(grant.hide_ends_m) ||
        typeof grant.gpx !== 'boolean' ||
        typeof grant.version !== 'string' ||
        !/^\d{1,20}$/.test(grant.version)
    )
        throw unexpected('direct share', status);
    return { id: grant.id, hide_ends_m: grant.hide_ends_m, gpx: grant.gpx, version: grant.version };
}

async function shareWalk(action, request, entry, peer, pair, walk, settings = {}, attempt = {}) {
    const fixture = entry.fixtures[walk];
    if (fixture.phase !== 'finished' || fixture.replacing) {
        if (action === 'demo') return 'fixture-unavailable';
        throw new LocalSessionError(
            `That Mark fixture is unavailable. Run make mark-status peer=${peer} to check the walks.`,
        );
    }
    const path = `/account/trips/${fixture.uuid}/friend-share/${pair.id}`;
    const current = await request(`${path}?username=${peer}`);
    if (current.status === 412) return stale(request, peer, 'check the direct share', attempt);
    if (current.status !== 200) throw unexpected('direct share', current.status);
    const grant = verifiedGrant(current.data?.share, current.status);
    if (action === 'demo' && grant) return 'kept';
    if (action === 'withdraw' && !grant) return 'unchanged';
    const hide_ends_m = settings.hideEndsM ?? grant?.hide_ends_m ?? defaults[walk].hide_ends_m;
    const gpx = settings.gpx ?? grant?.gpx ?? defaults[walk].gpx;
    if (action === 'share' && grant?.hide_ends_m === hide_ends_m && grant.gpx === gpx) return 'unchanged';
    const widens = !grant || hide_ends_m < grant.hide_ends_m || (gpx && !grant.gpx);
    if (action !== 'withdraw' && widens && !fixture.revision) {
        if (action === 'demo') return 'fixture-unverified';
        throw new LocalSessionError('This fixture has no verified finish revision for granting access.');
    }
    const json = { username: peer, expected: grant };
    if (action !== 'withdraw') Object.assign(json, { hide_ends_m, gpx, ...(widens && { revision: fixture.revision }) });
    // A missing acknowledgement after this point cannot prove whether the grant was committed.
    attempt.writing = true;
    const response = await request(path, { method: action === 'withdraw' ? 'DELETE' : 'PUT', json });
    attempt.status = response.status;
    if (response.status === 412 || response.status === 404) {
        const observed = await readPeer(request, peer);
        attempt.relationship = observed.state;
        if (observed.state !== 'accepted' || observed.id !== pair.id)
            throw new LocalSessionError(
                `Mark could not change the direct share. Current relationship: ${observed.state}.`,
            );
        if (action === 'demo') return 'grant-refused';
        throw new LocalSessionError('The fixture or direct share changed. Check Mark’s walks and retry explicitly.');
    }
    if (action === 'withdraw' && response.status === 204) return 'withdrawn';
    if (action !== 'withdraw' && response.status === (grant ? 200 : 201)) {
        const made = verifiedGrant(response.data?.share, response.status);
        if (made?.hide_ends_m === hide_ends_m && made.gpx === gpx && (!grant || made.id === grant.id))
            return grant ? 'updated' : 'created';
    }
    throw unexpected('direct share change', response.status);
}

function demoAdvice(error, status) {
    if (error instanceof LocalThrottle) return error.message;
    if (status === 429) return 'HTTP 429. Wait for the rate limit to reset before retrying the demo.';
    if (status === 404) return 'HTTP 404. Check the local build and Mark’s walks before retrying the demo.';
    return 'Check the relationship and direct shares in TurLink before retrying the demo.';
}

function readBadges(badges) {
    const { friend_requests: friendRequests, shared_trips: sharedTrips } = badges ?? {};
    if (![friendRequests, sharedTrips].every((count) => Number.isSafeInteger(count) && count >= 0))
        throw unexpected('badges', 200);
    return { friendRequests, sharedTrips };
}

function readInvites(account) {
    if (typeof account?.invites !== 'boolean') throw unexpected('invite preference', 200);
    return account.invites;
}

async function inbox(request, peer, badges) {
    const matches = new Set();
    const rights = new Map();
    const cursors = new Set();
    let cursor;
    let unseen = 0;
    do {
        const query = new URLSearchParams({ limit: '100', ...(cursor && { cursor }) });
        const { status, data } = await request('/account/trips/shared?' + query);
        if (status !== 200 || !Array.isArray(data?.trips) || data.trips.length > 100)
            throw unexpected('shared trips', status);
        for (const trip of data.trips) {
            if (!markPeerPattern.test(trip?.owner?.username ?? '')) throw unexpected('shared trips', status);
            if (trip.owner.username !== peer || matches.has(trip.uuid)) continue;
            const { start_m: startM, end_m: endM, empty } = trip.cut ?? {};
            if (
                typeof trip.uuid !== 'string' ||
                !uuidPattern.test(trip.uuid) ||
                trip.access !== 'friend' ||
                !validCut(startM) ||
                !validCut(endM) ||
                typeof empty !== 'boolean' ||
                typeof trip.gpx !== 'boolean' ||
                typeof trip.new !== 'boolean'
            )
                throw unexpected('shared trips', status);
            const key = [startM, endM, empty, trip.gpx].join(',');
            if (!rights.has(key)) rights.set(key, { startM, endM, empty, gpx: trip.gpx, count: 0 });
            rights.get(key).count++;
            matches.add(trip.uuid);
            if (trip.new) unseen++;
        }
        cursor = data.next_cursor;
        if (cursor !== undefined) {
            if (
                typeof cursor !== 'string' ||
                !cursor.length ||
                cursor.length > 256 ||
                cursors.has(cursor) ||
                cursors.size >= 99
            )
                throw unexpected('shared trips pagination', status);
            cursors.add(cursor);
        }
    } while (cursor);
    return { matching: matches.size, unseen, rights: [...rights.values()], badges: readBadges(badges) };
}

/** Run a named peer action with a pinned session and the verified fixture reservations. */
export async function markPeer(action, options, request, entry, account, history, progress) {
    const { peer, walk, cross, invites } = options;
    if (action === 'invites') {
        if (readInvites(account) === invites) return { invites, outcome: 'unchanged' };
        const { status, data } = await request('/account/me', {
            method: 'PATCH',
            json: { settings: { accept_friend_requests: invites } },
        });
        if (
            status !== 200 ||
            data?.user?.id !== entry.accountId ||
            data.user.username !== markUsername ||
            data.settings?.accept_friend_requests !== invites
        )
            throw unexpected('invite preference', status);
        return { invites, outcome: 'updated' };
    }

    let pair = await readPeer(request, peer);
    if (progress) progress.relationship = pair.state;
    const result = (outcome, details = {}) => ({ peer, relationship: pair.state, outcome, ...details });
    if (action === 'status') {
        const block = pair.state === 'absent' && (await readBlock(request, peer));
        return result('checked', {
            available: block ? ['unblock'] : available[pair.state],
            invites: readInvites(account),
        });
    }
    if (action === 'inbox') return result('checked', await inbox(request, peer, account.badges));
    if (action === 'seen') {
        if (pair.state !== 'accepted')
            throw new LocalSessionError(
                `Mark could not clear the shared trip badge. Current relationship: ${pair.state}.`,
            );
        const { status } = await request('/account/trips/shared/seen', { method: 'POST' });
        if (status !== 204) throw unexpected('shared trip badge', status);
        return result('seen', { scope: 'account' });
    }
    if (action === 'block' || action === 'unblock') {
        const block = await readBlock(request, peer);
        // A block observed after the friendship read has already ended that relationship.
        if (block) {
            pair = { state: 'absent' };
            if (progress) progress.relationship = pair.state;
        }
        if (action === 'unblock') {
            if (!block) return result('unchanged');
            const response = await request(`/account/blocks/${block.id}/conditional`, {
                method: 'DELETE',
                json: { username: peer },
            });
            if (response.status === 412 || response.status === 404)
                return stale(request, peer, 'unblock the peer', progress);
            if (response.status !== 204) throw unexpected('block change', response.status);
            return result('unblocked');
        }
        if (block) return result('unchanged');
        const expected = pair.id
            ? { id: pair.id, state: pair.state === 'accepted' ? 'accepted' : 'pending', direction: pair.direction }
            : null;
        const response = await request('/account/blocks/conditional', {
            method: 'POST',
            json: { username: peer, expected },
        });
        if (unavailable(response)) throw new LocalSessionError('The peer is unavailable.');
        if (response.status === 412 || response.status === 404) return stale(request, peer, 'block the peer', progress);
        if (
            ![200, 201].includes(response.status) ||
            !id(response.data?.block?.id) ||
            response.data.block.user?.username !== peer
        )
            throw unexpected('block change', response.status);
        pair = { state: 'absent' };
        return result(response.status === 201 ? 'blocked' : 'unchanged');
    }
    if (action === 'request' || action === 'demo') {
        if (cross) {
            if (pair.state !== 'incoming')
                throw new LocalSessionError(`Mark could not cross the request. Current relationship: ${pair.state}.`);
            pair = await ask(request, peer, pair.id, progress);
            return result('accepted');
        }
        const walks = ['loop', 'out-and-back'];
        const shares = {};
        if (action === 'demo') {
            for (const key of walks) {
                const fixture = entry.fixtures[key];
                if (
                    !['finished', 'uploaded'].includes(history[key]) ||
                    fixture?.phase !== 'finished' ||
                    fixture.replacing
                )
                    shares[key] = 'fixture-unavailable';
                else if (pair.state !== 'accepted' && !fixture.revision) shares[key] = 'fixture-unverified';
            }
        }
        const recovery = walks.some((key) => history?.[key] === 'missing')
            ? 'Run make mark-repair for missing walks, then retry the demo.'
            : `Run make mark-status peer=${peer} to check the walks. Review an edited or unverified fixture and its grant in TurLink.`;
        if (pair.state !== 'accepted' && Object.keys(shares).length)
            return result('incomplete', { shares, next: recovery });
        const requestNext = `Accept Mark’s request in TurLink, then run make mark-status peer=${peer} to check the relationship.`;
        if (pair.state === 'absent') {
            pair = await ask(request, peer, undefined, progress);
            const next =
                action === 'demo'
                    ? `Accept Mark’s request in TurLink, then run make mark-demo peer=${peer} again.`
                    : requestNext;
            return result('requested', { next });
        }
        if (action === 'request') {
            if (pair.state === 'incoming')
                throw new LocalSessionError(
                    'Mark has an incoming request. Accept it or use an explicit crossed request.',
                );
            return result('unchanged', {
                next:
                    pair.state === 'outgoing'
                        ? requestNext
                        : `Run make mark-status peer=${peer} to check the relationship.`,
            });
        }
        if (pair.state === 'outgoing')
            return result('waiting', {
                next: `Accept Mark’s request in TurLink, then run make mark-demo peer=${peer} again.`,
            });
        const accepted = pair.state === 'incoming';
        if (accepted) pair = await changePair(request, peer, pair, 'accept', progress);
        const demo = { shares, friendship: accepted ? 'accepted' : 'kept' };
        for (const key of walks) {
            if (shares[key]) continue;
            const attempt = {};
            if (progress) progress.mutation = 'not-sent';
            try {
                shares[key] = await shareWalk('demo', request, entry, peer, pair, key, {}, attempt);
            } catch (error) {
                // Keep the acknowledged steps. Never include raw network errors or response bodies in CLI/MCP output.
                const status = error instanceof LocalSessionError ? error.status : undefined;
                const writeStatus = attempt.status ?? status;
                const refused = writeStatus >= 400 && writeStatus < 500;
                const uncertain = progress ? progress.mutation === 'indeterminate' : attempt.writing && !refused;
                shares[key] = uncertain ? 'indeterminate' : 'pending';
                for (const remaining of walks) shares[remaining] ??= 'pending';
                const next = demoAdvice(error, status);
                return result('incomplete', { ...demo, relationship: attempt.relationship ?? pair.state, next });
            }
        }
        if (Object.values(shares).some((outcome) => !['created', 'kept'].includes(outcome)))
            return result('incomplete', { ...demo, next: recovery });
        return result('ready', demo);
    }
    if (Object.hasOwn(transitions, action)) {
        pair = await changePair(request, peer, pair, action, progress);
        return result(transitions[action].outcome);
    }
    if (pair.state !== 'accepted')
        throw new LocalSessionError(`Mark could not ${action}. Current relationship: ${pair.state}.`);
    return result(await shareWalk(action, request, entry, peer, pair, walk, options, progress), { walk });
}
