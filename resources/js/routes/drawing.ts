// Route thumbnails on the map and the contributor page, independent of the route finder.
/** A row's small picture as one SVG path in the source's square of 240; a part of one point is a dot. */
export function pathOf(drawing: number[][] | undefined): string {
    return (drawing ?? [])
        .map((line) => {
            let path = `M${line[0]} ${line[1]}`;
            for (let at = 2; at + 1 < line.length; at += 2) path += `L${line[at]} ${line[at + 1]}`;
            return line.length > 2 ? path : `${path}h0`;
        })
        .join('');
}
