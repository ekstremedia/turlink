// TurLink's map style, made ready for kart3d: the addresses put where this deployment keeps its
// files, the layers split off from the style's background, and the two things kart3d is told.
//
// `public/map/outdoor.json` (written by `npm run map`) names the tile archives as
// `pmtiles:///tiles/<file>.pmtiles`, and the glyphs and sprite by a path. Those are right for a
// page served from the app itself; `TILES_URL` can move the archives (a web server, another host
// of ours), and MapLibre wants the glyphs and the sprite as absolute URLs. This file rewrites them,
// and nothing else: the style stays what the generator wrote.
//
// Everything here is plain data in, plain data out, so a test can check each address without a map.
import type { LayerSpecification, SourceSpecification } from 'maplibre-gl';

/** The part of `outdoor.json` this file reads; the rest passes through as it is. */
export interface StyleJson {
    sources: Record<string, SourceSpecification>;
    layers: LayerSpecification[];
    glyphs: string;
    sprite: string;
}

/**
 * The id of the one raster basemap kart3d insists on. Its tiles are never fetched (its layer is
 * hidden in `onStyleLoad`); it exists to carry the credit and to give the style's layers a place to go.
 */
export const PLACEHOLDER_ID = 'host';
/** The id kart3d gives that basemap's layer: the style's layers are added below it, so the route stays on top. */
export const PLACEHOLDER_LAYER = `kart3d-basemap-${PLACEHOLDER_ID}`;
/**
 * A 1x1 transparent PNG as a `data:` address: the one raster basemap kart3d insists on. Its layer is
 * hidden before the first draw, and if a tile were asked for it would be answered from the address
 * itself, so no request could ever leave the page for it.
 */
export const PLACEHOLDER_TILE =
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR4nGNgAAIAAAUAAXpeqz8AAAAASUVORK5CYII=';
/** The highest zoom in the terrain archive (`docs/map-tiles.md`: world z0-6, Norway z7-12). A test reads it from the file. */
export const TERRAIN_MAXZOOM = 12;
/** Tile edge of the terrain archive, in pixels (the style says it too; kart3d needs it as its own option). */
export const TERRAIN_TILE_SIZE = 512;

/** What the map is made from, with every address in its place. */
export interface ResolvedStyle {
    sources: Record<string, SourceSpecification>;
    /** The style's layers without its background (kart3d has one), bottom first. */
    layers: LayerSpecification[];
    glyphs: string;
    sprite: string;
    /** The ids of the style's hillshade layers: shown in 2D, hidden in 3D where kart3d draws its own. */
    hillshade: string[];
    /** The credit of the basemap (OpenMapTiles and OpenStreetMap), as the style says it. */
    basemapCredit: string;
    /** The credit of the terrain without its label, for kart3d, which writes «Terrain:» itself in the page's language. */
    terrainCredit: string;
    /** The terrain as a tile template over the PMTiles protocol, for kart3d's `sources.terrain` and the contours' worker. */
    terrainTiles: string;
}

/** The directory of the tile files as an absolute address with no trailing slash. */
export function tilesBase(tilesUrl: string, origin: string): string {
    const base = /^https?:\/\//.test(tilesUrl) ? tilesUrl : origin + (tilesUrl.startsWith('/') ? '' : '/') + tilesUrl;
    return base.replace(/\/+$/, '');
}

/** The file name at the end of a `pmtiles://…/name.pmtiles` address. */
function archiveName(url: string): string {
    const name = url.slice(url.lastIndexOf('/') + 1);
    if (!name.endsWith('.pmtiles')) throw new Error(`the style names a tile source that is not an archive: ${url}`);
    return name;
}

/** The source with its archive found under `base` instead of where the style says. */
function moved(source: SourceSpecification, base: string): SourceSpecification {
    if (!('url' in source) || typeof source.url !== 'string') {
        throw new Error('the style has a tile source without a url');
    }
    return { ...source, url: `pmtiles://${base}/${archiveName(source.url)}` };
}

/** Strips the «Terrain:» label the style puts in front of its terrain credit: kart3d adds its own, translated. */
function withoutLabel(credit: string): string {
    return credit.replace(/^\s*Terrain:\s*/, '');
}

/** `path` on this page's origin, unless it is already a full address. */
const absolute = (origin: string, path: string) => (/^https?:\/\//.test(path) ? path : origin + path);

/**
 * The style for a page at `origin` whose tile files are at `tilesUrl` (`TILES_URL`: a path or a full
 * address). Throws, saying what is missing, if the style is not the one this code was written for.
 */
export function resolveStyle(style: StyleJson, tilesUrl: string, origin: string): ResolvedStyle {
    const base = tilesBase(tilesUrl, origin);
    const { basemap, terrain } = style.sources;
    if (!basemap || !terrain || !('attribution' in basemap) || !('attribution' in terrain)) {
        throw new Error('the style has no basemap and terrain sources');
    }
    const sources = Object.fromEntries(Object.entries(style.sources).map(([id, source]) => [id, moved(source, base)]));
    // The terrain's credit loses its English label on the source too, as `/map` writes it: the compact credits of a phone
    // show a source's text as it stands.
    const dem = sources.terrain as { attribution?: string };
    dem.attribution = withoutLabel(dem.attribution ?? '');

    return {
        sources,
        layers: style.layers.filter((layer) => layer.type !== 'background'),
        // `{fontstack}` and `{range}` must stay as they are: building the address with `URL` would escape the braces.
        glyphs: absolute(origin, style.glyphs),
        sprite: absolute(origin, style.sprite),
        hillshade: style.layers.filter((layer) => layer.type === 'hillshade').map((layer) => layer.id),
        basemapCredit: basemap.attribution ?? '',
        terrainCredit: dem.attribution,
        terrainTiles: `${(sources.terrain as { url: string }).url}/{z}/{x}/{y}`,
    };
}
