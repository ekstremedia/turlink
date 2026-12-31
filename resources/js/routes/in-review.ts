// New routes that wait for a reviewer, for the person who sent them in and for an admin. They are read from the account and not
// from the public catalogue, whose answers know nothing of them, and stand among its results in the finder. The rows and the
// preview have the shapes of public ones. Nothing is asked while a walk is taken, and nothing is sent but the route's id.
import { shallowRef } from 'vue';
import type { Controller } from '../record/controller';
import { DEADLINE_MS, type Outcome } from './client';
import { waitingAnswer, waitingList, type Check, type WaitingAnswer } from './contract';
import type { Row } from './finder';

export function routesInReview({ shares, state }: Pick<Controller, 'shares' | 'state'>, may: () => Promise<boolean>) {
    const rows = shallowRef<Row[]>([]);
    let turn = 0;
    let unread = false;
    /** Who may see them now: `null` for a guest, whose device asks for none. */
    const who = () => {
        const { account } = state;
        return account.kind === 'account' ? { owner: account.owner, admin: account.me.admin === true } : null;
    };

    async function read<T>(path: '' | `/${string}`, accepts: Check<T>): Promise<Outcome<T>> {
        const person = who();
        if (!person || !(await may())) return { ok: false, why: 'recording' };
        try {
            const { status, body } = person.admin
                ? await behindTheDoor(path)
                : await shares.routes('GET', `routes-in-review${path}`);
            if (who()?.owner !== person.owner) return { ok: false, why: 'ended' };
            if (status === 200) return accepts(body) ? { ok: true, value: body } : { ok: false, why: 'bad_answer' };
            return { ok: false, why: status === 404 ? 'not_found' : status ? 'unavailable' : 'no_network' };
        } catch {
            return { ok: false, why: 'no_network' };
        }
    }

    return {
        rows,
        /**
         * The list, read again. What went from it was decided on: `before` can bring the public route before the one in review
         * goes. Where it could not be read, what is on show stays.
         */
        async load(before?: (gone: Row[]) => Promise<unknown>) {
            const mine = ++turn;
            const outcome = await read('', waitingList);
            if (mine !== turn) return;
            unread = !outcome.ok;
            if (!outcome.ok) return;
            const now = outcome.value.routes.map((row) => ({ ...row, waiting: true as const }));
            const gone = rows.value.filter((old) => !now.some(({ id }) => id === old.id));
            if (gone.length) await before?.(gone);
            if (mine === turn) rows.value = now;
        },
        /** The last read of the list failed, as without a network. */
        unread: () => unread,
        /** Another account, or none. */
        forget() {
            turn++;
            unread = false;
            rows.value = [];
        },
        open: (id: string): Promise<Outcome<WaitingAnswer>> =>
            read(`/${id}`, (body): body is WaitingAnswer => waitingAnswer(body) && body.result.id === id),
    };
}

/** An admin sees everybody's, behind the same door as the queue. */
async function behindTheDoor(path: string) {
    const response = await fetch('/admin/reviews/routes' + path, {
        signal: AbortSignal.timeout(DEADLINE_MS),
        headers: { Accept: 'application/json' },
        cache: 'no-store',
        redirect: 'error',
    });
    return { status: response.status, body: (response.ok ? await response.json() : undefined) as unknown };
}
