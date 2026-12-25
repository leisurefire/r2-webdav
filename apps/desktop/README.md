# TrueSpace for Windows

This workspace packages **the existing `apps/web` application** with Tauri 2. It has no second frontend, duplicated pages, or desktop copies of business components. Change a page, component, translation, editor, or shared theme in `apps/web` once, then build the website and desktop client from that source. Desktop releases embed the UI; deployed website changes reach installed clients on their next desktop upgrade.

## Ownership

| Location                           | Responsibility                                                                                       |
| ---------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `apps/web/src`                     | All shared pages, components, editor, API contracts, and business behavior                           |
| `apps/web/src/platform/`           | Browser/native transport, Windows chrome, native menu adapters, and lifecycle integration            |
| `apps/web/src/styles/desktop.css`  | Desktop layout and backdrop integration using the shared theme and existing components               |
| `apps/desktop/src-tauri`           | Native networking, credentials, file transfer, native frame, companion windows, menus, and packaging |
| `apps/desktop/desktop.config.json` | The two service origins, consumed by both Vite and Rust                                              |

The existing web favicon is also the installer icon source. `npm run icons -w @r2-webdav/desktop` generates the native assets; do not edit generated icons.

The icon command verifies the source, installed Tauri CLI version, and generated
file hashes before reusing its output. Unchanged icon bytes retain their original
modification times, including on the first run without a cache record, so icon
preparation does not needlessly invalidate Cargo inputs. Disposable generation
runs use `work/runs/` and are removed when the command finishes; reusable metadata
lives in `.cache/desktop-icons.json`.

## Develop and build

Install the repository's Node version, Rust (MSVC), Visual Studio C++ Build Tools with Windows SDK, and WebView2. Make sure `%USERPROFILE%\.cargo\bin` is on PATH. The Rust toolchain is pinned in this workspace's `rust-toolchain.toml`.

From the repository root:

```powershell
npm ci
npm run dev:desktop
npm run build:desktop
```

Run `npm ci` for initial setup or when locked dependencies change, rather than
before every build. Keep the existing Cargo target directory and global download
caches. Use the build command above for Windows release packaging: alternating it
with an ad hoc host-only release build creates a second artifact layout.

Development uses the **same** Vite entry point on `http://localhost:1420`. Build output goes to `apps/web/dist-desktop`, separately from the website's `dist`. The Windows x64 NSIS installer is generated in `apps/desktop/src-tauri/target/x86_64-pc-windows-msvc/release/bundle/nsis/`.

The initial package installs for the current user. It offers Simplified Chinese and English and downloads the WebView2 bootstrapper if the runtime is missing. This is not an offline WebView2 installer. MSI, ARM64, macOS, and Linux builds are outside this release target.

## Services and sessions

Set `workerOrigin` and `pagesOrigin` in `desktop.config.json` before building. Use HTTPS origins without paths or credentials. Development native builds also permit HTTP on `localhost` and `127.0.0.1`. Worker serves login, files, calendars, devices, and bookmarks; Pages serves Notes and AI. Both deployments must share the existing D1 session database. The default origins match the repository's deployment configuration.

These are public addresses, not secrets. Do not put passwords, API keys, R2 credentials, or Cloudflare tokens in desktop configuration. Backend secrets remain on Cloudflare.

The native layer authenticates with the existing session API and stores only its returned session token in Windows Credential Manager, scoped to the service-origin pair. Tokens and cookies are never returned to desktop JavaScript. Requests carry Bearer authentication; no browser CORS expansion or cookie policy change is needed. Redirects are disabled and native commands allow only the configured API services and a bounded header set. Remote web pages receive no Tauri permissions. External links and the product site open in the system browser.

Preview and AI response bodies are pulled in bounded IPC chunks. The existing shared parser still owns SSE framing, size limits, and cancellation. Uploads use the existing file picker and progress UI, stage 256 KiB chunks into a temporary native file, then stream it to the Worker with the existing conditional-write headers. Temporary staging requires free disk space approximately equal to concurrent selected files. The client caps each staged file at 5 GiB; actual uploads remain subject to the server and Cloudflare's request limits, and multipart/resumable upload is not introduced here.

Downloads use a native Save dialog and stream to a temporary file in the destination directory. The selected destination is replaced only after the response completes and the file is flushed. Session changes cancel outstanding transfers. API calls time out through the shared client; native file transfers have a 30-minute ceiling. Desktop data and drafts live in its own WebView profile, independent of browser data. Closing the window flushes the existing note recovery/save queue and prompts if unsynced changes remain.

## Windows frame, companion windows, and Mica

