// Which of the hour's pictures is to be on show (R54): the newest, one a person has picked, or the hour played through. One
// picture goes over into the next, and the newest rests a moment before a new round. A round is played with the pictures it began
// with: what comes meanwhile joins at the next. With reduced motion a picture takes the other's place at once. A picture that
// cannot be had is a hole in the hour, and one that was picked gives way to the newest, which is always here. What is
// on the map is the film's to say.
import { reducedMotion } from '../motion';
import type { createFilm } from './film';
import type { Picture } from './model';

/** From one picture to the next, and the newest's rest. */
export const STEP_MS = 300;
export const REST_MS = 1000;
/** With no passage between them each picture stands longer. */
const STILL_MS = 500;

export interface Playing {
    /** The picture there is to be most of. */
    picture: Picture;
    /** Where the handle is, as a time: between two pictures on the way from one to the other. */
    at: number;
    /** The oldest and the newest of the hour that is shown or played. */
    from: number;
    to: number;
    playing: boolean;
    /** The hour's pictures are on their way, for a person who played it or picked one. */
    fetching: boolean;
}

/** `tell` hears what is to be on show, frame by frame; `lost` that what a person asked for could not be fetched. */
export function createPlayer(
    film: Pick<ReturnType<typeof createFilm>, 'show' | 'ahead' | 'keep'>,
    tell: (now: Playing) => void,
    lost: () => void = () => {},
) {
    let pictures: Picture[] = [];
    /** What came while a round is played. */
    let coming: Picture[] | null = null;
    /** The picture that was picked; `null` is the newest, also when a newer one comes. */
    let held: Picture | null = null;
    let playing = false;
    let fetching = false;
    /** The last that was to be on show. */
    let shown: Picture | null = null;
    /** Counts what is begun: whatever is on its way when something else begins, stops. */
    let turn = 0;
    function begin() {
        fetching = false;
        return ++turn;
    }

    function frame(from: Picture, to: Picture, share: number) {
        const part = reducedMotion() ? Math.round(share) : share;
        shown = part < 0.5 ? from : to;
        film.show({ from, to, share: part });
        tell({
            picture: shown,
            at: from.at + (to.at - from.at) * part,
            from: pictures[0]!.at,
            to: pictures.at(-1)!.at,
            playing,
            fetching,
        });
    }
    function still(picture: Picture) {
        frame(picture, picture, 0);
    }
    /** Stays at a picture. One that is no longer of the hour gives way to the oldest that is. */
    function hold(picture: Picture) {
        const newest = pictures.at(-1)!;
        const there =
            pictures.find(({ url }) => url === picture.url) ?? pictures.find(({ at }) => at >= picture.at) ?? newest;
        held = there === newest ? null : there;
        still(there);
    }
    function join() {
        if (coming) [pictures, coming] = [coming, null];
    }

    /** Fetches the hour with `picture` on show. The addresses of what could be had, or `null` when something else has begun. */
    async function fetched(picture: Picture, mine: number): Promise<string[] | null> {
        fetching = true;
        still(picture);
        const here = await film.ahead(pictures.map(({ url }) => url));
        if (mine !== turn) return null;
        fetching = false;
        return here;
    }

    /** Calls `each` with how much of `ms` has gone, frame by frame. `false` when something else has begun. */
    function over(ms: number, mine: number, each: (share: number) => void): Promise<boolean> {
        return new Promise((done) => {
            let since: number | undefined;
            const step = (now: number) => {
                if (mine !== turn) return done(false);
                since ??= now;
                const share = Math.min(1, (now - since) / ms);
                each(share);
                if (share < 1) requestAnimationFrame(step);
                else done(true);
            };
            requestAnimationFrame(step);
        });
    }
    const pass = (from: Picture, to: Picture, mine: number) =>
        over(reducedMotion() ? STILL_MS : STEP_MS, mine, (share) => frame(from, to, share));

    /** Plays the hour: once to the newest, by itself, or round and round, because somebody asked. */
    async function play(once = false) {
        const from = shown;
        if (!from || pictures.length < 2) return;
        const mine = begin();
        held = null;
        playing = true;
        /**
         * What is played: the hour without what could not be fetched. `null` when that is nothing to
         * play, or something else has begun.
         */
        const round = async (at: Picture) => {
            const here = await fetched(at, mine);
            if (!here) return null;
            const some = pictures.filter(({ url }) => here.includes(url));
            if (some.length > 1) return some;
            rest();
            if (!once) lost();
            return null;
        };
        let hour = await round(from);
        if (!hour) return;
        let at = hour.findIndex(({ url }) => url === from.url);
        if (at < 0 || at === hour.length - 1) {
            if (!(await pass(from, hour[0]!, mine))) return;
            at = 0;
        }
        for (;;) {
            for (; at < hour.length - 1; at++) if (!(await pass(hour[at]!, hour[at + 1]!, mine))) return;
            if (once) break;
            const last = hour[at]!;
            if (!(await over(REST_MS, mine, () => {}))) return;
            if (coming) {
                join();
                hour = await round(last);
                if (!hour) return;
            }
            if (!(await pass(last, hour[0]!, mine))) return;
            at = 0;
        }
        rest();
    }

    /** The newest, and nothing else held. */
    function rest() {
        begin();
        playing = false;
        held = null;
        join();
        const newest = pictures.at(-1);
        if (!newest) return;
        still(newest);
        film.keep([newest.url]);
    }

    return {
        /** The hour as it is now, oldest first. A newer picture takes the place of the newest that is on show. */
        list(next: Picture[]) {
            if (playing) return void (coming = next);
            pictures = next;
            const newest = next.at(-1);
            if (!newest) return;
            if (held) return hold(held);
            if (!shown || shown.url === newest.url) return still(newest);
            const mine = begin();
            void pass(shown, newest, mine).then((there) => there && film.keep([newest.url]));
        },
        play,
        /** Stops at the picture there is most of. */
        pause() {
            begin();
            playing = false;
            join();
            if (shown) hold(shown);
        },
        /** Shows the picture of `time`; where the hour has a hole there, the first past it, the way the handle was moved. */
        pick(time: number) {
            const before = shown?.at ?? 0;
            const found =
                pictures.find((picture) => picture.at === time) ??
                (time > before
                    ? pictures.find((picture) => picture.at > time)
                    : pictures.findLast((picture) => picture.at < time));
            if (!found) return;
            const mine = begin();
            playing = false;
            held = found === pictures.at(-1) ? null : found;
            void fetched(found, mine).then((here) => {
                if (!here) return;
                if (shown !== found || here.includes(found.url)) return still(shown!);
                rest();
                lost();
            });
        },
        rest,
        /** Nothing is on show any more. */
        stop() {
            begin();
            playing = false;
            held = shown = coming = null;
            pictures = [];
        },
    };
}
