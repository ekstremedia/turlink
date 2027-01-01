// A route's placed photos only. The gallery and EXIF reader stay out of the map layer.
import type { Map as MapLibreMap } from 'maplibre-gl';
import { together } from '../map/together';
import { lift } from '../map/top-layer';
import type { LatLon } from '../record/types';
import { thumbnail, ownAlbum, reviewAlbum, type Album, type Photo, type PhotoTarget } from './client';
import type { Mark } from './marks';
import type { I18n } from '../i18n';
import { loadCommunityTexts } from '../community';
import { giveFocus } from '../focus';
import { canMove, depart, settled } from '../motion';
import { alongText, photoWords } from './words';
import '../../css/route-photo-markers.css';

export { default as PhotoCarousel } from './PhotoCarousel.vue';
export { publicPhotos } from './client';

/** Keep the account client out of guest previews and the offline editor. */
export async function pendingAlbum(
    target: PhotoTarget,
    signal: AbortSignal,
    retire: () => void,
    admin = false,
): Promise<{ photos: Photo[]; places?: Album['places'] }> {
    const nothing = { photos: [] };
    try {
        const { libraryAccount } = await import('../route-library/account');
        if (signal.aborted) return nothing;
        const account = await libraryAccount(signal, retire);
        if (!account?.current()) return nothing;
        const [own, queue] = await Promise.all([
            ownAlbum(account, target),
            admin ? reviewAlbum(target, signal) : undefined,
        ]);
        if (!account.current()) return nothing;
        const queued = queue?.photos ?? [];
        // An admin gets everybody's, their own among them.
        const places = queue?.places ?? own.places;
        const ids = new Set(queued.map((photo) => photo.id));
        const pending = [
            ...queued,
            ...own.photos.filter((photo) => photo.review === 'pending' && !ids.has(photo.id)).reverse(),
        ];
        if (pending.length || places.length) {
            const check = () => {
                if (!account.current()) retire();
            };
            window.addEventListener('storage', check, { signal });
            window.addEventListener('pageshow', check, { signal });
        }
        return { photos: pending, places };
    } catch {
        // A private request must not prevent the public markers from loading.
        return nothing;
    }
}

/** The selected map point and its small image, including account-only images in the editor. */
export interface PhotoPin extends LatLon {
    id: string;
    thumbnail: string;
    /** What the photo shows, in the walker's words. */
    description?: string;
    /** Which one it is among the route's, as the card under the map counts them. */
    number?: number;
    total?: number;
    /** How many metres along the route, where that is known. */
    alongM?: number;
    pending?: boolean;
    /** It was approved a moment ago, while it was on show. */
    mark?: Mark;
}

/** What a pin is called: the walker's words, or else its number and how far along the route it is. */
function pinWords({ t, number: written }: I18n, pin: PhotoPin, number: number, total: number) {
    return photoWords(t, pin, pin.number ?? number, pin.total ?? total, [alongText(t, written, pin.alongM)]);
}

/** Only visible, placed pins can appear automatically on a selected route. */
export function publicPins(photos: Photo[], marks?: ReadonlyMap<string, Mark>): PhotoPin[] {
    return photos.flatMap((photo, i) => {
        const { id, method, lat, lon, description } = photo;
        if (!method || photo.place_kind) return [];
        const mark = marks?.get(id);
        const state = photo.review === 'pending' ? { pending: true } : mark && { mark };
        const count = { number: i + 1, total: photos.length };
        return [{ id, lat, lon, thumbnail: thumbnail(photo), ...count, ...(description && { description }), ...state }];
    });
}

/** Keep a group anchored to a real picture on the line. Give each target space, even on a very busy route. */
export function groupsInView(points: { id: string; x: number; y: number }[], width: number, height: number) {
    const visible = points.filter(({ x, y }) => x >= 0 && x <= width && y >= 0 && y <= height);
    let radius = 84;
    let groups = together(visible, radius);
    const limit = width < 744 ? 4 : 7;
    while (groups.length > limit) {
        radius *= 1.4;
        groups = together(visible, radius);
    }
    return groups;
}