Windows 11 uses native Mica behind the shared UI. The shared sidebar and login introduction reveal the backdrop; reading surfaces remain mostly opaque. Failed material initialization uses the existing solid theme. Forced colors and reduced transparency use solid CSS surfaces; Windows also controls its compositor's transparency fallback. No second desktop component library is used.

The client area extends to the top of the window: the old blank system title row and its small icon are removed. The existing interactive Logo remains the visible brand. A Win32 frame subclass preserves the real DWM minimize/maximize/close buttons, native resizing, and Snap. The WebView excludes the upper-right 144 × 40 logical-pixel area and a four-pixel top resize edge while restored; shared desktop chrome reserves that space and delegates dragging and double-click maximize to Tauri. Caption clipping and hit testing follow monitor DPI. WebView zoom hotkeys are disabled to keep the content and native control coordinates aligned. The taskbar icon remains available, while native title text is empty. Initial sizing compensates for the removed caption so saved window dimensions do not grow on each launch.

Settings and keyboard help open as single-instance owned Windows windows (`settings` and `shortcuts`) containing the same web components. Reopening settings focuses the existing window and selects the requested section without reloading its editor state. Fixed local routes and separate capabilities restrict each window; all share the main window's service-scoped WebView profile. Language and preference changes synchronize through shared storage. Logout cancels requests, clears credentials, notifies the main view, and destroys companion windows; destroying the main window also destroys its owned companions. Normal main-window close still passes through the existing unsaved-note guard.

Desktop account menus, action menus, selects, confirmations, and text prompts use owned frameless WebView windows rendered by the lightweight `popup.html` entry. The contents reuse the shared web CSS and markup, including icons, selection states, and searchable menus; business callbacks stay in the requesting window. `popup-main` and `popup-settings` are hidden reusable caches, prewarmed after their owner is first shown. They are excluded from saved window state and have only popup initialization, measurement, answer, and event-listening permissions; they cannot call account, network, file, or window-management commands.

Each request has a Rust-generated identity and completes once. Only the current request can measure or answer the popup, and menu choices must belong to its supplied action IDs. Menus close on focus loss, owner movement/resizing, or explicit cancellation without stealing focus; Escape, selection, and Tab results return focus to the owner. Confirmations and prompts temporarily disable their owner until completion. The popup measures shared DOM before the native layer positions and shows it within the target monitor's work area, accounting for DPI and screen edges. Failed initialization times out after ten seconds and removes the broken cache. Closing an owner or logging out disposes cached popups and resolves pending requests. Closed requests clear their rendered content, including input text, before reuse.

Popup windows use a dedicated zero-inset native frame: their physical outer and client sizes match the measured shared content. Caption and edge styles are filtered when the window is shown again, and the existing CSS shadow supplies the visual depth without a second rectangular Windows frame. The website continues using the same in-page components. Platform adapters choose the presentation; settings panels, menus, forms, and business behavior remain implemented once in `apps/web`.

Do not change the application identifier or HTTPS local protocol after release without planning a data migration: WebView storage is origin-dependent. WebView profiles and credentials are additionally isolated by the configured service-origin pair.

## Validation and release

```powershell
npm run verify
npm run audit:native -w @r2-webdav/desktop
npm run icons -w @r2-webdav/desktop
npm run build:desktop -w @r2-webdav/web
cd apps/desktop/src-tauri
cargo fmt --check
cargo clippy --locked --all-targets -- -D warnings
cargo test --locked
```

The separate Windows workflow checks shared frontend and native code, builds an installer, and uploads it with SHA-256 checksums. It does not publish releases or deploy Cloudflare. Existing Linux CI continues to validate the website and Worker without needing Windows or Rust.

The native dependency gate checks the resolved Windows graph against OSV without advisory exclusions. See [native dependency security](DEPENDENCY_SECURITY.md) for scope, the GTK findings in the all-platform lockfile, and requirements before adding another desktop platform.

Current developer installers are unsigned. Before public distribution, configure Windows code signing and a stable release channel. Automatic updates are deliberately not activated without a real signing public key, protected signing private key, and HTTPS update feed. Updater signatures and Windows Authenticode are separate requirements. Do not point clients at an unsigned or placeholder update feed.

Native acceptance should cover installation/upgrade, login and restart, device revocation, Worker and Pages requests, SSE cancellation, conditional uploads, interrupted downloads, note recovery, Mica/light/dark/solid fallback, 100/125/150/200% DPI, caption hover/Snap, maximize/restore, repeated window restoration, companion-window focus/close and preference synchronization, popup reuse, menu keyboard/search/focus behavior, modal cancellation and owner re-enabling, screen-edge and mixed-DPI placement, and external links. Native unit tests exercise hidden Win32 client geometry, stable initial sizing, top-edge resize hit testing, popup placement and request-scoped answer validation. Frontend tests or a successful installer build alone do not establish that all native scenarios passed.
