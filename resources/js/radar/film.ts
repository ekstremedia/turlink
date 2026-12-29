// The radar's pictures as they are drawn (R54). Unpacked, one picture of the whole country is 11 MB and an hour of them 150, so
// they are held as they came, and only the part the map shows is cut out of each, once. Only precipitation is drawn: what no
// radar sees is said in words (`RadarOnMap.vue`). What is on the map is one canvas: a picture, or two laid over one another on
// the way from one to the next. A new part (the map has moved) takes the old one's place when what is on show is cut from it, so
// that nothing is blank meanwhile. What is wanted may come late or never, so `draw` is told which picture it was given:
// only that one may be spoken of.
import { bare, holds, type Part, type Picture } from './model';

/** The most pixels cut from a picture. A wider part is made smaller: the screen shows it smaller too. */
export const MOST = 1_500_000;

/** What is on show: the picture `from`, and `share` of the way to the picture `to`. */
export interface Frame {
    from: Picture;
    to: Picture;
    share: number;
}

interface Scene {
    part: Part;
    cuts: Map<string, ImageBitmap>;
    coming: Map<string, Promise<void>>;
    gone: boolean;
}

/** How much smaller than the picture a part is drawn. */
const scaleOf = ({ width, height }: Part) => Math.min(1, Math.sqrt(MOST / (width * height)));

/** `part` of a picture, as large as it is to be drawn. */
function cut(png: ArrayBuffer, part: Part): Promise<ImageBitmap> {
    const scale = scaleOf(part);
    const picture = new Blob([png], { type: 'image/png' });
    return createImageBitmap(
        picture,
        part.x,
        part.y,
        part.width,
        part.height,
        scale < 1
            ? {
                  resizeWidth: Math.round(part.width * scale),
                  resizeHeight: Math.round(part.height * scale),
                  resizeQuality: 'pixelated',
              }
            : {},
    );
}

/** The pixels of `part`, which is no larger than `MOST`: red, green, blue and opacity. */
export async function pixels(png: ArrayBuffer, part: Part): Promise<Uint8ClampedArray> {
    const image = await cut(png, part);
    const canvas = document.createElement('canvas');
    [canvas.width, canvas.height] = [part.width, part.height];
    const context = canvas.getContext('2d', { willReadFrequently: true })!;
    context.drawImage(image, 0, 0);
    image.close();
    return context.getImageData(0, 0, part.width, part.height).data;
}

/**
 * `source` gives a picture as it came; `draw` puts the canvas on the map, over `part` of the country, and is told which picture
 * there is most of on it.
 */
export function createFilm(
    source: (url: string) => Promise<ArrayBuffer | null>,
    draw: (canvas: HTMLCanvasElement, part: Part, picture: Picture) => void,
) {
    const canvas = document.createElement('canvas');
    const context = canvas.getContext('2d')!;
    /** The one on the map, and the one being cut to take its place. */
    let scene: Scene | null = null;
    let next: Scene | null = null;
    let frame: Frame | null = null;
    /**
     * What is about to be shown: a new part takes the map when all of these are cut from it, so that a round goes on through it.
     */
    let soon: string[] = [];

    function drop(old: Scene | null) {
        if (!old) return;
        old.gone = true;
        for (const image of old.cuts.values()) image.close();
    }

    function need(where: Scene, url: string): Promise<void> {
        if (where.cuts.has(url)) return Promise.resolve();
        let coming = where.coming.get(url);
        if (!coming) where.coming.set(url, (coming = fetched(where, url)));
        return coming;
    }
    async function fetched(where: Scene, url: string) {
        const png = await source(url);
        const image = png && !where.gone ? await cut(bare(png), where.part).catch(() => null) : null;
        where.coming.delete(url);
        if (where.gone) image?.close();
        else if (image) {
            where.cuts.set(url, image);
            if (where === next || (frame && [frame.from.url, frame.to.url].includes(url))) paint();
        }
    }
    const ready = (where: Scene | null) => !!frame && !!where?.cuts.has(frame.from.url) && where.cuts.has(frame.to.url);

    function paint() {
        if (!frame) return;
        for (const where of [next, scene]) {
            if (!where) continue;
            void need(where, frame.from.url);
            void need(where, frame.to.url);
        }
        if (next && ready(next) && !soon.some((url) => next!.coming.has(url))) {
            drop(scene);
            [scene, next] = [next, null];
        }
        if (!scene || !ready(scene)) return;
        const [from, to] = [scene.cuts.get(frame.from.url)!, scene.cuts.get(frame.to.url)!];
        if (canvas.width !== from.width || canvas.height !== from.height)
            [canvas.width, canvas.height] = [from.width, from.height];
        // The two added up, each by its share: a colour that is in both stands still.
        context.globalCompositeOperation = 'copy';
        context.globalAlpha = 1 - frame.share;
        context.drawImage(from, 0, 0);
        if (frame.share > 0) {
            context.globalCompositeOperation = 'lighter';
            context.globalAlpha = frame.share;
            context.drawImage(to, 0, 0);
        }
        draw(canvas, scene.part, frame.share < 0.5 ? frame.from : frame.to);
    }

    return {
        /** The map shows `view`. What is cut for it is `around`, so that a small move needs nothing new. */
        aim(view: Part, around: Part) {
            const latest = next ?? scene;
            const same =
                latest &&
                holds(latest.part, view) &&
                // Drawn smaller than it is, and the map has come so close that it need not be.
                scaleOf(latest.part) >= scaleOf(around) / 1.4;
            if (same) return;
            drop(next);
            next = { part: around, cuts: new Map(), coming: new Map(), gone: false };
            for (const url of soon) void need(next, url);
            paint();
        },
        show(wanted: Frame) {
            frame = wanted;
            paint();
        },
        /** Cuts these before they are to be shown. Done when every one that can be had is here, and says which those are. */
        async ahead(urls: string[]): Promise<string[]> {
            soon = urls;
            const where = next ?? scene;
            if (where) await Promise.all(urls.map((url) => need(where, url)));
            // Not asked of the cuts: the map may have moved meanwhile, and they are made anew.
            const files = await Promise.all(urls.map(source));
            return urls.filter((_, i) => files[i]);
        },
        /** Lets go of the cuts of pictures that are not among these. */
        keep(urls: string[]) {
            soon = [];
            for (const where of [next, scene])
                for (const [url, image] of where?.cuts ?? []) {
                    if (urls.includes(url)) continue;
                    image.close();
                    where!.cuts.delete(url);
                }
        },
        /** Nothing is on show any more, and nothing is held. */
        clear() {
            drop(scene);
            drop(next);
            scene = next = frame = null;
            soon = [];
        },
    };
}
