# Developing the Fizzim FSM Editor

Everything you need to build, run and test the extension from a fresh clone.

All commands below run from the directory containing this file — the one with
`package.json` in it.

## Prerequisites

- **Node.js 20 or newer** (`node --version`)
- **VS Code 1.85 or newer** — the version this extension targets (`engines.vscode: ^1.85.0`)

## Build

```bash
npm install
npm run build
```

`npm run build` does three things in order: copies the codicon font assets
(`build:icons`), bundles the extension host (`src/extension.ts` → `dist/extension.js`),
and bundles the webview (`src/webview/main.ts` → `dist/webview.js`).

**Run `build:icons` at least once** before the first launch — the webview renders with
missing glyphs without those assets, which looks like a styling bug rather than a missing
build step.

While working, `npm run watch` rebuilds both bundles on change. It does not re-copy icons;
re-run `npm run build` if you change anything under the icon assets.

## Run it

Press **F5** in VS Code. That launches an Extension Development Host — a second VS Code
window with the extension loaded from `dist/`.

Two things worth knowing:

- **Build before you launch.** F5 does not bundle for you.
- **Reload after a rebuild.** Use **Ctrl+R** in the Extension Development Host window.

Open a `.fzm` file in the development host to get the editor. There are sample state
machines under `samples/` if you need one.

## Test

```bash
npm test          # node --test over src/fzm/*.test.ts and src/webview/*.test.ts
npm run golden    # regenerates and compares generated-HDL golden files
```

**Run `npm run golden` whenever you touch the `.fzm` parser/serializer or the code
generator.** The golden tests exist to enforce a hard guarantee: *the `.fzm` bytes and the
generated HDL do not change*. A `.fzm` written by one version must stay readable by the
others, and identical input must produce identical HDL output. A diff there is a
correctness failure, not a formatting nit — do not update the golden files to make a test
pass unless changing that output is the deliberate point of your change.

`npm run preview` renders the webview outside VS Code, which is faster than launching the
host when you are iterating on layout.

## Package

```bash
npm run package   # -> fizzim-vscode.vsix
```

Produces an installable VSIX. Install it with **Extensions: Install from VSIX…** in the
command palette, or `code --install-extension fizzim-vscode.vsix`.

`vscode:prepublish` runs the full build first, so the VSIX always contains production
output regardless of what is currently in `dist/`.

## Layout

| path | what lives there |
|---|---|
| `src/fzm/` | `.fzm` file format — parsing and serialization |
| `src/codegen.ts` | HDL generation from a parsed state machine |
| `src/webview/` | the graphical editor, bundled for the browser |
| `src/extension.ts` | activation and the custom-editor registration |
| `resources/` | assets shipped with the extension |
| `dist/` | build output, git-ignored |

`src/fzm/` and `src/codegen.ts` are the parts under the byte-compatibility guarantee
described above. Treat changes there as higher-risk than changes to the editor UI, and let
the golden tests be the judge.
