# TrueSpace marks

The [original PNG](original.png) is the 256 × 256 reference. The three SVGs share its asymmetric outline and inner contour.

| Artwork                                                    | Use                                                                                                          |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| [Full mark](../apps/web/public/truespace.svg)              | Login and About. The light center is opaque. The application lifts the shadows in dark mode.                 |
| [Silver ribbon](truespace-silver.svg)                      | Installed apps, site header and PNG fallback. A light rim defines the silhouette on dark surfaces.           |
| [Single-color mark](../apps/web/public/truespace-mark.svg) | Sidebar and browser tabs. The transparent center and theme-aware fill keep the shape legible at small sizes. |

Keep the single-color SVG in `apps/site/apps/site/assets/images/` identical to the Web copy.
Export the silver ribbon as a transparent 256 × 256 RGBA PNG for these entry points.

- `apps/web/public/favicon.png`
- `apps/web/src/favicon.png`
- `apps/site/apps/site/assets/images/logo.png`
- `apps/site/apps/docs/public/assets/images/logo.png`

Run `npm run icons -w @r2-webdav/desktop` to regenerate Windows icons from the Web source. Check 16, 24 and 32 px on both light and dark surfaces.
