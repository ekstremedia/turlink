/** Offer one verified synthetic recording through the ordinary web consent routes. */
import { createHmac, randomUUID } from 'node:crypto';
import { validMarkHash } from './mark-history.mjs';
import { markPeerPattern, markReservationPattern, readPeer } from './mark-peer.mjs';
import { LocalSessionError, markUsername } from './session.mjs';

const fail = (message, status) => new LocalSessionError(message, status);
const number = (value, minimum = 0) => Number.isSafeInteger(value) && value >= minimum;
const path = (walk) => `/account/trips/${walk.uuid}/live`;

/** The refusal of a decision that can be neither retried nor offered from any more. */
export const endedDecision =
    'This decision has ended or changed. Check mark_walk status before making a fresh reoffer-live.';

/** Only a credential reserved before the inserting PUT can be used. */
export function validLiveSecret(secret) {
    return typeof secret === 'string' && /^[a-zA-Z0-9_-]{43}$/.test(secret);
}

/** The pending proof is immutable across retries and tied to the enclosing reservation. */
export function validMarkLive(walk) {
    if (walk.liveSecret !== undefined && !validLiveSecret(walk.liveSecret)) return false;
    const guarded = walk.conflictFence;
    if (
        guarded !== undefined &&
        (!walk.conflict ||
            !number(guarded?.epoch, 1) ||
            !number(guarded.consentEpoch) ||
            guarded.consentEpoch >= guarded.epoch ||
            guarded.generation !== walk.generation)
    )
        return false;
    if (walk.live === undefined) return true;
    const {
        peer,
        friends,
        previousConfirmation,
        confirmation,
        proof,
        priorConsentEpoch,
        friendshipId,
        stopping,
        after,
        resolved,
        resolvedEpoch,
        resolvedConsentEpoch,
        fence,
        by,
        made,
        stopBy,
        shared,
    } = walk.live ?? {};
    return (
        [by, stopBy].every((id) => id === undefined || number(id, 1)) &&
        [made, shared].every((flag) => flag === undefined || flag === true) &&
        validLiveSecret(walk.liveSecret) &&
        (friends === undefined
            ? typeof peer === 'string' && markPeerPattern.test(peer) && peer !== markUsername
            : peer === undefined &&
              friendshipId === undefined &&
              Array.isArray(friends) &&
              friends.length > 0 &&
              friends.every((id, index) => number(id, 1) && (!index || id > friends[index - 1]))) &&
        (previousConfirmation === undefined ||
            (friends !== undefined &&
                typeof previousConfirmation === 'string' &&
                markReservationPattern.test(previousConfirmation))) &&
        typeof confirmation === 'string' &&
        markReservationPattern.test(confirmation) &&
        validMarkHash(proof?.generation) &&
        proof.generation === walk.generation &&
        validMarkHash(proof.revision) &&
        validMarkHash(proof.version) &&
        number(proof.epoch) &&
        proof.epoch < Number.MAX_SAFE_INTEGER &&
        (priorConsentEpoch === undefined || (number(priorConsentEpoch) && priorConsentEpoch <= proof.epoch)) &&
        number(proof.next_seq, 1) &&
        proof.next_seq <= 2300 &&
        (friendshipId === undefined || number(friendshipId, 1)) &&
        [after, resolved].every(
            (id) => id === undefined || (typeof id === 'string' && markReservationPattern.test(id)),
        ) &&
        (resolved === undefined
            ? resolvedEpoch === undefined && resolvedConsentEpoch === undefined
            : number(resolvedEpoch) && number(resolvedConsentEpoch) && resolvedConsentEpoch <= resolvedEpoch) &&
        (stopping === undefined || stopping === true) &&
        (fence === undefined ||
            (stopping &&
                fence?.generation === walk.generation &&
                number(fence.epoch) &&
                number(fence.consentEpoch) &&
                fence.consentEpoch <= fence.epoch))
    );
}

