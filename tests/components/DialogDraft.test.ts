// A page can own several drafts, with the form mounted only while editing.
import { h } from 'vue';
import { afterEach, expect, it, vi } from 'vite-plus/test';
import { rememberAccount, rememberAccountId } from '../../resources/js/account';
import { useDialogDraft } from '../../resources/js/dialog-draft';
import { mountPage, unmountPages } from './mount';

afterEach(() => {
    localStorage.clear();
    delete document.documentElement.dataset.account;
});

function mounted() {
    const retire = vi.fn();
    const release = vi.fn();
    let drafts!: ReturnType<typeof useDialogDraft<string>>;
    mountPage({
        setup() {
            drafts = useDialogDraft<string>(retire, release);
            return () => h('div');
        },
    });
    return { drafts, release, retire };
}

it('returns ownership on take, and disposes of replaced, discarded and abandoned drafts once', () => {
    const { drafts, release } = mounted();
    drafts.keep('one', 'first');
    drafts.keep('two', 'second');
    drafts.keep('one', 'first');
    expect(drafts.take('two')).toBe('second');
    expect(drafts.get('two')).toBeUndefined();
    expect(release).not.toHaveBeenCalled();
    drafts.keep('one', 'third');
    drafts.clear('one');
    drafts.clear('one');
    drafts.keep('one', 'fourth');
    unmountPages();
    expect(release.mock.calls.map(([value]) => value)).toEqual(['first', 'third', 'fourth']);
    expect(drafts.get('one')).toBeUndefined();
});

it.each([
    ['signing out', () => rememberAccount(false)],
    ['changing accounts', () => rememberAccountId(8)],
    ['a login in another tab', () => window.dispatchEvent(new StorageEvent('storage', { key: 'turlink-account' }))],
    [
        'a new viewer in another tab',
        () => window.dispatchEvent(new StorageEvent('storage', { key: 'turlink-account-id' })),
    ],
    ['clearing browser data', () => window.dispatchEvent(new StorageEvent('storage'))],
    ['leaving a cached page', () => window.dispatchEvent(new Event('pagehide'))],
] as const)('clears both open and dismissed forms on %s', (_, leave) => {
    rememberAccount(true);
    rememberAccountId(7);
    const { drafts, release, retire } = mounted();
    const before = Object.entries(localStorage);
    drafts.keep('walk', 'unsaved');
    window.dispatchEvent(new StorageEvent('storage', { key: 'theme' }));
    rememberAccount(true);
    rememberAccountId(7);
    expect(drafts.get('walk')).toBe('unsaved');
    expect(Object.entries(localStorage)).toEqual(before);
    leave();
    expect(retire).toHaveBeenCalledOnce();
    expect(drafts.get('walk')).toBeUndefined();
    unmountPages();
    window.dispatchEvent(new Event('pagehide'));
    expect(retire).toHaveBeenCalledOnce();
    expect(release).toHaveBeenCalledOnce();
});
