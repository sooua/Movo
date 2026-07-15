# Movo — brand mark & icons

Concept **3 — Stacked cards**: two offset rounded cards (copy / stack motif), in
the app's terracotta palette.

## Files

| File | Use |
|---|---|
| `movo-mark.svg` | Primary mark, for **light** backgrounds (terracotta on parchment/white). |
| `movo-mark-dark.svg` | Same mark tuned for **dark** backgrounds/sections. |
| `app-icon-1024.png` (in `../`) | 1024×1024 master, source for the native app icons. |
| `1-monogram.png` … `8-bars.png` | The 8 original concepts (reference only). |

## Palette

| Token | Hex | Role |
|---|---|---|
| accent | `#c96442` | Front card (light mark), brand primary |
| accent-dark | `#d97757` | Front card (dark mark) |
| back-light | `#e7b8a8` | Back card on light |
| back-dark | `#e6c3b4` | Back card on dark |
| parchment | `#f5f4ed` | App-icon background |

## Native app icons

Generated from the master with the Tauri CLI — regenerate after any mark change:

```bash
cd apps/desktop
pnpm tauri icon ../../design/app-icon-1024.png
```

Outputs to `apps/desktop/src-tauri/icons/` (Windows `.ico`, macOS `.icns`,
`32x32.png`/`128x128.png`/`icon.png`) plus iOS/Android sets. `tauri.conf.json`
already references these under `bundle.icon`.

## Usage

- Keep clear space around the mark ≥ the back card's corner radius.
- Don't recolor, rotate, or restyle the cards; use the dark variant on dark
  surfaces rather than forcing the light one.
- Minimum size ~16px; below that prefer the solid app icon over the two-card SVG.
