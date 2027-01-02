// Interactive enhancement for the Public API introduction page on `api.turlink.no`.
// Fetches a real route from `/v1/routes` + `/v1/routes/{id}/geometry`, renders it on a
// progressive SVG-to-MapLibre mini-map alongside the live request and response, and wires copy buttons.

export {};

interface Credit {
    attribution: string;
    licence: string;
    licence_url: string;
    changes?: string;
}

interface RouteSummary {
    id: string;
    name?: string;
    number?: string;
    source: string;
    activity: string;
    grade?: string;
    length_m?: number;
    suspended?: boolean;
    credit: Credit;
}

interface RouteListResponse {
    routes: RouteSummary[];
}

interface GeoJsonFeature {
    type: 'Feature';
    id: string;
    bbox: [number, number, number, number];
    geometry: { type: 'LineString'; coordinates: number[][] } | { type: 'MultiLineString'; coordinates: number[][][] };
    properties: {
        name?: string;
        number?: string;
        credit: Credit;
    };
}

const main = document.querySelector('main')!;
let dispose: (() => void) | undefined;

/** Candidate queries tried in order so the live demo works in production, worktrees and test databases. */
const DEMO_QUERIES = [
    '/v1/routes?bbox=10.5,59.8,10.9,60.1&limit=10',
    '/v1/routes?source=walkers&limit=10',
    '/v1/routes?bbox=8.2,61.3,9.1,61.7&limit=10',
];

function setup(): void {
    dispose?.();
    const events = new AbortController();
    const { signal } = events;
    let cleanupMap: (() => void) | undefined;

    const copyStatus = main.querySelector<HTMLElement>('[data-copy-status]');
    const demoRoot = main.querySelector<HTMLElement>('[data-api-demo]');

    for (const button of main.querySelectorAll<HTMLButtonElement>('[data-copy-target]')) {
        button.addEventListener(
            'click',
            async () => {
                const selector = button.dataset.copyTarget;
                const source = selector ? main.querySelector(selector) : null;
                const text = source?.textContent?.trim() ?? '';
                if (!text) return;
                try {
                    await navigator.clipboard.writeText(text);
                    if (copyStatus) copyStatus.textContent = demoRoot?.dataset.copied ?? 'Copied.';
                } catch {
                    if (copyStatus) copyStatus.textContent = demoRoot?.dataset.copyFailed ?? 'Could not copy.';
                }
            },
            { signal },
        );
    }

    if (!demoRoot) {
        dispose = () => events.abort();
        return;
    }

    const mapHost = demoRoot.querySelector<HTMLElement>('[data-demo-map]')!;
    const nameEl = demoRoot.querySelector<HTMLElement>('[data-demo-name]')!;
    const creditEl = demoRoot.querySelector<HTMLElement>('[data-demo-credit]')!;
    const urlEl = demoRoot.querySelector<HTMLElement>('[data-demo-url]')!;
    const jsonEl = demoRoot.querySelector<HTMLElement>('[data-demo-json]')!;
    const statusEl = main.querySelector<HTMLElement>('[data-demo-status]');
    const controls = main.querySelector<HTMLElement>('[data-demo-controls]');
    const nextButton = main.querySelector<HTMLButtonElement>('[data-demo-next]');

    let routes: RouteSummary[] = [];
    let currentIndex = 0;

    async function showRoute(index: number): Promise<void> {
        const route = routes[index];
        if (!route || signal.aborted) return;

        const path = `/v1/routes/${route.id}/geometry`;
        urlEl.textContent = `${location.origin}${path}`;
        if (statusEl) statusEl.textContent = demoRoot?.dataset.loading ?? '';

        try {
            const response = await fetch(path, {
                headers: { Accept: 'application/geo+json' },
                signal,
            });
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            const feature = (await response.json()) as GeoJsonFeature;
            if (signal.aborted) return;

            const title = feature.properties.name ?? feature.properties.number ?? route.id;
            nameEl.textContent = title;
            creditEl.textContent = `${feature.properties.credit.attribution} · ${feature.properties.credit.licence}`;
            jsonEl.textContent = formatSnippet(feature);
            if (statusEl) statusEl.textContent = (demoRoot?.dataset.loaded ?? '{name}').replace('{name}', title);

            cleanupMap?.();
            cleanupMap = undefined;
            renderSvgRoute(mapHost, feature);

            // Lazily upgrade to MapLibre on self-hosted `/map/outdoor.json` if WebGL and tiles are available.
            void import('./api-intro-map')
                .then(({ mountMiniMap }) => {
                    if (signal.aborted) return;
                    return mountMiniMap(mapHost, feature, signal).then((teardown) => {
                        if (signal.aborted) {
                            teardown?.();
                        } else if (teardown) {
                            cleanupMap = teardown;
                        }
                    });
                })
                .catch(() => {
                    // Keep the crisp SVG fallback when WebGL or map tiles are unavailable.
                });
        } catch {
            if (!signal.aborted && statusEl) {
                statusEl.textContent = demoRoot?.dataset.failed ?? '';
            }
        }
    }

    async function loadRoutes(): Promise<void> {
        for (const query of DEMO_QUERIES) {
            if (signal.aborted) return;
            try {
                const res = await fetch(query, { signal });
                if (!res.ok) continue;
                const payload = (await res.json()) as RouteListResponse;
                const usable = (payload.routes ?? []).filter((r) => !r.suspended);
                if (usable.length > 0) {
                    routes = usable;
                    break;
                }
            } catch {
                if (signal.aborted) return;
            }
        }

        if (signal.aborted) return;
        if (routes.length === 0) {
            if (statusEl) statusEl.textContent = demoRoot?.dataset.empty ?? '';
            return;
        }
        if (controls && routes.length > 1) {
            controls.hidden = false;
        }
        await showRoute(0);
    }

    nextButton?.addEventListener(
        'click',
        () => {
            if (routes.length < 2) return;
            currentIndex = (currentIndex + 1) % routes.length;
            void showRoute(currentIndex);
        },
        { signal },
    );

    void loadRoutes();

    dispose = () => {
        events.abort();
        cleanupMap?.();
    };
}

