// The shared handoff for a parking place or one visible position.

/** Build the external destination only on a press so that a prefetch cannot disclose it. */
export function drivingDirections({ lat, lon }: { lat: number; lon: number }) {
    const destination = encodeURIComponent([lat, lon].join(','));
    window.open(
        'https://www.google.com/maps/dir/?api=1&destination=' + destination + '&travelmode=driving',
        '_blank',
        'noopener,noreferrer',
    );
}

/** Open just the measured point. Never include the caller's URL, path, account or viewer fragment. */
export function showPosition({ lat, lon }: { lat: number; lon: number }) {
    const query = encodeURIComponent([lat, lon].join(','));
    window.open('https://www.google.com/maps/search/?api=1&query=' + query, '_blank', 'noopener,noreferrer');
}