async function audience(walk, request) {
    const { status, data } = await request(path(walk));
    if ([404, 412].includes(status)) return;
    if (
        status !== 200 ||
        !validMarkHash(data?.generation) ||
        !validMarkHash(data.version) ||
        !number(data.epoch) ||
        !number(data.consent_epoch) ||
        data.consent_epoch > data.epoch ||
        !number(data.pulse) ||
        !number(data.server_ms, 1) ||
        ![data.source_until_ms, data.grant_until_ms].every((value) => value === null || number(value, 1)) ||
        typeof data.active !== 'boolean' ||
        !Array.isArray(data.audience) ||
        !data.audience.every((row) => number(row?.id, 1) && ['pending', 'accepted'].includes(row.state))
    )
        throw fail(`Could not verify Mark’s live audience (HTTP ${status}).`, status);
    return data;
}

function proof(walk, state) {
    return {
        generation: walk.generation,
        revision: walk.revision,
        next_seq: walk.nextSeq,
        epoch: state.epoch,
        version: state.version,
    };
}

function confirmation(walk, fields) {
    return {
        ...fields,
        live_secret: walk.liveSecret,
        share_from_start: true,
        eligible: `0-${fields.next_seq - 1}`,
        confirmation: walk.live.confirmation,
    };
}

function sameOffer(walk, state) {
    return state?.generation === walk.generation && state.consent_epoch === walk.live.proof.epoch + 1;
}

// The server has taken this offer: the fact outlives its decline, its withdrawal and the walk itself.
function offerMade(walk, save) {
    if (walk.live.made) return;
    walk.live.made = true;
    save();
}

// A reply that was lost says nothing of what was done. The source does, if it can be asked.
async function lookForOffer(walk, request, save) {
    const state = await audience(walk, request).catch(() => undefined);
    if (sameOffer(walk, state)) offerMade(walk, save);
}

// A decline removes the grant without advancing the epoch. The receipt still identifies the operation.
function retiredOffer(walk, state) {
    const live = walk.live;
    return live && !live.resolved && sameOffer(walk, state) && emptySuccessor(live.proof, state);
}

// An empty Stop may advance an uncommitted request or a previously resolved decision.
function stoppedWithoutNewConsent(live, state) {
    if (!live || (!live.resolved && live.friendshipId)) return false;
    const { generation, epoch } = live.proof;
    const prior = live.resolvedConsentEpoch ?? live.priorConsentEpoch ?? (epoch === 0 ? 0 : undefined);
    return state.consent_epoch === prior && emptySuccessor({ generation, epoch: live.resolvedEpoch ?? epoch }, state);
}

function emptySuccessor(fence, state) {
    return (
        state.generation === fence.generation && !state.audience.length && !state.active && state.epoch > fence.epoch
    );
}

function exactAudience(state, pair) {
    return (
        state.audience.length === 1 &&
        state.audience[0].id === pair.id &&
        ((pair.state === 'outgoing' && state.audience[0].state === 'pending') ||
            (pair.state === 'accepted' && state.audience[0].state === 'accepted'))
    );
}

