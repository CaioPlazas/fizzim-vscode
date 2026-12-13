export interface MenuItem {
  label: string;
  action: () => void;
}

let currentMenu: HTMLDivElement | null = null;

// One set of dismiss listeners for whichever menu is open, removed with it.
// They used to be per-menu and only removed themselves when they fired - an
// item click (which stops propagation) left one behind, and that stale
// listener then closed the NEXT menu the instant it opened.
const onDismissKey = (e: KeyboardEvent) => { if (e.key === 'Escape') closeMenu(); };
const onDismissClick = (e: Event) => {
  if (currentMenu && e.target instanceof Node && currentMenu.contains(e.target)) return;
  closeMenu();
};
const onDismiss = () => closeMenu();

function closeMenu(): void {
  if (currentMenu) {
    currentMenu.remove();
    currentMenu = null;
  }
  document.removeEventListener('click', onDismissClick, true);
  document.removeEventListener('contextmenu', onDismissClick, true);
  document.removeEventListener('keydown', onDismissKey, true);
  window.removeEventListener('blur', onDismiss);
  window.removeEventListener('resize', onDismiss);
}

export interface MenuOptions {
  /** Align the menu's bottom edge to clientY (for a control on the bottom edge). */
  above?: boolean;
  /** Mark one item as the current value. */
  checked?: string;
}

export function showContextMenu(clientX: number, clientY: number, items: MenuItem[], opts: MenuOptions = {}): void {
  closeMenu();
  if (items.length === 0) return;

  const menu = document.createElement('div');
  menu.style.position = 'fixed';
  menu.style.left = `${clientX}px`;
  menu.style.top = `${clientY}px`;
  menu.style.background = 'var(--vscode-menu-background, #2d2d2d)';
  menu.style.color = 'var(--vscode-menu-foreground, #cccccc)';
  menu.style.border = '1px solid var(--vscode-menu-border, #454545)';
  menu.style.padding = '4px 0';
  menu.style.fontFamily = 'var(--vscode-font-family, sans-serif)';
  menu.style.fontSize = '13px';
  menu.style.zIndex = '1000';
  menu.style.minWidth = '160px';
  menu.style.boxShadow = '0 2px 8px rgba(0,0,0,0.3)';
  // A state's menu lists one "add transition" item per other state; on a big
  // diagram it outgrows the view and the items at the bottom were unreachable.
  menu.style.maxHeight = '100vh';
  menu.style.overflowY = 'auto';
  menu.style.boxSizing = 'border-box';

  for (const item of items) {
    const el = document.createElement('div');
    el.textContent = item.label;
    el.style.padding = '4px 12px';
    el.style.cursor = 'pointer';
    if (opts.checked !== undefined && item.label === opts.checked) {
      el.style.fontWeight = '600';
      el.style.background = 'var(--vscode-list-inactiveSelectionBackground, transparent)';
    }
    el.addEventListener('mouseenter', () => {
      el.style.background = 'var(--vscode-menu-selectionBackground, #094771)';
    });
    el.addEventListener('mouseleave', () => {
      el.style.background = '';
    });
    el.addEventListener('click', (e) => {
      e.stopPropagation();
      closeMenu();
      item.action();
    });
    menu.appendChild(el);
  }

  document.body.appendChild(menu);
  currentMenu = menu;

  // Keep the menu on screen. Without this, right-clicking near the bottom or
  // right edge of the canvas opened a menu running off the viewport — and a
  // menu anchored to the status bar (which sits on the bottom edge) would open
  // entirely off-screen.
  const rect = menu.getBoundingClientRect();
  if (opts.above || rect.bottom > window.innerHeight) {
    menu.style.top = `${Math.max(0, clientY - rect.height)}px`;
  }
  if (rect.right > window.innerWidth) {
    menu.style.left = `${Math.max(0, clientX - rect.width)}px`;
  }

  // Capture phase, so a click or right-click elsewhere closes the menu before
  // anything else handles it. Added while the opening event is already past
  // the document's capture phase, so that event can't close its own menu.
  document.addEventListener('click', onDismissClick, true);
  document.addEventListener('contextmenu', onDismissClick, true);
  document.addEventListener('keydown', onDismissKey, true);
  window.addEventListener('blur', onDismiss);
  window.addEventListener('resize', onDismiss);
}
