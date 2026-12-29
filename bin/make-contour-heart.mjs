// The closed-walk contours: rings of contour lines around one loop. Run node bin/make-contour-heart.mjs to redraw the
// SVG shared by WalkContours and the plain pages. No track data.
import { writeFileSync } from 'node:fs';

function ring(index) {
    // A gradual change of slope widens the spacing and slows the turn towards the edges.
    const radius = 79 + 49 * index + 0.9 * index ** 2;
    const phase = 2.09 - (0.09 * index) / (1 + 0.012 * index);
    const points = Array.from({ length: 48 }, (_, step) => {
        const a = (step / 48) * Math.PI * 2;
        const r =
            radius *
            (1 +
                0.2 * Math.sin(2 * a + phase) +
                0.11 * Math.sin(3 * a + phase * 1.7) +
                0.05 * Math.sin(5 * a + phase * 0.6));
        return { x: Math.round(r * Math.cos(a) * 2), y: Math.round(r * Math.sin(a) * 1.72) };
    });
    // Draw at four times the original scale. Integer midpoints let SVG's smooth quadratic
    // shorthand reflect each control point exactly, right through the last join.
    const mid = points.map(({ x, y }, i) => {
        const next = points[(i + 1) % points.length];
        return { x: x + next.x, y: y + next.y };
    });
    const start = mid.at(-1);
    const steps = mid.slice(1).map(({ x, y }, i) => `${x - mid[i].x} ${y - mid[i].y}`);
    return `M${start.x} ${start.y}Q${2 * points[0].x} ${2 * points[0].y} ${mid[0].x} ${mid[0].y}t${steps.join(' ')}Z`.replaceAll(
        ' -',
        '-',
    );
}

const paths = [Array.from({ length: 24 }, (_, i) => ring(25 - i)).join(''), ring(1), ring(0)];
const svg = [
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="-2000 -2000 4000 4000">',
    // Keep the gold quieter than the primary action, including in an external SVG <use>.
    ...['rings', 'halo', 'heart'].map(
        (id, i) =>
            `<path id="${id}" opacity="${i === 0 ? 0.7 : 0.4}" vector-effect="non-scaling-stroke" d="${paths[i]}"/>`,
    ),
    '</svg>',
];
writeFileSync(new URL('../resources/contour-heart.svg', import.meta.url), svg.join('\n') + '\n');
