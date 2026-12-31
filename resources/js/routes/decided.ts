// A reviewer decided something about a public route: a photo, a version or a message. The socket or the minute's count
// says only which route (`record/updates.ts`). Each part that shows the route reads what it may see again. That file takes
// only the type from here, so that this travels with `PhotoButton.vue` and is no chunk of its own.

/** Which route a decision was about. */
export interface RouteHint {
    id: string;
    /** Only a guess, once a minute, where the site has no socket: for a part that shows something in review. */
    polled?: boolean;
}

/** Hear of every decision. Answers how to stop. */
export function onRouteDecided(hear: (hint: RouteHint) => void) {
    const listener = (event: Event) => hear((event as CustomEvent<RouteHint>).detail);
    window.addEventListener('turlink:route', listener);
    return () => window.removeEventListener('turlink:route', listener);
}
