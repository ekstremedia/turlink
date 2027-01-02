// What the server's place icons are made from, for the script that draws them and the test that they are up to date.
import { createHash } from 'node:crypto';
import { placeColour, placePaths } from '../../resources/js/place-icons.ts';

/** Pixels on each side of an icon. The mail's picture is shown at half its size. */
export const SIZE = 36;

/** The kinds in the order they are drawn, and a fingerprint of everything that decides how they look. */
export function placeIcons() {
    const kinds = Object.keys(placePaths);
    const paths = Object.values(placePaths);
    const colours = kinds.map(placeColour);
    const source = createHash('sha256')
        .update(JSON.stringify([SIZE, kinds, paths, colours]))
        .digest('hex')
        .slice(0, 16);
    return { kinds, paths, colours, source };
}
