// The state of the map screen that is the SCREEN's and not the recorder's: full screen, the layers panel, the menu and the About
// dialog, the link that would leave the page while a walk is kept, the toast. The walk, the account, the settings and the finder
// are the controller's (`record/controller.ts`); this is what a pane asks of its neighbours (the tools open the layers
// panel, the menu button the menu, the bar's Create route and the menu's links ask the leave question) without importing them.
import { nextTick, onBeforeUnmount, reactive, ref, watch, type InjectionKey, type Ref } from 'vue';

import type { WeatherPlace } from '../../weather/place';
import type { I18n } from '../../i18n';
import { PANE_MS, SCREEN_MS, TOAST_MS } from '../../motion';
import type { Controller } from '../../record/controller';
import type { ControllerState } from '../../record/controller-types';
import type { Along, Here, RouteLine } from '../../warnings/applies';
import { useToasts, type ToastMessage } from '../ui/toast';

/** Map feedback can stay through a change of account if its words belong to nobody. */
type ToastOptions = Pick<ToastMessage, 'icon' | 'openDialog'> & {
    stays?: boolean;
    /** It says that something went wrong: it stands three times as long, for whoever needs the time to read it. */
    wrong?: boolean;
};

/** How cleaning a hidden zone out of the uploaded trips ended, for the note on the map and for the settings. */
export function cleanedText({ t, number }: I18n, done: NonNullable<ControllerState['notes']['cleaned']>) {
    const { count, looked, total, stopped } = done;
    // Written out, not looked up by a built key, so that the key check sees every text used.
    const why =
        stopped === 'rate-limited'
            ? t('map.error.rate_limited')
            : stopped === 'signin'
              ? t('map.error.sign_in_again')
              : stopped === 'failed'
                ? t('map.error.server')
                : '';
    // One that stopped early says how far it came: the count alone would read as if it were done.
    const far = stopped && total ? t('map.zone.clean_progress', { looked: number(looked), total: number(total) }) : '';
    return [t('map.zone.clean_done', { count }), far, why].filter(Boolean).join(' ');
}

/** Speak the full localized count even when the visual badge stops at 9+. */
export function waitingText(i18n: I18n, waiting: number) {
    const count = i18n.number(waiting);
    return waiting === 1 ? i18n.t('map.menu.badge_one', { count }) : i18n.t('map.menu.badge', { count });
}

/**
 * What there is to say of the route that is followed. `called`: the person asked to be told when they leave it, and have, or
 * nobody can say; the bar comes in for it over full screen (R38).
 */
export function followNews({ state, trips }: Controller) {
    const follow = trips.state.follow;
    const lost = !!follow && (state.positionLost || state.permission === 'denied');
    return { lost, called: !!follow?.tell && (lost || !!follow.seen?.off) };
}

/** The sharing action in the recording bar or walk's sheet, with any notice and immediate Stop. */
export interface Sharing {
    live: boolean;
    note: string | null;
    open: string | null;
    stop: boolean;
}

/**
 * What the leave question is about: a link that would leave the page, or Log out (which ends the walk
 * and goes to `/kart` signed out).
 */
export type Leaving = { kind: 'link'; address: string } | { kind: 'logout' };

/** A public route requested by a link. Only mail links omit a camera and need framing. */
export interface LinkedRoute {
    id: string | null;
    seq: number;
    frame?: boolean;
}

