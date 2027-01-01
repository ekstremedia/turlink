// The words of kart3d's controls (play, speed, 2D/3D, the help), in the page's language.
//
// kart3d ships Bokmål and English and exactly what they say is right for us, so those two come from
// the package. Nynorsk and Spanish are written here. They are NOT in `lang/*.json` on purpose: those
// files become the page's props, and the controls' words (88 keys, 6 KB for one language) are used
// only once a trip is shown, so they travel with the lazily loaded map and the /rediger-kart document stays
// small. `tests/unit/map-coverage.test.ts` ("the words of the controls") fails if kart3d gains a key that is
// not translated here. These 88 + 88 words are machine-written and wait for a proofread.
import { en, nb, type Strings } from 'kart3d/route';

const nn: Strings = {
    fitRoute: 'Vis heile ruta',
    mode2d: '2D',
    mode3d: '3D',
    modeLabel: 'Visning',
    basemapLabel: 'Kartlag',
    mapControlsLabel: 'Kartkontrollar',
    zoomIn: 'Zoom inn',
    zoomOut: 'Zoom ut',
    zoomReset: 'Nullstill zoom',
    compassLabel: 'Nord opp',
    compassTurnLabel: 'Snu kartet med ruta',
    fullscreenEnter: 'Fullskjerm',
    fullscreenLeave: 'Avslutt fullskjerm',
    flyoverLabel: 'Flyging',
    basemap_topo: 'Kart',
    basemap_toporaster: 'Turkart',
    basemap_topograatone: 'Gråtone',
    terrainUnavailable: 'Terrenget er utilgjengeleg akkurat no. Kartet blir vist flatt i 2D.',
    terrainLoading: 'Lastar terreng …',
    tilesFailed: 'Kartfliser kunne ikkje lastast. Sjekk nettilkoplinga og prøv igjen.',
    webglMissing:
        'Nettlesaren din støttar ikkje WebGL, som trengst for å vise kartet i 3D. Prøv ein annan nettlesar eller slå på maskinvareakselerasjon.',
    webglLost:
        'Kartet mista kontakten med skjermkortet. Det kjem ofte att av seg sjølv; elles kan du laste sida på nytt.',
    terrainCreditLabel: 'Terreng',
    play: 'Spel av',
    pause: 'Pause',
    stop: 'Stopp',
    follow: 'Følg',
    speedLabel: 'Avspelingsfart',
    profileLabel: 'Høgdeprofil',
    profileLoading: 'Lastar høgdeprofil …',
    profileUnavailable: 'Høgdeprofilen er ikkje tilgjengeleg.',
    profileShow: 'Vis høgdeprofil',
    profileHide: 'Skjul høgdeprofil',
    scrubLabel: 'Posisjon langs ruta',
    profileHeightLabel: 'høgd',
    routeCardLabel: 'Rute',
    statDistance: 'Distanse',
    statAscent: 'Stiging',
    statDescent: 'Nedstiging',
    statHighest: 'Høgaste punkt',
    unitKm: 'km',
    unitM: 'm',
    decimalSeparator: ',',
    helpLabel: 'Hjelp',
    helpClose: 'Lukk',
    helpTitle: 'Slik brukar du kartet',
    helpMapHeading: 'Kartet',
    helpMouseLabel: 'Mus',
    helpTouchLabel: 'Berøring',
    helpMouseDrag: 'Dra for å flytte kartet.',
    helpMouseWheel: 'Rull med musehjulet for å zoome.',
    helpMouseTurn: 'Dra med høgre knapp, eller hald inne Ctrl og dra, for å snu kartet. I 3D vippar du det òg.',
    helpTouchDrag: 'Dra med éin finger for å flytte kartet.',
    helpTouchPinch: 'Klyp med to fingrar for å zoome.',
    helpTouchTurn: 'Vri to fingrar rundt kvarandre for å snu kartet.',
    helpTouchTilt: 'Dra to fingrar opp eller ned for å vippe kartet. Det verkar i 3D.',
    helpFlyoverHeading: 'Flyginga',
    helpFlyPlay: 'Startar flyginga langs ruta, og stoppar henne der ho er.',
    helpFlyStop: 'Stoppar og går tilbake til start.',
    helpFlySpeed: 'Vel kor fort flyginga går:',
    helpFlyFollow:
        'Flyttar du kartet under flyginga, held ho fram utan at kameraet følgjer med. Denne knappen hentar kameraet attende.',
    helpProfileHeading: 'Høgdeprofilen',
    helpProfileTimeline: 'Høgdeprofilen er tidslinja. Trykk eller dra på han for å gå til staden på ruta.',
    helpProfileToggle: 'Knappen nedst viser og skjuler grafen. Når han er skjult, er det ei tynn line att å dra i.',
    helpViewHeading: 'Visning',
    helpViewLayers: 'Vel kva kart som blir vist:',
    helpViewMode: 'Byter mellom flatt kart og terreng i 3D.',
    helpViewFit: 'Viser heile ruta i kartet.',
    helpViewNorth: 'Snur kartet så nord er opp, og held på vippinga.',
    helpViewNorthFlyover:
        'Medan ei 2D-flyging blir spela av og kameraet følgjer markøren, held eit trykk nord opp; eit nytt trykk lèt kartet snu seg med ruta att.',
    helpViewFullscreen: 'Fyller skjermen med kartet og heile grensesnittet. Esc eller same knapp går ut att.',
    helpLegendHeading: 'Teiknforklaring',
    helpLegendRoute: 'Ruta',
    helpLegendWalked: 'Delen flyginga har vore over',
    helpLegendStart: 'Start',
    helpLegendEnd: 'Slutt',
    helpLegendPosition: 'Der flyginga er no',
    helpKeyboardHeading: 'Tastatur',
    helpKeyboardIntro:
        'Tastane verkar når kartet eller ein knapp i det har fokus. Mellomrom, piltastane og + / - verkar berre når sjølve kartet har fokus.',
    keySpace: 'Mellomrom',
    keyArrows: 'Piltastar',
    keyEscape: 'Esc',
    helpKeyMapMove: 'Flyttar kartet. Med Shift snur dei det, og vippar det i 3D.',
    helpKeyMapZoom: 'Zoomar kartet.',
    helpKeySlower: 'Saktare',
    helpKeyFaster: 'Raskare',
    helpKeyEscapeAction: 'Lukkar lista eller hjelpa, elles går ho ut av fullskjerm.',
    helpDataHeading: 'Kartdata',
};

