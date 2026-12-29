// A private copy belongs only to the next Inertia visit in this tab. No trip id or file in the URL or history.
let offered: (() => File | undefined) | undefined;

/** Supply the corrected geometry once. Even a cancelled or interrupted visit must release the file. */
export function offerPlan(file: File, current: () => boolean) {
    const take = () => {
        cancel();
        return current() ? file : undefined;
    };
    function cancel() {
        if (offered === take) offered = undefined;
        window.removeEventListener('pagehide', cancel);
        clearTimeout(expiry);
    }
    const expiry = setTimeout(cancel, 15_000);
    offered = take;
    window.addEventListener('pagehide', cancel);
    return cancel;
}

/** A normal visit to the tool has nothing to consume. */
export function takePlan() {
    return offered?.();
}
