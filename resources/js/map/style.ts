// TurLink's map style, made ready for kart3d: the addresses put where this deployment keeps its
// files, the layers split off from the style's background, and the two things kart3d is told.
//
// `public/map/outdoor.json` (written by `npm run map`) names the tile archives as
// `pmtiles:///tiles/<file>.pmtiles`, and the glyphs and sprite by a path. Those are right for a
// page served from the app itself; `TILES_URL` can move the archives (a web server, another host
// of ours), and MapLibre wants the glyphs and the sprite as absolute URLs. This file rewrites them,
// after checking the sources against the resources each layer is allowed to load.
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
/** The icon sheet of both base layers, including the peak symbol at either pixel density. */
export const SPRITE = '/map/sprites/outdoor';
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

/** Map credits are HTML. The generator uses only plain text and links, never embedded resources. */
function checkCredit(source: SourceSpecification) {
    if (
        !('attribution' in source) ||
        typeof source.attribution !== 'string' ||
        source.attribution.replace(/<a href="https:\/\/[a-z0-9./-]+" target="_blank">|<\/a>/g, '').includes('<')
    )
        throw new Error('unexpected map credit');
}

/** Only an archive of the right kind can move to the operator’s configured tile directory. */
export function mapArchive(id: 'basemap' | 'terrain', source: SourceSpecification, base: string) {
    if (
        !source ||
        source.type !== (id === 'basemap' ? 'vector' : 'raster-dem') ||
        !('url' in source) ||
        typeof source.url !== 'string' ||
        /^pmtiles:\/\/\/tiles\/(basemap|terrain)-[a-zA-Z0-9_-]+\.pmtiles$/.exec(source.url)?.[1] !== id ||
        'tiles' in source ||
        'urls' in source ||
        'data' in source
    )
        throw new Error(`the style’s ${id} source is not an archive`);
    checkCredit(source);
    return { ...source, url: 'pmtiles://' + base + '/' + source.url.slice('pmtiles:///tiles/'.length) };
}

/**
 * Only one raster template may supply imagery. Check it at fetch time and again against the verified address
 * when the map takes its own copy, since a changed source must never inherit the original permission.
 */
export function imagerySource(style: StyleJson) {
    const source = style.sources.imagery;
    if (
        source?.type !== 'raster' ||
        !Array.isArray(source.tiles) ||
        source.tiles.length !== 1 ||
        typeof source.tiles[0] !== 'string' ||
        'url' in source ||
        'urls' in source ||
        'data' in source
    )
        throw new Error('unexpected imagery source');
    checkCredit(source);
    return { ...source, tiles: [source.tiles[0]] };
}

/** Resolve just the resources the generated style needs. Inline layer sources would bypass the source list. */
export function mapResources(style: StyleJson, tilesUrl: string, origin: string, imagery?: string) {
    if (
        style.glyphs !== '/map/glyphs/{fontstack}/{range}.pbf' ||
        style.sprite !== SPRITE ||
        'imports' in style ||
        'font-faces' in style
    )
        throw new Error('unexpected map resources');
    const base = tilesBase(tilesUrl, origin);
    const sources: StyleJson['sources'] = { basemap: mapArchive('basemap', style.sources.basemap, base) };
    if (imagery) {
        const source = imagerySource(style);
        if (source.tiles[0] !== imagery) throw new Error('changed imagery address');
        sources.imagery = source;
    } else {
        sources.terrain = mapArchive('terrain', style.sources.terrain, base);
    }
    if (
        Object.keys(style.sources).length !== 2 ||
        style.layers.some(
            (layer) => 'source' in layer && (typeof layer.source !== 'string' || !Object.hasOwn(sources, layer.source)),
        )
    )
        throw new Error('unexpected map source');
    return {
        sources,
        // Keep the template braces intact when making the URLs absolute.
        glyphs: origin + style.glyphs,
        sprite: origin + style.sprite,
    };
}

/** Strips the «Terrain:» label the style puts in front of its terrain credit: kart3d adds its own, translated. */
export function withoutLabel(credit: string): string {
    return credit.replace(/^\s*Terrain:\s*/, '');
}

/**
 * The style for a page at `origin` whose tile files are at `tilesUrl` (`TILES_URL`: a path or a full
 * address). Throws, saying what is missing, if the style is not the one this code was written for.
 */
export function resolveStyle(style: StyleJson, tilesUrl: string, origin: string): ResolvedStyle {
    const { basemap, terrain } = style.sources;
    if (!basemap || !terrain || !('attribution' in basemap) || !('attribution' in terrain)) {
        throw new Error('the style has no basemap and terrain sources');
    }
    const { sources, sprite, glyphs } = mapResources(style, tilesUrl, origin);
    // The terrain's credit loses its English label on the source too, as `/kart` writes it: the compact credits of a
    // phone show a source's text as it stands.
    const dem = sources.terrain as { attribution?: string };
    dem.attribution = withoutLabel(dem.attribution ?? '');

    return {
        sources,
        layers: style.layers.filter((layer) => layer.type !== 'background'),
        glyphs,
        sprite,
        hillshade: style.layers.filter((layer) => layer.type === 'hillshade').map((layer) => layer.id),
        basemapCredit: basemap.attribution ?? '',
        terrainCredit: dem.attribution,
        terrainTiles: `${(sources.terrain as { url: string }).url}/{z}/{x}/{y}`,
    };
}
