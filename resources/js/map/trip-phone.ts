// What the trip map does for a phone's page (R49 of docs/map-screen.md), where the map is a part of a page that scrolls:
//   - the play row under the map is given the flyover: what it is doing, and the presses (`gpx/playback.ts`). It stands on
//     kart3d's public functions alone; kart3d's own panel is hidden there by `css/trip-map.css`;
//   - the route is fitted anew when the page is laid out anew (the phone is turned, the window crosses 920 px): MapLibre
//     keeps the centre and zoom through a resize, which leaves an end of the route outside a map of another shape.
import type { RouteViewer } from 'kart3d/route';
import type { Playback, PlayState, PlayWords } from '../gpx/playback';

/** The part of the route viewer used here, so a test can give it a fake. */
export type PhoneViewer = Pick<
    RouteViewer,
    'getState' | 'on' | 'play' | 'pause' | 'stop' | 'follow' | 'setSpeed' | 'getBounds' | 'getMap' | 'fit'
>;

/** What the link needs besides the viewer. */
export interface PhoneOptions {
    /** kart3d's words in the page's language. */
    words: PlayWords;
    /** The page's play row, if it has one. */
    playback?: Playback;
    /** Whether the file is being edited: the camera is then the visitor's, and is left where it is. */
    editing: () => boolean;
}

/** Writes the flyover's state for the play row, now and on every change. Returns what takes the row's state away. */
function linkPlayback(viewer: PhoneViewer, words: PlayWords, playback: Playback): () => void {
    const presses: Pick<PlayState, 'toggle' | 'stop' | 'follow' | 'setSpeed'> = {
        toggle: () => (viewer.getState().flyover?.playing ? viewer.pause() : viewer.play()),
        stop: () => viewer.stop(),
        follow: () => viewer.follow(),
        setSpeed: (speed) => viewer.setSpeed(speed),
    };
    const tell = () => {
        const { flyover, error } = viewer.getState();
        // As kart3d's own panel: nothing to press with no route, no WebGL, or a lost graphics context.
        const noMap = error?.code === 'webgl_missing' || error?.code === 'webgl_lost';
        playback.state.value = {
            ...presses,
            words,
            ready: Boolean(flyover?.hasRoute) && !noMap,
            playing: Boolean(flyover?.playing),
            detached: Boolean(flyover?.playing && !flyover.following),
            speed: flyover?.speed ?? 1,
        };
    };
    const stop = viewer.on('state', tell);
    tell();
    return () => {
        stop();
        playback.state.value = null;
    };
}

/** Fits the route again when the window crosses 920 px, or is turned below it. Returns what stops it. */
function fitOnLayout(viewer: PhoneViewer, editing: () => boolean): () => void {
    if (typeof window === 'undefined' || !window.matchMedia) return () => {};
    const narrow = window.matchMedia('(max-width: 919px)');
    const upright = window.matchMedia('(orientation: portrait)');
    const fit = () => {
        const bounds = viewer.getBounds();
        const map = viewer.getMap();
        // A flyover under way has its own camera.
        if (!bounds || !map || editing() || viewer.getState().flyover?.playing) return;
        // MapLibre hears of its new size a frame later; the fit needs it now.
        map.resize();
        viewer.fit(bounds, { animate: false });
    };
    // A desktop window dragged from wide to tall also turns "upright": only a phone's layout follows that.
    const turned = () => {
        if (narrow.matches) fit();
    };
    narrow.addEventListener('change', fit);
    upright.addEventListener('change', turned);
    return () => {
        narrow.removeEventListener('change', fit);
        upright.removeEventListener('change', turned);
    };
}

/** Ties a trip's viewer to the phone's page. Returns what undoes it. */
export function linkPhone(viewer: PhoneViewer, { words, playback, editing }: PhoneOptions): () => void {
    const unlink = playback ? linkPlayback(viewer, words, playback) : () => {};
    const unfit = fitOnLayout(viewer, editing);
    return () => {
        unlink();
        unfit();
    };
}
