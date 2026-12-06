import { useSyncExternalStore } from 'react';
import { GlassLayer } from '../liquid-glass/glass-layer';

// Upstream MIT sources copied from bilalgursen/liquid-glass at 240f035e2157ef829b8855ea11abe10dda4d57c6.
const simpleMaterial = matchMedia('(prefers-reduced-motion: reduce), (prefers-reduced-transparency: reduce), (forced-colors: active)');
function subscribe(listener: () => void) {
  simpleMaterial.addEventListener('change', listener);
  return () => simpleMaterial.removeEventListener('change', listener);
}

export function LiquidMaterial({ material = "tinted" }: { material?: "clear" | "tinted" }) {
  const simple = useSyncExternalStore(subscribe, () => simpleMaterial.matches);
  return simple ? null : <GlassLayer material={material} tint={0.78} pull={false} />;
}