const es: Strings = {
    fitRoute: 'Ver toda la ruta',
    mode2d: '2D',
    mode3d: '3D',
    modeLabel: 'Vista',
    basemapLabel: 'Capas del mapa',
    mapControlsLabel: 'Controles del mapa',
    zoomIn: 'Acercar',
    zoomOut: 'Alejar',
    zoomReset: 'Restablecer el zoom',
    compassLabel: 'Norte arriba',
    compassTurnLabel: 'Girar el mapa con la ruta',
    fullscreenEnter: 'Pantalla completa',
    fullscreenLeave: 'Salir de pantalla completa',
    flyoverLabel: 'Vuelo',
    basemap_topo: 'Mapa',
    basemap_toporaster: 'Mapa de senderismo',
    basemap_topograatone: 'Escala de grises',
    terrainUnavailable: 'El terreno no está disponible ahora mismo. El mapa se muestra plano en 2D.',
    terrainLoading: 'Cargando terreno …',
    tilesFailed: 'No se pudieron cargar las teselas del mapa. Comprueba tu conexión e inténtalo de nuevo.',
    webglMissing:
        'Tu navegador no admite WebGL, necesario para mostrar el mapa en 3D. Prueba con otro navegador o activa la aceleración por hardware.',
    webglLost: 'El mapa perdió el contexto gráfico. A menudo vuelve por sí solo; si no, recarga la página.',
    terrainCreditLabel: 'Terreno',
    play: 'Reproducir',
    pause: 'Pausar',
    stop: 'Detener',
    follow: 'Seguir',
    speedLabel: 'Velocidad de reproducción',
    profileLabel: 'Perfil de elevación',
    profileLoading: 'Cargando perfil de elevación …',
    profileUnavailable: 'El perfil de elevación no está disponible.',
    profileShow: 'Mostrar perfil de elevación',
    profileHide: 'Ocultar perfil de elevación',
    scrubLabel: 'Posición a lo largo de la ruta',
    profileHeightLabel: 'altitud',
    routeCardLabel: 'Ruta',
    statDistance: 'Distancia',
    statAscent: 'Ascenso',
    statDescent: 'Descenso',
    statHighest: 'Punto más alto',
    unitKm: 'km',
    unitM: 'm',
    decimalSeparator: ',',
    helpLabel: 'Ayuda',
    helpClose: 'Cerrar',
    helpTitle: 'Cómo usar el mapa',
    helpMapHeading: 'El mapa',
    helpMouseLabel: 'Ratón',
    helpTouchLabel: 'Táctil',
    helpMouseDrag: 'Arrastra para mover el mapa.',
    helpMouseWheel: 'Gira la rueda para acercar o alejar.',
    helpMouseTurn:
        'Arrastra con el botón derecho, o mantén Ctrl y arrastra, para girar el mapa. En 3D también lo inclinas.',
    helpTouchDrag: 'Arrastra con un dedo para mover el mapa.',
    helpTouchPinch: 'Pellizca con dos dedos para acercar o alejar.',
    helpTouchTurn: 'Gira dos dedos uno alrededor del otro para girar el mapa.',
    helpTouchTilt: 'Arrastra dos dedos hacia arriba o abajo para inclinar el mapa. Funciona en 3D.',
    helpFlyoverHeading: 'El vuelo',
    helpFlyPlay: 'Inicia el vuelo a lo largo de la ruta y lo detiene donde está.',
    helpFlyStop: 'Detiene el vuelo y vuelve al inicio.',
    helpFlySpeed: 'Elige la velocidad del vuelo:',
    helpFlyFollow:
        'Si mueves el mapa durante el vuelo, este continúa sin que la cámara lo siga. Este botón devuelve la cámara al vuelo.',
    helpProfileHeading: 'El perfil de elevación',
    helpProfileTimeline:
        'El perfil de elevación es la línea de tiempo. Pulsa o arrastra sobre él para ir a ese punto de la ruta.',
    helpProfileToggle: 'El botón de abajo muestra y oculta el gráfico. Oculto, queda una barra fina para arrastrar.',
    helpViewHeading: 'Vista',
    helpViewLayers: 'Elige qué mapa se muestra:',
    helpViewMode: 'Cambia entre un mapa plano y el terreno en 3D.',
    helpViewFit: 'Muestra toda la ruta en el mapa.',
    helpViewNorth: 'Gira el mapa con el norte arriba y mantiene la inclinación.',
    helpViewNorthFlyover:
        'Mientras un vuelo en 2D se reproduce y la cámara sigue al marcador, una pulsación mantiene el norte arriba; otra pulsación deja que el mapa gire de nuevo con la ruta.',
    helpViewFullscreen: 'Llena la pantalla con el mapa y toda su interfaz. Esc o el mismo botón permiten salir.',
    helpLegendHeading: 'Leyenda',
    helpLegendRoute: 'La ruta',
    helpLegendWalked: 'La parte ya sobrevolada',
    helpLegendStart: 'Inicio',
    helpLegendEnd: 'Fin',
    helpLegendPosition: 'Dónde está el vuelo ahora',
    helpKeyboardHeading: 'Teclado',
    helpKeyboardIntro:
        'Las teclas funcionan mientras el mapa, o un botón dentro de él, tiene el foco. Espacio, las flechas y + / - solo funcionan cuando el propio mapa tiene el foco.',
    keySpace: 'Espacio',
    keyArrows: 'Flechas',
    keyEscape: 'Esc',
    helpKeyMapMove: 'Mueve el mapa. Con Mayús lo gira, y en 3D lo inclina.',
    helpKeyMapZoom: 'Acerca o aleja el mapa.',
    helpKeySlower: 'Más lento',
    helpKeyFaster: 'Más rápido',
    helpKeyEscapeAction: 'Cierra la lista o la ayuda; si no hay nada abierto, sale de pantalla completa.',
    helpDataHeading: 'Datos del mapa',
};

