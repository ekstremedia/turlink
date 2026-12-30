// The check that tells a browser which cannot run the /rediger-kart tool so, with no help from the app's bundle: a classic inline
// script in the document's shell (`resources/views/app.html`). The test reads that very file, builds the part of the page
// the server makes (the sentence, not shown, and the empty root) and runs the script in jsdom as a browser would, with and
// without WebAssembly and module scripts. The browser test (`tests/browser/unsupported.spec.ts`) does it in real Chromium
// in the four languages, and with scripts off.
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vite-plus/test';

const shell = readFileSync('resources/views/app.html', 'utf8');
/** The check, as the template has it. */
const script = new DOMParser().parseFromString(shell, 'text/html').querySelector('script')!.textContent;
/** The sentence's element, as the template has it. */
const sentenceTag = /<div id="tl-unsupported"[^>]*>/.exec(shell)![0];

/**
 * The page the server makes, as far as the check can see: the sentence and the root, with the check run over them as a
 * browser would, given `window` (which has `WebAssembly` or not) and the document's script elements (which have
 * `noModule` where module scripts are supported).
 */
function page({ webAssembly, modules }: { webAssembly: boolean; modules: boolean }) {
    document.body.innerHTML = `<div id="app"></div>${sentenceTag}Sentence</div>`;
    const scripts = HTMLScriptElement.prototype as unknown as Record<string, unknown>;
    const had = Object.getOwnPropertyDescriptor(scripts, 'noModule');
    try {
        if (modules) scripts.noModule = false;
        else delete scripts.noModule;
        // Its own global scope, with the window it is meant to look at: `WebAssembly` there or not.
        runInNewContext(script, { window: webAssembly ? { WebAssembly: {} } : {}, document });
        const shown = (id: string) => document.getElementById(id)!.style.display !== 'none';
        return { sentenceShown: shown('tl-unsupported'), appShown: shown('app') };
    } finally {
        if (had) Object.defineProperty(scripts, 'noModule', had);
        else delete scripts.noModule;
        document.body.innerHTML = '';
    }
}

describe('the check for a browser the tool cannot run in', () => {
    it('is a classic script in the shell, in the oldest JavaScript, after the page’s own module scripts', () => {
        expect(shell).toContain('{{ vite(');
        // No arrow functions, `const`, `let` or template literals: it must run where the bundle cannot.
        expect(script).not.toMatch(/=>|\bconst\b|\blet\b|`/);
        // And no network: it is the one thing that works when nothing else does.
        expect(script).not.toMatch(/fetch|XMLHttpRequest|import\(/);
        expect(shell.indexOf('{{ vite(')).toBeLessThan(shell.toLowerCase().indexOf('<script>'));
    });

    it('starts with the sentence out of sight, so a browser that can run the tool never shows it', () => {
        expect(sentenceTag).toContain('display:none');
        expect(sentenceTag).toContain('role="alert"');
        // Not the `hidden` attribute: Tailwind's reset would win over a rule that shows it again.
        expect(sentenceTag).not.toMatch(/\bhidden\b/);
    });

    it('leaves the page alone in a browser with WebAssembly and module scripts', () => {
        expect(page({ webAssembly: true, modules: true })).toEqual({ sentenceShown: false, appShown: true });
    });

    it('shows the sentence and hides the app where there is no WebAssembly', () => {
        expect(page({ webAssembly: false, modules: true })).toEqual({ sentenceShown: true, appShown: false });
    });

    it('shows the sentence and hides the app where scripts cannot be modules', () => {
        expect(page({ webAssembly: true, modules: false })).toEqual({ sentenceShown: true, appShown: false });
    });

    it('is shown, by a rule in the head, when scripts are off altogether', () => {
        // Nothing runs then. The rule is `!important`, which beats the sentence's inline `display:none`.
        expect(shell).toMatch(
            /<noscript><style>[^<]*#tl-unsupported\{display:block!important;order:-1\}<\/style><\/noscript>/,
        );
        expect(shell.indexOf('<noscript>')).toBeLessThan(shell.indexOf('</head>'));
    });
});
