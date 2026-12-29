// Our own button in kart3d's column of buttons at the map's right: the visitor's position (`here.ts`). kart3d has no option
// for a host's button, so ours is put among its own and wears their class, which gives it the size, the focus ring, the hover
// and the pressed look. How many fit in a column is `css/trip-map.css`.

/** What a button of ours is made of. */
export interface RailButton {
    /** Its own class, which also says where it is for the next one. */
    className: string;
    /** Its name, for a screen reader and as the tooltip. */
    name: string;
    /** What is drawn in the icon's 24 x 24 box, as SVG. */
    icon: string;
    /** The button it stands after; at the column's end where there is none. */
    after: string;
}

/** Makes the button and puts it in the column of `host`. A map without a column (no controls) leaves it unattached. */
export function addRailButton(host: HTMLElement, { className, name, icon, after }: RailButton): HTMLButtonElement {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = `kart3d-button ${className}`;
    button.title = name;
    button.setAttribute('aria-label', name);
    button.innerHTML = `<svg class="kart3d-icon" viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${icon}</svg>`;
    const rail = host.querySelector('.kart3d-rail');
    const before = rail?.querySelector(after);
    if (before) before.after(button);
    else rail?.append(button);
    return button;
}