export interface ScreenUi {
    /** Full screen (R38): the map and its buttons alone; the rest has slid out and waits. Not the browser's fullscreen API. */
    fullscreen: boolean;
    /** The active sheet while following, including the route's retained details beside the map. */
    pair: 'route' | 'details' | 'walk' | null;
    layersOpen: boolean;
    /** The site has the danger warnings switched on (`WARNINGS_ENABLED`): the layers panel offers them (R52). */
    warnings: boolean;
    /**
     * The day whose warnings are drawn and read: today, tomorrow or the day after. Not remembered:
     * it is today again at each visit.
     */
    warningDay: 0 | 1 | 2;
    /** The list of warnings by region was asked for, until the warnings' code (`WarningsOnMap.vue`) has taken it. */
    warningList: boolean;
    /** The site has the precipitation radar (`RADAR_ENABLED`): the layers panel and the forecast panel offer it (R54). */
    radar: boolean;
    /** The browser remembers the open radar or just its cloud shortcut. Power off clears both. */
    radarMode: 'open' | 'hidden' | null;
    /** The Layers and forecast switches reflect the precipitation actually requested on the map. */
    radarOn: boolean;
    /** The tool’s label. Empty while a sheet takes the strip’s place. */
    radarTool: string;
    /** There is something for it to show where the map looks, so the open forecast panel has its switch. */
    radarOffer: boolean;
    /** The radar is on the map without its strip's key, which names MET Norway: the credits' words do it. */
    radarCredit: boolean;
    /** What is warned where the map looks, for the weather chip's sign and the forecast panel; `null` for nothing to show. */
    warnedHere: Here | null;
    /** The line of the route in the finder's preview, for the warnings along it; `null` while none is on show. */
    routeLine: RouteLine | null;
    /** What is warned along that line, in words, for the preview; `null` for nothing to show. */
    warnedAlong: Along | null;
    /**
     * Where the reviewed outing in the finder's preview begins (`[lon, lat]`), for the rain there; `null` while none is on
     * show. This and `startWait` are absent until a preview has had one, so that no page carries them to start.
     */
    startAt?: [number, number] | null;
    /** How long one had better wait before setting out from there (`weather/rain.ts`); `null` for nothing to say. */
    startWait?: { minutes: number | null } | null;
    menuOpen: boolean;
    /** null until first opened. Keep a pending action locked if the dialog is closed and reopened. */
    friendsOpen: boolean | null;
    /** What opened Friends. A short-lived toast returns focus to the Friends control. */
    friendsOpener: 'map-friends' | 'map-live-share' | 'route-more' | 'friend-request-toast';
    /** A public route author offered in the add form for this opening only. */
    friendDraft?: string;
    aboutOpen: boolean;
    /** The forecast panel is open: the chip is away meanwhile (`WeatherHost.vue`; `closeWeather` shuts it). */
    weatherOpen: boolean;
    /** The forecast cell cleared for an external link. Otherwise Yr opens on the national radar. */
    yrCell?: WeatherPlace;
    /** Space taken by the weather beside a selected route, including its border. */
    weatherWidth: number;
    /** The finder's one step back, while something stands in its list's place: Escape takes it before it closes the panel. */
    finderBack: (() => void) | null;
    /** A public route or outing id requested by a `/kart` view link (`r=`), or `{ id: null, seq }` to clear an open
     * preview. */
    linkRoute: LinkedRoute | null;
    /** The selected public route or outing, also while its details are collapsed. */
    previewRoute: string | null;
    /** What would leave the page while a walk is recorded or paused (a link, or Log out), until the person answers (R34). */
    leaving: Leaving | null;
    /**
     * Where the focus goes when the leave question is answered with Stay or Escape: the link, or the
     * menu button for the menu's own.
     */
    returnTo: HTMLElement | null;
    /** Keep public confirmations through a change of viewer. */
    toasts: ReturnType<typeof useToasts<ToastOptions>>;
    /** Show one confirmation in the page's language. */
    say(text: string, testid?: string, options?: ToastOptions): void;
}

/**
 * What the finder's route preview tells the warnings' and the weather's code and hears back, provided by `MapFinder.vue`:
 * whether the site has warnings, the line that is previewed and what is warned along it (R52), and where a reviewed outing
 * begins and whether to wait before setting out from there (R46). A named author can open the Friends form.
 */
export const ROUTE_PREVIEW = Symbol() as InjectionKey<
    Pick<
        ScreenUi,
        | 'say'
        | 'warnings'
        | 'routeLine'
        | 'warnedAlong'
        | 'startAt'
        | 'startWait'
        | 'friendsOpen'
        | 'friendsOpener'
        | 'friendDraft'
    >
>;

/** Nothing has the focus, or only a part on its way out, which the browser takes it from at its next frame. */
function focusDropped(): boolean {
    const active = document.activeElement;
    return !active || active === document.body || active.closest('[inert]') !== null;
}

