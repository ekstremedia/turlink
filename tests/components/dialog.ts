// The three ways to dismiss a native dialog without asking the form to discard anything.

/** A backdrop press, including the click sent to the dialog after the pointer is released. */
export function backdrop(dialog: HTMLDialogElement, x = -1, detail = 1) {
    for (const type of ['pointerdown', 'pointerup', 'click'])
        dialog.dispatchEvent(new MouseEvent(type, { bubbles: true, clientX: x, clientY: 50, detail }));
}

/** Dismiss a dialog as the browser would. The caller waits for the parent's next render. */
export function dismissDialog(dialog: HTMLDialogElement, way: 'close' | 'escape' | 'backdrop') {
    if (way === 'close') dialog.querySelector<HTMLButtonElement>('.modal-head button')!.click();
    else if (way === 'escape') dialog.close();
    else backdrop(dialog);
}
