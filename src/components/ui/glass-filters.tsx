import { createRefractionMap } from '../liquid-glass/refractionMap';

// Three reusable displacement maps from the upstream DOM renderer. The browser
// samples the actual backdrop of each control without a canvas per catalog row.
const surfaces = [
  { id: 'pane', width: 240, height: 144, radius: 22 },
  { id: 'control', width: 128, height: 40, radius: 15 },
  { id: 'lens', width: 40, height: 40, radius: 20 },
] as const;

const filters = surfaces.map(({ id, width, height, radius }) => ({
  id,
  map: createRefractionMap('rounded', width, height, radius, 0.09, { width: height, height }),
}));

export function GlassFilters() {
  return (
    <svg width="0" height="0" aria-hidden="true" focusable="false" style={{ position: 'absolute', pointerEvents: 'none' }}>
      <defs>
        {filters.map(({ id, map }) => map && (
          <filter key={id} id={'pianora-glass-' + id} x="0" y="0" width="100%" height="100%" colorInterpolationFilters="sRGB">
            <feImage href={map.href} width="100%" height="100%" preserveAspectRatio="none" result="edge" />
            <feDisplacementMap in="SourceGraphic" in2="edge" scale={map.scale} xChannelSelector="R" yChannelSelector="G" />
          </filter>
        ))}
      </defs>
    </svg>
  );
}
