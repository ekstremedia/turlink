// Only the trail already authorized for display can say how far this friend has walked.
import type { I18n } from '../i18n';
import { routeLength } from 'kart3d/route';
import { listDistanceText } from '../record/format';
import { sameGrant, type LiveWalk, type Trail } from './live-walk';

const measured = new WeakMap<Trail['lines'], number>();

/** Count each visible line separately. An age tick or a renewed lease can reuse the same geometry. */
export function liveDistance(trail: Trail | null, walk: LiveWalk, number: I18n['number']) {
    if (!trail || !walk.position || !sameGrant(trail.walk, walk)) return '';
    let metres = measured.get(trail.lines);
    if (metres === undefined) {
        metres = routeLength({
            version: 1,
            segments: trail.lines.map((line) => ({
                coords: line.map(([lon, lat]) => [lon, lat, null]),
            })),
        });
        measured.set(trail.lines, metres);
    }
    return listDistanceText(metres, number);
}
