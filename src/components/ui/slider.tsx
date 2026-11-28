import type { ComponentProps } from 'react';

// Keep keyboard, pointer and scrubber ref semantics; the shared theme draws track and thumb.
export function Slider(props: Omit<ComponentProps<'input'>, 'type'>) {
  return <input {...props} type="range" data-slot="slider" />;
}
