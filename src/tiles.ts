import L from 'leaflet';

/** OpenStreetMap tiles, free and keyless. Greyed out in CSS (.leaflet-tile-pane) for a calm look. */
export function addBaseTiles(map: L.Map): void {
  L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
    attribution: '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>',
    maxZoom: 19,
  }).addTo(map);
}
