// The tab keeps only a view the map could have written itself, never the incoming address or a share code.
import { accountGeneration } from '../account';
import type { MapOverlay } from '../record/controller';
import { forgetMapView, VIEW_KEY } from './forget-view';
import { readView, writeView, type MapViewLink, type ViewLinkInput } from './view-link';

/** Only the switches still controlled by a link override the latest device and account settings. */
export interface RememberedView {
    view: MapViewLink;
    overlay: MapOverlay;
}

/** A fresh link controls every layer, including the ones left at the link format's defaults. */
export function overlayOf(view: MapViewLink): MapOverlay {
    return { layer: view.layer, ...view.details };
}

/** Read only for a bare map link. A sign-out in another tab also retires this tab's view. */
export function rememberedView(address: Pick<Location, 'search' | 'hash'>): RememberedView | null {
    if (address.hash || address.search) return null;
    try {
        const saved = sessionStorage.getItem(VIEW_KEY);
        if (!saved) return null;
        const { generation, hash, overrides } = JSON.parse(saved);
        const view = generation === accountGeneration() && typeof hash === 'string' && readView(hash).view;
        // An exact round trip excludes commands and obsolete words. Never take layer values from outside the view.
        if (view && hash === writeView(view) && Array.isArray(overrides)) {
            const layers = Object.entries(overlayOf(view)).filter(([key]) => overrides.includes(key));
            if (layers.length === overrides.length) return { view, overlay: Object.fromEntries(layers) };
        }
    } catch {
        // A broken entry or unavailable storage leaves the ordinary start view.
    }
    forgetMapView();
    return null;
}

/** Save once on departure, independently of the throttled address writer. */
export function rememberView(view: ViewLinkInput, overlay: MapOverlay) {
    try {
        const saved = { generation: accountGeneration(), hash: writeView(view), overrides: Object.keys(overlay) };
        sessionStorage.setItem(VIEW_KEY, JSON.stringify(saved));
    } catch {
        // Storage may be disabled or full.
    }
}
