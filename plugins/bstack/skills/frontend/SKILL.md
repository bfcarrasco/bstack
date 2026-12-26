---
name: frontend
description: Rules for UI code in web apps - the repo's own system first, container-query-first layout, design tokens and component boundaries. Load before writing or changing HTML, CSS, templates or client-side JS.
---

# Frontend

**Goal:** UI that works wherever it is placed.

- Follow the repo's own system first: its tokens, components, names and layout.
- A new app copies [tokens.css](tokens.css) into its own styles and owns the values; [example.html](example.html) shows the right forms.
- Layout, in this order:
  1. Intrinsic CSS: `repeat(auto-fit, minmax(min(100%, 20rem), 1fr))`, `flex-wrap`, `max-inline-size`, `min()`, `max()`.
  2. A container query. The component makes its parent the container, exactly `.card { :has(> &) { container-type: inline-size; } }`; without `>`, every ancestor becomes one. In a grid each item gets its own cell (`li` or `div`), so the cell is measured, not the grid.
  3. `@media` only for the viewport shell: page frame, header, modal, drawer, fixed elements.
- The parent owns layout: a component's root sets no outer margin, width, column count or grid placement.
- Colour, type, space, radius, border and shadow come from tokens: no hex, no raw px.
- Variants are `data-*` on the root: `.card[data-tone="accent"]`.
- Never style another block's insides. Wrong: `.sidebar .card__title`. Right: a variant of the card.
