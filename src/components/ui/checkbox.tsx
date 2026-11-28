import { Checkbox as Toggle } from 'radix-ui';
import { Check } from 'lucide-react';

export function Checkbox({ checked, onChange }: { checked: boolean; onChange: (checked: boolean) => void }) {
  return (
    <Toggle.Root checked={checked} className="choice-checkbox" onCheckedChange={next => onChange(next === true)}>
      <Toggle.Indicator><Check size={13} strokeWidth={3} aria-hidden="true" /></Toggle.Indicator>
    </Toggle.Root>
  );
}
