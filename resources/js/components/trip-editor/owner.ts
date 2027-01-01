// The owner's tools are mounted only inside the whole, editable view of a finished walk.
import type { InjectionKey, Ref } from 'vue';
import type { ReviewApi } from '../../record/api';

/** Recheck the viewer after every asynchronous operation before touching local data. */
export interface WalkOwner {
    id: number;
    hideEndsM: number;
    uuid: string;
    api: ReviewApi;
    current: () => boolean;
    draft: Ref<boolean>;
    done: () => void;
    /** The tools are on the page, also again after the editor: the keyboard can go on from them. */
    shown: () => void;
    /** Preload the tools on intent or open them for this finished walk. */
    editWalk: (ahead?: boolean) => void;
}

/** The link reader has no owner context and never loads its actions. */
export const walkOwner: InjectionKey<WalkOwner> = Symbol('owner');
