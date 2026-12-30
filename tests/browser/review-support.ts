// Synthetic proposals shared by the review and WebSocket journeys.
import { expect, type Page } from '@playwright/test';
import { xsrf } from './trips-support';

/** A synthetic contribution with a recognisable line and an off-centre place. */
export async function proposal(sender: Page, title: string, showAuthor: boolean, heights: boolean) {
    const options = await sender.request.get('/account/contributed-routes');
    expect(options.ok()).toBe(true);
    const { terms } = await options.json();
    return {
        route: {
            title,
            description: 'Synthetic review text',
            source: 'drawing',
            segments: [
                [
                    [10, 60, heights ? 20 : null],
                    [10.001, 60.002, heights ? 26 : null],
                    [10.004, 60.003, heights ? 18 : null],
                ],
            ],
            places: [{ kind: 'parking', lat: 60.002, lon: 10.001, name: 'North', note: 'Visible in preview' }],
        },
        activity: 'walking',
        grade: 'easy',
        finish: 'one_way',
        months: [6],
        suitable: [],
        access: '',
        show_author: showAuthor,
        month: null,
        duration_s: null,
        licence: 'CC0',
        changes: '',
        locale: 'nb',
        terms,
        walked: true,
        accepted: true,
    };
}

/** Submit a synthetic proposal through the account guard. */
export async function submit(sender: Page, title: string, showAuthor = false, heights = true): Promise<string> {
    const data = await proposal(sender, title, showAuthor, heights);
    const submitted = await sender.request.post('/account/contributed-routes', {
        headers: { 'X-XSRF-TOKEN': await xsrf(sender) },
        data,
    });
    expect(submitted.ok()).toBe(true);
    const { id } = await submitted.json();
    return id;
}
