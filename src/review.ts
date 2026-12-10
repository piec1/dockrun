import L from 'leaflet';
import 'leaflet/dist/leaflet.css';
import type { Network } from './types';
import { pointAlong } from './geo';
import { addBaseTiles } from './tiles';

const net: Network = await fetch(`${import.meta.env.BASE_URL}network.json`).then((r) => r.json());
const map = L.map('map', { zoomControl: false });
addBaseTiles(map);

for (const z of net.avoid) {
  const style = { color: '#777', weight: 1, fillColor: '#999', fillOpacity: 0.25, dashArray: '4 4' };
  if (z.polygon) L.polygon(z.polygon, style).bindTooltip(`${z.id}: ${z.why}`).addTo(map);
  if (z.circle) L.circle(z.circle.center, { ...style, radius: z.circle.radius }).bindTooltip(`${z.id}: ${z.why}`).addTo(map);
  if (z.line) L.polyline(z.line, { color: '#999', weight: 14, opacity: 0.35 }).bindTooltip(`${z.id}: ${z.why}`).addTo(map);
}

const group = L.featureGroup().addTo(map);
for (const s of net.segments) {
  L.polyline(s.geometry, { color: '#1f1f1f', weight: 4, dashArray: s.lit ? undefined : '6 6' })
    .bindTooltip(`${s.id} · ${(s.length / 1000).toFixed(2)} km · ${s.lights.length} lights · ${s.lit ? 'lit' : 'daytime only'}${s.rush ? ' · not in rush' : ''}`)
    .addTo(group);
  const mid = pointAlong(s.geometry, s.length / 2);
  L.marker(mid, {
    icon: L.divIcon({ className: '', html: `<span class="lbl">${s.id} · ${(s.length / 1000).toFixed(1)} · ${s.lights.length}🚦</span>` }),
  }).addTo(map);
  for (const l of s.lights) L.circleMarker(l, { radius: 3, color: '#888', weight: 1.5, fillOpacity: 0 }).addTo(map);
}
for (const n of Object.values(net.nodes)) {
  L.circleMarker(n.at, { radius: 5, color: '#1f1f1f', fillColor: '#fff', fillOpacity: 1, weight: 2 })
    .bindTooltip(`${n.id}: ${n.name}`)
    .addTo(map);
}
map.fitBounds(group.getBounds(), { padding: [20, 20] });

const km = net.segments.reduce((a, s) => a + s.length, 0) / 1000;
document.getElementById('legend')!.innerHTML = `
  <b>Dockrun network</b><br>
  ${net.segments.length} segments · ${km.toFixed(1)} km<br>
  Solid = lit · dashed = daytime only<br>
  Grey shapes = avoid zones · ○ = traffic light
  ${net.dropped.length ? `<br><br>Dropped: ${net.dropped.map((d) => `${d.id} (${d.reason})`).join('<br>')}` : ''}`;
