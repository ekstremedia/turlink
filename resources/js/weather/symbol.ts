// The weather's symbols (`components/map/WeatherSymbol.vue`), drawn from MET's code. Its 83 codes are made of a few parts
// (a sun or a moon, a cloud, drops, flakes, lightning, fog), and so are these: one shape for each part, put together by
// what the code says. So no icon file is shipped or asked for, and the colours are the stylesheet's (`weather.css`).
//
// The markup is made here and only here, of numbers and the parts below: nothing of the answer is written into it.

/** Lucide's cloud, filled: from 2, 5 to 22, 19. */
const CLOUD = 'M17.5 19H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9Z';
/** Lucide's moon, filled, in a box of 24 by 24. */
const MOON =
    'M20.985 12.486a9 9 0 1 1-9.473-9.472c.405-.022.617.46.402.803a6 6 0 0 0 8.268 8.268c.344-.215.825-.004.803.401';

/**
 * A code of MET's: `clearsky_night`, `heavyrainshowersandthunder_day`, `cloudy`. MET writes two of them with an `s` too
 * many (`lightssleetshowersandthunder`, `lightssnowshowersandthunder`).
 */
const CODE =
    /^(?:(?<sky>clearsky|fair|partlycloudy|cloudy|fog)|(?<amount>lights?|heavy)?(?<kind>rain|sleet|snow)(?<showers>showers)?(?<thunder>andthunder)?)(?:_(?<time>day|night|polartwilight))?$/;

type Time = 'day' | 'night' | 'polartwilight';
type Fall = 'drop' | 'flake';

/** What falls when it is light, ordinary and heavy: one, two or three, and sleet some of each. */
const FALLS: Record<string, Fall[][]> = {
    rain: [['drop'], ['drop', 'drop'], ['drop', 'drop', 'drop']],
    snow: [['flake'], ['flake', 'flake'], ['flake', 'flake', 'flake']],
    sleet: [
        ['drop', 'flake'],
        ['drop', 'flake', 'drop'],
        ['drop', 'flake', 'drop', 'flake'],
    ],
};

/** A number as the markup writes it: a hundredth of a unit is finer than a screen shows. */
const short = (value: number) => String(Math.round(value * 100) / 100);
/** A part moved and scaled. The scale has a decimal more, because it multiplies. */
const placed = (x: number, y: number, scale: number) =>
    `translate(${short(x)} ${short(y)}) scale(${Math.round(scale * 1000) / 1000})`;

/**
 * The sun round x, y, or at night the moon there. `sun` is the disc's radius; `moon` is its size in the same measure,
 * where 7.2 draws Lucide's moon as it is. In polar twilight the sun has no rays.
 */
function light(time: Time, x: number, y: number, sun: number, moon: number) {
    if (time === 'night') {
        const scale = moon / 7.2;
        return `<path class="wx-moon" transform="${placed(x - 12 * scale, y - 12 * scale, scale)}" d="${MOON}"/>`;
    }
    const disc = `<circle class="wx-sun" cx="${short(x)}" cy="${short(y)}" r="${short(sun)}"/>`;
    if (time === 'polartwilight') return disc;
    let rays = '';
    for (let eighth = 0; eighth < 8; eighth++) {
        const dx = Math.cos((eighth * Math.PI) / 4);
        const dy = Math.sin((eighth * Math.PI) / 4);
        const [near, far] = [sun + 2.3, sun + 4.3];
        rays += `M${short(x + dx * near)} ${short(y + dy * near)}L${short(x + dx * far)} ${short(y + dy * far)}`;
    }
    return `${disc}<path class="wx-rays" d="${rays}"/>`;
}

/** A cloud with its top left corner at x, y. */
const cloud = (x: number, y: number, scale: number) =>
    `<path class="wx-cloud" transform="${placed(x - 2 * scale, y - 5 * scale, scale)}" d="${CLOUD}"/>`;

/**
 * A cloud in front of `behind`, which is cut free of it with a margin, so that the two are told apart on any ground,
 * also a see-through one. The cut is a mask named `id`.
 */
function cloudBefore(behind: string, id: string, x: number, y: number, scale: number) {
    const at = placed(x - 2 * scale, y - 5 * scale, scale);
    return (
        `<mask id="${id}" maskUnits="userSpaceOnUse" x="0" y="0" width="32" height="32">` +
        `<path fill="#fff" d="M0 0h32v32H0z"/>` +
        `<path transform="${at}" d="${CLOUD}" fill="#000" stroke="#000" stroke-width="${short(3.6 / scale)}" stroke-linejoin="round"/>` +
        `</mask><g mask="url(#${id})">${behind}</g>${cloud(x, y, scale)}`
    );
}

const drop = (x: number) => `<path class="wx-drop" d="M${short(x + 1)} 23.4l-2 4.2"/>`;
const flake = (x: number) =>
    `<path class="wx-flake" d="M${short(x)} 23.2v5M${short(x - 2.2)} 24.45l4.4 2.5M${short(x + 2.2)} 24.45l-4.4 2.5"/>`;
const bolt = (x: number) => `<path class="wx-bolt" d="M${short(x + 1)} 20.5l-4 5.6h3.2l-1.2 4.4 4.8-6h-3.2l1.6-4Z"/>`;

/**
 * The inside of an `<svg viewBox="0 0 32 32">` for MET's symbol `code`, or `null` for a code we have no drawing for.
 * `maskId` names the mask of a drawing that has one: it must be this drawing's alone on the page, because a mask that is
 * found in a hidden `<svg>` does not work.
 */
export function drawSymbol(code: string | undefined, maskId: string): string | null {
    const parts = CODE.exec(code ?? '')?.groups;
    if (!parts) return null;
    const { sky, amount, kind, showers, thunder } = parts;
    const time = (parts.time ?? 'day') as Time;

    if (sky === 'clearsky') return light(time, 16, 16, 7.2, 10);
    if (sky === 'fair') return cloudBefore(light(time, 17.5, 13, 6.2, 8.5), maskId, 3, 17, 0.72);
    if (sky === 'partlycloudy') return cloudBefore(light(time, 21.5, 10, 5, 7), maskId, 2.5, 10.5, 1.14);
    if (sky === 'cloudy') return cloud(3, 7, 1.3);
    if (sky === 'fog') return `${cloud(5, 2.5, 1.1)}<path class="wx-fog" d="M5 23h22M9 28h14"/>`;

    // Showers have the sun or the moon behind their cloud, which then stands a little to the left.
    const over = showers ? cloudBefore(light(time, 21.5, 7.6, 4, 6), maskId, 3, 5.2, 1.03) : cloud(4, 3, 1.2);
    const middle = showers ? 13.5 : 16;
    const falls = FALLS[kind!]![amount === 'heavy' ? 2 : amount ? 0 : 1]!;
    const fall = (what: Fall, x: number) => (what === 'drop' ? drop(x) : flake(x));
    // Lightning stands in the middle, with room for one of what falls on each side of it.
    if (thunder) {
        const beside = falls.slice(0, 2).map((what, i) => fall(what, middle + (i ? 7 : -6.5)));
        return over + bolt(middle) + beside.join('');
    }
    const gap = falls.length < 4 ? 6 : 5.2;
    return over + falls.map((what, i) => fall(what, middle + (i - (falls.length - 1) / 2) * gap)).join('');
}
