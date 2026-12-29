// The weather's symbols (`resources/js/weather/symbol.ts`), held to the design's drawings of all 83 of MET's codes.
// `weather-symbols.json` is those drawings in short: each shape once, with its paint and its numbers, and for each code the
// shapes it is made of, in the order they are drawn. A shape `behind` is cut free of the cloud before it, along `cut`.
// Our side of the comparison takes its paint from `weather.css`, so the classes and their rules are held too.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vite-plus/test';
import { drawSymbol } from '../../resources/js/weather/symbol';

const design = JSON.parse(readFileSync('tests/unit/weather-symbols.json', 'utf8')) as {
    parts: string[];
    symbols: Record<string, string>;
};

/** The declarations of each class in `weather.css`, a colour token by its name. */
const styles: Record<string, Record<string, string>> = {};
const css = readFileSync('resources/css/weather.css', 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
for (const [, selectors, body] of css.matchAll(/([^{}]+)\{([^}]*)\}/g)) {
    const declarations = [...body!.matchAll(/([\w-]+):\s*([^;]+);/g)].map(
        ([, property, value]) => [property!, value!.replace(/^var\(--(\w+)\)$/, '$1')] as const,
    );
    for (const selector of selectors!.split(',')) {
        Object.assign((styles[selector.trim()] ??= {}), Object.fromEntries(declarations));
    }
}

/** A path or a transform as its words and numbers, so that `14.0` and `14` are the same drawing. */
const tokens = (data: string) =>
    data
        .match(/[a-z]+|-?(?:\d+(?:\.\d+)?|\.\d+)/gi)!
        .map((token) => (/[a-z]/i.test(token) ? token : Number(token)))
        .join(' ');

function geometry(element: Element) {
    if (element.localName === 'circle') {
        return `circle ${['cx', 'cy', 'r'].map((name) => Number(element.getAttribute(name))).join(' ')}`;
    }
    let data = element.getAttribute('d')!;
    // The eight rays of a sun are the same sun from whichever one the drawing begins.
    const segments = data.split('M').filter(Boolean);
    if (segments.length > 7) data = 'M' + segments.sort().join('M');
    return tokens(`${element.getAttribute('transform') ?? ''} ${data}`);
}

function paint(element: Element) {
    const style = styles[`.${element.getAttribute('class')}`]!;
    const colour = (value: string | undefined) => (value === 'none' ? undefined : value);
    const fill = colour(style.fill);
    const stroke = colour(style.stroke);
    return [
        fill && `fill=${fill}`,
        stroke &&
            `stroke=${stroke} ${Number(style['stroke-width'])} ${style['stroke-linecap'] ?? '-'} ${style['stroke-linejoin'] ?? '-'}`,
    ]
        .filter(Boolean)
        .join(' ');
}

/** The shapes of a drawing, in the fixture's words. */
function shapes(element: Element, prefix = ''): string[] {
    return [...element.children].flatMap((child) => {
        if (child.localName === 'g') {
            expect(child.getAttribute('mask')).toBe('url(#cut)');
            return shapes(child, 'behind ');
        }
        if (child.localName === 'mask') {
            // The mask shows everything but the cloud with a margin round it.
            const [ground, cut] = child.children;
            expect([child.id, ground!.getAttribute('fill'), cut!.getAttribute('fill')]).toEqual([
                'cut',
                '#fff',
                '#000',
            ]);
            return [`cut ${geometry(cut!)} ${Number(cut!.getAttribute('stroke-width'))}`];
        }
        return [`${prefix}${paint(child)}: ${geometry(child)}`];
    });
}

const parsed = (drawing: string) =>
    new DOMParser().parseFromString(`<svg xmlns="http://www.w3.org/2000/svg">${drawing}</svg>`, 'image/svg+xml')
        .documentElement;

describe('the symbols', () => {
    it('are the design’s drawings, for every one of MET’s 83 codes', () => {
        expect(Object.keys(design.symbols)).toHaveLength(83);
        for (const [code, parts] of Object.entries(design.symbols)) {
            const drawing = drawSymbol(code, 'cut');
            expect(drawing, code).not.toBeNull();
            expect(shapes(parsed(drawing!)), code).toEqual(parts.split(' ').map((i) => design.parts[Number(i)]));
        }
    });

    it('are not drawn for a code that is not one of MET’s', () => {
        for (const code of [undefined, '', 'hail', 'rain_day"><script>', 'clearsky_noon', 'constructor']) {
            expect(drawSymbol(code, 'cut'), String(code)).toBeNull();
        }
    });
});
