// What a person chose in the layers panel follows the account (R25a of `docs/map-screen.md`, "The map's choices" of
// `docs/app-api.md`). Every choice is in this device's settings, a guest's and an account's alike; a signed-in one is also sent
// to the account, which answers with it on the next device.
//
// A choice is written down as unsent first and crossed out when the server has it. So one made offline, before the page knew
// whose it is, or in a tab that closed too soon is sent later, and until then it wins over the older one the account still has.
// A guest's choices are nobody's account's: they are never sent, not even after a login.
import type { Discovered } from './account';
import type { Reply } from './sync';
import { GUEST, type Owner, type Settings } from './types';

/** The settings that are the panel's choices, and the account's key for each (`settings.map`). */
const KEYS = {
    layer: 'layer',
    routes: 'routes',
    tracks: 'tracks',
    heat: 'heat',
    heatFriends: 'heat_friends',
    contours: 'contours',
    huts: 'huts',
    peaks: 'peaks',
    avalanche: 'avalanche',
    flood: 'flood',
    landslide: 'landslide',
} as const;

export type MapChoices = Partial<Pick<Settings, keyof typeof KEYS>>;
/** Choices under the account's keys, as they are sent, answered and kept unsent. */
export type AccountChoices = Record<string, unknown>;

/** What each account of this browser chose that the server has not confirmed yet. */
export interface UnsentChoices {
    get(owner: Owner): AccountChoices;
    /** An empty `choices` forgets the owner. */
    set(owner: Owner, choices: AccountChoices): void;
    clear(): void;
}

/** The choices this page can show: a map or a value it does not know (a newer app's) is left alone. */
function known(choices: AccountChoices): MapChoices {
    return Object.fromEntries(
        Object.entries(KEYS)
            .map(([name, key]) => [name, choices[key]] as const)
            .filter(([name, value]) =>
                name === 'layer' ? value === 'outdoor' || value === 'satellite' : typeof value === 'boolean',
            ),
    );
}

export function createMapChoices(deps: {
    account: () => Discovered;
    unsent: UnsentChoices;
    save: (choices: AccountChoices) => Promise<Reply>;
}) {
    const { account, unsent } = deps;
    /** What the server last said the account has. */
    let stored: AccountChoices = {};
    /** Chosen while the page did not know whose it is, nor had anyone to guess. */
    let early: AccountChoices = {};
    let sending = false;

    /** Sends what is unsent, one request at a time; what fails waits for the next press or the page's beat. */
    async function flush(): Promise<void> {
        if (sending) return;
        sending = true;
        try {
            for (;;) {
                const { kind, owner } = account();
                const sent = kind === 'account' ? unsent.get(owner) : {};
                if (!Object.keys(sent).length) return;
                const { status } = await deps.save(sent);
                // A refused choice (422) would be refused for ever: the device keeps it, the account does not.
                if (status !== 200 && status !== 422) return;
                if (status === 200 && account().owner === owner) stored = { ...stored, ...sent };
                // One that was changed again meanwhile is still to be sent.
                const left = Object.entries(unsent.get(owner)).filter(([key, value]) => value !== sent[key]);
                unsent.set(owner, Object.fromEntries(left));
            }
        } finally {
            sending = false;
        }
    }

    return {
        flush,
        /** The person pressed something in the settings; what is not a choice of the panel stays on the device. */
        chose(name: keyof Settings, value: unknown): void {
            const { kind, owner } = account();
            if (!(name in KEYS) || kind === 'guest' || kind === 'deleted') return;
            const choice = { [KEYS[name as keyof typeof KEYS]]: value };
            if (owner === GUEST) {
                early = { ...early, ...choice };
                return;
            }
            unsent.set(owner, { ...unsent.get(owner), ...choice });
            void flush();
        },
        /** The page's account is now `next`: what the person chose, on any device, for the settings to show. */
        adopt(next: Discovered): MapChoices {
            if (next.kind === 'offline') return {};
            stored = next.kind === 'account' ? (next.me.settings.map ?? {}) : {};
            if (next.kind === 'account' && Object.keys(early).length)
                unsent.set(next.owner, { ...unsent.get(next.owner), ...early });
            early = {};
            return next.kind === 'account' ? known({ ...stored, ...unsent.get(next.owner) }) : {};
        },
        /** Everything was removed from this device: what the account itself still has. */
        forget(): MapChoices {
            unsent.clear();
            early = {};
            return known(stored);
        },
    };
}
