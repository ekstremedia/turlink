// Lazy-loaded MapLibre mini-map for the Public API introduction page on `api.turlink.no`.
// Uses only TurLink's self-hosted `/map/outdoor.json` style and `/tiles/*` archives — zero external hosts.

import { Map as MapLibreMap, addProtocol } from 'maplibre-gl';
import { Protocol } from 'pmtiles';

interface GeoJsonFeature {
    type: 'Feature';
    bbox: [number, number, number, number];
    geometry: { type: 'LineString'; coordinates: number[][] } | { type: 'MultiLineString'; coordinates: number[][][] };
}

let protocolRegistered = false;

export async function mountMiniMap(
    host: HTMLElement,
    feature: GeoJsonFeature,
    signal: AbortSignal,
): Promise<(() => void) | undefined> {
    // Verify the self-hosted style exists before creating a WebGL context.
    const styleCheck = await fetch('/map/outdoor.json', { signal });
    if (!styleCheck.ok || signal.aborted) return undefined;

    if (!protocolRegistered) {
        const protocol = new Protocol();
        addProtocol('pmtiles', protocol.tile);
        protocolRegistered = true;
    }

    const canvasHost = document.createElement('div');
    canvasHost.style.width = '100%';
    canvasHost.style.height = '100%';
    canvasHost.style.minHeight = '16rem';

    let map: MapLibreMap;
    try {
        map = new MapLibreMap({
            container: canvasHost,
            style: '/map/outdoor.json',
            bounds: [
                [feature.bbox[0], feature.bbox[1]],
                [feature.bbox[2], feature.bbox[3]],
            ],
            fitBoundsOptions: { padding: 36, maxZoom: 14 },
            attributionControl: false,
            interactive: true,
        });
    } catch {
        return undefined;
    }

    return new Promise((resolve) => {
        let settled = false;
        const finish = (teardown?: () => void) => {
            if (settled) return;
            settled = true;
            resolve(teardown);
        };

        map.once('error', () => {
            map.remove();
            finish(undefined);
        });

        map.once('load', () => {
            if (signal.aborted) {
                map.remove();
                finish(undefined);
                return;
            }
            map.addSource('demo-route', {
                type: 'geojson',
                data: feature as GeoJSON.Feature,
            });
            map.addLayer({
                id: 'demo-route-casing',
                type: 'line',
                source: 'demo-route',
                layout: { 'line-cap': 'round', 'line-join': 'round' },
                paint: { 'line-color': '#ffffff', 'line-width': 6, 'line-opacity': 0.85 },
            });
            map.addLayer({
                id: 'demo-route-line',
                type: 'line',
                source: 'demo-route',
                layout: { 'line-cap': 'round', 'line-join': 'round' },
                paint: { 'line-color': '#0f766e', 'line-width': 3.5 },
            });
            host.replaceChildren(canvasHost);
            map.resize();
            finish(() => map.remove());
        });
    });
}
