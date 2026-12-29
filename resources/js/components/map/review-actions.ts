// Both the pencil and the share menu use the same check for a walk that is completely on the server.
import type { Controller } from '../../record/controller';
import type { Review } from '../../trips/types';

/** A walk with pending fixes still belongs in the recorder. */
export function editOffer(ctl: Controller, now: Review['trip'] | null): 'offer' | 'waiting' | null {
    if (!now || now.shared || ctl.trips.state.review?.trimming || ctl.state.account.kind !== 'account') return null;
    const walk = ctl.state.trips.find((one) => one.uuid === now.uuid);
    if (!walk) return now.onServer && !now.onDevice && !now.running ? 'offer' : null;
    if (walk.running || walk.failed) return null;
    if (!walk.endSent) return 'waiting';
    return walk.created ? 'offer' : null;
}
