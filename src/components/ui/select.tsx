import type { ComponentProps, ReactNode } from 'react';
import { Select as Menu } from 'radix-ui';
import { Check, ChevronDown, ChevronUp } from 'lucide-react';
import { LiquidMaterial } from './liquid-material';
import { cn } from '@/lib/utils';

// Radix reserves the empty string for placeholders. Catalogue filters use it for "all".
const keyFor = (value: string | number) => ':' + value;

interface SelectProps extends Omit<ComponentProps<typeof Menu.Trigger>, 'value' | 'onChange'> {
  value: string | number;
  onValueChange: (value: string) => void;
  size?: 'sm' | 'default';
  wrapperClassName?: string;
}

export function Select({ value, onValueChange, disabled, className, wrapperClassName, size,
  children, ...props }: SelectProps) {
  return (
    <div className={cn('min-w-0 w-fit', wrapperClassName)}>
      <Menu.Root value={keyFor(value)} onValueChange={key => onValueChange(key.slice(1))} disabled={disabled}>
        <Menu.Trigger data-glass-host="" {...props} className={cn('choice-trigger', className)} data-size={size} data-value={value}>
          <LiquidMaterial material="clear" />
          <Menu.Value data-choice-value="" />
          <Menu.Icon asChild><ChevronDown size={16} aria-hidden="true" /></Menu.Icon>
        </Menu.Trigger>
        <Menu.Portal>
          <Menu.Content className="choice-menu" position="popper" sideOffset={5} collisionPadding={8}>
            <Menu.ScrollUpButton className="choice-scroll"><ChevronUp size={14}/></Menu.ScrollUpButton>
            <Menu.Viewport className="choice-viewport">{children}</Menu.Viewport>
            <Menu.ScrollDownButton className="choice-scroll"><ChevronDown size={14}/></Menu.ScrollDownButton>
          </Menu.Content>
        </Menu.Portal>
      </Menu.Root>
    </div>
  );
}

export function SelectOption({ value, hidden, lang, children }: {
  value: string | number; hidden?: boolean; lang?: string; children: ReactNode;
}) {
  return (
    <Menu.Item value={keyFor(value)} data-value={value} hidden={hidden} disabled={hidden}
      lang={lang} className="choice-option">
      <Menu.ItemText>{children}</Menu.ItemText>
      <Menu.ItemIndicator><Check size={16} aria-hidden="true"/></Menu.ItemIndicator>
    </Menu.Item>
  );
}
