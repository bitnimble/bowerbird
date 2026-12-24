import { Menu } from '@base-ui-components/react/menu';
import * as stylex from '@stylexjs/stylex';
import { Check } from 'lucide-react';
import type { ReactNode } from 'react';
import { ICON } from './icon';
import { menuStyles } from './menu_styles';

/** A menu row that stays ticked, rather than one that fires once. */
export function MenuCheckItem({
  icon,
  label,
  checked,
  onCheckedChange,
}: {
  icon?: ReactNode;
  label: string;
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
}): JSX.Element {
  return (
    <Menu.CheckboxItem
      {...stylex.props(menuStyles.item)}
      closeOnClick={false}
      checked={checked}
      onCheckedChange={onCheckedChange}
    >
      {icon}
      {label}
      <Menu.CheckboxItemIndicator {...stylex.props(menuStyles.check)}>
        <Check size={ICON} />
      </Menu.CheckboxItemIndicator>
    </Menu.CheckboxItem>
  );
}
