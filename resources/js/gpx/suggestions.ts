// What the page says about the suggestions of the core: runs of points that look like GPS spikes
// (`crates/turlink-core/src/spikes.rs`). The core finds them and measures what removing each would change; this
// file only finds the words, so the list, the announcements and the buttons' labels name a run the same way.
import type { I18n } from '../i18n';
import type { Suggestion } from './track';

/** Points are numbered from 1 for the visitor and from 0 in the columns. */
const shown = (index: number) => index + 1;

/** The points of a suggestion in words, as a noun phrase that sentences can carry: "point 1,101", "points 1,101–1,104". */
export function pointsOf(suggestion: Suggestion, i18n: Pick<I18n, 't' | 'number'>): string {
    const { t, number } = i18n;
    return suggestion.count === 1
        ? t('gpx.suggest.points_one', { first: number(shown(suggestion.first)) })
        : t('gpx.suggest.points_many', {
              first: number(shown(suggestion.first)),
              last: number(shown(suggestion.first + suggestion.count - 1)),
          });
}
