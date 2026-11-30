# UX contract (plan §3.1 and §7)

**One light system for the whole site, after attio.com** (tokens in `app/globals.css` `@theme`). Never a toggle.
White page; cards, menus, dialogs and controls are white too (`surface` = `canvas`), set apart by `#e4e7ec` hairlines and,
when they float, a soft lift (`shadow-sm`/`shadow-lg`; `shadow-xs` under buttons and inputs). `muted` `#f3f4f6` is the
sunken grey: hovers (`hover:bg-muted/60` on rows), wells, read-only and disabled fields. Near-black `#1c1d1f` type, quiet
text `#646d7b` (AA on white and on `muted`), blue `#2463e2` accent; headings are one plain statement with a quieter line under them when needed (no two-tone headings, no eyebrow chips, no fake browser chrome or clip-art on the drawn product windows).
Hierarchy by type and spacing, not boxes. "It works" is not visual acceptance. Build from `components/ui`; show every new
state on `/dev/ui`.

The homepage (`components/home/*`, `app/(public)/home.css`) is measured against attio.com at 1440 × 900: 24px frame
hairlines, 36px buttons with 10px corners, 64px display headline, 40/44 section headings, product windows drawn in markup
(`components/home/product.tsx`, sample data, never claimed customers) and zoomed to fit. Keep its copy to real product
rules: no invented customers, figures or quotes.

## Feedback (enforced by components)
1. Async buttons are `ActionButton` / `SubmitButton` / `ConfirmDialog` (or `useAction` + `Button loading`):
   pending in the same frame, verb label ("Submitting…"), `aria-busy`, double-click safe. Mark them `data-action-button`.
2. Actions return `Result`; the UI branches on `error.code`. Never throw to the client.
3. Success shows in place (row updates, "Saved", "Sent ✓"). Toasts only for off-screen effects.
   Every toast carries a decay bar timed to its own duration and a dismiss X (`components/ui/toast-content.tsx`);
   nothing states an outcome in a line of text that never clears.
4. Errors sit next to what failed and keep input. Network failure: "Couldn't reach FTC Pitfund. Check your
   connection." + Retry. Unexpected: short message + reference id.
5. Waits over 1 s say what is happening ("Checking FIRST records…"). No bare spinners.
6. Every route segment that waits on data has a `loading.tsx` shaped like the page, or an inline `<Suspense>` with a
   skeleton (`/invite/[token]`). Exempt: static pages (`/login`, `/legal/*`, `/dev`) and `/t/[number]`, which is cached
   and must not get one (a segment Suspense boundary turns its `next dev` 404 into a streamed 200). Links show
   `LinkPendingIndicator`.
7. Irreversible/outward actions use `ConfirmDialog` with a one-sentence consequence (not admin review decisions).
8. Queued email is stated; quota exhaustion says "Email delivery is delayed until tomorrow…".
9. Empty states: one sentence + one action. No decorative illustrations.
10. Forms show "Unsaved changes" and warn before leaving; autosave shows Saving… / Saved / Couldn't save. Retry.
11. User text never breaks layout: body has `overflow-wrap: anywhere`; use `min-w-0` on flex/grid children,
    `user-text-block` (pre-wrap) for long answers, line clamps with "Show more" in lists.

## Tokens (`app/globals.css`; defaults are cleared, so only tokens compile)
Colors `canvas surface muted border border-strong text text-secondary text-tertiary ink ink-hover on-ink accent
accent-hover accent-subtle on-accent success warning danger info` (+ `-subtle`). Primary buttons are the `ink` fill with
`on-ink` text (near-black with white type); the `accent` (blue) marks links, focus, the
selected item and matched/live states, and anything filled with it (or with `danger`/`success`) takes `on-accent` text. Type `text-caption small body lead h3 h2 h1 display
display-lg`. Radius `rounded-control` (6) · `rounded-menu` (8) · `rounded-dialog` (12); pills only for avatars
and dots. Shadows `shadow-xs` (buttons, inputs) · `shadow-sm` (menus) · `shadow-lg` (dialogs/sheets). Widths `max-w-auth form reading app review`.
Motion 120 ms hover, 180 ms overlays; reduced motion removes transforms.

## Layout
Top bar 56 px, ≤3 nav items. Page header: h1 (`text-h2`), one-line description, primary action right (stacks on
mobile). Below 640 px the nav is a bottom menu sheet, tables become stacked lists (`DataTable`).

## Overlays
`Dialog` sm 400 / md 560 / lg 720, `width: min(size, 100vw − 32px)`, `max-height: min(85vh, 100dvh − 32px)`,
sticky header/footer, body scrolls. `Sheet` right, `min(640px, 100vw)`, full screen below 640. Focus trap, Esc,
focus return, scroll lock, visible close, labelled title — all from `components/ui/dialog.tsx`.
**Anything more than a short form or a paragraph is a page, not an overlay** (pitch/company/team review are pages).

## Copy
Plain, specific, second person. Never "dispatch", "submission", "RLS", "token", "Supabase". Buttons are verbs.
Status labels come from `lib/shared/labels.ts`. Support email comes from `SUPPORT_EMAIL` (`lib/shared/brand.ts`, set by `NEXT_PUBLIC_SUPPORT_EMAIL`, default `ftcexodius@gmail.com`); never hardcode it; footer disclaimer
"Not affiliated with or endorsed by FIRST®."
