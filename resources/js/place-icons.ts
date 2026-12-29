// Shared by the map and the place picker, without loading Vue for the map.

/** Each pictogram fits a 24 by 24 view box, stroked with round caps and joins. */
export const placePaths = {
    parking: 'M8 20V4h5a5 5 0 0 1 0 10H8',
    view: 'M2 12Q12 -2 22 12Q12 26 2 12ZM15 12a3 3 0 1 1-6 0a3 3 0 1 1 6 0',
    water: 'M12 2Q5 11 5 14a7 7 0 0 0 14 0q0-3-7-12ZM9 15q0 2 2 2',
    campfire: 'M12 2q7 6 5 10q2-1 2-3q5 11-7 12Q0 20 6 9l3 3Q8 7 12 2ZM12 21q-5-2 0-7q5 5 0 7Z',
    swimming: 'M2 19q2-3 5 0q2 2 5 0q2-2 5 0q2 2 5 0M4 15l7-6-3-4H4M11 9l5 6M20 8a2 2 0 1 1-4 0a2 2 0 0 1 4 0',
    caution: 'M10 5Q12 1 14 5L22 19Q23 21 20 21H4Q1 21 2 19ZM12 10v4m0 3v.1',
    danger: 'M8 2h8l6 6v8l-6 6H8l-6-6V8zM12 7v6m0 4v.1',
    bus: 'M5 18V6q0-3 3-3h8q3 0 3 3v12H5Zm0-7h14M7 18v3m10-3v3M8 15h.1m7.9 0h.1',
    bench: 'M4 6h16v5H4zM2 15h20M6 11v9m12-9v9',
    hut: 'M2 11l10-8 10 8M5 9v12h14V9M10 21v-7h4v7',
    shelter: 'M2 10l10-7 10 7M5 10v11m14-11v11M2 10h20',
    shop: 'M3 10l2-6h14l2 6q-3 4-6 0q-3 4-6 0q-3 4-6 0ZM5 12v8h14v-8',
    fishing: 'M6 12q7-11 16 0q-9 11-16 0ZM6 12l-4-5v10zM17 11h.1',
    toilet: 'M12 3v18M6 5h.1M18 5h.1M3 12V9h6v3M6 10v10m12-11-4 7h8l-4-7Zm0 7v4',
    other: 'M20 10q0 5-8 12Q4 15 4 10a8 8 0 1 1 16 0ZM15 10a3 3 0 1 1-6 0a3 3 0 1 1 6 0',
};

/** The only symbols the map can turn into style images. */
export type PlaceKind = keyof typeof placePaths;

/** White pictograms on dark discs with white rims stay legible on both light terrain and dark imagery. */
const colours: Partial<Record<PlaceKind, string>> = {
    parking: '#2053b8',
    bus: '#2053b8',
    water: '#036994',
    swimming: '#036994',
    fishing: '#036994',
    caution: '#a04d06',
    campfire: '#a04d06',
    danger: '#b42331',
    other: '#46536c',
};

/** The same coloured discs identify a place in the picker and on the map. */
export function placeColour(kind: PlaceKind): string {
    return colours[kind] ?? '#11645b';
}

// Common GPX names used by other editors. The original symbol stays untouched in the file.
const aliases: Record<string, PlaceKind> = {
    'parking area': 'parking',
    'picnic area': 'bench',
    'scenic area': 'view',
    'drinking water': 'water',
    lodge: 'hut',
    restroom: 'toilet',
    restrooms: 'toilet',
    viewpoint: 'view',
};

/** Imported symbols are arbitrary text. An unfamiliar one gets the generic pin. */
export function placeKind(symbol: string | null): PlaceKind {
    const key = symbol?.trim().toLowerCase() ?? '';
    if (Object.hasOwn(placePaths, key)) return key as PlaceKind;
    return Object.hasOwn(aliases, key) ? aliases[key] : 'other';
}

/** A marker for the style atlas or the one moving preview above the map. */
export function placeBadge(kind: PlaceKind) {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 64;
    const pen = canvas.getContext('2d');
    if (!pen) return null;
    pen.arc(32, 32, 29, 0, Math.PI * 2);
    pen.fillStyle = placeColour(kind);
    pen.fill();
    pen.strokeStyle = '#ffffff';
    pen.lineWidth = 4;
    pen.stroke();
    // Centre the 24-unit view box in 42 pixels, leaving room for the rim.
    pen.translate(11, 11);
    pen.scale(1.75, 1.75);
    pen.lineCap = pen.lineJoin = 'round';
    pen.lineWidth = kind === 'parking' ? 3.4 : 2.2;
    pen.stroke(new Path2D(placePaths[kind]));
    return { canvas, pen };
}
