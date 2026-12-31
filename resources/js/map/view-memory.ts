// The tab keeps only a view the map could have written itself, never the incoming address or a share code.
import { accountGeneration } from '../account';
import { VIEW_KEY } from './forget-view';
import { readView, writeView, type MapViewLink, type ViewLinkInput } from './view-link';

/** Read only for a bare map link. A sign-out in another tab also retires this tab's view. */
export function rememberedView(address: Pick<Location, 'search' | 'hash'>): MapViewLink | null {
    if (address.hash || address.search) return null;
    try {
        const saved = sessionStorage.getItem(VIEW_KEY);
        if (!saved) return null;
        // The generation precedes the '#'. Only an exact round trip can exclude commands and obsolete words.
        const generation = String(accountGeneration());
        const hash = saved.slice(generation.length);
        const view = saved.startsWith(generation + '#') && readView(hash).view;
        if (view && hash === writeView(view)) return view;
        sessionStorage.removeItem(VIEW_KEY);
    } catch {
        // A broken entry or unavailable storage leaves the ordinary start view.
    }
    return null;
}

/** Save once on departure, independently of the throttled address writer. */
export function rememberView(view: ViewLinkInput) {
    try {
        sessionStorage.setItem(VIEW_KEY, accountGeneration() + writeView(view));
    } catch {
        // Storage may be disabled or full.
    }
}