// A restored snapshot must reach the same immutable server receipt even if the name or prefix changed.
// Derive separate private and public IDs from the random reservation secret in the accepted UUID format.
function decisionId(walk, domain, predecessor) {
    const hex = createHmac('sha256', walk.liveSecret)
        .update(`mark-live/${walk.uuid}/${domain}/${predecessor ?? 'first'}`)
        .digest('hex');
    const variant = (8 | (Number.parseInt(hex[16], 16) & 3)).toString(16);
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

function resolveOffer(walk, epoch, consentEpoch, save) {
    const live = walk.live;
    delete live.stopping;
    delete live.fence;
    // Nothing was seen to stop: the log is owed nothing.
    if (!live.shared) delete live.stopBy;
    // A guarded Stop retires even a replacement that never reached the server.
    live.resolved = decisionId(walk, 'after', `${live.confirmation}/${epoch}/${consentEpoch}`);
    live.resolvedEpoch = epoch;
    live.resolvedConsentEpoch = consentEpoch;
    save();
}

function current(walk, state, id) {
    return sameOffer(walk, state) && state.active && state.audience.length === 1 && state.audience[0].id === id;
}

async function withdrawRequest(walk, request, save) {
    await stopMarkLive(walk, request, save);
    return { peer: walk.live.peer, outcome: 'withdrawn', liveOffer: 'resolved', mutation: 'confirmed' };
}

/**
 * Retry the saved request, or replace exactly the resolved decision the operator selected. `sending` hears which
 * decision is about to be confirmed, and whether that had happened before: read under the caller's lock, so that
 * the administrators' panel announces only what its own press did. It answers the administrator to log the offer
 * for, when it is the panel that asks (`live.by`, kept until the offer is known to have been made).
 */
export async function requestMarkLive(walk, peer, request, save, after, sending) {
    const existing = walk.live;
    const fresh = after !== undefined && existing?.resolved === after;
    if (!fresh && (existing?.after !== after || existing?.resolved)) throw fail(endedDecision);
    if (existing?.stopping || (!fresh && existing && existing.peer !== peer))
        throw fail('Stop sharing this walk before making another live offer.');

    const state = await audience(walk, request);
    if (!state || state.generation !== walk.generation || (!existing && state.epoch !== 0))
        throw fail('This reservation has no verified original live source. Restore the saved walk or finish it.');
    if (fresh && (existing.resolvedEpoch !== state.epoch || existing.resolvedConsentEpoch !== state.consent_epoch))
        throw fail(
            'A later live decision superseded this reservation. Restore the latest state before offering access.',
        );
    const retry = !fresh && existing;
    // The source may show an offer whose reply an earlier press lost: it is that press's, whoever presses now.
    if (retry && sameOffer(walk, state)) offerMade(walk, save);
    if (retry && (retiredOffer(walk, state) || stoppedWithoutNewConsent(existing, state)))
        return withdrawRequest(walk, request, save);
    const pair = await readPeer(request, peer);
    const observed = proof(walk, state);
    const unchanged =
        pair.state === 'absent' &&
        !state.audience.length &&
        (!retry || Object.keys(observed).every((key) => observed[key] === existing.proof[key]));
    const committed = retry && current(walk, state, pair.id);
    // Decline can remove even an expired grant during the peer read. Withdrawal rechecks the source.
    if (retry && sameOffer(walk, state) && !committed) return withdrawRequest(walk, request, save);
    if (!unchanged && !committed)
        throw fail(
            retry || pair.state === 'absent'
                ? 'The friendship or live offer changed. Check status and stop the saved offer before trying again.'
                : 'A live offer needs a new request. Cancel the request or remove the friendship first.',
        );
    if (retry && existing.friendshipId !== undefined && (!committed || existing.friendshipId !== pair.id))
        throw fail('The original friendship or live offer ended. Stop the saved offer before trying again.');
    if (!retry) {
        walk.live = {
            peer,
            after,
            confirmation: decisionId(walk, 'offer', after),
            proof: observed,
            priorConsentEpoch: state.consent_epoch,
        };
        save();
    }
    const unconfirmed = walk.live.friendshipId === undefined;
    const by = sending?.({ confirmation: walk.live.confirmation, unconfirmed });
    if (by && unconfirmed && !walk.live.made) {
        walk.live.by = by;
        save();
    }
    return confirmRequest(walk, request, save);
}

/** A panel grant replaces only this driver's own audience, never a later decision on another device. */
export async function shareMarkLive(walk, friends, request, save) {
    const prior = walk.live;
    const state = await audience(walk, request);
    if (!state || state.generation !== walk.generation) return;
    if (prior) {
        if (!sameOffer(walk, state) || state.epoch !== state.consent_epoch) return;
        if (!state.active && (!prior.friends || state.audience.length)) return;
        const current = new Set(friends);
        if (state.audience.some((row) => row.state !== 'accepted' || !current.has(row.id))) return;
    } else if (state.epoch !== 0 || state.audience.length) return;

    // Before PUT, remember both possible confirmations so Stop also works after a lost response.
    const live = {
        friends,
        proof: proof(walk, state),
        priorConsentEpoch: state.consent_epoch,
        previousConfirmation: prior?.confirmation,
        confirmation: randomUUID(),
    };
    walk.live = live;
    save();
    const { status } = await request(path(walk), {
        method: 'PUT',
        json: { ...confirmation(walk, live.proof), mode: 'all', friends },
    });
    if (status === 412) {
        // A friend arrived or left during the read. The next step will use a fresh list.
        walk.live = prior;
        save();
        return;
    }
    if (status !== 200) throw fail(`Could not share Mark’s walk (HTTP ${status}).`, status);
    delete live.previousConfirmation;
    offerMade(walk, save);
}

function postSavedRequest(walk, request) {
    const { proof, peer, confirmation: operation } = walk.live;
    return request(path(walk) + '/requests', {
        method: 'POST',
        json: { ...confirmation(walk, proof), username: peer, operation },
    });
}

// At a retired epoch the exact request can only recover its immutable receipt.
async function verifyRetiredRequest(walk, request, save) {
    if (walk.live.friendshipId || walk.live.friends) return;
    const { status, data } = await postSavedRequest(walk, request);
    if (status !== 201 || !number(data?.friendship_id, 1))
        throw fail('Could not verify the original request after withdrawal. Restore the latest reservation.', status);
    walk.live.friendshipId = data.friendship_id;
    offerMade(walk, save);
}

async function confirmRequest(walk, request, save) {
    const live = walk.live;
    const { peer } = live;
    let id = live.friendshipId;
    if (id === undefined) {
        const { status, data } = await postSavedRequest(walk, request).catch(async (error) => {
            await lookForOffer(walk, request, save);
            throw error;
        });
        if (status === 412 || (status === 422 && data?.message === 'api.error.friend_unavailable')) {
            const latest = await audience(walk, request);
            if (
                !latest ||
                latest.generation !== walk.generation ||
                latest.audience.length ||
                latest.epoch !== live.proof.epoch
            )
                throw fail(
                    'Could not verify the refused offer. Restore the saved reservation and use stop-sharing.',
                    status,
                );
            resolveOffer(walk, live.proof.epoch, latest.consent_epoch, save);
            throw fail(
                status === 412
                    ? 'The request was refused. Check status before a fresh offer.'
                    : 'The peer is unavailable.',
                status,
            );
        }
        if (status !== 201 || !number(data?.friendship_id, 1)) {
            await lookForOffer(walk, request, save);
            throw fail(
                `Could not confirm Mark’s live request (HTTP ${status}). Retry this exact request or stop sharing.`,
                status,
            );
        }
        id = data.friendship_id;
        offerMade(walk, save);
    }
    const state = await audience(walk, request);
    const pair = await readPeer(request, peer);
    // The friendship can advance from pending to accepted between the two reads.
    const latest = current(walk, state, id) && !exactAudience(state, pair) ? await audience(walk, request) : state;
    // The immutable receipt already proves this operation even if the grant disappeared during verification.
    live.friendshipId = id;
    if (pair.id !== id || !current(walk, latest, id) || !exactAudience(latest, pair))
        return withdrawRequest(walk, request, save);
    save();
    return { peer, relationship: pair.state, outcome: 'requested', liveOffer: 'confirmed' };
}

/**
 * Serialize a withdrawal with the exact source before a new upload or abandonment. Answers whether there was
 * anything to stop: someone who could see the walk or was asked to, seen by this call or by one that left the stop
 * unfinished. `by` is the administrator pressing Stop sharing, whom the log is owed once the stop is confirmed.
 */
export async function stopMarkLive(walk, request, save, { conflict = false, abandon = false, by } = {}) {
    if (conflict && !walk.liveSecret) return false;
    const live = walk.live;
    let found = Boolean(live?.stopping && live.shared);
    if (live && (!conflict || !live.resolved)) {
        if (!live.stopping) {
            delete live.shared;
            delete live.stopBy;
        }
        // The first press that saw someone to stop keeps the stop. A withdrawal no press began is this one's.
        if (by && !(live.stopBy && live.shared)) live.stopBy = by;
        live.stopping = true;
        save();
    }
    for (let attempt = 0; attempt < 2; attempt++) {
        const state = await audience(walk, request);
        if (!state) {
            // Missing or finished trips have no live source and cannot accept a delayed request.
            if (live && !abandon) resolveOffer(walk, live.proof.epoch, 0, save);
            return found;
        }
        if (live && !live.resolved && sameOffer(walk, state)) offerMade(walk, save);
        if (state.audience.length) {
            found = true;
            if (live && !live.shared) {
                live.shared = true;
                save();
            }
        }
        if (!walk.generation)
            throw fail(
                'Cannot verify the original generation. Restore the acknowledged reservation before continuing.',
            );
        // A replaced row cannot accept an offer for the old generation. Never touch its audience.
        if (state.generation !== walk.generation && (conflict || abandon)) return found;
        const matches = live && !live.resolved && sameOffer(walk, state) && state.epoch === live.proof.epoch + 1;
        const previous =
            live?.previousConfirmation &&
            state.epoch === live.proof.epoch &&
            state.consent_epoch === live.priorConsentEpoch;
        if (state.generation !== walk.generation || (!matches && !previous && state.audience.length))
            throw fail(
                'Cannot verify this audience with the saved decision. Restore the latest verified reservation and use stop-sharing. Otherwise stop the driver and wait for expiry, up to 60 seconds after the last renewal.',
            );
        const guarded = walk.conflictFence;
        if (
            conflict &&
            guarded?.generation === state.generation &&
            guarded.epoch === state.epoch &&
            guarded.consentEpoch === state.consent_epoch &&
            !state.audience.length
        )
            return found;

        // Concurrent empty withdrawals may advance several epochs without changing consent.
        // Abandon always fences the current epoch because the reservation is about to disappear.
        const pending = live?.fence;
        if (!abandon && pending && emptySuccessor(pending, state) && state.consent_epoch === pending.consentEpoch) {
            if (conflict && walk.conflict) walk.conflictFence = { ...pending, epoch: state.epoch };
            resolveOffer(walk, state.epoch, state.consent_epoch, save);
            return found;
        }
        // The app can stop this grant even before the recorder receives its acknowledgement.
        const withdrawn = retiredOffer(walk, state);
        if (withdrawn && !conflict && !abandon) await verifyRetiredRequest(walk, request, save);
        const stale =
            live &&
            !matches &&
            !withdrawn &&
            !stoppedWithoutNewConsent(live, state) &&
            (state.epoch !== (live.resolvedEpoch ?? live.proof.epoch) ||
                (live.resolved && state.consent_epoch !== live.resolvedConsentEpoch));
        if (stale && !abandon && !conflict)
            throw fail('Cannot reconcile the saved withdrawal with later consent. Restore the latest reservation.');

        // An empty read can precede a delayed commit, even when a restored snapshot has no local proof.
        const fence = { generation: state.generation, epoch: state.epoch, consentEpoch: state.consent_epoch };
        if (live && !abandon && !stale) {
            live.stopping = true;
            live.fence = fence;
            save();
        }
        const { status } = await request(path(walk), {
            method: 'DELETE',
            json: {
                generation: walk.generation,
                epoch: state.epoch,
                ...(matches && { confirmation: live.confirmation }),
                ...(previous && { confirmation: live.previousConfirmation }),
            },
        });
        if (status === 204 || status === 404) {
            // A 204 also covers another Stop winning first. Only the current source proves the successor.
            const latest = status === 204 ? await audience(walk, request) : undefined;
            if (latest) {
                if (!emptySuccessor(fence, latest))
                    throw fail('Could not verify the withdrawn audience. Retry stop-sharing.');
                if (latest.consent_epoch !== fence.consentEpoch) {
                    if (!retiredOffer(walk, latest))
                        throw fail('Later consent replaced the saved offer. Restore the latest reservation.');
                    await verifyRetiredRequest(walk, request, save);
                }
                if (conflict && walk.conflict)
                    walk.conflictFence = {
                        generation: latest.generation,
                        epoch: latest.epoch,
                        consentEpoch: latest.consent_epoch,
                    };
            }
            if (live && !abandon && !stale)
                resolveOffer(walk, latest?.epoch ?? live.proof.epoch, latest?.consent_epoch ?? 0, save);
            else if (conflict && walk.conflict) save();
            return found;
        }
        if (status !== 412 || !live || live.resolved || attempt === 1)
            throw fail(`Could not verify that Mark stopped sharing (HTTP ${status}). Retry stop-sharing.`, status);
    }
}

/** Renew only the already confirmed audience of this source, before sending its next batch. */
export async function markLiveEpoch(walk, request, save, renew = true) {
    const live = walk.live;
    // No epoch: a withdrawn offer is not renewed.
    const withdraw = async () => {
        await stopMarkLive(walk, request, save);
    };
    if (live?.stopping) return withdraw();
    if (!live || live.resolved) return;
    let state = await audience(walk, request);
    if (!live.friends && live.friendshipId === undefined) {
        // Never advance an uncertain prefix. Replay only at a retired epoch, otherwise fence the POST.
        if (!sameOffer(walk, state) || !state.active || !state.audience.length) return withdraw();
        await confirmRequest(walk, request, save);
        if (live.resolved) return;
        state = await audience(walk, request);
    }
    const id = live.friendshipId;
    for (let attempt = 0; attempt < 2; attempt++) {
        if (live.friends) {
            // Removal can shrink the audience. Never renew a different publication or a withdrawn member.
            if (!sameOffer(walk, state) || state.epoch !== state.consent_epoch) return withdraw();
            // Removing the last friendship cascades to its grant. Only an explicit Stop advances the epoch.
            if (!state.audience.length) return;
            const confirmed = new Set(live.friends);
            if (!state.active || !state.audience.every((row) => row.state === 'accepted' && confirmed.has(row.id)))
                return withdraw();
            offerMade(walk, save);
        } else if (!current(walk, state, id)) return withdraw();
        if (!renew || state.source_until_ms - state.server_ms > 40_000) return state.consent_epoch;
        if (!live.friends) {
            const pair = await readPeer(request, live.peer);
            if (pair.id !== id) return withdraw();
            if (!exactAudience(state, pair)) {
                state = await audience(walk, request);
                if (!current(walk, state, id) || !exactAudience(state, pair)) return withdraw();
            }
        }
        const { status } = await request(path(walk) + '/lease', {
            method: 'POST',
            json: { ...confirmation(walk, proof(walk, state)), pulse: state.pulse },
        });
        if (status === 200) return state.consent_epoch;
        if (status !== 412)
            throw fail(`Could not renew Mark’s live offer (HTTP ${status}). Check the walk and retry.`, status);
        // A concurrent acceptance changes the audience version. Recheck both reads before retrying.
        const latest = await audience(walk, request);
        if (!latest || (latest.pulse === state.pulse && latest.version === state.version)) return withdraw();
        state = latest;
    }
    throw fail('The live audience is changing. Check status and retry before moving on.');
}
