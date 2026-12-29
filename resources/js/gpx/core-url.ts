// Where the WebAssembly module is served from, as the build knows it.
//
// A file of its own so that the one `?url` import is in one place: the build turns it into the hashed
// address of the module (`/build/assets/turlink_core-<hash>.wasm`), which is cached for a year like every
// other build asset. Importing it only gives the address; nothing is fetched until a file is opened.
// `resources/wasm/turlink_core.wasm` is built by `npm run build:wasm` and is not in git. `npm run dev`
// builds it once, at start: after a change in `crates/` run `npm run build:wasm` again and reload.
import coreUrl from '../../wasm/turlink_core.wasm?url';

export { coreUrl };
