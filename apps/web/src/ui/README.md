# Light DOM component architecture

TrueSpace uses native Light DOM controls rendered by typed TypeScript components. The native element is always the interaction root: there is no custom-element wrapper and no shadow tree between feature code, CSS, and the browser.

## Why Light DOM

- The application intentionally shares page-aware design tokens across files, calendar, notes, links, dialogs, popovers, and mobile sheets.
- Existing behavior relies on document-level event delegation, `querySelector`, native `dialog`/popover top layers, Lucide replacement, form submission, and cross-component focus restoration.
- Shadow DOM would require duplicated theme sheets, composed-event adapters, overlay portals, and shadow-aware tests without improving the current single-application trust boundary.

Shadow DOM remains appropriate only for a future independently distributed embed with an explicit external styling API. It is not used inside the main application.

## Component contract

- `markup.ts` is the declarative renderer. All dynamic text is escaped; only explicitly documented child-markup fields accept trusted component output.
- `elements.ts` is the imperative factory for controls that must be created after render.
- Every command has a native `button.ui-control` root and defaults to `type="button"`.
- Every form control has a native `.ui-input` root. Visual variants add classes such as `.input`, `.note-ai-mode`, or feature-specific classes without replacing the base contract.
- Composite components (fields, menus, dialogs, segments, status and empty states) compose those primitives.
- Feature modules own data and behavior. They do not reproduce primitive control markup or design states.

`brandMarkup`, `actionCardMarkup`, and `loadingStateMarkup` also own the shared identity, action-card, and loading structures. Text and attribute renderers escape copy and reject executable event-handler attributes; declarative and imperative controls both preserve explicit `aria-*="false"` states.

Theme values live in `styles/tokens.css`, shared component appearance in `styles/components.css`, and page layout in route stylesheets. The login controller loads `styles/login.css` with its route; `pages/loginView.ts` composes components without owning session state. Module color aliases resolve on the shell so navigation and focus use the current workspace color in both light and dark themes.

`scripts/component-contract.test.ts` scans production TypeScript and rejects native interactive controls created outside this layer. This keeps the migration complete as the application evolves.
