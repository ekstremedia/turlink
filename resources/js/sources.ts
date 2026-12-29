// Enhance the server-rendered guide. The language switcher replaces the contents of main in place.
const main = document.querySelector('main')!;
const motion = matchMedia('(prefers-reduced-motion: no-preference)');
let storm = false;
let dispose: (() => void) | undefined;

function setup() {
    dispose?.();
    const events = new AbortController();
    const { signal } = events;
    const search = main.querySelector<HTMLInputElement>('input[type="search"]')!;
    const nav = main.querySelector('nav')!;
    const empty = main.querySelector<HTMLElement>('.guide-empty')!;
    const status = main.querySelector<HTMLElement>('[role="status"]')!;
    const topics = Array.from(main.querySelectorAll('section'), (section) => ({
        section,
        link: nav.querySelector<HTMLAnchorElement>(`a[href="#${section.id}"]`)!,
        entries: Array.from(section.querySelectorAll('article'), (article) => ({
            article,
            text: normalize(`${section.querySelector('h2')!.textContent} ${article.id} ${article.textContent}`),
        })),
    }));

    // A short page can have several headings in view. Mark the one the reader has reached.
    let current: HTMLAnchorElement | undefined;
    function locate() {
        const visible = topics.filter(({ section }) => !section.hidden);
        const active = visible.findLast(({ section }) => section.getBoundingClientRect().top <= 48) ?? visible[0];
        if (active?.link === current) return;
        current?.removeAttribute('aria-current');
        current = active?.link;
        current?.setAttribute('aria-current', 'location');
    }

    function filter() {
        const terms = normalize(search.value).split(' ').filter(Boolean);
        let count = 0;
        for (const { section, link, entries } of topics) {
            const before = count;
            for (const { article, text } of entries) {
                article.hidden = !terms.every((word) => text.includes(word));
                if (!article.hidden) count++;
            }
            section.hidden = link.hidden = before === count;
        }
        nav.hidden = count === 0;
        empty.hidden = count !== 0;
        status.textContent = terms.length ? `${status.dataset.matches} ${count}` : '';
        locate();
    }
    search.parentElement!.hidden = false;
    search.addEventListener('input', filter, { signal });
    window.addEventListener('scroll', locate, { signal, passive: true });
    window.addEventListener('resize', locate, { signal });
    window.addEventListener(
        'hashchange',
        () => {
            const target = document.getElementById(location.hash.slice(1));
            if (target?.closest('[hidden]')) {
                search.value = '';
                filter();
                target.scrollIntoView();
            }
        },
        { signal },
    );
    filter();

    // A deep link opens at its explanation. Leave GSAP unloaded until the map is in sight.
    const art = main.querySelector<HTMLElement>('.guide-art')!;
    const north = art.querySelector<HTMLInputElement>('.north')!;
    north.checked = storm;
    north.addEventListener(
        'change',
        () => {
            storm = north.checked;
        },
        { signal },
    );
    let started = false;
    let syncFlutter: (() => void) | undefined;
    const observer = new IntersectionObserver(([entry]) => {
        art.classList.toggle('in-view', entry.isIntersecting);
        syncFlutter?.();
        if (!entry.isIntersecting || started) return;
        started = true;
        void import('./sources-motion').then(
            ({ illustrate }) => {
                if (!signal.aborted && motion.matches) syncFlutter = illustrate(art, signal);
            },
            () => {
                // A device can lose signal before the optional animation arrives. Keep the complete still map.
            },
        );
    });
    if (motion.matches) observer.observe(art);
    dispose = () => {
        art.classList.remove('in-view');
        events.abort();
        observer.disconnect();
    };
}

function normalize(text: string) {
    return text
        .toLowerCase()
        .normalize('NFD')
        .replace(/\p{M}/gu, '')
        .replace(/[^\p{L}\d]+/gu, ' ')
        .trim();
}

setup();
new MutationObserver(setup).observe(main, { childList: true });
motion.addEventListener('change', setup);
