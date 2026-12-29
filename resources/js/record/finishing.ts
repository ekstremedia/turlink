// The end of a walk as the person asks for it (R13, R37): Finish opens a dialog, and Save, Download and Discard answer it. An
// answer may wait for the device, the upload or the core, and by then the walk or the viewer can be another: `walkGuard` tells.
import { shallowRef } from 'vue';
import type { ControllerDeps, ControllerState, Dialog, SaveResult } from './controller-types';
import type { RecordCore } from './core';
import { discardWhere, queueDiscard } from './discards';
import { fileSafe, isoDay, tidyName } from './format';
import type { Recorder } from './recorder';
import { withdrawalDeadline } from './store';
import type { Sync } from './sync';
import type { TripRecord } from './types';

/** What the controller lends it. */
interface Host {
    state: ControllerState;
    deps: ControllerDeps;
    recorder: Recorder;
    sync: Sync;
    ensureCore: () => Promise<RecordCore | null>;
    /** Moves on when the page's owner does. */
    ownerVersion: () => number;
    /** The walk is not the present viewer's to see or to end. */
    concealed: () => boolean;
    /** The walk was saved: the screen says so, and it is sent. */
    ended: (trip: TripRecord | null) => Promise<void>;
    /** Asks a signed-in viewer about a guest's walk that has just ended (R10a). */
    offerAdoption: () => Promise<void>;
    /** The live position of a discarded walk is withdrawn: the notice of it stays until the server has said so. */
    rememberStop: (uuid: string, deadline: number | null, proven: boolean) => void;
    reloadTrips: () => Promise<void>;
    syncNow: () => Promise<void>;
}

