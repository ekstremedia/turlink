// Put the source beside the data itself on download, including the authors of earlier versions of a copy.
import type { SourceCredit } from './route';

function sources(credit: SourceCredit) {
    const items: SourceCredit[] = [];
    for (let entry: SourceCredit | null | undefined = credit; entry; entry = entry.original) items.push(entry);
    return items;
}
const line = (item: SourceCredit) => [item.title, item.author, item.licence].filter(Boolean).join(' · ');

/** A compact source line for the sidebar and for exported pictures. */
export function creditLine(credit: SourceCredit) {
    return sources(credit).map(line).join(' / ');
}

const xml = (text: string) => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

/** Add GPX metadata links or a GeoJSON foreign member. Leave all geometry and descriptions untouched. */
export function creditFile(bytes: ArrayBuffer | string, credit: SourceCredit) {
    if (typeof bytes === 'string') return '{"attribution":' + JSON.stringify(credit) + ',' + bytes.slice(1);
    const document = new TextDecoder().decode(bytes);
    const links = sources(credit)
        .map((item) => {
            const url = location.origin + '/kart?r=' + encodeURIComponent(item.id);
            return '<link href="' + xml(url) + '"><text>' + xml(line(item)) + '</text></link>';
        })
        .join('');
    const end = document.indexOf('</metadata>');
    const place = end < 0 ? document.indexOf('>', document.indexOf('<gpx ')) + 1 : end;
    return document.slice(0, place) + (end < 0 ? '<metadata>' + links + '</metadata>' : links) + document.slice(place);
}
