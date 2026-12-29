// Draw only the visible part. Neither picture format serializes GPX, geographic coordinates or waypoint text.
import type { Map as MapLibre } from 'maplibre-gl';
import type { Track } from './track';
import type { Metres } from '../record/types';
import { profilePaths } from '../record/profile';
import { profileSamples } from '../record/format';

type Position = { lat: number; lon: number };
type XY = { x: number; y: number };

/** Indices stay local to the input. Never connect separate runs or use hidden positions for artwork bounds. */
export interface VisibleLine {
    runs: number[][];
    stops: Position[];
    distance: number;
}

/** Cut along the line. Check each marker geographically too, including GPX waypoints at the original endpoints. */
export function visibleLine(
    track: Track,
    hide: number,
    metres: Metres,
    privateStops = new Set<string>(),
): VisibleLine | null {
    const n = track.pointCount;
    if (n < 2) return null;
    const at = (i: number) => ({ lon: track.lon[i]!, lat: track.lat[i]! });
    const start = at(0),
        end = at(n - 1);
    const total = track.distance[n - 1]!;
    const runs: number[][] = [];
    let distance = 0;
    for (const [index, a] of track.starts.entries()) {
        const run: number[] = [];
        const through = track.starts[index + 1] ?? n;
        for (let i = a; i < through; i++) {
            if (track.distance[i]! >= hide && total - track.distance[i]! >= hide) run.push(i);
        }
        if (run.length > 1) {
            runs.push(run);
            distance += track.distance[run.at(-1)!]! - track.distance[run[0]!]!;
        }
    }
    if (!runs.length) return null;
    const stops = track.waypoints.filter(
        (p) =>
            !privateStops.has(`${p.lat},${p.lon}`) &&
            (hide === 0 || (metres(p, start) >= hide && metres(p, end) >= hide)),
    );
    return { runs, stops, distance };
}

const credit = [
    '© OpenMapTiles © OpenStreetMap contributors',
    'Mapterhorn · © Kartverket, Norwegian Polar Institute, Copernicus DEM',
];
const escape = (s: string) => s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
const coords = ({ x, y }: XY) => x.toFixed(2) + ' ' + y.toFixed(2);

/** A print-sized line, marker circles and a separate height profile. Only a requested caption becomes text. */
export function lineSvg(track: Track, shown: VisibleLine, caption: string) {
    let west = Infinity,
        east = -Infinity,
        north = -Infinity,
        south = Infinity;
    const point = (i: number) => ({ lat: track.lat[i]!, lon: track.lon[i]! });
    const include = ({ lat, lon }: Position) => {
        west = Math.min(lon, west);
        east = Math.max(lon, east);
        north = Math.max(lat, north);
        south = Math.min(lat, south);
    };
    for (const run of shown.runs) for (const i of run) include(point(i));
    shown.stops.forEach(include);
    const narrow = Math.cos(((north + south) * Math.PI) / 360);
    const scale = Math.min(1080 / Math.max(1e-9, (east - west) * narrow), 570 / Math.max(1e-9, north - south));
    const project = ({ lon, lat }: Position) => ({
        x: 600 + (lon - (west + east) / 2) * narrow * scale,
        y: 350 - (lat - (north + south) / 2) * scale,
    });
    const shapes = shown.runs.map((run) => '<path d="M' + run.map((i) => coords(project(point(i)))).join(' L') + '"/>');
    const markers = shown.stops.map((p) => {
        const { x, y } = project(p);
        return `<circle cx="${x.toFixed(2)}" cy="${y.toFixed(2)}" r="12"/>`;
    });
    const heights = shown.runs.flatMap((run) => run.map((i) => track.ele[i]!).filter(Number.isFinite));
    const profile = heights.length > 1 ? profilePaths(profileSamples(heights)) : null;
    return `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="900" viewBox="0 0 1200 900">
<g fill="none" stroke="#0c584d" stroke-width="7" stroke-linecap="round" stroke-linejoin="round">${shapes.join('')}</g>
<g fill="#ffc261" stroke="#0c584d" stroke-width="4">${markers.join('')}</g>
${profile ? `<g transform="translate(60 672) scale(3.6 1.35)"><path d="${profile.area}" fill="#0c584d" opacity=".12"/><path d="${profile.line}" fill="none" stroke="#0c584d" stroke-width="3" vector-effect="non-scaling-stroke"/></g>` : ''}
${caption ? `<text x="60" y="855" fill="#0c584d" font-family="sans-serif" font-weight="bold" font-size="30"${caption.length > 60 ? ' textLength="1080" lengthAdjust="spacingAndGlyphs"' : ''}>${escape(caption)}</text>` : ''}</svg>`;
}