/**
 * The control with this id, once the screen has drawn it (the next tick): the focus goes there when what had it is gone. A bar
 * that slides in cannot take the focus until its first frame, so it is tried again for as long as a pane
 * takes, while nothing else has it.
 */
export function focusTestId(testid: string): void {
    const until = performance.now() + PANE_MS;
    const take = () => {
        const control = document.querySelector<HTMLElement>(`[data-testid="${testid}"]`);
        // Where the bar still stands outside the window, the screen would be scrolled to it.
        control?.focus({ preventScroll: true });
        if (control && focusDropped() && performance.now() < until)
            requestAnimationFrame(() => {
                if (focusDropped()) take();
            });
    };
    void nextTick(take);
}

/**
 * Closes the forecast panel and gives the focus back to the chip, or to the tools where the chip has gone. Without
 * `takeFocus` (nobody asked for the close: the weather went, the finder took the panel's place; or the focus has something
 * to go on with) only a focus that would go with the panel moves.
 */
export function closeWeather(ui: ScreenUi, takeFocus = true): void {
    const held = document.querySelector('[data-testid="map-weather-box"]')?.contains(document.activeElement);
    ui.weatherOpen = false;
    if (!takeFocus && !held) return;
    const at = (selector: string) => document.querySelector<HTMLElement>(selector);
    // A chip still on its way out is `inert` until the next tick.
    void nextTick(() => (at('[data-testid="map-weather"]:not([inert])') ?? at('[data-testid="map-layers"]'))?.focus());
}

/** A new screen state with everything closed. */
export function createScreenUi(): ScreenUi {
    const ui: ScreenUi = reactive({
        fullscreen: false,
        pair: null,
        layersOpen: false,
        warnings: false,
        warningDay: 0,
        warningList: false,
        radar: false,
        radarMode: null as ScreenUi['radarMode'],
        get radarOn(): boolean {
            return this.radarMode === 'open';
        },
        set radarOn(on: boolean) {
            this.radarMode = on ? 'open' : null;
        },
        radarTool: '',
        radarOffer: false,
        radarCredit: false,
        warnedHere: null,
        routeLine: null,
        warnedAlong: null,
        menuOpen: false,
        friendsOpen: null,
        friendsOpener: 'map-friends',
        aboutOpen: false,
        weatherOpen: false,
        weatherWidth: 0,
        finderBack: null,
        linkRoute: null,
        previewRoute: null,
        leaving: null,
        returnTo: null,
        toasts: useToasts<ToastOptions>(),
        say(text: string, testid = 'map-toast', options?: ToastOptions) {
            ui.toasts.show({ text, testid, ...options }, options?.wrong ? 3 * TOAST_MS : undefined);
        },
    });
    return ui;
}

/**
 * The page's clock, read once a second while `active` (a walk exists) and not otherwise: the walk's bar and the finish dialog
 * draw from it (`controller.numbers(now)`), so no timer runs on an idle screen.
 */
export function useNow(active: () => boolean): Ref<number> {
    const now = ref(Date.now());
    let ticker: ReturnType<typeof setInterval> | undefined;
    watch(
        active,
        (on) => {
            clearInterval(ticker);
            if (on) {
                now.value = Date.now();
                ticker = setInterval(() => (now.value = Date.now()), 1000);
            }
        },
        { immediate: true },
    );
    onBeforeUnmount(() => clearInterval(ticker));
    return now;
}

/**
 * Whether the window matches `query`, kept current: for what the stylesheet cannot do alone (a part that is out must be `inert`).
 */
export function useMedia(query: string): Ref<boolean> {
    const media = matchMedia(query);
    const matches = ref(media.matches);
    const changed = () => (matches.value = media.matches);
    media.addEventListener?.('change', changed);
    onBeforeUnmount(() => media.removeEventListener?.('change', changed));
    return matches;
}

/** Delay loading hints so quick radar and warning requests never flash a message over the map. */
export function useSlowMapLoad(busy: () => boolean) {
    const slow = ref(false);
    watch(
        busy,
        (loading, _, clean) => {
            slow.value = false;
            if (!loading) return;
            const timer = setTimeout(() => (slow.value = true), 2 * SCREEN_MS);
            clean(() => clearTimeout(timer));
        },
        { immediate: true },
    );
    return slow;
}
