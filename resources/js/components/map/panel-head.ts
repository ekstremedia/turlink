// The finder's one head (`MapFinder.vue`), and what stands in its place while a route's preview or a list to choose from is
// open: its title and the Back action. `routes/RouteHead.vue`, in the finder's lazy chunk,
// says what it is; the panel draws it, so that the ✕ is one element that never moves.
import type { InjectionKey, ShallowRef } from 'vue';

export interface PanelHead {
    title: string;
    /** The test ids of the title and Back. */
    testid: string;
    back: string;
    /** Back's name and tooltip, in the finder's own texts. */
    label: string;
    /** A preview's own name stands in the panel under the head (`RoutePreview.vue`). Here Back has a word beside its arrow. */
    word?: string;
    /** Only a preview that can stay on the map supplies a name for its clear button. */
    clear?: string;
    go(): void;
    /** A preview's favourite star, beside the ✕; none until the page knows whose it is. */
    star?: PanelStar;
    /** A preview's menu, between the star and the ✕. The preview draws it; the head has its button. */
    more?: PanelMore;
}

export interface PanelMore {
    open: boolean;
    label: string;
    /** Opens it under the button that was pressed. */
    press(button: Element): void;
}

export interface PanelStar {
    on: boolean;
    /** What it is called whether it is on or not, as `aria-pressed` says which. */
    name: string;
    /** What a press does now, for its tooltip. */
    label: string;
    /** Answers the sentence for the toast when the press did not go through. */
    press(): Promise<string | undefined>;
}

/** What "Mine and shared" is told of its favourites (`routes/RouteFavourites.vue`): its sentences and Enter count them. */
export interface PanelFavourites {
    total: number;
    /** Those the search leaves in. */
    shown: number;
    /** Opens the first of them that can be opened. */
    openFirst?: () => void;
}

export const PANEL_HEAD: InjectionKey<ShallowRef<PanelHead | null>> = Symbol('turlink.panel-head');

/** The finder’s next step back, shared by Escape and browser Back. */
export const PANEL_BACK: InjectionKey<ShallowRef<(() => void) | null>> = Symbol('turlink.panel-back');
