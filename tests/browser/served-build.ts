// The check that the app under test serves this checkout's front-end build. A pure function of
// what the caller read (manifest text, the /rediger-kart response), so `tests/browser_support.test.mjs`
// can cover every refusal without a server. Node runs that test on this file directly, so it
// must stay free of imports and of syntax that needs compiling (enums, decorators).

/** What `global-setup.ts` found: the manifest on disk (if any) and the app's answer for `/rediger-kart`. */
export interface ServedBuild {
    /** Contents of `public/build/manifest.json`, or undefined when there is none. */
    manifest: string | undefined;
    baseURL: string;
    status: number;
    html: string;
}

/** Throws an error that says what is wrong and what to run, or returns when the build matches. */
export function checkServedBuild({ manifest, baseURL, status, html }: ServedBuild): void {
    if (manifest === undefined) {
        throw new Error('The front end is not built (public/build has no manifest). Run: npm run build');
    }

    let entry: string | undefined;
    try {
        entry = JSON.parse(manifest)['resources/js/app.ts']?.file;
    } catch {
        throw new Error('public/build/manifest.json is not valid JSON. Run: npm run build');
    }
    if (typeof entry !== 'string') {
        throw new Error(
            'public/build/manifest.json has no entry for resources/js/app.ts, so it is not this ' +
                "app's build (or the build was cut short). Run: npm run build",
        );
    }

    if (status < 200 || status > 299) {
        throw new Error(
            `${baseURL}/rediger-kart answered HTTP ${status}, not 200. A 400 means the server's APP_URL does not match\n` +
                `the address the tests use (the suite sets it when it starts the server itself); a 404 or 5xx means\n` +
                'the server there is not this app, or is broken. Its own log says which.',
        );
    }

    if (!html.includes(`/build/${entry}`)) {
        throw new Error(
            `The app at ${baseURL} does not serve this checkout's build (expected /build/${entry}).\n` +
                "It is probably another checkout's server (a second worktree's, or a stale container).\n" +
                'Stop it, or unset TURLINK_URL so the suite starts its own server from target/release/turlink-web.',
        );
    }
}