/** The controls' words in `locale` (`nb`, `nn`, `en` or `es`); anything else is Bokmål, the default language. */
export function kartStrings(locale: string): Strings {
    switch (locale) {
        case 'nn':
            return nn;
        case 'en':
            return { ...en };
        case 'es':
            return es;
        default:
            return { ...nb };
    }
}

/** What the help says a hand does, on a map that leaves one finger and the plain wheel to the page (`cooperateWithPage`). */
type Hands = Pick<Strings, 'helpMouseWheel' | 'helpTouchDrag' | 'helpTouchTilt'>;

const hands: Record<string, Hands> = {
    nb: {
        helpMouseWheel: 'Hold inne Ctrl eller ⌘ og rull for å zoome.',
        helpTouchDrag: 'Dra med to fingre for å flytte kartet, eller bruk knappen med fire piler.',
        helpTouchTilt: 'Dra tre fingre opp eller ned for å vippe kartet. Det virker i 3D.',
    },
    nn: {
        helpMouseWheel: 'Hald inne Ctrl eller ⌘ og rull for å zoome.',
        helpTouchDrag: 'Dra med to fingrar for å flytte kartet, eller bruk knappen med fire piler.',
        helpTouchTilt: 'Dra tre fingrar opp eller ned for å vippe kartet. Det verkar i 3D.',
    },
    en: {
        helpMouseWheel: 'Hold Ctrl or ⌘ and scroll to zoom.',
        helpTouchDrag: 'Drag with two fingers to move the map, or use the button with four arrows.',
        helpTouchTilt: 'Drag three fingers up or down to tilt the map. It works in 3D.',
    },
    es: {
        helpMouseWheel: 'Mantén Ctrl o ⌘ y gira la rueda para acercar o alejar.',
        helpTouchDrag: 'Arrastra con dos dedos para mover el mapa, o usa el botón de las cuatro flechas.',
        helpTouchTilt: 'Arrastra tres dedos hacia arriba o abajo para inclinar el mapa. Funciona en 3D.',
    },
};

