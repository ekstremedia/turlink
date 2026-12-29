// The pages of `/admin`, behind one module that `app.ts` loads when such a page is asked for. The entry every page loads
// names this module alone, not each page of the panel, so a new page there adds nothing to what the public and account
// pages load (`tests/bundle/gpx.test.mjs` pins those).
import type { DefineComponent } from 'vue';

export const pages = import.meta.glob<{ default: DefineComponent }>('./pages/admin/*.vue');