function image(point: PhotoPin) {
    const img = document.createElement('img');
    img.alt = '';
    img.draggable = false;
    img.decoding = 'async';
    let retried = false;
    img.onerror = () => {
        if (retried) {
            img.classList.add('missing');
            return;
        }
        retried = true;
        setTimeout(() => {
            // The address changes when the photo is approved.
            if (img.isConnected) img.src = img.getAttribute('src')!;
        }, 300);
    };
    img.onload = () => img.classList.remove('missing');
    img.src = point.thumbnail;
    return img;
}

/** An approval shows on a group too, also when others in it still wait. */
function dress(button: HTMLButtonElement, ids: string[], pins: Map<string, PhotoPin>, i18n: I18n) {
    const marked = (mark: Mark) => ids.some((id) => pins.get(id)?.mark === mark);
    const approved = marked('approved');
    const waiting = !approved && ids.some((id) => pins.get(id)?.pending);
    button.classList.toggle('just-approved', approved);
    button.classList.toggle('awaiting-review', waiting);
    button.classList.toggle('approval-fades', !approved && !waiting && marked('fading'));
    button.title = approved ? i18n.t('photos.approved') : waiting ? i18n.t('photos.pending') : '';
}

function control(name: string, label: string) {
    const button = document.createElement('button');
    button.type = 'button';
    button.dataset.testid = 'route-photo-' + name;
    button.ariaLabel = label;
    return button;
}

// The strip occupies the same space as the marker so the pointer need not cross a gap to reach it.
function expand(
    anchor: HTMLElement,
    ids: string[],
    pins: Map<string, PhotoPin>,
    i18n: I18n,
    /** The words for a photo, once they are here. */
    words: () => I18n | undefined,
    open: (ids: string[]) => void,
    dismiss: () => void,
) {
    const strip = document.createElement('div');
    strip.className = 'route-photo-strip';
    strip.dataset.testid = 'route-photo-strip';
    strip.setAttribute('role', 'group');
    strip.ariaLabel = i18n.t('photos.button');
    const previous = control('previous', '‹');
    const next = control('next', '›');
    previous.className = 'photo-step previous';
    next.className = 'photo-step';
    const slots = Array.from({ length: Math.min(3, ids.length) }, () => {
        const button = control('choice', i18n.t('photos.button'));
        button.className = 'photo-choice';
        button.setAttribute('aria-haspopup', 'dialog');
        return button;
    });
    if (ids.length > 3) strip.append(previous, ...slots, next);
    else strip.append(...slots);
    // Reuse decoded thumbnails while stepping through a group in either direction.
    const seen = new Map<string, HTMLImageElement>();
    let start = 0;
    function labels() {
        const told = words();
        if (!told) return;
        const { t } = told;
        previous.ariaLabel = t('community.photos.previous');
        next.ariaLabel = t('community.photos.next');
        slots.forEach((button, i) => {
            const number = start + i + 1;
            const name = pinWords(told, pins.get(ids[number - 1]!)!, number, ids.length);
            button.ariaLabel = [name, button.title].filter(Boolean).join(' · ');
        });
    }
    const last = ids.length - slots.length;
    function draw() {
        // Not `disabled`, which would drop the focus of an arrow that was pressed to the end.
        previous.ariaDisabled = String(start === 0);
        next.ariaDisabled = String(start >= last);
        slots.forEach((button, i) => {
            const id = ids[start + i]!;
            const thumb = seen.get(id) ?? image(pins.get(id)!);
            seen.set(id, thumb);
            dress(button, [id], pins, i18n);
            if (button.firstChild !== thumb) button.replaceChildren(thumb);
            button.onclick = () => {
                dismiss();
                open([id, ...ids.filter((other) => other !== id)]);
            };
        });
        labels();
    }
    const turn = (by: number) => () => {
        start = Math.min(last, Math.max(0, start + by));
        draw();
    };
    previous.onclick = turn(-1);
    next.onclick = turn(1);
    strip.onclick = (event) => event.stopPropagation();
    strip.onkeydown = (event) => {
        if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') {
            event.preventDefault();
            event.stopPropagation();
            const index = slots.indexOf(document.activeElement as HTMLButtonElement);
            const step = event.key === 'ArrowRight' ? 1 : -1;
            const adjacent = slots[index + step];
            if (adjacent) adjacent.focus();
            else (step > 0 ? next : previous).click();
        }
    };
    draw();
    const middle = anchor.getBoundingClientRect();
    anchor.append(strip);
    if (lift(strip)) {
        strip.style.left = middle.left + middle.width / 2 + 'px';
        strip.style.top = middle.top + middle.height / 2 + 'px';
    }
    // The surface can be shifted away from a screen edge without moving the point on the route.
    const rect = strip.getBoundingClientRect();
    const frame = anchor.parentElement!.getBoundingClientRect();
    const x = Math.max(0, frame.left + 6 - rect.left) - Math.max(0, rect.right - frame.right + 6);
    const y = Math.max(0, frame.top + 6 - rect.top);
    strip.style.translate = `calc(-50% + ${x}px) calc(-50% + ${y}px)`;
    return { strip, draw };
}

