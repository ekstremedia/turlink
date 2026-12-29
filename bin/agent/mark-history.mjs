/** Upload, inspect and replace Mark's recorded fixtures through the verified owner's trip API. */
import { randomUUID } from 'node:crypto';
import { markFixes, markRoute, markWalks } from './mark-route.mjs';
import { LocalSessionError } from './session.mjs';

const batchSize = 500;
const maxPoints = 2300;
const activePhases = ['creating', 'uploading', 'finishing'];
const phases = [...activePhases, 'finished', 'edited', 'missing'];
const hashPattern = /^[0-9a-f]{64}$/;

/** The private state has one reservation for each of these fixture keys. */
export const markWalkKeys = Object.keys(markWalks);

/** Validate values used to recognize or replace a managed reservation after interruption. */
export function validMarkProgress(fixture, validUuid) {
    const { phase, revision, generation, pendingThrough, replacing, nextSeq } = fixture;
    return (
        nextSeq <= maxPoints &&
        (phase === undefined || phases.includes(phase)) &&
        (revision === undefined ||
            (['uploading', 'finishing', 'finished'].includes(phase) && validMarkHash(revision))) &&
        (replacing === undefined || (phase === 'finished' && revision && validUuid(replacing.uuid))) &&
        (generation === undefined || validMarkHash(generation)) &&
        (pendingThrough === undefined ||
            (phase === 'uploading' &&
                Number.isSafeInteger(pendingThrough) &&
                pendingThrough > nextSeq &&
                pendingThrough <= Math.min(maxPoints, nextSeq + batchSize))) &&
        (phase !== 'finished' || nextSeq > 0)
    );
}

/** A route fingerprint and a server revision are both lower-case SHA-256 values. */
export function validMarkHash(value) {
    return typeof value === 'string' && hashPattern.test(value);
}

/** A reset may act only on the candidates it previewed in this verified account. */
export function validMarkReset(reset, fixtures) {
    if (reset === undefined) return !Object.values(fixtures).some((fixture) => fixture.replacing);
    if (
        !reset ||
        !validMarkHash(reset.routeHash) ||
        (reset.applying !== undefined && reset.applying !== true) ||
        !reset.candidates ||
        typeof reset.candidates !== 'object' ||
        Array.isArray(reset.candidates)
    )
        return false;
    return (
        Object.entries(reset.candidates).every(([key, approved]) => {
            const fixture = fixtures[key];
            return (
                markWalkKeys.includes(key) &&
                approved &&
                validMarkHash(approved.revision) &&
                fixture.uuid === approved.uuid &&
                fixture.revision === approved.revision &&
                (!fixture.replacing || reset.applying === true)
            );
        }) && markWalkKeys.every((key) => !fixtures[key].replacing || reset.candidates[key])
    );
}

/** An interrupted upload still needs its original route until it is settled. */
export function hasActiveMarkWalks(entry) {
    return markWalkKeys.some((key) => activePhases.includes(entry.fixtures[key].phase));
}

/** Reserve a fresh UUID and pin the clock before sending a create request. */
export function reserveMarkWalk(reservedAt) {
    return { uuid: randomUUID(), reservedAt, nextSeq: 0 };
}

function unexpected(status) {
    return new LocalSessionError(
        `Could not verify Mark’s fixture (HTTP ${status}). Run make mark again to check progress.`,
    );
}

function verifyTrip(trip, fixture) {
    if (
        trip?.access !== 'owner' ||
        trip.uuid !== fixture.uuid ||
        trip.activity !== 'walking' ||
        !Number.isSafeInteger(trip.started_at_ms) ||
        ('ended_at_ms' in trip && !Number.isSafeInteger(trip.ended_at_ms)) ||
        !Number.isSafeInteger(trip.totals?.point_count) ||
        trip.totals.point_count < 0 ||
        !Number.isSafeInteger(trip.next_seq) ||
        trip.next_seq < trip.totals.point_count
    )
        throw unexpected(200);
    return trip;
}

function unsupportedGuards() {
    return new LocalSessionError(
        'This build does not support guarded fixture uploads. Rebuild the local app and retry.',
    );
}

