# TrueSpace

Cloudflare R2-backed WebDAV, CalDAV, and browser file management. The Worker owns DAV plus file, calendar, and session APIs; same-origin Pages Functions own Notes CRUD.

This release uses a fixed `default` user. KV-backed users, tenant isolation, billing, ACLs, and multipart uploads are intentionally not included.

## Workspace

```text
apps/
  dav-worker/       WebDAV + CalDAV + JSON API Worker
  web/              Cloudflare Pages SPA + Notes Functions
  desktop/          Windows Tauri host; builds the same web UI
  site/             Product site + VitePress docs, embedded at /about
packages/
  shared-types/     API contracts shared by Worker and UI
```

R2 keys are isolated by workload:

```text
fs/default/...                              WebDAV files
caldav/default/calendars/{calendarId}/...   Calendar metadata and .ics files
```

WebDAV clients still see `/`; the internal `fs/default` prefix is never exposed in DAV hrefs.

## Local development

The Windows client uses the same pages, components, and business logic as the website. See [desktop development and configuration](apps/desktop/README.md) for Mica, native networking, and installer builds. UI changes belong in `apps/web`; desktop-specific code is limited to the platform boundary and window surfaces.

Requirements: Node.js 22.22.2+ within the 22.x line, Node.js 24.15.0+ within the 24.x line, or Node.js 26+, plus an R2 bucket for production deployment. These versions satisfy the complete locked toolchain; use the repository's `.node-version` locally and set `NODE_VERSION=22.22.2` in Cloudflare Builds.

```bash
npm ci
```

Create `apps/dav-worker/.dev.vars`:

```dotenv
USERNAME=admin
PASSWORD=change-me
```

Run the Worker and Vite UI in separate terminals:

```bash
npm run dev
npm run dev:web
```

The default local URLs are `http://localhost:8787` for DAV/API and `http://localhost:5173` for the UI. Set `VITE_API_BASE` in `apps/web/.env.local` when the Worker uses a different origin. Vite does not execute Pages Functions; use `wrangler pages dev dist` from `apps/web` when testing the Notes API locally.

The login page also offers a one-click local test account. It enters `/files` immediately without filling or submitting the credential form; workspace data stays in this browser and API/AI requests are blocked. Browser storage must be writable to initialize this persistent test workspace. Initialization failures keep the login page available for retry.

## Configuration

Configure the R2 bucket name in the root `wrangler.toml`. Keeping the Worker config at the repository root lets Cloudflare Workers Builds run its default `npx wrangler deploy` and `npx wrangler versions upload` commands in this monorepo. Set secrets with Wrangler:

```bash
npx wrangler secret put USERNAME
npx wrangler secret put PASSWORD
```

Worker variables:

| Variable      | Required   | Purpose                             |
| ------------- | ---------- | ----------------------------------- |
| `USERNAME`    | yes        | Fixed single-user login             |
| `PASSWORD`    | yes        | Basic and browser login password    |
| `CORS_ORIGIN` | production | Comma-separated exact Pages origins |

Bind the same D1 database as `NOTES_DB` in both `wrangler.toml` and `apps/web/wrangler.toml`. Random session tokens are stored as hashes in D1 and expire after 30 days of inactivity.

Set `VITE_API_BASE=https://dav.example.com` for the Pages production build. Do not use `*` for credentialed CORS.

## Endpoints

- WebDAV: `https://dav.example.com/`
- CalDAV discovery: `https://dav.example.com/.well-known/caldav`
- CalDAV home: `https://dav.example.com/caldav/default/calendars/`
- JSON API: `https://dav.example.com/api/v1/`
- MCP (opt-in): `https://dav.example.com/mcp` — [setup, tools, and security boundaries](mcp.md)
- Pages Notes API: `https://app.example.com/api/v1/notes`
- Pages SPA: `/login`, `/files`, `/calendar`, `/notes`, `/settings`
- Product site and docs: `/about/`, `/about/docs/`

WebDAV and CalDAV accept Basic credentials or a random Bearer session token. Browser API routes accept the session through an HttpOnly cookie or `Authorization: Bearer` header. Worker and Pages must bind the same `NOTES_DB` so Pages Functions can validate sessions.

