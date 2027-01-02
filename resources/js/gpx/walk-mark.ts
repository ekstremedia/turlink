// A walk recorded in TurLink can be opened in the editor as a file, with its whole line. Its owner hides the ends of such
// walks when they are shared, so publishing has to know one from a file that somebody prepared elsewhere.
//
// The mark is a processing instruction after the document. It is part of the bytes, so the automatic draft and a named
// project keep it without a field of their own. A walk that is downloaded does not get one: outside TurLink it is a file
// like any other.
const MARK = new TextEncoder().encode('\n<?turlink recorded-walk?>\n');

/** The same file, marked as a walk that was recorded in TurLink. */
export const markWalk = (file: File) => new File([file, MARK], file.name, { type: file.type });

/** Whether the file that was opened is a walk recorded in TurLink. */
export function isWalk(bytes: ArrayBuffer | undefined) {
    if (!bytes || bytes.byteLength < MARK.length) return false;
    const end = new Uint8Array(bytes, bytes.byteLength - MARK.length);
    return MARK.every((byte, i) => end[i] === byte);
}