/**
 * Keep the thumbnail attached to the line during motion. Regroup only when the map settles. Answers how to take them away,
 * and with `update` how to change what they show without drawing them anew.
 */
export function showPins(
    map: MapLibreMap,
    photos: PhotoPin[],
    selected: boolean,
    i18n: I18n,
    open: (ids: string[]) => void,
    arrivals = new Set<string>(),
) {
    const host = map.getContainer();
    const visible = new Map<string, { anchor: HTMLElement; ids: string[] }>();
    const pins = new Map(photos.map((p) => [p.id, p]));
    const label = i18n.t('photos.button');
    let expanded: HTMLElement | undefined;
    let tray: HTMLElement | undefined;
    let redrawTray: (() => void) | undefined;
    let words: I18n | undefined;
    function outside(event: Event) {
        if (!expanded?.contains(event.target as Node)) close();
    }
    /** Wherever the focus is: a strip that the pointer opened has it not, and the next Escape is the route's own. */
    function escape(event: KeyboardEvent) {
        if (event.key !== 'Escape') return;
        event.preventDefault();
        event.stopPropagation();
        close();
    }
    function close() {
        if (!expanded || !tray) return;
        const button = expanded.querySelector('button')!;
        const leaving = tray;
        tray = redrawTray = undefined;
        // The map can move away under the strip.
        if (leaving.contains(document.activeElement)) button.focus({ preventScroll: true });
        if (canMove(leaving)) {
            leaving.inert = true;
            void settled(leaving).then(() => leaving.remove());
        } else leaving.remove();
        expanded.classList.remove('expanded');
        button.ariaExpanded = 'false';
        document.removeEventListener('pointerdown', outside, true);
        document.removeEventListener('keydown', escape, true);
        expanded = undefined;
    }
    // Reuse already decoded covers when groups split and rejoin.
    const covers = new Map<string, HTMLImageElement>();
    function clothe(button: HTMLButtonElement, ids: string[]) {
        dress(button, ids, pins, i18n);
        const pin = pins.get(ids[0]!)!;
        // Without its number until the words are here, and where it is shown apart from an album.
        const name = words && pin.number ? pinWords(words, pin, pin.number, photos.length) : (pin.description ?? label);
        button.ariaLabel = [ids.length > 1 ? `${label} (${ids.length})` : name, button.title]
            .filter(Boolean)
            .join(' · ');
    }
    function marker(ids: string[]) {
        const anchor = document.createElement('div');
        anchor.className = 'photo-anchor';
        if (arrivals.delete(ids[0]!)) anchor.classList.add('arrives');
        const chosen = selected && ids[0] === photos[0]?.id;
        anchor.dataset.testid = chosen ? 'route-photo-pin' : 'route-photo-marker';
        const button = document.createElement('button');
        button.type = 'button';
        button.className = chosen ? 'route-photo-marker is-selected' : 'route-photo-marker';
        const id = ids[0]!;
        const cover = covers.get(id) ?? image(pins.get(id)!);
        covers.set(id, cover);
        clothe(button, ids);
        button.append(cover);
        anchor.append(button);
        if (ids.length === 1) {
            button.setAttribute('aria-haspopup', 'dialog');
            button.onclick = (event) => {
                event.stopPropagation();
                open(ids);
            };
            return anchor;
        }
        button.dataset.count = String(ids.length);
        button.ariaExpanded = 'false';
        function reveal(focus: boolean) {
            if (expanded === anchor) return;
            close();
            expanded = anchor;
            button.ariaExpanded = 'true';
            anchor.classList.add('expanded');
            const { strip, draw } = expand(
                anchor,
                ids,
                pins,
                i18n,
                () => words,
                open,
                () => {
                    close();
                    button.focus({ preventScroll: true });
                },
            );
            tray = strip;
            redrawTray = draw;
            if (focus) strip.querySelector<HTMLButtonElement>('.photo-choice')?.focus({ preventScroll: true });
            document.addEventListener('pointerdown', outside, true);
            document.addEventListener('keydown', escape, true);
        }
        anchor.onpointerenter = (event) => {
            if (event.pointerType === 'mouse' && !event.buttons) reveal(false);
        };
        anchor.onpointerleave = (event) => {
            if (event.pointerType === 'mouse' && expanded === anchor) close();
        };
        anchor.addEventListener('focusout', (event) => {
            if (expanded === anchor && event.relatedTarget && !anchor.contains(event.relatedTarget as Node)) close();
        });
        button.onclick = (event) => {
            event.stopPropagation();
            reveal(event.detail === 0);
        };
        return anchor;
    }
    function move() {
        for (const [id, { anchor }] of visible) {
            const point = pins.get(id)!;
            const { x, y } = map.project([point.lon, point.lat]);
            anchor.style.translate = `${x}px ${y}px`;
        }
    }
    function draw() {
        const groups =
            selected && photos.length === 1
                ? [photos.map((p) => p.id)]
                : groupsInView(
                      photos.map(({ id, lat, lon }) => {
                          const { x, y } = map.project([lon, lat]);
                          return { id, x, y };
                      }),
                      host.clientWidth,
                      host.clientHeight,
                  );
        close();
        const held = [...visible.values()].find(({ anchor }) => anchor.contains(document.activeElement))?.ids[0];
        const keep = new Set(groups.map((group) => group[0]!));
        for (const [id, { anchor }] of visible) {
            if (keep.has(id)) continue;
            if (pins.has(id)) anchor.remove();
            else depart(anchor);
            visible.delete(id);
        }
        for (const ids of groups) {
            const id = ids[0]!;
            const old = visible.get(id);
            if (old && old.ids.join() === ids.join()) continue;
            old?.anchor.remove();
            const anchor = marker(ids);
            visible.set(id, { anchor, ids });
            host.append(anchor);
        }
        // The group that took over the photo takes over the focus.
        const heir = held && [...visible.values()].find(({ ids }) => ids.includes(held));
        if (heir) giveFocus([() => heir.anchor.querySelector('button')], { preventScroll: true });
        move();
    }
    const placed = () => photos.map(({ id, lat, lon }) => [id, lat, lon].join()).join(';');
    function update(next: PhotoPin[], added = new Set<string>()) {
        const before = placed();
        photos = next;
        arrivals = new Set([...added, ...next.flatMap(({ id }) => (pins.has(id) ? [] : [id]))]);
        pins.clear();
        for (const pin of next) {
            pins.set(pin.id, pin);
            // The picture stays until the one at the new address is here.
            const cover = covers.get(pin.id);
            if (cover && cover.getAttribute('src') !== pin.thumbnail) cover.src = pin.thumbnail;
        }
        if (placed() !== before) draw();
        name();
    }
    function name() {
        for (const { anchor, ids } of visible.values()) clothe(anchor.querySelector('button')!, ids);
        redrawTray?.();
    }
    draw();
    void loadCommunityTexts(i18n)
        .then((texts) => {
            words = texts;
            name();
        })
        .catch(() => {});
    map.on('movestart', close);
    map.on('move', move);
    map.on('moveend', draw);
    map.on('resize', draw);
    function remove() {
        close();
        map.off('movestart', close);
        map.off('move', move);
        map.off('moveend', draw);
        map.off('resize', draw);
        for (const { anchor } of visible.values()) depart(anchor);
        visible.clear();
    }
    return Object.assign(remove, { update });
}

/** Show the exact point, even when a different photo covers the group. Leave the map camera alone. */
export function highlightPin(map: MapLibreMap, pin: PhotoPin) {
    const anchor = document.createElement('div');
    anchor.className = 'photo-anchor photo-highlight';
    anchor.ariaHidden = 'true';
    const marker = document.createElement('div');
    marker.className = 'route-photo-marker is-selected';
    marker.append(image(pin));
    anchor.append(marker);
    function move() {
        const { x, y } = map.project([pin.lon, pin.lat]);
        anchor.style.transform = `translate(${x}px,${y}px)`;
    }
    move();
    map.getContainer().append(anchor);
    map.on('move', move);
    return () => {
        map.off('move', move);
        anchor.remove();
    };
}