Worker and Pages share token parsing and Cookie origin validation. Cookie-authenticated mutations, including WebDAV/CalDAV writes, require an exact same-origin or explicitly configured Worker CORS origin (Pages accepts its own origin). Browser login requests also validate their origin before creating a session. Native DAV clients using Basic or Bearer credentials remain supported. Database schema initialization is isolated in `apps/dav-worker/src/shared/database.ts` and retains the existing migrations and data layout.

WebDAV file-to-file `COPY`/`MOVE` overwrite is an atomic conditional replacement. Overwriting an existing collection returns `409`: R2 has no multi-object transaction, so deleting a populated destination before copying could otherwise lose the original collection on a partial failure. Copy or move to a new path, verify it, and delete the old collection explicitly.

## AI calendar changes

The calendar assistant uses the existing Pages AI function to produce a bounded JSON plan. The browser validates the plan, shows every create/update/delete operation for confirmation, and only then calls the existing calendar endpoints:

- `POST /api/v1/calendars/{calendarId}/events` for create and update
- `DELETE /api/v1/calendars/{calendarId}/events/{uid}` for delete

There is no second calendar store or AI-only mutation endpoint: browser edits, AI-assisted edits, and CalDAV clients continue to read and write the same `.ics` objects. Update and delete operations must reference an event UID already present in the supplied calendar context, duplicate mutations are rejected, and a single plan is limited to 20 operations.

The feature uses the same Pages `API_KEY` secret as the Notes AI tools. AI generation sends the submitted selection/request and relevant note, chat, or calendar context to the fixed third-party upstream `https://newapi.127631.xyz/v1`; deployers should review that provider's privacy and retention boundary, disclose the transfer to users, and use a scoped, revocable key. Configure the calendar model in **Settings → AI assistant → Calendar planning**.

## Third-party acknowledgements

See [third-party sources, licenses, and acknowledgements](THIRD_PARTY_NOTICES.md) for referenced code, copied icons, fonts, and dependency notices. These notices apply to their respective components and do not select a license for TrueSpace as a whole. They are also available in **Settings → About & acknowledgements** (Web and Windows) and the product documentation footer.

## Verification

```bash
npm run audit
npm run verify
```

The release gate checks formatting, every workspace's TypeScript types (including the VitePress Vue SFCs) and tests, all three supported site builds (standalone root, GitHub Pages subpath, and Web-app embed), and the SPA build. Worker integration tests run in the Cloudflare Workers test pool with an isolated R2 binding. GitHub Actions runs this gate and rejects npm advisories at every severity, including development dependencies, for pushes and pull requests. The WebDAV `basic`, `copymove`, `props`, and `locks` Litmus suites still require a deployed staging endpoint and remain a pre-release checklist rather than part of the current CI workflow. See [quality-review.md](quality-review.md) for the product review matrix and manual accessibility checklist.

Install the complete workspace locally from the repository root with `npm ci`; the Web build invokes the site workspace to generate its embedded documentation. Cloudflare Pages installs only the Web workspace when its root directory is `apps/web`, so that workspace also declares the site's pinned VitePress version. Keep its `.node-version` synchronized with the root version file. Keep `package-lock.json` with dependency changes. The root `overrides` apply security patches only to jsdom 30.0.1's Undici and the locked Miniflare 5.20260815.0-alpha (Sharp and Undici) and 5.20260926.1-alpha (Sharp) dependencies. Remove an override only after its parent dependency locks patched versions and the audit and release gate pass. The version-specific `allowScripts` entries cover the installed esbuild and workerd binary setup scripts; review those entries when updating these tools.

## Deployment

```bash
npm run deploy:worker
npm run build -w @r2-webdav/web
npm run deploy:web
```

Bind the Worker to the DAV domain and Pages to the app domain. Deploy Pages from `apps/web` so Wrangler includes both `dist` and `functions`; the Pages `_redirects` file provides SPA route fallback.

## Existing bucket migration

The original project stored WebDAV objects at the bucket root. Before switching an existing deployment, copy those objects under `fs/default/` while preserving HTTP and custom metadata. Do not move CalDAV or system objects into this prefix. Test the migrated bucket with a staging Worker before changing the production route.

The Worker creates the `fs/default` root collection and the default calendar lazily on the first authenticated request. It does not automatically move legacy objects because an automatic bulk move would be destructive and difficult to roll back.