function requireUploadGuards(data, snapshot) {
    // Older builds may answer 200 while ignoring part or all of the guarded read.
    if (
        !validMarkHash(data?.revision) ||
        !validMarkHash(data.generation) ||
        typeof data.pristine_upload !== 'boolean' ||
        (snapshot &&
            (typeof data.has_sensors !== 'boolean' ||
                !Number.isSafeInteger(data.track?.count) ||
                !['seq', 't', 'lat', 'lon', 'ele', 'starts'].every((key) => Array.isArray(data.track[key]))))
    )
        throw unsupportedGuards();
}

function trackMatches(track, points, count) {
    if (track.count !== count) return false;
    const breaks = [];
    for (let i = 0; i < count; i++) {
        const point = points.at(i);
        if (point.new_segment) breaks.push(i);
        if (
            track.seq[i] !== i ||
            track.t[i] !== point.t ||
            !['lat', 'lon', 'ele'].every(
                (key) => typeof track[key][i] === 'number' && Math.abs(track[key][i] - point[key]) < 0.00000001,
            )
        )
            return false;
    }
    return breaks.length === track.starts.length && breaks.every((at, index) => track.starts[index] === at);
}

function markEdited(trip, points) {
    return (
        trip.started_at_ms !== points.at(0).t ||
        trip.utc_offset_s !== 0 ||
        trip.next_seq > points.length ||
        trip.totals.point_count !== trip.next_seq
    );
}

function endMatches(trip, name, points) {
    return trip.name === name && trip.next_seq === points.length && trip.ended_at_ms === points.at(-1).t;
}

async function inspectFixture(request, fixture, prefixLimit) {
    const query = prefixLimit ? `fields=seq&revision=1&max_points=${Math.max(2, prefixLimit)}` : 'max_points=2';
    const { status, data } = await request(`/account/trips/${fixture.uuid}?${query}`);
    if (status === 404) return null;
    if (prefixLimit && status === 412) return { oversized: true };
    if (status !== 200) throw unexpected(status);
    if (prefixLimit) requireUploadGuards(data, true);
    return { ...data, trip: verifyTrip(data?.trip, fixture) };
}

async function invalidWrite(request, fixture, status) {
    if (status === 412) return 'edited';
    if (status === 404) {
        if (!(await inspectFixture(request, fixture))) return 'missing';
        throw unsupportedGuards();
    }
    throw unexpected(status);
}

function reconcileUpload(found, fixture, points) {
    const observed = found.trip.next_seq;
    // A reserved UUID with no create acknowledgement can recover only its intact, empty trip.
    const sameRow = fixture.generation
        ? found.generation === fixture.generation
        : fixture.phase === 'creating' && observed === 0;
    return (
        sameRow &&
        found.pristine_upload === true &&
        !markEdited(found.trip, points) &&
        trackMatches(found.track, points, observed) &&
        (observed <= fixture.nextSeq || observed <= (fixture.pendingThrough ?? fixture.nextSeq)) &&
        (observed !== fixture.nextSeq || !fixture.revision || found.revision === fixture.revision)
    );
}

/** Verify the active reservation's saved point prefix and guarded revision without sending writes. */
export async function inspectMarkTrack(request, fixture, points, name) {
    const found = await inspectFixture(request, fixture, points.length);
    if (!found) return { outcome: 'missing' };
    if (found.oversized || found.has_sensors !== false) return { outcome: 'edited' };
    if (found.trip.ended_at_ms !== undefined)
        return { outcome: finishedUploadMatches(found, fixture, name, points) ? 'finished' : 'edited' };
    const summary = await request('/account/trips/' + fixture.uuid + '/unshared');
    if (summary.status === 404) return { outcome: 'missing' };
    if (
        summary.status !== 200 ||
        typeof summary.data?.has_shares !== 'boolean' ||
        !validMarkHash(summary.data?.revision)
    )
        throw unsupportedGuards();
    if (summary.data.revision !== found.revision)
        throw new LocalSessionError('The trip changed during verification. Retry the read before recovering.');
    if (summary.data.has_shares || !reconcileUpload(found, fixture, points)) return { outcome: 'edited' };
    return { outcome: 'open', generation: found.generation, revision: found.revision, nextSeq: found.trip.next_seq };
}

