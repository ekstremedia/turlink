/**
 * Contrast on the outdoor map (R30). Measure the painted colours, including the veil over the ground
 * and the partial opacity of routes. Two colours can have similar luminance and clearly different hues.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const rgb = (hex) => [...Buffer.from(hex.slice(1), 'hex')];
const over = (front, back, alpha) => front.map((channel, i) => channel * alpha + back[i] * (1 - alpha));

/** sRGB through XYZ to CIELAB with the D65 white point. */
function lab(rgb) {
    const [r, g, b] = rgb
        .map((value) => value / 255)
        .map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
    const f = (v) => (v > 216 / 24389 ? Math.cbrt(v) : ((24389 * v) / 27 + 16) / 116);
    const x = f((0.4124564 * r + 0.3575761 * g + 0.1804375 * b) / 0.95047);
    const y = f(0.2126729 * r + 0.7151522 * g + 0.072175 * b);
    const z = f((0.0193339 * r + 0.119192 * g + 0.9503041 * b) / 1.08883);
    return [116 * y - 16, 500 * (x - y), 200 * (y - z)];
}

/** CIEDE2000 with unit weights. Hue angles are in degrees, and cross zero by the shorter arc. */
function difference([l1, a1, b1], [l2, a2, b2]) {
    const radians = Math.PI / 180;
    const cos = (degrees) => Math.cos(degrees * radians);
    const sin = (degrees) => Math.sin(degrees * radians);
    const chroma = (c) => Math.sqrt(c ** 7 / (c ** 7 + 25 ** 7));
    const adjust = 1.5 - 0.5 * chroma((Math.hypot(a1, b1) + Math.hypot(a2, b2)) / 2);
    const hue = (a, b) => (Math.atan2(b, a * adjust) / radians + 360) % 360;
    const c1 = Math.hypot(a1 * adjust, b1);
    const c2 = Math.hypot(a2 * adjust, b2);
    const h1 = hue(a1, b1);
    const h2 = hue(a2, b2);
    const both = c1 * c2 > 0;
    const turn = Math.abs(h1 - h2) > 180;
    const dh = turn ? h2 - h1 + (h2 > h1 ? -360 : 360) : h2 - h1;
    const h = both ? (h1 + h2 + (turn ? (h1 + h2 >= 360 ? -360 : 360) : 0)) / 2 : h1 + h2;
    const c = (c1 + c2) / 2;
    const light = ((l1 + l2) / 2 - 50) ** 2;
    const t = 1 - 0.17 * cos(h - 30) + 0.24 * cos(2 * h) + 0.32 * cos(3 * h + 6) - 0.2 * cos(4 * h - 63);
    const rotation = -2 * chroma(c) * sin(60 * Math.exp(-(((h - 275) / 25) ** 2)));
    const dl = (l2 - l1) / (1 + (0.015 * light) / Math.sqrt(20 + light));
    const dc = (c2 - c1) / (1 + 0.045 * c);
    const dH = (2 * Math.sqrt(c1 * c2) * sin(dh / 2)) / (1 + 0.015 * c * t);
    return Math.sqrt(dl * dl + dc * dc + dH * dH + rotation * dc * dH);
}

test('the CIEDE2000 calculation agrees with the standard worked example', () => {
    assert.equal(difference([50, 2.6772, -79.7751], [50, 0, -82.7485]).toFixed(4), '2.0425');
});

test('every heat stop stays distinct from the routes and roads on the outdoor map', () => {
    const tokens = Object.fromEntries(
        [...read('resources/css/map-tokens.css').matchAll(/--heat-([\w-]+): (#[\da-f]{6});/g)].map(([, name, hex]) => [
            name,
            rgb(hex),
        ]),
    );
    const layers = JSON.parse(read('public/map/outdoor.json')).layers;
    const fill = layers.find(({ id }) => id === 'landcover').paint['fill-color'];
    const ground = fill.filter((value) => typeof value === 'string' && value.startsWith('#'));
    const veiled = (hex) => over(tokens.veil, rgb(hex), 0.42);
    const roads = layers.filter(({ id }) => /^road-.*-fill$/.test(id)).map(({ paint }) => veiled(paint['line-color']));
    const routes = ground.flatMap((hex) => [0.4, 0.6].map((alpha) => over(tokens.route, veiled(hex), alpha)));
    const stops = ['low', 'two', 'three', 'mid', 'six', 'eight', 'high'].map((name) => lab(tokens[name]));
    const minimum = (colours) =>
        Math.min(...colours.flatMap((colour) => stops.map((stop) => difference(lab(colour), stop))));
    const route = minimum(routes);
    const road = minimum(roads);
    assert.ok(Number.isFinite(route) && route >= 14, `nearest route: ${route}`);
    assert.ok(Number.isFinite(road) && road >= 12, `nearest road: ${road}`);
});
