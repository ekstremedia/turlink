// Check the rendered input itself. Password managers inspect fields, even inside dialogs.
import { expect } from 'vite-plus/test';

/** The extension hints on a field password managers keep away from, and what it tells the browser it is (WCAG 1.3.5). */
export function expectNoAutofill(input: Element, autocomplete = 'off') {
    expect(input.getAttribute('autocomplete')).toBe(autocomplete);
    expect(input.classList.contains('keeper-ignore')).toBe(true);
    for (const name of ['data-1p-ignore', 'data-bwignore', 'data-lpignore']) {
        expect(input.getAttribute(name), name).toBe('true');
    }
}

/** A field about the person who fills it in: it says what it is, and nobody is asked to stay away. */
export function expectAutofill(input: Element, autocomplete: string) {
    expect(input.getAttribute('autocomplete')).toBe(autocomplete);
    expect(input.matches('.keeper-ignore, [data-1p-ignore], [data-bwignore], [data-lpignore]')).toBe(false);
}
