# TrueSpace logo

[truespace.svg](../apps/web/public/truespace.svg) is the single source for light and dark surfaces.
Keep the center transparent and the graphite shading fixed. In forced-colors mode the Web shell uses
the same silhouette as a mask filled with the system text color.

[original.png](original.png) is the historical outline reference.

When the artwork changes, copy the SVG unchanged to `apps/site/apps/site/assets/images/truespace-mark.svg`.
Render it once as a transparent 256 × 256 RGBA PNG and use identical bytes for all four paths.

- `apps/web/public/favicon.png`
- `apps/web/src/favicon.png`
- `apps/site/apps/site/assets/images/logo.png`
- `apps/site/apps/docs/public/assets/images/logo.png`

Run `npm run icons -w @r2-webdav/desktop` to regenerate Windows icons from the Web source.
Check the SVG and PNG at 16, 24 and 32 px on both light and dark surfaces.
