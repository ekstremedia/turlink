// Types every .vue file as a Vapor component, which is fine while only tests import components
// this way (the app's own imports are checked by `vue-tsc` with the real types).
// `vp check` type-checks with a checker that does not read `.vue` files (`vue-tsc`, run by
// `npm run types:check`, does and ignores this). Without it, tests importing a component fail lint.
declare module '*.vue' {
    import type { VaporComponent } from 'vue';

    const component: VaporComponent;
    export default component;
}
