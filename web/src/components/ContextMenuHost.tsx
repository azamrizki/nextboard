// The app's right-click menu (lib/contextmenu.ts), mounted once. On a touch screen it is a sheet
// with its title on top and no shortcut hints.

import { closeContextMenu, useOpenContextMenu } from '../lib/contextmenu';
import { ContextMenu, type MenuEntry } from './Menu';

const noKeys = (items: MenuEntry[]): MenuEntry[] => items.map((it) => (typeof it === 'object' && !('type' in it) && it.shortcut ? { ...it, shortcut: undefined } : it));

export function ContextMenuHost() {
  const open = useOpenContextMenu();
  if (!open) return null;
  const items = open.sheet ? [{ type: 'heading' as const, label: open.label }, ...noKeys(open.items)] : open.items;
  return <ContextMenu key={open.id} x={open.x} y={open.y} label={open.label} items={items} sheet={open.sheet} onClose={closeContextMenu} />;
}
