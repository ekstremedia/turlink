/**
 * Contrast on the outdoor map (R30). Measure the unmodified ground and roads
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

const tokens = Object.fromEntries(
    [...read('resources/css/map-tokens.css').matchAll(/--heat-([\w-]+): (#[\da-f]{6});/g)].map(([, name, hex]) => [
        name,
        rgb(hex),
    ]),
);
const scale = ['low', 'two', 'three', 'mid', 'six', 'eight', 'high'];

/** The relative luminance of WCAG 2. */
const luminance = (colour) =>
    colour
        .map((value) => value / 255)
        .map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4))
        .reduce((sum, c, i) => sum + c * [0.2126, 0.7152, 0.0722][i], 0);
const contrast = (one, other) => {
    const [dark, light] = [luminance(one), luminance(other)].sort((a, b) => a - b);
    return (light + 0.05) / (dark + 0.05);
};

test('the heat scale can be read without its hues: each step is lighter, and its ends are 3:1 apart', () => {
    const lightness = scale.map((name) => lab(tokens[name])[0]);
    for (const [i, value] of lightness.slice(1).entries())
        assert.ok(value - lightness[i] >= 3, `${scale[i + 1]} is ${value - lightness[i]} lighter than ${scale[i]}`);
    const ends = contrast(tokens.low, tokens.high);
    assert.ok(ends >= 3, `the ends: ${ends}`);
    // The ground of the outdoor map, which both ends are drawn on.
    const paper = rgb('#f3f1ea');
    for (const name of scale) assert.ok(contrast(tokens[name], paper) >= 3, `${name} on the ground`);
    const legend = /^\.heat-legend::before \{[^}]*\}/m.exec(read('resources/css/map.css'))[0];
    assert.deepEqual(
        [...legend.matchAll(/var\(--heat-(\w+)\),?\n/g)].map(([, name]) => name),
        scale,
    );
});

test('every heat stop stays distinct from the routes and roads on the outdoor map', () => {
    const layers = JSON.parse(read('public/map/outdoor.json')).layers;
    const fill = layers.find(({ id }) => id === 'landcover').paint['fill-color'];
    const ground = fill.filter((value) => typeof value === 'string' && value.startsWith('#'));
    const roads = layers.filter(({ id }) => /^road-.*-fill$/.test(id)).map(({ paint }) => rgb(paint['line-color']));
    assert.ok(tokens.route, 'the route colour beneath the heatmap is defined');
    const routes = ground.flatMap((hex) => [0.78, 0.9].map((alpha) => over(tokens.route, rgb(hex), alpha)));
    const stops = scale.map((name) => lab(tokens[name]));
    const minimum = (colours) =>
        Math.min(...colours.flatMap((colour) => stops.map((stop) => difference(lab(colour), stop))));
    const route = minimum(routes);
    const road = minimum(roads);
    assert.ok(Number.isFinite(route) && route >= 14, `nearest route: ${route}`);
    assert.ok(Number.isFinite(road) && road >= 12, `nearest road: ${road}`);
});
