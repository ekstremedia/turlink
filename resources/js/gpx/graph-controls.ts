// Keyboard movement and playback announcements shared by the full graph and its compact slider.
import { onUnmounted, shallowRef, watch } from 'vue';
import type { TripCursor } from './cursor';

/** Keys move the same distance in either view, even when a point is closer than one keyboard step. */
export function moveOnGraph(event: KeyboardEvent, cursor: TripCursor, total: number) {
    const step = event.shiftKey ? 0.1 : 0.01;
    const by: Record<string, number> = {
        ArrowRight: step,
        ArrowUp: step,
        ArrowLeft: -step,
        ArrowDown: -step,
        PageUp: 0.1,
        PageDown: -0.1,
        Home: -1,
        End: 1,
    };
    const fraction = by[event.key];
    if (fraction === undefined || !total) return;
    event.preventDefault();
    const next = (cursor.distance.value ?? 0) + fraction * total;
    cursor.fromGraph(Math.min(total, Math.max(0, next)));
}

/** Tell a screen reader each user action, but only the latest playback position once a second. */
export function useGraphReading<T>(cursor: TripCursor, read: () => T) {
    const heard = shallowRef(read());
    let waiting = 0;
    function tell() {
        clearTimeout(waiting);
        waiting = 0;
        heard.value = read();
    }
    watch(read, () => (cursor.playing ? (waiting ||= window.setTimeout(tell, 1000)) : tell()));
    onUnmounted(() => clearTimeout(waiting));
    return heard;
}
