// Every modal backdrop carries this attribute. Two things depend on it:
// - the canvas's window-level key handler ignores keys while any modal is open
//   (Delete/Enter/arrows/Ctrl+Z must not act on the diagram behind a dialog);
// - each modal's own key handler only reacts when it is the top-most one, so
//   Escape on a stacked error box doesn't also cancel the dialog under it.
// Backdrops are appended to <body> in open order, so the last one is on top.
const ATTR = 'data-fz-modal';

export function markModal(backdrop: HTMLElement): void {
  backdrop.setAttribute(ATTR, '');
}

export function anyModalOpen(): boolean {
  return document.querySelector(`[${ATTR}]`) !== null;
}

export function isTopModal(backdrop: HTMLElement): boolean {
  const all = document.querySelectorAll(`[${ATTR}]`);
  return all[all.length - 1] === backdrop;
}

// Enter on a focused button must activate THAT button (e.g. Cancel), not the
// dialog's default OK action.
export function enterOnButton(e: KeyboardEvent): boolean {
  return (e.target as HTMLElement | null)?.tagName === 'BUTTON';
}
