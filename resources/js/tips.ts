// The bubbles that show the editor buttons' names (`point-tools.css` draws them while a button is pointed at or has the keyboard
// focus). What a style sheet cannot do for them is here, and comes with the editor: Escape closes a bubble (WCAG 1.4.13), and a
// press on one is not a press on its button. One listener for them all, as the buttons come and go with the tools.
const TIPPED = '.editor.on :is(.history, .point-nav, .nudge-row, .draw-tools) button, .map-host button[data-caption]';

// Escape does what else it does in the editor too: right after a press on a tool the pointer still rests on its button, and
// Escape is how the drawing is left. The bubble comes back when the button is left and met again.
document.addEventListener(
    'keydown',
    (event) => {
        if (event.key !== 'Escape') return;
        for (const button of document.querySelectorAll<HTMLElement>(TIPPED)) {
            if (!button.matches(':hover, :focus-visible')) continue;
            button.dataset.tipShut = '';
            for (const left of ['pointerleave', 'blur'])
                button.addEventListener(left, () => delete button.dataset.tipShut, { once: true });
        }
    },
    true,
);

// The bubble is a part of the button, and the pointer can rest on it. Whoever presses it means what it lies over, or nothing:
// never "Delete". A press without a pointer, from the keyboard or a screen reader, has no place (`detail` is 0).
document.addEventListener(
    'click',
    (event) => {
        const button = event.detail ? (event.target as Element | null)?.closest?.(TIPPED) : null;
        if (!button) return;
        const { left, right, top, bottom } = button.getBoundingClientRect();
        if (event.clientX >= left && event.clientX <= right && event.clientY >= top && event.clientY <= bottom) return;
        event.preventDefault();
        event.stopPropagation();
    },
    true,
);