/** The controls' words on a trip's map, which stands in a page that scrolls. */
export const tripStrings = (locale: string): Strings => ({ ...kartStrings(locale), ...(hands[locale] ?? hands.nb!) });

/**
 * What the map says when a visitor's finger or wheel is left to the page instead of the map (see
 * `cooperateWithPage`): on a computer with Ctrl (or ⌘ on a Mac) held, on a phone with two fingers.
 */
export interface GestureHints {
    /** Shown over the map when the wheel is turned over it without Ctrl (Windows, Linux). */
    ctrlScroll: string;
    /** The same on a Mac, where ⌘ is the key. */
    cmdScroll: string;
    /** Shown over the map when it is touched with one finger. */
    twoFingers: string;
}

const gestureHints: Record<string, GestureHints> = {
    nb: {
        ctrlScroll: 'Bruk Ctrl + rull for å zoome kartet',
        cmdScroll: 'Bruk ⌘ + rull for å zoome kartet',
        twoFingers: 'Bruk to fingre for å flytte kartet',
    },
    nn: {
        ctrlScroll: 'Bruk Ctrl + rull for å zoome kartet',
        cmdScroll: 'Bruk ⌘ + rull for å zoome kartet',
        twoFingers: 'Bruk to fingrar for å flytte kartet',
    },
    en: {
        ctrlScroll: 'Use Ctrl + scroll to zoom the map',
        cmdScroll: 'Use ⌘ + scroll to zoom the map',
        twoFingers: 'Use two fingers to move the map',
    },
    es: {
        ctrlScroll: 'Usa Ctrl + rueda para hacer zoom en el mapa',
        cmdScroll: 'Usa ⌘ + rueda para hacer zoom en el mapa',
        twoFingers: 'Usa dos dedos para mover el mapa',
    },
};

/** The hints in the page's language; Bokmål for anything else. */
export function gestureWords(locale: string): GestureHints {
    return { ...(gestureHints[locale] ?? gestureHints.nb!) };
}

/** The words of the button that goes to the visitor's position, and of the dot there (`here.ts`): those of `/kart`. */
export interface HereWords {
    go: string;
    dot: string;
}

const hereNames: Record<string, HereWords> = {
    nb: { go: 'Vis posisjonen min', dot: 'Min posisjon' },
    nn: { go: 'Vis posisjonen min', dot: 'Min posisjon' },
    en: { go: 'Show my position', dot: 'My position' },
    es: { go: 'Mostrar mi posición', dot: 'Mi posición' },
};

/** The position button's words in the page's language; Bokmål for anything else. */
export const hereWords = (locale: string): HereWords => hereNames[locale] ?? hereNames.nb!;

const mapNames: Record<string, string> = { nb: 'Kart', nn: 'Kart', en: 'Map', es: 'Mapa' };

/**
 * Names the map in `host`, and the button of its compact credits, in the page's language. MapLibre calls them "Map" and "Toggle
 * attribution" everywhere. Call it as soon as the map is made, and again when the language changes.
 */
export function nameMap(host: HTMLElement, locale: string) {
    host.querySelector('.maplibregl-canvas')?.setAttribute('aria-label', mapNames[locale] ?? mapNames.nb!);
    const credits = host.querySelector<HTMLElement>('.maplibregl-ctrl-attrib-button');
    credits?.setAttribute('aria-label', (credits.title = kartStrings(locale).helpDataHeading!));
}

/** Nynorsk and Spanish, for the test that every key kart3d knows is translated. */
export const translated = { nn, es };
