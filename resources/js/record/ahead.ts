/**
 * Whether what a person is about to need may be fetched before they press for it: not with the browser's data saver on, which
 * asks for nothing that may turn out not to be used.
 */
export function mayFetchAhead(): boolean {
    const { connection } = navigator as Navigator & { connection?: { saveData?: boolean } };
    return !connection?.saveData;
}
