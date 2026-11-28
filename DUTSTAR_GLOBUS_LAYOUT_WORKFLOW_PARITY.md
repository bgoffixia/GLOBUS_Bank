# GLOBUS → DUTSTAR layout, workflow and viewport parity

Date: 2026-11-28
Target: https://www.bank.dutstar.online
Implementation branch: `feature/dutstar-globus-parity`

## Comparison result

The recovered GLOBUS React application is the UI source of truth in `artifacts/globus-bank`. DUTSTAR already carries its main application shell and page workflow patterns, adapted to DUTSTAR branding, Clerk authentication and the Cloudflare Worker API. The integration should preserve those proven patterns rather than transplant the source brand or replace the current production stack.

| Area | GLOBUS source pattern | DUTSTAR destination state / action |
|---|---|---|
| Brand and navigation | Fixed dark left rail, grouped account and money navigation, profile and sign-out footer | Retain the same information architecture with DUTSTAR mark, DUTSTAR labels and current route set |
| Desktop shell | Persistent sidebar, compact sticky top bar, content column | Retain; content column remains independently scrollable |
| Mobile navigation | Off-canvas sidebar with overlay and close action | Retain; nav list has bounded height and its own vertical scroll |
| Dashboard workflow | Overview, wallet, activity, convert and settings shortcuts | Retain the five-item mobile dashboard toolbar and safe-area bottom padding |
| Customer workflow | Authenticated routes inside a protected shell; admin route separately guarded | Retain Clerk-protected routes and server-side admin authorization |
| Responsive content | Full-width dashboard/transfer pages; constrained reading width for other pages | Retain responsive widths and avoid horizontal page overflow |
| Long content | Main content region scrolls independently of header/sidebar; ledger and Vault subregions can scroll independently | Strengthen flex sizing and mobile momentum scrolling; avoid hard-coded header-height subtraction |
| Single-viewport pages | Calculator, add-money, Vault and profile use specialized viewport behavior | Keep specialized overflow behavior while letting flex layout calculate available height |
| Safe areas | Header, sidebar and bottom toolbar account for device safe areas | Retain and reinforce bottom scroll clearance for mobile browser chrome and fixed toolbar |

## Workflow mapping

1. Public home → sign up / sign in → Clerk session and verified email.
2. Clerk token bridge mounts authenticated pages only after token provider is ready.
3. Protected customer routes render in the shared DUTSTAR shell.
4. Dashboard loads customer profile, wallets and ledger-derived activity; empty supported wallets remain zero-balance.
5. Wallets, transactions, transfer inquiry, calculator, support, notifications, settings, personal finance and Vault use their own page flows.
6. Admin workspace is shown only when the server-side admin access endpoint allows it; every admin mutation must independently authorize the actor.
7. Sign-out clears the Clerk session and returns to the configured DUTSTAR origin.

## Viewport/scrolling implementation

The shell intentionally keeps document-level scrolling locked and assigns vertical scrolling to the main content region. This prevents the header and desktop navigation from drifting while the customer scrolls long tables or forms.

Changes in this branch:
- Replaced the single-viewport page's fixed `calc(100dvh - header)` height with flex-based `min-h-0 flex-1` sizing. The previous calculation could disagree with the actual safe-area-aware header height and browser viewport changes.
- Explicitly preserved the main region as the flex child that owns vertical scrolling.
- Added iOS/mobile momentum scrolling and overscroll containment.
- Added safe-area-aware bottom clearance so the fixed dashboard toolbar does not cover the last content row or form action.
- Preserved the special profile clipping behavior and independently scrollable sidebar navigation.

## Validation required

- Run repository CI, frontend typecheck/build and Worker typecheck/build.
- Test at 320px, 360px, 390px, 768px, 1024px and 1440px widths.
- Test short and long pages, dashboard ledger overflow, long transaction tables, support conversation history, Vault content, admin dialogs and keyboard focus.
- Test Android Chrome and iOS Safari with browser chrome expanded/collapsed and safe-area insets.
- Verify there is no double vertical scrollbar, horizontal page overflow, inaccessible bottom CTA or fixed toolbar overlap.
- Verify route changes close the mobile menu and protected/admin authorization remains intact.

## Safety boundary

This is UI/workflow parity only. It does not enable real-money transfers, deposits, withdrawals, custody or external settlement. Production deployment remains gated on CI, API contract and authorization tests, preview browser acceptance and an explicit release decision.
