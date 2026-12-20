# Workspace navigation and responsive shell

## Navigation ownership

The portfolio store's active view remains the canonical workspace selection. Header destinations and the phone dock dispatch the existing typed portfolio:set-active-view event; the application navigation runtime remains responsible for role validation and the actual active-view update. Navigation does not create a second state owner or mutate sibling-owned DOM.

Desktop and tablet expose the primary workspace destinations separately from the administrator Margin ticker rail. The primary group contains the role-authorized Portfolio, Balance, Trades or guest History, and Settings destinations. The ticker rail contains only individual Margin ticker selections. A multi-ticker Combined Portfolio destination belongs to the primary group, not the ticker rail.

On phone-sized viewports (up to 639 CSS pixels), the fixed bottom dock is the sole primary destination surface. The header keeps only the independently scrollable ticker rail while an administrator Margin view is active; it does not repeat Balance, Trades, guest History, or Settings. The dock's Portfolio action resolves to the sole ticker for a one-ticker administrator portfolio; when there are zero or multiple tickers it opens Combined Portfolio. At 640 CSS pixels and above, the header destinations remain visible; tablet widths give primary destinations and ticker selection separate rows so neither is squeezed by market or cloud status.

## Header density and compact actions

The shared header is one workspace navigation surface rather than a stack of nested cards. The banner keeps a restrained divider; primary destinations, the optional Margin ticker rail, and market/cloud status do not add enclosing borders or backgrounds. Individual destination buttons and status controls retain their own treatment, accessible names, focus indicators, and sticky behavior.

The header places the ticker navigation directly beside the status group. On phone-sized viewports the fixed dock owns primary destinations; when the Margin ticker rail is inactive, the ticker surface itself is removed from layout so no empty wrapper reserves a row above market/cloud status.

Market Tools uses a full-width vertical section stack with consistent desktop and mobile insets. Explicitly marked two-action Scenario Planning and multi-action Market Intelligence grids remain two-up while panel content exceeds 15rem; the compact 22rem card treatment remains in place, and only narrower panels stack the actions. Single-action sections remain full-width. These presentation thresholds do not change action availability, market-session checks, or scenario calculations.

The shell and workspace card use a smaller top inset while retaining horizontal gutters and phone-dock safe-area clearance.

## Roles and active state

Administrators retain Portfolio, Balance, Trades, and Settings; ticker-specific Margin destinations remain administrator-only. Guests retain Balance and Settings, plus their assigned History destination only when the authenticated session has guest-history access. The view list used by the mobile dock is derived from the existing account permissions; the runtime still validates all navigation requests.

Selected header destinations and the phone dock expose the active page with aria-current="page". Existing aria-pressed state remains available to button consumers and the visual system. Market session status and cloud synchronization remain independent status signals; neither is reused to represent quote freshness or broker connectivity.

## Keyboard, focus, and scrolling

Both header and phone destinations support ArrowLeft, ArrowRight, Home, and End with wraparound arrow navigation. Keyboard movement focuses the destination, scrolls it into view, and dispatches the same navigation event as activation. Focus remains on the activated control when the view changes. Pointer hover and keyboard focus continue to prefetch eligible workspace desks.

The active ticker is scrolled into the visible portion of its own rail when navigation changes through a URL, PWA shortcut, or another programmatic navigation source. Scrolling is scoped to the component-owned navigation elements and does not manipulate unrelated page DOM. Focus outlines remain visible, controls retain touch-sized targets, and navigation transitions respect reduced-motion preferences.

## Responsive shell and safe areas

The phone dock accounts for left/right and bottom device safe-area insets. Main workspace content reserves clearance for the fixed dock and its bottom inset. Tablet and desktop keep the header in normal/sticky document flow and do not reserve phone-dock space. The ticker rail has independent horizontal scrolling and contained overscroll; it must not increase document width.

## PWA and compatibility

The existing pt-shortcut intents and resolvePwaShortcutView role mapping are unchanged. Portfolio, Balance, History, and Settings launcher shortcuts continue to resolve only after authentication, dispatch through the existing typed navigation event, and remove only the one-shot shortcut parameter while preserving unrelated query and hash state.

These navigation changes do not alter canAccessPortfolioView, session authorization, portfolio persistence, quote or broker services, cloud synchronization, accounting, or financial calculations.
