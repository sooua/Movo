# Movo — brand mark & icons

Concept **3 — Stacked cards**: two offset rounded cards (copy / stack motif), in
the app's neutral palette, matching the in-app mark (`MovoMark`, which takes
its colours from the theme's `--foreground`).

## Files

| File | Use |
|---|---|
| `movo-mark.svg` | Primary mark, for **light** backgrounds (near-black on white). |
| `movo-mark-dark.svg` | Same mark tuned for **dark** backgrounds/sections. |
| `app-icon.svg` / `app-icon-1024.png` (in `../`) | App icon source and its 1024×1024 render, used to generate the native icons. |
| `1-monogram.png` … `8-bars.png` | The 8 original concepts (reference only). |

## Palette

| Token | Hex | Role |
|---|---|---|
| front-light | `#0b0b0b` | Front card on light (`--foreground`, oklch 15%) |
| back-light | `#acacac` | Back card on light (foreground at 32%) |
| front-dark | `#f2f2f2` | Front card on dark (dark `--foreground`, oklch 96%) |
| back-dark | `#5b5b5b` | Back card on dark (foreground at 32%) |
| tile | `#141414` | App-icon background (dark `--background`, oklch 19%) |
| edge | `#333333` | App-icon hairline edge, so the tile reads on dark taskbars |

The app icon uses the dark mark on the dark tile: it has the most contrast at
16–32 px. The front card carries a tile-coloured outline, as in the app, so
the two cards stay apart.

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