function finishedUploadMatches(found, fixture, name, points) {
    return (
        fixture.phase === 'finishing' &&
        found.generation === fixture.generation &&
        endMatches(found.trip, name, points) &&
        !markEdited(found.trip, points) &&
        trackMatches(found.track, points, found.trip.next_seq)
    );
}

async function uploadFixture(request, key, fixture, route, save, metrics) {
    // Completed fixtures need only an ownership/existence read. Manual changes are left in place.
    if (['finished', 'edited', 'missing'].includes(fixture.phase)) {
        const found = await inspectSummary(request, fixture);
        if (!found) return 'missing';
        return found.trip.ended_at_ms !== undefined ? 'finished' : 'edited';
    }
    const points = markFixes(key, route.loop, fixture.reservedAt, route.core);
    return uploadMarkTrack(request, fixture, points, markWalks[key].name, save, metrics);
}

/** Upload a pinned prefix with the same revision and recovery checks used for fixture history. */
export async function uploadMarkTrack(
    request,
    fixture,
    points,
    name,
    save,
    metrics,
    { finish = true, cached = false, liveSecret, liveEpoch } = {},
) {
    const path = '/account/trips/' + fixture.uuid;

    // A confirmed guarded revision is sufficient for a new batch. Recover uncertain writes from the exact prefix.
    let found;
    const confirmed = cached && fixture.phase === 'uploading' && !fixture.pendingThrough;
    if (!confirmed) {
        if (fixture.phase) {
            found = await inspectFixture(request, fixture, points.length);
            if (found && (found.oversized || found.has_sensors !== false)) return 'edited';
            if (found === null && fixture.phase !== 'creating') return 'missing';
        } else if (fixture.nextSeq !== 0) {
            // An early version could reserve UUIDs but never sent points. A legacy watermark cannot prove ownership.
            return 'edited';
        }

        if (!found) {
            fixture.phase = 'creating';
            save();
            const { status, data } = await request(path + '?revision=1', {
                method: 'PUT',
                json: {
                    started_at_ms: points.at(0).t,
                    activity: 'walking',
                    ...(liveSecret && { live_secret: liveSecret }),
                },
            }).catch((error) => {
                // A broken body cannot undo the server's explicit statement that this UUID already existed.
                if (error instanceof LocalSessionError && error.status === 200) return { status: 200 };
                throw error;
            });
            if (status === 404) {
                fixture.phase = 'missing';
                save();
                return 'missing';
            }
            // An explicit replay response proves this request did not create the trip. Never adopt it.
            if (status === 200) {
                fixture.phase = 'edited';
                save();
                return 'edited';
            }
            if (status !== 201) throw unexpected(status);
            requireUploadGuards(data, false);
            const trip = verifyTrip(data?.trip, fixture);
            if (trip.next_seq > 0 || trip.name !== undefined || trip.ended_at_ms !== undefined) return 'edited';
            found = { ...data, trip, track: { count: 0, seq: [], t: [], lat: [], lon: [], ele: [], starts: [] } };
        }

        if (found.trip.ended_at_ms !== undefined) {
            if (!finishedUploadMatches(found, fixture, name, points)) return 'edited';
            fixture.phase = 'finished';
            // This GET cannot prove which revision came from our interrupted PATCH.
            delete fixture.revision;
            save();
            return 'finished';
        }
        if (!reconcileUpload(found, fixture, points)) return 'edited';

        fixture.phase = 'uploading';
        fixture.nextSeq = found.trip.next_seq;
        fixture.revision = found.revision;
        fixture.generation = found.generation;
        delete fixture.pendingThrough;
        save();
    }

    let retriedConflict = false;
    while (fixture.nextSeq < points.length) {
        const from = fixture.nextSeq;
        const batch = points.slice(from, from + batchSize);
        fixture.pendingThrough = from + batch.length;
        save();
        metrics.pointsSent += batch.length;
        const { status, data } = await request(path + '/unshared/points?revision=' + fixture.revision, {
            method: 'POST',
            json: {
                points: batch,
                ...(liveSecret && { live_secret: liveSecret, live_revision: fixture.revision }),
                ...(liveEpoch !== undefined && { live_epoch: liveEpoch }),
            },
        });
        if (status === 409) {
            if (
                data?.message !== 'api.error.trip_seq_gap' ||
                !Number.isSafeInteger(data.next_seq) ||
                data.next_seq < 0 ||
                data.next_seq === from ||
                retriedConflict
            )
                throw unexpected(status);
            const synced = await inspectFixture(request, fixture, points.length);
            if (!synced) return 'missing';
            if (synced.oversized || synced.has_sensors !== false) return 'edited';
            if (synced.trip.next_seq === from || !reconcileUpload(synced, fixture, points)) return 'edited';
            fixture.nextSeq = synced.trip.next_seq;
            fixture.revision = synced.revision;
            retriedConflict = true;
        } else {
            if (status !== 200) return invalidWrite(request, fixture, status);
            if (!validMarkHash(data?.revision)) throw unsupportedGuards();
            if (data.accepted !== batch.length || data.next_seq !== from + batch.length) throw unexpected(status);
            fixture.nextSeq = data.next_seq;
            fixture.revision = data.revision;
            retriedConflict = false;
        }
        delete fixture.pendingThrough;
        save();
    }

    if (!finish) return 'uploaded';
    fixture.phase = 'finishing';
    save();
    const { status, data } = await request(
        path + '/unshared?revision=' + fixture.revision + '&next_seq=' + fixture.nextSeq,
        { method: 'PATCH', json: { name, ended_at_ms: points.at(-1).t } },
    );
    if (status !== 200) return invalidWrite(request, fixture, status);
    if (!validMarkHash(data?.revision)) throw unsupportedGuards();
    const ended = verifyTrip(data.trip, fixture);
    if (!endMatches(ended, name, points) || ended.totals.point_count !== points.length) throw unexpected(status);
    fixture.phase = 'finished';
    fixture.revision = data.revision;
    save();
    return 'uploaded';
}

