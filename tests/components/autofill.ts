// Check the rendered input itself. Password managers inspect fields, even inside dialogs.
import { expect } from 'vite-plus/test';

/** The browser and extension hints on a field outside login. */
export function expectNoAutofill(input: Element) {
    expect(input.getAttribute('autocomplete')).toBe('off');
    expect(input.classList.contains('keeper-ignore')).toBe(true);
    for (const name of ['data-1p-ignore', 'data-bwignore', 'data-lpignore']) {
        expect(input.getAttribute(name), name).toBe('true');
    }
}
