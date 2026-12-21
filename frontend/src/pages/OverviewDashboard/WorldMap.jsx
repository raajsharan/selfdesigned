// A world map with one dot per location. The land outline is the 110 m Natural Earth file of the world-atlas package, bundled with the page, so nothing is fetched at run time.
// Locations the lookup (helpers.coordsFor) does not know are listed under the map instead of being dropped. The dashed arcs join every site to the biggest one: they show
// that the sites belong to one inventory and say nothing about traffic (there is no such data).
import { ComposableMap, Geographies, Geography, Marker, useMapContext } from 'react-simple-maps';
import landTopo from 'world-atlas/land-110m.json';
import { MAP, int, locationColor, placeLabels, plotLocations } from './helpers';

/** One quadratic arc between two projected points, bowed toward the top of the map. */
function arcPath(projection, from, to) {
  const a = projection(from); const b = projection(to);
  if (!a || !b) return null;
  const [x1, y1] = a; const [x2, y2] = b;
  const dx = x2 - x1; const dy = y2 - y1; const dist = Math.hypot(dx, dy) || 1; const bow = dist * 0.22;
  let cx = (x1 + x2) / 2 - (dy / dist) * bow; let cy = (y1 + y2) / 2 + (dx / dist) * bow;
  if (cy > (y1 + y2) / 2) { cx = (x1 + x2) / 2 + (dy / dist) * bow; cy = (y1 + y2) / 2 - (dx / dist) * bow; }
  return `M${x1},${y1} Q${cx},${cy} ${x2},${y2}`;
}

function Links({ links, color }) {
  const { projection } = useMapContext();
  return links.map(({ key, from, to }) => { const d = arcPath(projection, from, to); return d ? <path key={key} d={d} fill="none" stroke={color} strokeWidth={1.4} strokeOpacity={0.5} strokeLinecap="round" strokeDasharray="1 6" /> : null; });
}

/** The dots and their labels. The labels are placed from the projected positions (helpers.placeLabels), so none writes over another site and none leaves the picture. */
function Sites({ plotted, max, text, isDark }) {
  const { projection } = useMapContext();
  const label = isDark ? '#f0f0f0' : '#262626';
  const radius = (r) => 5 + 5 * Math.sqrt(r.count / max);
  const items = plotted.map((r) => { const [x, y] = projection(r.coords) || [0, 0]; return { x, y, r: radius(r), text: text(r) }; });
  const slots = placeLabels(items);
  return plotted.map((r, i) => {
    const s = slots[i];
    return (
      <Marker key={r.location} coordinates={r.coords}>
        <circle r={items[i].r} fill={locationColor(i)} stroke="#fff" strokeWidth={1.5} />
        <text x={s.dx} y={s.dy} textAnchor={s.anchor} style={{ fontSize: 11, fontWeight: 600, fill: label, paintOrder: 'stroke', stroke: isDark ? '#10181a' : '#fff', strokeWidth: 3, strokeLinejoin: 'round' }}>{items[i].text}</text>
      </Marker>
    );
  });
}

export default function WorldMap({ rows, isDark, showLinks = true, formatLabel, noun = 'items' }) {
  const { plotted, unplotted } = plotLocations(rows);
  if (!plotted.length) {
    return <div className="ov-map-empty">{rows && rows.length ? `None of the ${rows.length} location names is a place the map knows, so there is nothing to draw: ${rows.map((r) => r.location).join(', ')}.` : 'No location data yet.'}</div>;
  }
  const land = isDark ? '#283046' : '#e2e8f5'; const link = isDark ? '#60a5fa' : '#1677ff';
  const text = formatLabel || ((r) => `${r.location} (${int(r.count)})`);
  const max = Math.max(1, ...plotted.map((r) => r.count));
  const hub = plotted.reduce((a, b) => (b.count > a.count ? b : a), plotted[0]);
  const links = showLinks ? plotted.filter((r) => r !== hub).map((r) => ({ key: r.location, from: hub.coords, to: r.coords })) : [];
  return (
    <>
      <ComposableMap projection="geoEqualEarth" projectionConfig={{ scale: MAP.scale, center: MAP.center }} width={MAP.width} height={MAP.height} className="ov-map"
        role="img" aria-label={`Map of ${int(plotted.length)} locations: ${plotted.map((r) => text(r)).join(', ')}`}>
        <Geographies geography={landTopo}>
          {/* the land is only a picture: it must not be a stop for the keyboard (react-simple-maps makes every shape focusable) */}
          {({ geographies }) => geographies.map((geo) => <Geography key={geo.rsmKey} geography={geo} fill={land} stroke="none" tabIndex={-1} focusable="false" aria-hidden="true" style={{ outline: 'none' }} />)}
        </Geographies>
        {links.length > 0 && <Links links={links} color={link} />}
        <Sites plotted={plotted} max={max} text={text} isDark={isDark} />
      </ComposableMap>
      {unplotted.length > 0 && (
        <p className="ov-chart-note">Not on the map (the name is not a place it knows): {unplotted.map((r) => `${r.location} (${int(r.count)} ${noun})`).join(', ')}.</p>
      )}
    </>
  );
}
