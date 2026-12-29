// Shared wire format. The trip share picker only needs the reader, so it can skip the relationship actions.
import type { Reply } from '../record/sync';

/**
 * A friendship as the page draws it: `incoming` is a request this account was asked, `outgoing` one it made
 * (or, accepted, who asked first).
 */
export interface Friendship {
    id: number;
    state: 'pending' | 'accepted';
    direction: 'incoming' | 'outgoing';
    name: string;
    username: string;
}

/** An account this one has blocked. */
export interface Blocked {
    id: number;
    name: string;
    username: string;
}

const isNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
const isText = (value: unknown): value is string => typeof value === 'string' && value !== '';

/** One friendship of `GET friends` or of the page's own props; `null` for a thing that is not one. */
export function parseFriendship(raw: unknown): Friendship | null {
    const item = (raw ?? {}) as Record<string, unknown>;
    const user = (item.user ?? {}) as Record<string, unknown>;
    const { state, direction } = item;
    if (!isNumber(item.id) || !isText(user.username) || typeof user.name !== 'string') return null;
    if (state !== 'pending' && state !== 'accepted') return null;
    if (direction !== 'incoming' && direction !== 'outgoing') return null;
    return { id: item.id, state, direction, name: user.name, username: user.username };
}

/** The friendships of a list (an answer's `friendships`, or the props'): what cannot be read is left out. */
export function parseFriendships(list: unknown): Friendship[] {
    return Array.isArray(list) ? list.map(parseFriendship).filter((item): item is Friendship => item !== null) : [];
}

/** The blocks of a list. */
export function parseBlocks(list: unknown): Blocked[] {
    if (!Array.isArray(list)) return [];
    const blocks: Blocked[] = [];
    for (const raw of list) {
        const item = (raw ?? {}) as Record<string, unknown>;
        const user = (item.user ?? {}) as Record<string, unknown>;
        if (isNumber(item.id) && isText(user.username) && typeof user.name === 'string') {
            blocks.push({ id: item.id, name: user.name, username: user.username });
        }
    }
    return blocks;
}

/** The accepted friends of an answer of `GET friends`, for the share sheet's picker: `null` when the answer is not one. */
export function acceptedFriends(reply: Reply): Friendship[] | null {
    if (reply.status !== 200) return null;
    const list = (reply.body as { friendships?: unknown } | undefined)?.friendships;
    return Array.isArray(list) ? parseFriendships(list).filter((friend) => friend.state === 'accepted') : null;
}
