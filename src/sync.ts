// Host-side helpers for keeping the webview and the TextDocument in step.
// Pure (no vscode import) so they can be unit-tested.

// The serializer always writes '\n'; VS Code converts inserted text to the
// document's own EOL. Comparisons between the two must ignore that.
export const normalizeEol = (s: string): string => s.replace(/\r\n/g, '\n');

// JSON for inlining inside a <script> element. JSON.stringify leaves '<' alone,
// so a .fzm containing "</script>" ended the script early and the editor came
// up blank; U+2028/2029 are legal in JSON but not in older JS string literals.
export const inlineJson = (v: unknown): string =>
  JSON.stringify(v).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');

// Tells the webview's own edits apart from external ones (undo, a text editor
// on the same file, git). Edits are applied asynchronously, so several can be
// in flight at once; a single "last text we wrote" slot misread the first of
// two quick edits as external and rolled the webview back to it.
export function ownEditTracker() {
  // Counted: the same text can be in flight twice (A, B, A).
  const pending = new Map<string, number>();
  const take = (t: string): boolean => {
    const n = pending.get(t);
    if (!n) return false;
    if (n === 1) pending.delete(t);
    else pending.set(t, n - 1);
    return true;
  };
  return {
    sent(text: string): void {
      const t = normalizeEol(text);
      pending.set(t, (pending.get(t) ?? 0) + 1);
    },
    // No edit of ours is still waiting for its change event.
    idle(): boolean {
      return pending.size === 0;
    },
    dropped(text: string): void {
      take(normalizeEol(text));
    },
    // True when docText is one of our in-flight edits (and forgets it).
    isOwn(docText: string): boolean {
      const t = normalizeEol(docText);
      if (take(t)) return true;
      pending.clear(); // an external change supersedes whatever we had in flight
      return false;
    },
  };
}
