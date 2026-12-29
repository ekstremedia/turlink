// The route catalogue's client on the map page: what it reads of the page's controller, and what on the page ends a search.
// Import it with the finder, on demand: nothing the page loads up front names this module or the client.
import { watch } from 'vue';
import { accountGeneration } from '../account';
import type { Controller } from '../record/controller';
import { createRouteClient, type ClientDeps, type RouteClient } from './client';

/** What the client is wired to; a `Controller` is one. */
export type Page = Pick<Controller, 'gateState'> & {
    state: Pick<Controller['state'], 'account' | 'recorder'>;
    recorder: Pick<Controller['recorder'], 'state' | 'subscribe'>;
};

export function openRouteClient(
    controller: Page,
    deps: Pick<ClientDeps, 'fetch' | 'after'> = {},
): RouteClient & { dispose(): void } {
    const client = createRouteClient({
        ...deps,
        state: () => controller.gateState(),
        account: () => `${controller.state.account.owner}/${accountGeneration()}`,
    });
    // Told as it happens, so that what is on its way is aborted then; the client reads all of it again around every
    // request, for what no one tells (another tab's walk, a signal that was lost).
    const stops = [
        controller.recorder.subscribe(() => {
            if (controller.recorder.state.phase !== 'idle') client.invalidate();
        }),
        watch(
            () => controller.state.account.owner,
            () => client.invalidate(),
            { flush: 'sync' },
        ),
    ];

    return {
        ...client,
        dispose() {
            for (const stop of stops) stop();
            client.close();
        },
    };
}
