// The radar's precipitation on the live map (R54): one image over a part of the country, which the radar's code draws anew when
// the picture or the part changes. It lies on the ground of either base map (over Satellite's photographs) and under everything
// that is drawn on it: the warned areas, contours, roads, tracks and names. It is lighter as the map comes close, where a
// kilometre of rain would cover all there is to see.
//
// In the radar's own chunk, so it takes the map as `map/live.ts` hands it out and imports nothing of MapLibre. A base map that is
// swapped puts its layers over ours, which is then moved back (`arrange`). In 3D the image lies on the terrain, and MapLibre
// draws the terrain anew for each `updateImage`; a canvas source changes the image without that.
import type { ImageSource } from 'maplibre-gl';
import { PANE_MS, reducedMotion } from '../motion';
import { UNDER } from './view';

type Map_ = Awaited<ReturnType<typeof import('./live').startLiveMap>>['map'];
type Corners = Parameters<ImageSource['setCoordinates']>[0];

const RADAR = 'radar';

export function radarLayer(map: Map_) {
    let drawn: { image: HTMLCanvasElement; coordinates: Corners } | null = null;
    /** The timer of a layer that is fading out. */
    let going: ReturnType<typeof setTimeout> | undefined;
    const duration = () => (reducedMotion() ? 0 : PANE_MS);

    const opacity = (value: 0 | 1) =>
        map.setPaintProperty(RADAR, 'raster-opacity', ['interpolate', ['linear'], ['zoom'], 9, value, 13, 0.6 * value]);

    /** Ours where it belongs. A layer that stands right is left: a style that is touched draws a new frame. */
    function arrange() {
        if (!map.getStyle() || !map.getLayer(RADAR)) return;
        const order = map.getLayersOrder();
        // The warned areas put themselves right under the same layer: we stand under the lowest of them.
        const over = order.find((id) => id.startsWith('warnings-')) ?? UNDER.find((id) => order.includes(id));
        if (over && order[order.indexOf(over) - 1] !== RADAR) map.moveLayer(RADAR, over);
    }

    /** Puts ours on the style that is on, once the base map has put its own there, with what is drawn now. */
    function install() {
        if (!drawn || !map.getStyle() || !map.getSource('position-ring')) return;
        if (!map.getSource(RADAR)) {
            map.addSource(RADAR, { type: 'image', coordinates: drawn.coordinates });
            map.addLayer({
                id: RADAR,
                type: 'raster',
                source: RADAR,
                paint: {
                    'raster-opacity': 0,
                    'raster-opacity-transition': { duration: duration() },
                    'raster-fade-duration': 0,
                    // A cell of the radar is a kilometre, and is shown as one.
                    'raster-resampling': 'nearest',
                },
            });
            map.getSource<ImageSource>(RADAR)!.updateImage(drawn);
            opacity(1);
        }
        arrange();
    }

    function erase() {
        clearTimeout(going);
        going = undefined;
        // Nothing is left to take off a map that is gone.
        if (!map.getStyle()) return;
        if (map.getLayer(RADAR)) map.removeLayer(RADAR);
        if (map.getSource(RADAR)) map.removeSource(RADAR);
    }

    /** A style came. After a lost graphics context it is as it stood when that went, and its image is not in it. */
    function restored() {
        if (map.getStyle() && map.getSource(RADAR)) erase();
        install();
    }
    map.on('style.load', restored);
    map.on('idle', install);
    // A new base map is over ours from the frame that first draws it, and `idle` waits for all of its tiles.
    map.on('styledata', arrange);

    return {
        /** Draws `image`, with its corners there. It may be the same canvas with something new on it, or on its way out. */
        show(image: HTMLCanvasElement, coordinates: Corners) {
            drawn = { image, coordinates };
            const source = map.getStyle() ? map.getSource<ImageSource>(RADAR) : undefined;
            if (!source) return install();
            source.updateImage(drawn);
            if (going === undefined) return;
            clearTimeout(going);
            going = undefined;
            opacity(1);
        },
        /** Fades out and is taken off. */
        hide() {
            if (!drawn) return;
            drawn = null;
            if (!map.getStyle() || !map.getLayer(RADAR)) return;
            opacity(0);
            going = setTimeout(erase, duration());
        },
        dispose() {
            drawn = null;
            map.off('style.load', restored);
            map.off('idle', install);
            map.off('styledata', arrange);
            erase();
        },
    };
}