/** Refuse satellite imagery even if a future map style gives its raster source another name. */
export function canPrint(map?: MapLibre | null): boolean {
    const style = map?.getStyle();
    return (
        !!style &&
        !!style.sources.basemap &&
        !Object.entries(style.sources).some(
            ([id, source]) => /satellite|esri/i.test(id) || (source.type === 'raster' && id !== 'kart3d-basemap-host'),
        )
    );
}

/** Copy a fresh frame before WebGL releases its buffer. Hide every overlay, draw only the cut route, then restore the map. */
export async function mapPng(map: MapLibre, track: Track, shown: VisibleLine, caption: string): Promise<Blob> {
    if (!canPrint(map)) throw new Error('map unavailable');
    const style = map.getStyle();
    const layers = style.layers.filter(
        (layer) =>
            'source' in layer &&
            typeof layer.source === 'string' &&
            style.sources[layer.source]?.type === 'geojson' &&
            map.getLayoutProperty(layer.id, 'visibility') !== 'none',
    );
    const output = document.createElement('canvas');
    const ctx = output.getContext('2d');
    if (!ctx) throw new Error('canvas unavailable');
    const source = map.getCanvas();
    const w = source.clientWidth,
        h = source.clientHeight;
    if (!w || !h) throw new Error('map not visible');
    // Cap memory even on a wide high-DPI display.
    const scale = Math.min(3, 3200 / Math.max(w, h));
    output.width = Math.round(w * scale);
    output.height = Math.round(h * scale);
    ctx.scale(scale, scale);
    try {
        await new Promise<void>((resolve, reject) => {
            const cleanup = () => {
                map.off('render', render);
                clearTimeout(timer);
            };
            function render() {
                cleanup();
                try {
                    if (
                        !canPrint(map) ||
                        layers.some((layer) => map.getLayoutProperty(layer.id, 'visibility') !== 'none')
                    )
                        throw new Error('style changed');
                    ctx!.drawImage(source, 0, 0, w, h);
                    resolve();
                } catch (error) {
                    reject(error);
                }
            }
            const timer = setTimeout(() => {
                cleanup();
                reject(new Error('map timeout'));
            }, 4000);
            map.on('render', render);
            for (const layer of layers) map.setLayoutProperty(layer.id, 'visibility', 'none');
            if (!layers.length) {
                cleanup();
                reject(new Error('route unavailable'));
            }
        });
        const project = ({ lon, lat }: Position) => map.project([lon, lat]);
        ctx.lineJoin = 'round';
        ctx.lineCap = 'round';
        ctx.beginPath();
        for (const run of shown.runs)
            for (const [index, i] of run.entries()) {
                const { x, y } = project({ lon: track.lon[i]!, lat: track.lat[i]! });
                if (index === 0) ctx.moveTo(x, y);
                else ctx.lineTo(x, y);
            }
        ctx.lineWidth = 6;
        ctx.strokeStyle = '#fff';
        ctx.stroke();
        ctx.lineWidth = 3.8;
        ctx.strokeStyle = '#cc372f';
        ctx.stroke();
        for (const stop of shown.stops) {
            const { x, y } = project(stop);
            ctx.beginPath();
            ctx.arc(x, y, 5, 0, Math.PI * 2);
            ctx.fillStyle = '#ffc261';
            ctx.fill();
            ctx.strokeStyle = '#0b3731';
            ctx.lineWidth = 2;
            ctx.stroke();
        }
        ctx.fillStyle = '#092923ed';
        ctx.fillRect(0, h - (caption ? 67 : 38), w, caption ? 67 : 38);
        ctx.fillStyle = '#fff';
        if (caption) {
            ctx.font = 'bold 18px sans-serif';
            ctx.fillText(caption, 12, h - 42, w - 24);
        }
        ctx.font = '11px sans-serif';
        credit.forEach((text, i) => ctx.fillText(text, 12, h - 21 + i * 14, w - 24));
    } finally {
        for (const layer of layers)
            if (map.getLayer(layer.id)) map.setLayoutProperty(layer.id, 'visibility', 'visible');
    }
    return new Promise((resolve, reject) =>
        output.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('PNG failed'))), 'image/png'),
    );
}
