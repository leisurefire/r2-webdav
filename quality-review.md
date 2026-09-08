# TrueSpace 20-round product quality review

Review date: 2026-08-20

## Scope and method

Each round reviewed both browser behavior and its Worker or Pages contract before making a focused, reviewable commit. The review covered UI consistency, keyboard and assistive-technology behavior, failure recovery, bounded resource use, API semantics, documentation, and automated tests. A round was complete only after relevant type checks and tests passed.

## Component and architecture follow-up — 2026-09-08

- The login test-account card enters the local workspace immediately. Both entry paths share a guarded controller, preserve actionable errors, and ignore completed navigation from a disconnected view. Session state is published only after local workspace initialization succeeds.
- Brand, action-card, and loading markup live in the shared component layer. Login composition and CSS load with the route. Global theme tokens have one dedicated stylesheet; module accents, focus, radii, and dark-theme contrast use those tokens. Both attribute renderers preserve false ARIA values and reject event-handler attributes.
- Local test data uses a bounded, validated snapshot cache. Each read checks the persisted snapshot for external changes and returns an independent clone; a failed write cannot modify the committed cache. Existing format and item limits remain in place.
- Worker and Pages share token extraction, hashing, and cookie-origin validation. DAV writes now use the same boundary as JSON mutations. Login rejects untrusted browser origins before session creation, while native Basic/Bearer DAV clients continue to work. Exact origin checks follow the [OWASP CSRF origin-validation guidance](https://cheatsheetseries.owasp.org/cheatsheets/Cross-Site_Request_Forgery_Prevention_Cheat_Sheet.html#using-standard-headers-to-verify-origin). CORS responses always vary on Origin.
- Database initialization lives independently of authentication. Indexes and folder integrity triggers are created together in one transactional D1 batch, replacing seven sequential calls. Existing migrations, folder constraints, and stored-data layout are preserved.

Regression coverage includes one-click entry without form values, duplicate submission, failure recovery, local storage exhaustion, external snapshot changes, failed-write rollback, shared attribute safety, and JSON/DAV origin checks. Browser review covers 1440px desktop, 390px mobile, 320px dark mode, workspace navigation, keyboard entry, settings, and persisted-session reload. The local test-account journeys issue no backend or AI requests.

## Iteration record

| Round | Commit                   | Frontend and backend outcome                                                                                        |
| ----- | ------------------------ | ------------------------------------------------------------------------------------------------------------------- |
| 1     | `f56cd0a`                | Made startup, locale, shell, and session storage optional so privacy settings do not prevent the app from loading.  |
| 2     | `4fe9912`                | Preserved focus, selection, disabled controls, and progress affordances in Windows forced-colors mode.              |
| 3     | `2896e5d`                | Restored focus to modal openers while respecting workflows that intentionally choose a new destination.             |
| 4     | `d0cb292`                | Completed account-menu Arrow, Home, End, and Escape behavior with deterministic focus return.                       |
| 5     | `7f4910f`                | Removed collapsed tree descendants from the focus order and aligned tree/group presentation semantics.              |
| 6     | `0fbc772`                | Bounded remote previews with HTTP Range, oversize detection, stream cancellation, and Worker range coverage.        |
| 7     | `d019dda`                | Returned explicit `405` responses and `Allow` headers for known Worker API routes, including CORS exposure.         |
| 8     | `1f6e73f`                | Ensured username and password checks both run, avoiding credential comparison short-circuit behavior.               |
| 9     | `4e5a8fa`                | Applied the same method contract and error code to Pages Notes and AI endpoints.                                    |
| 10    | `4690850`                | Added complete month-grid keyboard movement and row, column, date, and today semantics.                             |
| 11    | `eb66898`                | Kept calendar preferences and cached ranges usable when persistent browser storage is unavailable.                  |
| 12    | `2e707ed`                | Validated and bounded the note outbox and made note cache persistence best effort.                                  |
| 13    | `d34e5ac`                | Bounded bookmark depth and node count, validated imported fields, and stabilized duplicate folder identifiers.      |
| 14    | `6877766`                | Exposed breadcrumb landmarks and current location, plus determinate accessible upload progress.                     |
| 15    | `9855a4e`                | Retried only safe reads on transient statuses and honored a bounded `Retry-After`.                                  |
| 16    | `abd7076`                | Added validators and modification dates to downloads and mapped successful conditional reads to `304`.              |
| 17    | `2640a9c`                | Unified WebDAV and JSON range metadata, including suffix ranges and runtime-compatible R2 range shapes.             |
| 18    | `3898171`                | Validated file caches against the server's 5,000-entry bound and kept file workflows usable without storage.        |
| 19    | `11c283d`                | Made settings, AI preferences, login, and sessions storage-resilient and tested tab focus and ARIA synchronization. |
| 20    | This release-gate commit | Added one reproducible verification command, this audit trail, and the final manual review checklist.               |

## External product and platform references

The review used these sources as comparison points, not as requirements to copy another product's visual identity:

- [Notion search](https://www.notion.com/help/search): progressive filtering, sorting, recent-item recovery, and keyboard-first navigation.
- [Notion duplicate, delete, and restore](https://www.notion.com/help/duplicate-delete-and-restore-content): confirmation and recoverability expectations for destructive actions.
- [Notion import](https://www.notion.com/help/import-data-into-notion): clear import boundaries and predictable migration outcomes.
- [WAI-ARIA treegrid pattern](https://www.w3.org/WAI/ARIA/apg/patterns/treegrid/), [dialog pattern](https://www.w3.org/WAI/ARIA/apg/patterns/dialog-modal/), and [keyboard interface practice](https://www.w3.org/WAI/ARIA/apg/practices/keyboard-interface/): focus order, composite navigation, modal return focus, and visible focus.
- [Cloudflare R2 Workers API reference](https://developers.cloudflare.com/r2/api/workers/workers-api-reference/): listing bounds, conditional operations, and ranged object reads.

## Automated release gate

Run from the repository root on Node.js 22.22.2+ within the 22.x line, Node.js 24.15.0+ within the 24.x line, or Node.js 26+:

```bash
npm ci
npm run verify
```

`npm run verify` runs, in order:

1. Prettier format checking.
2. TypeScript checking for every workspace, including the VitePress Vue SFCs.
3. Worker, shared-contract, site, and web unit/integration tests; Pages Function code is TypeScript-checked.
4. Production builds for the standalone root site, GitHub Pages subpath site, embedded product site, and browser SPA.

GitHub Actions runs the same gate after a locked `npm ci` install and also fails on high-severity npm advisories. The editor performance benchmark is intentionally opt-in (`MODE=benchmark`). WebDAV Litmus suites require a deployed staging endpoint and are not represented by the local Vitest total or the current GitHub Actions workflow.

## Manual release checklist

- At 200% zoom and a 320 CSS-pixel viewport, the login, file, calendar, notes, links, and settings views do not lose primary actions.
- Keyboard-only use can reach and leave menus, dialogs, settings tabs, the file tree, the month grid, and all destructive confirmations.
- A screen reader announces modal titles, current breadcrumbs, upload progress, selected settings tabs, calendar coordinates, errors, and status toasts.
- Windows High Contrast shows current selection, focus, disabled controls, and progress without relying on background color alone.
- Slow or offline reads show cached content when available; mutations are not automatically replayed unless the outbox explicitly owns that operation.
- File preview, upload, rename, move, delete, Markdown-to-note migration, note archive/recovery, bookmark import, and calendar create/edit/delete are checked against both UI state and persisted state.
- Browser storage denial does not prevent login for the current page lifetime or opening file, calendar, note, bookmark, and settings surfaces.
- WebDAV and CalDAV smoke tests cover authentication, collection listing, ranged and conditional reads, writes, move/copy, locks, calendar query, and deletion in staging before production routing changes.

## Deliberate limits

This release remains a fixed single-user deployment. Multipart uploads, multi-tenant isolation, billing, and full ACLs are outside the stated scope. The in-memory session fallback survives storage denial for the current page lifetime; persistence across a reload still requires usable browser storage or a new login. These constraints are documented so they are not mistaken for completed production capabilities.