async function inspectSummary(request, fixture) {
    const { status, data } = await request(`/account/trips/${fixture.uuid}/unshared`);
    // An earlier app binary could answer 404 for the entire subresource.
    if (status === 404) return inspectFixture(request, fixture);
    if (status !== 200) throw unexpected(status);
    if (!validMarkHash(data?.revision) || typeof data.has_shares !== 'boolean') throw unsupportedGuards();
    return { ...data, trip: verifyTrip(data.trip, fixture) };
}

async function planReset(request, fixture, preview) {
    if (fixture.phase === undefined && fixture.nextSeq === 0) return 'reserved';
    const found = await inspectSummary(request, fixture);
    if (found === null) return 'missing';
    if (found.has_shares === true) return 'shared';
    if (found.has_shares !== false || !validMarkHash(found.revision)) {
        // An older server cannot invalidate an approval made against a guarded summary.
        if (preview) throw unsupportedGuards();
        return 'guard-unavailable';
    }
    if (fixture.phase !== 'finished' || found.revision !== fixture.revision) return 'edited-or-incomplete';
    return 'replace';
}

async function replaceFixture(request, entry, key, save) {
    const fixture = entry.fixtures[key];
    const approved = entry.reset.candidates[key];
    const response = await request(`/account/trips/${approved.uuid}/unshared`, {
        method: 'DELETE',
        json: { revision: approved.revision },
    });
    if (response.status === 404 && (await inspectFixture(request, fixture)) !== null)
        throw new LocalSessionError('This build does not support safe fixture reset. Rebuild the local app and retry.');
    if (![204, 404, 412].includes(response.status)) throw unexpected(response.status);
    if (response.status !== 412)
        entry.fixtures[key] = { ...reserveMarkWalk(fixture.reservedAt), uuid: fixture.replacing.uuid };
    else delete fixture.replacing;
    delete entry.reset.candidates[key];
    save();
    return response.status === 412 ? 'changed-since-preview' : 'replaced';
}