export function createFinishing(host: Host) {
    const { state, deps, recorder, sync, ensureCore, concealed, ended, rememberStop, reloadTrips, syncNow } = host;

    /** A delayed answer belongs only to the original walk and viewer, even if the account has since returned. */
    function walkGuard() {
        const version = host.ownerVersion();
        const generation = deps.generation?.();
        const walk = recorder.state.trip;
        if (!walk || concealed()) return null;
        const { uuid, owner } = walk;
        const sameViewer = () => version === host.ownerVersion() && generation === deps.generation?.();
        const sameWalk = () => recorder.state.trip?.uuid === uuid && recorder.state.trip.owner === owner;
        return { uuid, owner, sameViewer, sameWalk, current: () => sameViewer() && sameWalk() && !concealed() };
    }
    let discardTarget: ReturnType<typeof walkGuard> = null;
    /** The question whose Discard waits for the upload: another press on it is the same answer. */
    let discarding: Dialog | null = null;

    /** A question already up, or a walk that is not being recorded or paused, makes the Finish button a no-op. */
    const walking = () => !concealed() && (recorder.state.phase === 'recording' || recorder.state.phase === 'paused');
    // Back replaces the dialog object. A pending end still owns its walk until the device write settles.
    const finishing = shallowRef<ReturnType<typeof walkGuard>>(null);
    const ending = () => finishing.value?.sameWalk() === true;

    function openFinish() {
        if (state.dialog || !walking()) return;
        state.notes.finishFailed = false;
        state.dialog = { kind: 'finish', step: 'form' };
    }

    function closeFinish() {
        if (state.dialog?.kind !== 'finish') return;
        state.dialog = state.dialog.step === 'discard' ? { kind: 'finish', step: 'form' } : null;
        state.notes.finishFailed = false;
    }

    async function requestDiscard() {
        if (state.dialog?.kind !== 'finish' || state.dialog.step !== 'form' || !walking() || ending()) return;
        const form = state.dialog;
        const target = walkGuard();
        if (!target) return;
        const held = await deps.store.trip(target.uuid).catch(() => {
            if (target.current()) state.notes.finishFailed = true;
            return null;
        });
        if (!held || held.owner !== target.owner || !target.current() || state.dialog !== form || ending()) return;
        discardTarget = target;
        state.dialog = { kind: 'finish', step: 'discard', where: discardWhere(held) };
    }

    async function confirmDiscard() {
        if (state.dialog?.kind !== 'finish' || state.dialog.step !== 'discard' || ending()) return;
        const prompt = state.dialog;
        const target = discardTarget;
        if (!target || discarding === prompt) return;
        discarding = prompt;
        const current = () => target.current() && state.dialog === prompt;
        // Back can cancel even during a stalled upload or marker read. Only the local write owns the walk.
        const commit = () => {
            if (!current() || ending()) return false;
            finishing.value = target;
            return true;
        };
        try {
            // Recheck the exact walk inside the upload lock. A changed destination needs a fresh confirmation.
            const result = await sync
                .exclusive(async () => {
                    if (!current()) return null;
                    const held = await deps.store.trip(target.uuid);
                    if (!current() || !held || held.owner !== target.owner) return null;
                    const where = discardWhere(held);
                    if (where !== prompt.where) return where;
                    // Once the marker commits, even Back or Escape cannot leave GPS running over a walk sync will erase.
                    if (where === 'account') {
                        const deadline = held.publication && withdrawalDeadline(held.publication);
                        const committed = await queueDiscard(
                            deps.store,
                            target.owner,
                            target.uuid,
                            commit,
                            deadline,
                            true,
                        );
                        if (!committed || !target.sameWalk()) return null;
                        if (deadline !== undefined) rememberStop(held.uuid, deadline, true);
                    }
                    const removed = await recorder.discardWalk(where === 'device' ? commit : undefined);
                    return removed?.uuid === target.uuid ? 'done' : null;
                })
                .catch(() => 'failed' as const);
            if (result === 'done' && !recorder.state.trip && state.dialog?.kind === 'finish') state.dialog = null;
            if (!target.sameViewer()) {
                if (state.dialog === prompt) closeFinish();
                return;
            }
            if (result === 'failed') {
                if (target.current()) state.notes.finishFailed = true;
                return;
            }
            if (result !== 'done') {
                if (state.dialog !== prompt) return;
                state.dialog =
                    result && current()
                        ? { kind: 'finish', step: 'discard', where: result }
                        : { kind: 'finish', step: 'form' };
                return;
            }
            if (recorder.state.trip) return;
            state.notes.saved = null;
            state.notes.discarded = true;
            state.notes.finishFailed = false;
        } finally {
            if (finishing.value === target) finishing.value = null;
            if (discarding === prompt) discarding = null;
        }
        await reloadTrips();
        await syncNow();
    }

    async function saveFinish(typed: string): Promise<SaveResult> {
        if (state.dialog?.kind !== 'finish' || !walking() || ending()) return 'busy';
        const form = state.dialog;
        const target = walkGuard();
        if (!target) return 'busy';
        let trip: TripRecord | null;
        finishing.value = target;
        try {
            await recorder.idle();
            if (!target.current() || state.dialog !== form) return 'busy';
            if ((recorder.state.trip?.nextN ?? 0) < 2) return 'too-short';
            const name = tidyName(typed);
            try {
                trip = await recorder.stop(name ? { name } : {});
            } catch {
                // The end could not be written: the walk goes on, the dialog stays, and Download still works.
                if (target.current()) state.notes.finishFailed = true;
                return 'failed';
            }
            if (recorder.state.trip) return 'busy';
            // The walk ended even if a guest signed in during the write. Only its initiating viewer gets the result.
            if (state.dialog?.kind === 'finish') state.dialog = null;
            if (!target.sameViewer()) {
                await host.offerAdoption();
                return 'busy';
            }
            state.notes.finishFailed = false;
        } finally {
            if (finishing.value === target) finishing.value = null;
        }
        await ended(trip);
        return 'saved';
    }

    async function downloadWalk(typed: string) {
        const target = walkGuard();
        if (!target) return;
        const walk = recorder.state.trip;
        const loaded = await ensureCore();
        if (!walk || !loaded) return;
        await recorder.idle();
        const name = tidyName(typed) || isoDay(walk);
        const fixes = await deps.store.fixes(walk.uuid);
        if (!target.current()) return;
        const bytes = loaded.gpx(name, fixes);
        if (!bytes) {
            state.notes.exportFailed = true;
            return;
        }
        state.notes.exportFailed = false;
        deps.download(`turlink-${fileSafe(name) || isoDay(walk)}.gpx`, bytes);
    }

    return {
        walkGuard,
        walking,
        finishing,
        ending,
        /** The viewer changed: a confirmation the old one opened deletes nothing. */
        forgetDiscard: () => void (discardTarget = null),
        openFinish,
        closeFinish,
        requestDiscard,
        confirmDiscard,
        saveFinish,
        downloadWalk,
    };
}
