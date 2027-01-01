// Browser tests for getting the trip out and keeping edits on the device, in the BUILT app with the real core in its
// worker, the real map and the browser's own IndexedDB: an edited trip comes back after a reload with its undo
// history, "remove from this device" deletes the draft, named projects are saved only on request,
// the download is made in the browser with no request, and every way keeping can fail is said and loses nothing.
// The timing at 100,000 points is in big.spec.ts.
import { readFileSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import {
    fixture,
    inViewer,
    mapReady,
    openExport,
    openPage,
    openTrip,
    plot,
    pressDownload,
    showEditing,
    showOverview,
    status,
    totals,
    watchForProblems,
    ZONE,
    pointCount,
} from './support';

// A real map in software WebGL on a CI machine is slow; a trip needs room.
test.setTimeout(90_000);

const tool = (page: Page, name: string) => page.locator(`[data-edit="${name}"]`);
const keep = (page: Page, name: string) => page.locator(`[data-keep="${name}"]`);
const compare = (page: Page) => page.locator('[data-edit="compare"]');

/** Turns editing on and selects a point by pointing at the graph. */
async function startEditing(page: Page, fraction = 0.5) {
    await tool(page, 'toggle').click();
    await expect(tool(page, 'tools')).toBeVisible();
    await plot(page).scrollIntoViewIfNeeded();
    const box = (await plot(page).boundingBox())!;
    await page.mouse.click(box.x + box.width * fraction, box.y + box.height / 2);
    await expect(tool(page, 'readout')).toContainText('Punkt');
}

/**
 * Opens `loop`, cuts the end off and waits until the page says the change is kept on this device. It leaves the page in the
 * overview, where the totals are (editing has its tools there instead); `showEditing` goes back to them, with the point
 * that was selected still selected.
 */
async function editAndKeep(page: Page) {
    await openPage(page);
    await openTrip(page, 'loop');
    const original = {
        distance: await totals(page, 'distance').innerText(),
        points: await pointCount(page).innerText(),
    };
    await startEditing(page, 0.4);
    // The end is cut off: a change that shows in the distance and the number of points.
    await tool(page, 'trim-end').click();
    await expect(compare(page)).toBeVisible();
    await showOverview(page);
    await expect(totals(page, 'distance')).not.toHaveText(original.distance);
    await expect(keep(page, 'state')).toContainText('Lagret på denne enheten: loop.gpx');
    return original;
}

/** The databases this origin has: what is on the device besides the browser's own. */
const databases = (page: Page) => page.evaluate(async () => (await indexedDB.databases()).map((db) => db.name));

/** The size of the kept journal in bytes, or 0 when nothing is kept. */
const journalBytes = (page: Page) =>
    page.evaluate(
        () =>
            new Promise<number>((done) => {
                const open = indexedDB.open('turlink-gpx', 1);
                open.onupgradeneeded = () => (open.transaction!.abort(), done(0));
                open.onerror = () => undefined;
                open.onsuccess = () => {
                    const request = open.result.transaction('trip').objectStore('trip').get('journal');
                    request.onsuccess = () => (open.result.close(), done(request.result?.journal?.byteLength ?? 0));
                };
            }),
    );

/** Writes the records of a kept trip as they are written by the page, or as a test says they are. */
function seed(page: Page, records: Record<string, unknown>) {
    return page.evaluate(
        (entries) =>
            new Promise<void>((done, fail) => {
                const open = indexedDB.open('turlink-gpx', 1);
                open.onupgradeneeded = () => void open.result.createObjectStore('trip');
                open.onerror = () => fail(open.error);
                open.onsuccess = () => {
                    const db = open.result;
                    const transaction = db.transaction('trip', 'readwrite');
                    for (const [key, value] of Object.entries(entries)) transaction.objectStore('trip').put(value, key);
                    transaction.oncomplete = () => (db.close(), done());
                    transaction.onerror = () => fail(transaction.error);
                };
            }),
        records,
    );
}

for (const [name, size] of [
    ['a wide window', { width: 1280, height: 720 }],
    ['a phone', { width: 390, height: 844 }],
] as const) {
    test(`the first edit being kept moves nothing in ${name}: the note about it is only read out`, async ({ page }) => {
        await openPage(page);
        await openTrip(page, 'loop');
        await startEditing(page);
        await page.setViewportSize(size);
        const map = () =>
            page.locator('[data-map="host"]').evaluate((host) => {
                const { top, height } = host.getBoundingClientRect();
                return { top: top + scrollY, height };
            });
        const before = await map();

        await tool(page, 'delete').click();
        await expect(tool(page, 'announcement')).toContainText('slettet');

        await expect(keep(page, 'state')).toContainText('Lagret på denne enheten: loop.gpx');
        await expect(keep(page, 'announcement')).toHaveText('Lagret på denne enheten: loop.gpx');
        // The map keeps its place and its size: one pixel less, and the whole of it is drawn again.
        expect(await map()).toEqual(before);
    });
}

test.describe('coming back after a reload', () => {
    test('an edited trip is offered after a reload and comes back with its history', async ({ page, baseURL }) => {
        const problems = watchForProblems(page, baseURL!);
        const original = await editAndKeep(page);
        const edited = {
            distance: await totals(page, 'distance').innerText(),
            points: await pointCount(page).innerText(),
        };
        expect(edited.distance).not.toBe(original.distance);

        await page.reload();
        await expect(page.getByRole('button', { name: /eksempel/i })).toBeVisible();

        // Nothing is open, and the page says what it has and what it will do with it.
        const offer = keep(page, 'offer');
        await expect(offer).toBeVisible();
        await expect(offer).toContainText('loop.gpx');
        await expect(offer).toContainText('Fortsett redigeringen');
        // Restoring a draft is local. Saving a copy to the account and publishing it are separate choices.
        const privacy = keep(page, 'privacy');
        await expect(privacy).toContainText('Nettleseren lagrer ett utkast');
        await expect(privacy).toContainText('Lagring på kontoen sender en rutekopi. Publisering er et eget valg.');
        await expect(page.locator('[data-total="distance"]')).toHaveCount(0);
        for (const name of ['restore', 'remove-offer']) {
            const box = (await keep(page, name).boundingBox())!;
            expect(box.height).toBeGreaterThanOrEqual(44);
        }

        // By keyboard: the button is reachable and Enter takes it.
        await keep(page, 'restore').focus();
        await page.keyboard.press('Enter');
        await mapReady(page);

        await expect(tool(page, 'toggle')).toHaveAttribute('aria-pressed', 'true');
        await expect(pointCount(page)).toHaveText(edited.points);
        await expect(keep(page, 'announcement')).toHaveText(
            'Endringene i loop.gpx er hentet tilbake fra denne enheten.',
        );
        await expect(compare(page)).toBeVisible();
        await expect(keep(page, 'offer')).toHaveCount(0);
        // The history came back too: undo goes to the file as it was opened, and redo to the change again.
        await expect(tool(page, 'undo')).toBeEnabled();
        await tool(page, 'undo').click();
        await showOverview(page);
        await expect(totals(page, 'distance')).toHaveText(original.distance);
        await expect(pointCount(page)).toHaveText(original.points);
        await expect(tool(page, 'redo')).toHaveCount(0);
        await showEditing(page);
        await tool(page, 'redo').click();
        await showOverview(page);
        await expect(totals(page, 'distance')).toHaveText(edited.distance);
        expect(problems).toEqual([]);
    });

    test('a second reload has the edits from both visits', async ({ page }) => {
        await editAndKeep(page);
        const once = await totals(page, 'distance').innerText();
        await page.reload();
        await keep(page, 'restore').click();
        await mapReady(page);
        await expect(tool(page, 'toggle')).toHaveAttribute('aria-pressed', 'true');
        await showOverview(page);
        await expect(totals(page, 'distance')).toHaveText(once);
        await startEditing(page, 0.5);
        await tool(page, 'trim-start').click();
        await showOverview(page);
        await expect(totals(page, 'distance')).not.toHaveText(once);
        const twice = await totals(page, 'distance').innerText();
        // Both changes are in the kept journal (40 bytes a call) before the page is left.
        await expect.poll(() => journalBytes(page)).toBe(80);

        await page.reload();
        await keep(page, 'restore').click();
        await mapReady(page);
        await expect(tool(page, 'toggle')).toHaveAttribute('aria-pressed', 'true');
        await showOverview(page);
        await expect(totals(page, 'distance')).toHaveText(twice);
    });

    test('keeps nothing of a trip that was only looked at', async ({ page }) => {
        await openPage(page);
        await openTrip(page, 'loop');
        await expect(keep(page, 'state')).toHaveText('Endringer du gjør lagres på denne enheten mens du jobber.');
        await page.waitForTimeout(1500);

        expect(await databases(page)).not.toContain('turlink-gpx');
        await page.reload();
        await expect(page.getByRole('button', { name: /eksempel/i })).toBeVisible();
        await expect(keep(page, 'offer')).toHaveCount(0);
        await expect(keep(page, 'remove')).toHaveCount(0);
    });

    test('never autosaves the example trip, not even edited', async ({ page }) => {
        await openPage(page);
        await page.getByRole('button', { name: 'Prøv eksempelturen' }).click();
        await mapReady(page);
        await startEditing(page, 0.4);
        await tool(page, 'delete').click();
        await expect(compare(page)).toBeVisible();
        await expect(keep(page, 'state')).toContainText('Eksempelturen lagres ikke automatisk.');
        await page.waitForTimeout(1500);

        expect(await databases(page)).not.toContain('turlink-gpx');
        await page.reload();
        await expect(keep(page, 'offer')).toHaveCount(0);
    });

    test('keeps one trip: editing another file replaces the one that was kept', async ({ page }) => {
        await editAndKeep(page);
        await openTrip(page, 'two-segments');
        await startEditing(page, 0.5);
        await tool(page, 'delete').click();
        await expect(keep(page, 'state')).toContainText('Lagret på denne enheten: two-segments.gpx');

        await page.reload();

        await expect(keep(page, 'offer')).toContainText('two-segments.gpx');
        await expect(keep(page, 'offer')).not.toContainText('loop.gpx');
    });
});

test.describe('remove from this device', () => {
    test('deletes the kept copy and says so, the trip stays open, and a reload offers nothing', async ({ page }) => {
        await editAndKeep(page);
        const distance = await totals(page, 'distance').innerText();
        expect(await databases(page)).toContain('turlink-gpx');

        await openExport(page);
        await keep(page, 'remove').focus();
        await page.keyboard.press('Enter');
        // The copy cannot come back: the visitor is asked first, with the welcome panel's own question.
        await expect(page.locator('dialog[open] [data-keep="confirm-text"]')).toContainText('loop.gpx');
        expect(await databases(page)).toContain('turlink-gpx');
        await page.locator('dialog[open] [data-keep="confirm-remove"]').click();

        await expect(keep(page, 'announcement')).toHaveText('Den lagrede kopien er fjernet fra denne enheten.');
        await expect(keep(page, 'state')).toHaveText('Fjernet fra denne enheten. Videre endringer lagres ikke.');
        await expect(keep(page, 'remove')).toHaveCount(0);
        // The button that had the keyboard focus is gone with the dialog it was in: the focus is on the toolbar's
        // export button that opened it, and what was done is said in the page's own live region, which is not behind a dialog.
        await expect(page.locator('dialog[open]')).toHaveCount(0);
        await expect(page.locator('[data-tool="export"]')).toBeFocused();
        // Everything this tool stored is gone, the database included.
        await expect.poll(() => databases(page)).not.toContain('turlink-gpx');
        // The trip itself is untouched, and a later change is not kept either.
        await expect(totals(page, 'distance')).toHaveText(distance);
        await showEditing(page);
        await tool(page, 'delete').click();
        await page.waitForTimeout(1500);
        expect(await databases(page)).not.toContain('turlink-gpx');

        await page.reload();
        await expect(page.getByRole('button', { name: /eksempel/i })).toBeVisible();
        await expect(keep(page, 'offer')).toHaveCount(0);
    });

    test('a copy removed in another tab is not made again by this one: it says so and leaves no database', async ({
        page,
    }) => {
        await editAndKeep(page);
        // What another tab's "remove from this device" does to the storage this tab shares with it.
        await page.evaluate(
            () =>
                new Promise<void>((done, fail) => {
                    const request = indexedDB.deleteDatabase('turlink-gpx');
                    request.onsuccess = () => done();
                    request.onerror = () => fail(request.error);
                }),
        );
        expect(await databases(page)).not.toContain('turlink-gpx');

        await showEditing(page);
        await tool(page, 'nudge-north').click();

        await expect(keep(page, 'state')).toContainText('ikke lenger lagret');
        await expect(keep(page, 'announcement')).toContainText('ikke lenger lagret');
        // Later changes do not try again, and no empty database is left behind by the one that did.
        await tool(page, 'undo').click();
        await page.waitForTimeout(1500);
        expect(await databases(page)).not.toContain('turlink-gpx');
    });

    test('can be done from the offer, without opening the trip, after a question', async ({ page }) => {
        await editAndKeep(page);
        await page.reload();
        await expect(keep(page, 'offer')).toBeVisible();

        await keep(page, 'remove-offer').click();
        const question = page.getByRole('dialog', { name: 'Fjerne den lagrede kopien?' });
        await expect(question).toBeVisible();
        await expect(question).toContainText('loop.gpx');
        await expect(question).toContainText('kan ikke angres');
        // Asking took nothing away.
        await expect.poll(() => databases(page)).toContain('turlink-gpx');
        await question.getByRole('button', { name: 'Fjern', exact: true }).click();

        await expect(question).toBeHidden();
        await expect(keep(page, 'announcement')).toHaveText('Den lagrede kopien er fjernet fra denne enheten.');
        await expect(keep(page, 'offer')).toHaveCount(0);
        await expect.poll(() => databases(page)).not.toContain('turlink-gpx');
    });

    test('is not done when the question is answered "Cancel" or closed with Escape: the focus is back on the icon', async ({
        page,
    }) => {
        await editAndKeep(page);
        await page.reload();
        const question = page.getByRole('dialog', { name: 'Fjerne den lagrede kopien?' });

        await keep(page, 'remove-offer').click();
        await expect(question).toBeVisible();
        // The dialog takes the focus: the first thing in it is its close button.
        await question.getByRole('button', { name: 'Avbryt' }).click();
        await expect(question).toBeHidden();
        await expect(keep(page, 'remove-offer')).toBeFocused();

        await keep(page, 'remove-offer').click();
        await expect(question).toBeVisible();
        await page.keyboard.press('Escape');
        await expect(question).toBeHidden();
        await expect(keep(page, 'remove-offer')).toBeFocused();

        // Still kept, still offered, nothing said about removing.
        await expect(keep(page, 'offer')).toBeVisible();
        expect(await databases(page)).toContain('turlink-gpx');
        await expect(keep(page, 'announcement')).toHaveText('');
    });

    test('the question is answered with the keyboard alone, and its buttons are 44 px', async ({ page }) => {
        await editAndKeep(page);
        await page.reload();
        await keep(page, 'remove-offer').focus();

        await page.keyboard.press('Enter');
        await expect(page.getByRole('dialog')).toBeVisible();
        for (const name of ['confirm-cancel', 'confirm-remove']) {
            const box = (await keep(page, name).boundingBox())!;
            expect(box.height).toBeGreaterThanOrEqual(44);
        }
        await keep(page, 'confirm-remove').focus();
        await page.keyboard.press('Enter');

        await expect(keep(page, 'offer')).toHaveCount(0);
        // The icon that had the focus went with the offer: the status line has it.
        await expect(keep(page, 'announcement')).toBeFocused();
    });
});

test.describe('the download', () => {
    test('is made in the browser: a file under the right name, no request, and it opens again as the same trip', async ({
        page,
        context,
        baseURL,
    }) => {
        // Every request in full, from the first: a download that went through the server would show up here
        // whatever its method, and nothing the page does may carry a body. The context's log (not the page's) is the
        // one that also holds what the workers ask for, and the core and the file are handled in a worker.
        const requests: Array<{ url: string; method: string; body: string | null }> = [];
        context.on('request', (request) =>
            requests.push({ url: request.url(), method: request.method(), body: request.postData() }),
        );
        const workers: string[] = [];
        page.on('worker', (worker) => workers.push(worker.url()));
        await editAndKeep(page);
        // A point moved a little: the file must say so, and only for that point.
        await showEditing(page);
        await tool(page, 'nudge-north').click();
        await expect(keep(page, 'state')).toContainText('Lagret på denne enheten');
        await showOverview(page);
        const edited = {
            distance: await totals(page, 'distance').innerText(),
            points: await pointCount(page).innerText(),
        };
        await page.waitForTimeout(500);
        requests.length = 0;

        const [download] = await Promise.all([page.waitForEvent('download'), pressDownload(page)]);
        await expect(page.locator('[data-export="announcement"]')).toHaveText('Lastet ned loop-turlink.gpx.');
        // Time for any request a download could still start.
        await page.waitForTimeout(1000);

        expect(download.suggestedFilename()).toBe('loop-turlink.gpx');
        // The log above covers the worker that holds the file: it was there, and it is the context's log that saw it.
        expect(workers.length).toBeGreaterThan(0);
        // The only addresses the page touched are blob URLs of its own, and none is a network request.
        const network = requests.filter(({ url }) => /^https?:/.test(url) && url.startsWith(baseURL!));
        expect(network.map(({ method, url }) => `${method} ${url}`)).toEqual([]);
        expect(requests.filter(({ url }) => !/^(blob|data):/.test(url) && !url.startsWith(baseURL!))).toEqual([]);
        expect(requests.filter(({ body }) => body !== null)).toEqual([]);

        const written = readFileSync((await download.path())!, 'utf8');
        expect(written.startsWith('<?xml version="1.0" encoding="UTF-8"?>')).toBe(true);
        expect(written).not.toContain('<!DOCTYPE');
        expect(written).toContain('xmlns:turlink="https://turlink.no/gpx/1"');
        expect(written.match(/<turlink:marks moved="1"\/>/g)).toHaveLength(1);
        // The file reads as a plain GPX file: a track, its points and their times.
        expect(written).toContain('<trkseg>');
        expect(written).toContain('<time>');

        // Opened again it is the trip that was downloaded: the same totals and the same number of points.
        await page.getByLabel(ZONE).setInputFiles({
            name: 'loop-turlink.gpx',
            mimeType: 'application/gpx+xml',
            buffer: Buffer.from(written),
        });
        await expect(status(page)).toHaveText(`Åpnet loop-turlink.gpx: ${edited.points}.`);
        await expect(totals(page, 'distance')).toHaveText(edited.distance);
    });

    // The writer is a chunk of its own, fetched when the button is pressed, so it is the built app that shows it arrives.
    test('gives the same trip as GeoJSON from its own button', async ({ page }) => {
        await openPage(page);
        await openTrip(page, 'loop');
        await openExport(page);

        const [download] = await Promise.all([
            page.waitForEvent('download'),
            page.locator('[data-export="geojson"]').click(),
        ]);

        expect(download.suggestedFilename()).toBe('loop-turlink.geojson');
        await expect(page.locator('[data-export="announcement"]')).toHaveText('Lastet ned loop-turlink.geojson.');
        const written = JSON.parse(readFileSync((await download.path())!, 'utf8'));
        expect(written.features[0].geometry.type).toBe('LineString');
        expect(written.features[0].geometry.coordinates).toHaveLength(
            (readFileSync(fixture('loop'), 'utf8').match(/<trkpt /g) ?? []).length,
        );
    });

    test('works for a file nobody has edited, by keyboard, and marks nothing in it', async ({ page }) => {
        await openPage(page);
        await openTrip(page, 'loop');
        await openExport(page);
        await page.locator('[data-export="button"]').focus();

        const [download] = await Promise.all([page.waitForEvent('download'), page.keyboard.press('Enter')]);

        expect(download.suggestedFilename()).toBe('loop-turlink.gpx');
        const written = readFileSync((await download.path())!, 'utf8');
        // Nothing was moved or added, so nothing is marked.
        expect(written).not.toContain('<turlink:marks');
        expect(written.match(/<trkpt /g)).toHaveLength(
            (readFileSync(fixture('loop'), 'utf8').match(/<trkpt /g) ?? []).length,
        );
    });
});

test.describe('when keeping goes wrong, the open trip is never lost', () => {
    test('no IndexedDB at all: says it is not kept and why, and editing goes on', async ({ page, baseURL }) => {
        const problems = watchForProblems(page, baseURL!);
        await page.addInitScript(() => Object.defineProperty(window, 'indexedDB', { value: undefined }));
        await openPage(page);
        await openTrip(page, 'loop');
        const distance = await totals(page, 'distance').innerText();
        await startEditing(page, 0.4);

        await tool(page, 'trim-end').click();

        await expect(keep(page, 'state')).toContainText('Ikke lagret');
        await expect(keep(page, 'state')).toContainText('last ned filen');
        await expect(keep(page, 'announcement')).toContainText('Ikke lagret');
        await showOverview(page);
        await expect(totals(page, 'distance')).not.toHaveText(distance);
        await showEditing(page);
        await tool(page, 'undo').click();
        await showOverview(page);
        await expect(totals(page, 'distance')).toHaveText(distance);
        // Downloading still works.
        const [download] = await Promise.all([page.waitForEvent('download'), pressDownload(page)]);
        expect(download.suggestedFilename()).toBe('loop-turlink.gpx');
        expect(problems).toEqual([]);
    });

    test('the storage is full: says so, and the next change tries again', async ({ page }) => {
        // The first write of a trip is refused as a full disk is, the second goes through.
        await page.addInitScript(() => {
            const put = Reflect.get(IDBObjectStore.prototype, 'put') as (
                this: IDBObjectStore,
                ...args: Parameters<IDBObjectStore['put']>
            ) => IDBRequest;
            let refused = false;
            IDBObjectStore.prototype.put = function (this: IDBObjectStore, ...args: Parameters<typeof put>) {
                if (!refused) {
                    refused = true;
                    throw new DOMException('full', 'QuotaExceededError');
                }
                return put.apply(this, args);
            };
        });
        await openPage(page);
        await openTrip(page, 'loop');
        await startEditing(page, 0.4);

        await tool(page, 'delete').click();

        await expect(keep(page, 'state')).toContainText('Ikke lagret: lagringen er full.');
        await expect(compare(page)).toBeVisible();

        await tool(page, 'delete').click();
        await expect(keep(page, 'state')).toContainText('Lagret på denne enheten: loop.gpx');
    });

    test('a kept copy that cannot be read is thrown away with a message, and nothing crashes', async ({
        page,
        baseURL,
    }) => {
        const problems = watchForProblems(page, baseURL!);
        await openPage(page);
        const now = Date.now();
        await seed(page, {
            info: { schema: 2, id: 'x', name: 'old.gpx', savedAt: now },
            file: { schema: 2, id: 'x', bytes: new TextEncoder().encode('this is not a GPX file').buffer },
            journal: { schema: 2, id: 'x', journal: new ArrayBuffer(0) },
        });
        await page.reload();
        await expect(keep(page, 'offer')).toContainText('old.gpx');

        await keep(page, 'restore').click();

        await expect(keep(page, 'problem')).toHaveText(
            'Den lagrede kopien kunne ikke leses og er fjernet fra denne enheten.',
        );
        await expect(keep(page, 'offer')).toHaveCount(0);
        await expect.poll(() => databases(page)).not.toContain('turlink-gpx');
        // The page is as it was: another file opens.
        await openTrip(page, 'loop');
        await expect(totals(page, 'distance')).toBeVisible();
        // The one console error is the page's own report of what it threw away; nothing else.
        expect(problems.filter((problem) => !/turlink-gpx|saved copy/i.test(problem))).toEqual([]);
    });

    test('a damaged record (not what was written) is thrown away at load, with a message', async ({ page }) => {
        await openPage(page);
        await seed(page, { info: { schema: 2, id: 'x', name: 'old.gpx' } });
        await page.reload();

        await expect(keep(page, 'problem')).toHaveText(
            'Den lagrede kopien kunne ikke leses og er fjernet fra denne enheten.',
        );
        await expect(keep(page, 'offer')).toHaveCount(0);
    });

    test('a copy kept before routes could be drawn (journal of 32 bytes a call) is thrown away, with a message', async ({
        page,
    }) => {
        await openPage(page);
        await seed(page, { info: { schema: 1, id: 'x', name: 'old.gpx', savedAt: Date.now() } });
        await page.reload();

        await expect(keep(page, 'problem')).toHaveText(
            'Den lagrede kopien er laget av en annen versjon av verktøyet og er fjernet fra denne enheten.',
        );
        await expect(keep(page, 'offer')).toHaveCount(0);
        await expect.poll(() => databases(page)).not.toContain('turlink-gpx');
    });

    test('a copy from a newer version of the tool is kept, with a message, for a page that can open it', async ({
        page,
    }) => {
        await openPage(page);
        await seed(page, { info: { schema: 999, id: 'x', name: 'new.gpx', savedAt: Date.now() } });
        await page.reload();

        await expect(keep(page, 'problem')).toHaveText(
            'Den lagrede kopien er laget av en nyere versjon av verktøyet. Den er ikke slettet. Last siden på nytt for å åpne den.',
        );
        await expect(keep(page, 'offer')).toHaveCount(0);
        expect(await databases(page)).toContain('turlink-gpx');
    });

    test('the database held by another tab: removing says why it could not, and keeps the copy', async ({ page }) => {
        await editAndKeep(page);
        await page.reload();
        await expect(keep(page, 'offer')).toBeVisible();
        // Another tab holding the database open and refusing to let go: deleteDatabase is "blocked".
        await page.evaluate(
            () =>
                new Promise<void>((done) => {
                    const open = indexedDB.open('turlink-gpx', 1);
                    open.onsuccess = () => {
                        (window as unknown as { held: IDBDatabase }).held = open.result;
                        done();
                    };
                }),
        );

        await keep(page, 'remove-offer').click();
        await keep(page, 'confirm-remove').click();

        // Said once the other tab has had its time to let go (`DELETE_WAIT_MS`), not at the browser's first "blocked".
        await expect(keep(page, 'announcement')).toContainText('Kunne ikke fjerne den lagrede kopien', {
            timeout: 10_000,
        });
        await expect(keep(page, 'offer')).toBeVisible();
    });

    test('the database let go by another tab a moment later: it is removed, and nothing says it was not', async ({
        page,
    }) => {
        await editAndKeep(page);
        await page.reload();
        await expect(keep(page, 'offer')).toBeVisible();
        await page.evaluate(
            () =>
                new Promise<void>((done) => {
                    const open = indexedDB.open('turlink-gpx', 1);
                    open.onsuccess = () => {
                        // Asked to close, this one takes half a second over it.
                        open.result.onversionchange = () => setTimeout(() => open.result.close(), 500);
                        done();
                    };
                }),
        );

        await keep(page, 'remove-offer').click();
        await keep(page, 'confirm-remove').click();

        await expect(keep(page, 'announcement')).toHaveText('Den lagrede kopien er fjernet fra denne enheten.');
        await expect(keep(page, 'offer')).toHaveCount(0);
        await expect.poll(() => databases(page)).not.toContain('turlink-gpx');
    });
});

test.describe('the languages', () => {
    for (const [path, offer, button] of [
        ['/nn/rediger-kart', 'Hald fram redigeringa', 'Last ned GPX-fil'],
        ['/en/rediger-kart', 'Continue editing', 'Download GPX file'],
        ['/es/rediger-kart', 'Seguir editando', 'Descargar archivo GPX'],
    ] as const) {
        test(`${path} says it in its own language`, async ({ page }) => {
            await page.goto(path);
            await expect(page.locator('input[type="file"]')).toBeAttached();
            await page.locator('input[type="file"]').setInputFiles(fixture('loop'));
            await mapReady(page);
            await openExport(page);
            await expect(page.locator('[data-export="button"]')).toHaveText(button);
            await page.keyboard.press('Escape');
            await tool(page, 'toggle').click();
            await plot(page).scrollIntoViewIfNeeded();
            const box = (await plot(page).boundingBox())!;
            await page.mouse.click(box.x + box.width * 0.4, box.y + box.height / 2);
            await tool(page, 'delete').click();
            await openExport(page);
            await expect(keep(page, 'remove')).toBeVisible();
            await page.keyboard.press('Escape');

            await page.reload();

            // The button is the words and, under them, the name of the file.
            await expect(keep(page, 'restore')).toHaveText(`${offer}loop.gpx`);
        });
    }
});

test('picture export keeps the local walk on this device and restores the map layers', async ({ page, context }) => {
    await openPage(page);
    await openTrip(page, 'loop');
    await mapReady(page);
    await openExport(page);
    await expect(page.locator('[data-export="more"]')).toContainText('PNG');
    await page.locator('[data-export="more"]').click();
    const png = page.locator('[data-export="png"]');
    await expect(png).toBeEnabled();
    const sent: string[] = [];
    context.on('request', (r) => {
        if (r.method() !== 'GET' || r.postData() || /\/account\/|\/api\//.test(r.url())) sent.push(r.method());
    });
    const [svg] = await Promise.all([page.waitForEvent('download'), page.locator('[data-export="svg"]').click()]);
    const drawing = readFileSync((await svg.path())!, 'utf8');
    expect(drawing).toContain('<svg');
    expect(drawing).not.toMatch(/<text|<metadata|<trkpt/);
    await page.locator('[data-export="caption"]').check();
    const [image] = await Promise.all([page.waitForEvent('download'), png.click()]);
    const bytes = readFileSync((await image.path())!);
    expect(bytes.subarray(1, 4).toString()).toBe('PNG');
    expect(bytes.readUInt32BE(16)).toBeGreaterThan(600);
    expect(bytes.length).toBeGreaterThan(30000);
    expect(sent).toEqual([]);
    const visible = await page.locator('.map-host').evaluate((host) => {
        const map = (host as unknown as Record<symbol, any>)[Symbol.for('turlink.trip-map')].getMap();
        return map.getLayoutProperty('kart3d-route-line', 'visibility');
    });
    expect(visible).not.toBe('none');
});

test('the phone can export a terrain view without losing its map or changing to 2D', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await openPage(page);
    await openTrip(page, 'loop');
    await mapReady(page);
    await inViewer(page, (v) => v.setMode('3d'));
    await expect.poll(() => inViewer(page, (v) => v.getState().terrain), { timeout: 30000 }).toBe('ok');
    await openExport(page);
    await page.locator('[data-export="more"]').click();
    const [image] = await Promise.all([page.waitForEvent('download'), page.locator('[data-export="png"]').click()]);
    const bytes = readFileSync((await image.path())!);
    expect(bytes.readUInt32BE(16)).toBe(1170);
    expect(bytes.length).toBeGreaterThan(30000);
    expect(await inViewer(page, (v) => v.getState().mode)).toBe('3d');
    expect(await inViewer(page, (v) => v.getMap().getLayoutProperty('kart3d-route-line', 'visibility'))).not.toBe(
        'none',
    );
});

test('an edited file can be exported byte for byte as recorded', async ({ page }) => {
    await editAndKeep(page);
    await openExport(page);
    await page.locator('[data-export="more"]').click();
    await page.locator('[data-export="recorded"]').click();
    const [file] = await Promise.all([page.waitForEvent('download'), page.locator('[data-export="walk-gpx"]').click()]);
    expect(readFileSync((await file.path())!).equals(readFileSync(fixture('loop')))).toBe(true);
});

/** Open the same file menu from a wide toolbar or its compact button. */
async function fileCommand(page: Page, command: string) {
    await page.locator('[data-tool="files"]:visible, [data-tool="files-more"]:visible').click();
    await page.locator(`dialog[open] [data-menu="${command}"]`).click();
}

const project = (page: Page, action: string) => page.locator(`dialog[open] [data-project="${action}"]`);

test('a missing name is said whole in the lowest window, and again when it is still missing', async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 256 });
    await openPage(page);
    await page.locator('[data-open="example"]').click();
    await mapReady(page);
    await fileCommand(page, 'save-as');
    await project(page, 'name').fill('');
    // What a screen reader hears is a line that is added.
    await page.evaluate(() => {
        const heard = ((window as unknown as { heard: string[] }).heard = []) as string[];
        new MutationObserver((changes) => {
            for (const node of changes.flatMap((change) => [...change.addedNodes]))
                if (node instanceof Element && node.matches('[role=alert]')) heard.push(node.textContent!.trim());
        }).observe(document.querySelector('dialog[open]')!, { childList: true, subtree: true });
    });
    const heard = () => page.evaluate(() => (window as unknown as { heard: string[] }).heard);
    for (const times of [1, 2, 3]) {
        await page.keyboard.press('Enter');
        await expect.poll(heard).toEqual(Array(times).fill('Skriv et navn.'));
        await expect(project(page, 'name')).toBeFocused();
    }
    await expect(page.locator('dialog[open] .field-error')).toBeInViewport({ ratio: 1 });
});

