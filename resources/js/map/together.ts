// Group nearby map targets in screen pixels, at the current zoom and tilt.
/** Dots nearer each other than this on the screen would lie on each other: they are one. */
const SPOT_PX = 8;

/** Which spots are one: each joins a group whose first spot it stands within `within` px of. */
export function together(spots: ReadonlyArray<{ id: string; x: number; y: number }>, within = SPOT_PX): string[][] {
    interface Group {
        x: number;
        y: number;
        ids: string[];
    }
    const groups: Group[] = [];
    // By cell of the screen, so that a thousand spots are not each held against every group.
    const cells = new Map<number, Group[]>();
    const cell = (column: number, row: number) => column * 1e7 + row;
    for (const { id, x, y } of spots) {
        const [column, row] = [Math.floor(x / within), Math.floor(y / within)];
        let near: Group | undefined;
        for (let across = column - 1; across <= column + 1 && !near; across++)
            for (let down = row - 1; down <= row + 1 && !near; down++)
                near = cells.get(cell(across, down))?.find((group) => Math.hypot(group.x - x, group.y - y) < within);
        if (near) {
            near.ids.push(id);
            continue;
        }
        const group = { x, y, ids: [id] };
        groups.push(group);
        const held = cells.get(cell(column, row));
        if (held) held.push(group);
        else cells.set(cell(column, row), [group]);
    }
    return groups.map((group) => group.ids);
}