/** Keeps the displayed JSON snippet readable by truncating long coordinate arrays. */
function formatSnippet(feature: GeoJsonFeature): string {
    const truncated = structuredClone(feature);
    if (truncated.geometry.type === 'LineString' && truncated.geometry.coordinates.length > 4) {
        const coords = truncated.geometry.coordinates;
        truncated.geometry.coordinates = [coords[0]!, coords[1]!, coords[coords.length - 1]!];
    } else if (truncated.geometry.type === 'MultiLineString') {
        truncated.geometry.coordinates = truncated.geometry.coordinates
            .slice(0, 2)
            .map((seg) => (seg.length > 3 ? [seg[0]!, seg[seg.length - 1]!] : seg));
    }
    return JSON.stringify(truncated, null, 2);
}

/** Renders an instant, accessible SVG route preview as baseline and fallback. */
function renderSvgRoute(host: HTMLElement, feature: GeoJsonFeature): void {
    const lines =
        feature.geometry.type === 'LineString' ? [feature.geometry.coordinates] : feature.geometry.coordinates;
    const all = lines.flat();
    if (all.length === 0) return;

    const [west, south, east, north] = feature.bbox;
    const midLat = ((south + north) / 2) * (Math.PI / 180);
    const cosLat = Math.max(Math.cos(midLat), 0.1);
    const spanX = Math.max((east - west) * cosLat, 1e-5);
    const spanY = Math.max(north - south, 1e-5);
    const width = 480;
    const height = 300;
    const pad = 28;
    const scale = Math.min((width - pad * 2) / spanX, (height - pad * 2) / spanY);
    const offsetX = (width - spanX * scale) / 2;
    const offsetY = (height - spanY * scale) / 2;

    const project = (pt: number[]): [number, number] => [
        offsetX + (pt[0]! - west) * cosLat * scale,
        height - (offsetY + (pt[1]! - south) * scale),
    ];

    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', `0 0 ${width} ${height}`);
    svg.setAttribute('role', 'img');
    svg.setAttribute('aria-label', feature.properties.name ?? 'Route line');

    for (const seg of lines) {
        if (seg.length < 2) continue;
        const poly = document.createElementNS(ns, 'polyline');
        poly.setAttribute(
            'points',
            seg
                .map(project)
                .map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`)
                .join(' '),
        );
        poly.setAttribute('fill', 'none');
        poly.setAttribute('stroke', 'var(--accent)');
        poly.setAttribute('stroke-width', '3.5');
        poly.setAttribute('stroke-linecap', 'round');
        poly.setAttribute('stroke-linejoin', 'round');
        svg.append(poly);
    }

    const start = all[0];
    if (start) {
        const [sx, sy] = project(start);
        const dot = document.createElementNS(ns, 'circle');
        dot.setAttribute('cx', sx.toFixed(1));
        dot.setAttribute('cy', sy.toFixed(1));
        dot.setAttribute('r', '5.5');
        dot.setAttribute('fill', 'var(--accent)');
        dot.setAttribute('stroke', 'var(--base)');
        dot.setAttribute('stroke-width', '2');
        svg.append(dot);
    }

    host.replaceChildren(svg);
}

setup();
new MutationObserver(setup).observe(main, { childList: true });
