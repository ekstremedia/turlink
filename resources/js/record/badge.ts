/** The badge's text: none at zero, the number up to nine, "9+" above (the contract's choice). */
export function badgeText(count: number): string | null {
    if (count <= 0) return null;
    return count > 9 ? '9+' : String(count);
}
