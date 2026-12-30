/** Synthetic camera metadata shared by the unit and browser tests. */
export function metadata(gps = true, date = '2026:08:03 13:15:03', offset = '+02:00') {
    const tiff = new Uint8Array(230);
    const data = new DataView(tiff.buffer);
    const short = (at: number, n: number) => data.setUint16(at, n, true);
    const long = (at: number, n: number) => data.setUint32(at, n, true);
    const entry = (at: number, tag: number, type: number, length: number, value: number) => {
        short(at, tag);
        short(at + 2, type);
        long(at + 4, length);
        long(at + 8, value);
    };
    const fraction = (at: number, top: number, bottom = 1) => {
        long(at, top);
        long(at + 4, bottom);
    };
    short(0, 0x4949);
    short(2, 42);
    long(4, 8);
    short(8, gps ? 2 : 1);
    entry(10, 0x8769, 4, 1, 38);
    if (gps) entry(22, 0x8825, 4, 1, 68);
    short(38, 2);
    entry(40, 0x9003, 2, 20, 146);
    entry(52, 0x9011, 2, 7, 166);
    tiff.set(new TextEncoder().encode(date), 146);
    tiff.set(new TextEncoder().encode(offset), 166);
    short(68, 6);
    entry(70, 1, 2, 2, 78);
    entry(82, 2, 5, 3, 174);
    entry(94, 3, 2, 2, 69);
    entry(106, 4, 5, 3, 198);
    entry(118, 5, 1, 1, 1);
    entry(130, 6, 5, 1, 222);
    fraction(174, 60);
    fraction(182, 0);
    fraction(190, 18, 10);
    fraction(198, 10);
    fraction(206, 0);
    fraction(214, 18);
    fraction(222, 123, 10);
    return tiff;
}
