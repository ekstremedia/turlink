// Mounts the self-hosted Scalar OpenAPI 3.2.1 reference on `api.turlink.no/referanse`.
// Disables all external services (no proxyUrl, no telemetry, no client button, no developer tools,
// no external fonts, no AI/MCP links) and synchronises light/dark theme with TurLink's header switch.

export {};

interface ScalarHandle {
    updateConfiguration?: (config: Record<string, unknown>) => void;
    destroy?: () => void;
}

interface ScalarGlobal {
    createApiReference: (target: string | HTMLElement, config: Record<string, unknown>) => ScalarHandle | void;
}

declare global {
    interface Window {
        Scalar?: ScalarGlobal;
    }
}

const CUSTOM_CSS = `
:root, .light-mode, .dark-mode {
    --scalar-font: var(--font-body);
    --scalar-font-code: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    --scalar-background-1: var(--base);
    --scalar-background-2: var(--surface);
    --scalar-background-3: var(--surface);
    --scalar-color-1: var(--ink);
    --scalar-color-2: var(--ink-soft);
    --scalar-color-3: var(--ink-soft);
    --scalar-color-accent: var(--accent);
    --scalar-border-color: var(--line);
    --scalar-radius: var(--radius-m);
    --scalar-radius-lg: var(--radius-l);
}
`;

const main = document.querySelector('main')!;
let handle: ScalarHandle | undefined;

function currentTheme(): 'dark' | 'light' {
    return document.documentElement.dataset.theme === 'light' ? 'light' : 'dark';
}

function mount(): void {
    handle?.destroy?.();
    handle = undefined;

    const host = main.querySelector<HTMLElement>('#scalar-root');
    if (!host || !window.Scalar?.createApiReference) return;

    // Scalar renders its own `<h1>` for the OpenAPI title; demote the fallback heading so the page keeps one `<h1>`.
    const fallbackHeading = main.querySelector<HTMLHeadingElement>('.api-ref-head h1');
    if (fallbackHeading) {
        const label = document.createElement('p');
        label.className = 'api-ref-kicker';
        label.textContent = fallbackHeading.textContent;
        fallbackHeading.replaceWith(label);
    }

    const specUrl = host.dataset.spec || '/v1/openapi.json';
    const created = window.Scalar.createApiReference(host, {
        url: specUrl,
        proxyUrl: '',
        hideClientButton: true,
        showDeveloperTools: 'never',
        telemetry: false,
        withDefaultFonts: false,
        hideDarkModeToggle: true,
        forceDarkModeState: currentTheme(),
        agent: { disabled: true },
        mcp: { disabled: true },
        documentDownloadType: 'json',
        theme: 'none',
        customCss: CUSTOM_CSS,
    });
    if (created && typeof created === 'object') {
        handle = created;
    }
}

function syncTheme(): void {
    handle?.updateConfiguration?.({ forceDarkModeState: currentTheme() });
}

if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', mount, { once: true });
} else {
    mount();
}

new MutationObserver(mount).observe(main, { childList: true });
new MutationObserver(syncTheme).observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['data-theme'],
});
