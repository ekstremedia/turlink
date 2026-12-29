// What jsdom has not: an image decoder and a canvas for the radar's tests. The canvas says what was drawn on it. The made-up radar itself
// is `radar-pictures.ts`.
import { vi } from 'vite-plus/test';
import { inflateSync } from 'node:zlib';
import { chunksOf } from './radar-pictures';

export * from './radar-pictures';

/** Red, green, blue and opacity of every pixel, as a browser would decode it. */
function decode(file: ArrayBuffer) {
    const chunks = chunksOf(file);
    const of = (name: string) => chunks.find((one) => one.name === name)!.data;
    const [width, height] = [of('IHDR').readUInt32BE(0), of('IHDR').readUInt32BE(4)];
    const lines = inflateSync(of('IDAT'));
    const row = 1 + Math.ceil(width / 2);
    return {
        width,
        height,
        at(x: number, y: number) {
            const value = (lines[y * row + 1 + (x >> 1)]! >> (x % 2 ? 0 : 4)) & 15;
            return [...of('PLTE').subarray(value * 3, value * 3 + 3), of('tRNS')[value]!];
        },
    };
}

/** Stands in for the browser's decoder and canvas. `drawn` is what each `drawImage` was given, with its share. */
export function stubPictures() {
    const drawn: Array<{ image: unknown; alpha: number; how: string }> = [];
    const cuts: Array<{ part: number[]; options: unknown; closed: boolean; file: ArrayBuffer }> = [];
    vi.stubGlobal(
        'createImageBitmap',
        async (blob: Blob, x: number, y: number, width: number, height: number, options: { resizeWidth?: number }) => {
            const file = await new Promise<ArrayBuffer>((done) => {
                const reader = new FileReader();
                reader.addEventListener('load', () => done(reader.result as ArrayBuffer));
                reader.readAsArrayBuffer(blob);
            });
            const picture = decode(file);
            const cut = { part: [x, y, width, height], options, closed: false, file };
            cuts.push(cut);
            return {
                width: options?.resizeWidth ?? width,
                height: options?.resizeWidth ? Math.round((height * options.resizeWidth) / width) : height,
                close: () => void (cut.closed = true),
                at: (px: number, py: number) => picture.at(x + px, y + py),
            };
        },
    );
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function () {
        let held: { at(x: number, y: number): number[] };
        const context = {
            globalAlpha: 1,
            globalCompositeOperation: '',
            drawImage(image: never) {
                held = image;
                drawn.push({ image, alpha: context.globalAlpha, how: context.globalCompositeOperation });
            },
            getImageData: (_x: number, _y: number, width: number, height: number) => {
                const data = new Uint8ClampedArray(width * height * 4);
                for (let y = 0; y < height; y++)
                    for (let x = 0; x < width; x++) data.set(held.at(x, y), (y * width + x) * 4);
                return { data };
            },
        };
        return context as never;
    });
    return { drawn, cuts };
}
