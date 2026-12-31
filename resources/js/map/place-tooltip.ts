// A single HTML tooltip for a set of place markers. It stays within the visible map, over all that stands on it.
import { settled } from '../motion';
import { placeBadge, type PlaceKind } from '../place-icons';
import { lift } from './top-layer';

let serial = 0;

/** Attach the same non-interactive description to mouse and keyboard inspection of a place. */
export function placeTooltip(host: HTMLElement, signal: AbortSignal) {
    let owner: HTMLButtonElement | undefined;
    let hovering = false;
    let lifted = false;
    const tip = document.createElement('div');
    tip.id = 'route-place-tooltip-' + ++serial;
    tip.className = 'route-place-tooltip';
    tip.dataset.testid = 'route-place-tooltip';
    tip.setAttribute('role', 'tooltip');

    function hide() {
        if (!owner) return;
        owner.removeAttribute('aria-describedby');
        owner = undefined;
        hovering = false;
        // It keeps what it says until it is gone, unless another place has taken it meanwhile.
        if (lifted) {
            tip.hidePopover();
            void settled(tip).then(() => owner || tip.remove());
        } else tip.remove();
        document.removeEventListener('keydown', escape, true);
    }
    function leave() {
        hovering = false;
        if (!owner?.matches(':focus-visible')) hide();
    }
    function escape(event: KeyboardEvent) {
        if (event.key !== 'Escape') return;
        // The next Escape belongs to the underlying route preview.
        event.preventDefault();
        event.stopPropagation();
        hide();
    }
    signal.addEventListener('abort', hide);
    tip.addEventListener('pointerleave', (event) => {
        if (!owner?.contains(event.relatedTarget as Node | null)) leave();
    });

    function position({ x, y }: { x: number; y: number }) {
        // Measure once per change of marker. The edge touches the button's hit area so one can hover the text too.
        const { offsetWidth: width, offsetHeight: height } = tip;
        const left = Math.max(8, Math.min(x - width / 2, host.clientWidth - width - 8));
        const above = y >= height + 30 || y > host.clientHeight / 2;
        const top = above ? y - 21 - height : y + 21;
        const from = lifted ? host.getBoundingClientRect() : { left: 0, top: 0 };
        tip.style.left = Math.round(from.left + left) + 'px';
        tip.style.top = Math.round(from.top + Math.max(8, Math.min(top, host.clientHeight - height - 8))) + 'px';
        tip.style.setProperty('--pin-x', Math.round(x - left) + 'px');
        tip.classList.toggle('below', !above);
    }

    function bind(
        button: HTMLButtonElement,
        kind: PlaceKind,
        type: string,
        note: string | null,
        at: () => { x: number; y: number },
    ) {
        function show() {
            if (owner === button || button.inert) return;
            hide();
            owner = button;
            tip.replaceChildren();
            const icon = placeBadge(kind)?.canvas;
            if (icon) {
                icon.setAttribute('aria-hidden', 'true');
                tip.append(icon);
            }
            const heading = document.createElement('div');
            const title = document.createElement('strong');
            title.textContent = button.getAttribute('aria-label');
            heading.append(title);
            if (title.textContent !== type) {
                const label = document.createElement('small');
                label.textContent = type;
                heading.append(label);
            }
            tip.append(heading);
            if (note?.trim()) {
                const description = document.createElement('p');
                description.textContent = note.trim();
                tip.append(description);
            }
            if (tip.parentNode !== host) host.append(tip);
            lifted = lift(tip);
            position(at());
            button.setAttribute('aria-describedby', tip.id);
            document.addEventListener('keydown', escape, true);
        }
        button.addEventListener(
            'pointerenter',
            (event) => {
                if (event.pointerType === 'touch' || event.buttons) return;
                show();
                if (owner === button) hovering = true;
            },
            { signal },
        );
        button.addEventListener(
            'pointerleave',
            (event) => {
                if (owner === button && !tip.contains(event.relatedTarget as Node | null)) leave();
            },
            { signal },
        );
        button.addEventListener(
            'focus',
            () => {
                if (button.matches(':focus-visible')) show();
            },
            { signal },
        );
        button.addEventListener(
            'blur',
            () => {
                if (owner === button && !hovering) hide();
            },
            { signal },
        );
        button.addEventListener('pointerdown', hide, { signal });
    }
    return { bind, hide };
}