/** Accept a new name and wait for the write to complete before another command. */
async function nameProject(page: Page, name: string) {
    await expect(project(page, 'name')).toBeFocused();
    await project(page, 'name').fill(name);
    await project(page, 'submit').click();
    await expect(page.locator('dialog[open]')).toHaveCount(0);
}

for (const width of [320, 390, 1024]) {
    test(`named projects keep an example, Save As switches and a copy stays separate at ${width}px`, async ({
        page,
    }) => {
        await page.setViewportSize({ width, height: width === 320 ? 568 : 844 });
        await openPage(page);
        await expect(page.locator('[data-open="projects"]')).toHaveCount(0);
        await page.locator('[data-open="example"]').click();
        await mapReady(page);
        if (width === 1024) {
            await startEditing(page);
            await tool(page, 'delete').click();
            await expect(compare(page)).toBeVisible();
            await showOverview(page);
        }
        const points = await pointCount(page).innerText();
        const quickSave = page.locator('[data-tool="save"]');
        if (width === 1024) await quickSave.click();
        else {
            await expect(quickSave).toBeHidden();
            await fileCommand(page, 'save');
        }
        await nameProject(page, 'Rute A');
        await expect(keep(page, 'state')).toContainText('Lagret på denne enheten: Rute A');
        await fileCommand(page, 'save-as');
        await project(page, 'name').fill('Rute A');
        await expect(project(page, 'submit')).toBeDisabled();
        await nameProject(page, 'Rute B');
        await expect(keep(page, 'state')).toContainText('Lagret på denne enheten: Rute B');
        await fileCommand(page, 'copy');
        await nameProject(page, 'Rute C');
        await expect(keep(page, 'state')).toContainText('Lagret på denne enheten: Rute B');
        await fileCommand(page, 'open');
        await expect(project(page, 'open')).toHaveCount(3);
        await expect(project(page, 'open').first()).toContainText('Rute C');
        expect(await page.locator('dialog[open]').evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
        await project(page, 'remove').first().click();
        await project(page, 'cancel').click();
        await expect(project(page, 'open')).toHaveCount(3);
        await project(page, 'remove').first().click();
        await project(page, 'confirm-remove').click();
        await expect(project(page, 'open')).toHaveCount(2);
        await page.reload();
        await page.locator('[data-open="projects"]').click();
        await expect(project(page, 'open')).toHaveCount(2);
        await project(page, 'open').filter({ hasText: 'Rute A' }).click();
        await expect(keep(page, 'state')).toContainText('Lagret på denne enheten: Rute A');
        await expect(pointCount(page)).toHaveText(points);
        await mapReady(page);
        // Opening a named project still starts with its overview. Only Continue editing resumes a draft.
        await expect(tool(page, 'toggle')).toHaveAttribute('aria-pressed', 'false');
        if (width === 1024) {
            await showEditing(page);
            await expect(tool(page, 'undo')).toBeEnabled();
        }
    });
}

test('a dirty named project can be saved, kept open or discarded before a file drop or a new drawing', async ({
    page,
}) => {
    await page.setViewportSize({ width: 1280, height: 820 });
    await openPage(page);
    await openTrip(page, 'loop');
    await page.keyboard.press('Control+s');
    await nameProject(page, 'Ruten');
    await startEditing(page);
    await tool(page, 'delete').click();
    await expect(keep(page, 'state')).toContainText('Ulagrede endringer');
    const warns = () => page.evaluate(() => !window.dispatchEvent(new Event('beforeunload', { cancelable: true })));
    expect(await warns()).toBe(true);
    const transfer = await page.evaluateHandle(
        (text) => {
            const data = new DataTransfer();
            data.items.add(new File([text], 'dropped.gpx'));
            return data;
        },
        readFileSync(fixture('loop'), 'utf8'),
    );
    await page.dispatchEvent('main', 'drop', { dataTransfer: transfer });
    await project(page, 'cancel').click();
    await expect(keep(page, 'state')).toContainText('Ulagrede endringer');
    await page.dispatchEvent('main', 'drop', { dataTransfer: transfer });
    await project(page, 'save').click();
    await expect(status(page)).toContainText('dropped.gpx');
    expect(await warns()).toBe(false);
    await fileCommand(page, 'open');
    await project(page, 'open').filter({ hasText: 'Ruten' }).click();
    await expect(status(page)).toContainText('Åpnet Ruten: 400 punkter.');
    await mapReady(page);
    await startEditing(page);
    await tool(page, 'delete').click();
    await expect(keep(page, 'state')).toContainText('Ulagrede endringer');
    await fileCommand(page, 'draw');
    await project(page, 'discard').click();
    await expect(status(page)).toContainText('Tegner');
    await expect(page.locator('[data-tool="save"]')).toBeDisabled();
    await fileCommand(page, 'open');
    await project(page, 'open').first().click();
    await expect(status(page)).toContainText('Åpnet Ruten: 400 punkter.');
});