async function resetHistory(entry, route, send, save, { apply, cancel }) {
    const outcomes = {};
    if (cancel) {
        if (entry.reset?.applying)
            throw new LocalSessionError('This reset has started. Run make mark-reset-apply to finish it.');
        delete entry.reset;
        save();
        return { history: outcomes, next: 'The reset preview was cancelled.' };
    }
    if (entry.routeHash && entry.routeHash !== route.hash && hasActiveMarkWalks(entry))
        throw new LocalSessionError(
            'Restore the original route and finish or repair the incomplete walks before resetting. If that route has left the examples, do it from a commit that has it, or set Mark up again on a fresh development database.',
        );
    if (apply) {
        if (!entry.reset || entry.reset.routeHash !== route.hash)
            throw new LocalSessionError('Run make mark-reset to preview this route before applying.');
        // Persist the largest reset record in one write. If it cannot fit, the preview stays cancellable.
        for (const key of Object.keys(entry.reset.candidates)) {
            const fixture = entry.fixtures[key];
            if (fixture.replacing) continue;
            const current = await planReset(send, fixture, entry.reset);
            if (current === 'replace') fixture.replacing = { uuid: randomUUID() };
            else {
                outcomes[key] = current;
                delete entry.reset.candidates[key];
            }
        }
        entry.reset.applying = true;
        save();
        for (const key of Object.keys(entry.reset.candidates))
            outcomes[key] = await replaceFixture(send, entry, key, save);
        entry.routeHash = route.hash;
        delete entry.reset;
        save();
        return {
            history: outcomes,
            next: 'Run make mark to upload the replacements. Use make mark-repair for missing walks.',
        };
    }

    if (entry.reset?.applying)
        throw new LocalSessionError(
            'This reset has started. Run make mark-reset-apply to finish the approved replacements.',
        );
    const candidates = {};
    for (const key of markWalkKeys) {
        const fixture = entry.fixtures[key];
        outcomes[key] = await planReset(send, fixture, entry.reset);
        if (outcomes[key] === 'replace') candidates[key] = { uuid: fixture.uuid, revision: fixture.revision };
    }
    entry.reset = { routeHash: route.hash, candidates };
    save();
    return {
        history: outcomes,
        next: 'Run make mark-reset-apply to replace just the approved walks, or node bin/agent/dev-friend.mjs reset --cancel to cancel.',
    };
}

/** Run a bounded history action and record each verified outcome as it completes. */
export async function markHistory(
    action,
    entry,
    request,
    save,
    resetOptions = {},
    progress = { history: {}, tripRequests: 0, pointsSent: 0 },
) {
    const send = (path, options) => {
        progress.tripRequests++;
        return request(path, options);
    };
    const outcomes = progress.history;

    if (action === 'status') {
        for (const key of markWalkKeys) {
            const fixture = entry.fixtures[key];
            const found = await inspectSummary(send, fixture);
            outcomes[key] = fixture.replacing
                ? 'reset-pending'
                : found
                  ? found.trip.ended_at_ms !== undefined
                      ? 'finished'
                      : 'incomplete'
                  : fixture.phase
                    ? 'missing'
                    : 'reserved';
        }
        return progress;
    }

    if (action === 'reset') {
        const route = resetOptions.cancel ? undefined : markRoute();
        const reset = await resetHistory(entry, route, send, save, resetOptions);
        return { ...progress, ...reset };
    }
    const route = markRoute();

    if (entry.reset)
        throw new LocalSessionError('A fixture reset is pending. Apply the reset or cancel its preview before setup.');
    if (entry.routeHash && entry.routeHash !== route.hash)
        throw new LocalSessionError(
            'The selected route changed. Run make mark-reset to preview explicit regeneration.',
        );
    if (!entry.routeHash) {
        entry.routeHash = route.hash;
        save();
    }
    for (const key of markWalkKeys) {
        let fixture = entry.fixtures[key];
        let result = await uploadFixture(send, key, fixture, route, save, progress);
        if (result === 'missing' && action === 'repair') {
            fixture = reserveMarkWalk(fixture.reservedAt);
            entry.fixtures[key] = fixture;
            save();
            result = await uploadFixture(send, key, fixture, route, save, progress);
        }
        if (result === 'missing' || (result === 'edited' && activePhases.includes(fixture.phase))) {
            fixture.phase = result;
            delete fixture.revision;
            delete fixture.pendingThrough;
            save();
        }
        outcomes[key] = result;
    }
    return {
        ...progress,
        next: Object.values(outcomes).includes('missing')
            ? 'Run make mark-repair to regenerate missing walks with fresh UUIDs.'
            : 'Run make mark-status to check the fixtures.',
    };
}
