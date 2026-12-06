import { Checkbox as Toggle } from 'radix-ui';
import { LiquidMaterial } from './liquid-material';
import { Check } from 'lucide-react';

export function Checkbox({ checked, onChange }: { checked: boolean; onChange: (checked: boolean) => void }) {
  return (
    <Toggle.Root data-glass-host="" checked={checked} className="choice-checkbox" onCheckedChange={next => onChange(next === true)}>
      <LiquidMaterial material={checked ? "tinted" : "clear"} />
      <Toggle.Indicator><Check size={13} strokeWidth={3} aria-hidden="true" /></Toggle.Indicator>
    </Toggle.Root>
  );
}
