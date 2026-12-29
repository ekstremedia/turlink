// Read by the inspector and export actions, without loading the account library on a local visit.
import type { InjectionKey, ShallowRef, Ref } from 'vue';
import type { Plan } from '../route-library/route';

/** Distinguishes the signed-in editor from browser-local recovery and named projects. */
export const accountPlan: InjectionKey<{
    plan: ShallowRef<Plan | undefined>;
    dirty: Ref<boolean>;
    photos: Ref<boolean>;
    saveForPhotos: () => void;
}> = Symbol('account-plan');
