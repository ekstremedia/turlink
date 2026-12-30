// What the tool does by itself when it opens, from the address: `/rediger-kart#example` opens the example trip and
// `/rediger-kart#draw` starts a new route. The landing page's "Try an example trip" links here. It is the fragment
// and not a query on purpose: a fragment never reaches the server, so the page stays one cached document,
// and nothing about what the visitor opens is in a request.

/** What the address asks the tool to open, or `null` for the welcome screen. */
export type Start = 'example' | 'draw' | 'plan';

/** The fragment carries only an action. A bare #plan without a local handoff opens nothing. */
export function startFrom(hash: string): Start | null {
    if (hash === '#plan') return 'plan';
    return hash === '#example' ? 'example' : hash === '#draw' ? 'draw' : null;
}
