# Native dependency security

The supported release target is Windows x64 (`x86_64-pc-windows-msvc`). The website and Worker use the separate npm dependency audit. A clean native audit applies only to the resolved Windows graph, not every platform recorded in `Cargo.lock`.

## Build gate

Run from the repository root with the pinned Rust toolchain on PATH:

```powershell
npm run audit:native -w @r2-webdav/desktop
```

The Windows workflow runs this before building the installer. It uses `cargo metadata --locked --filter-platform x86_64-pc-windows-msvc`, including resolved build and development dependencies, then checks the exact crates.io versions against [OSV](https://google.github.io/osv.dev/post-v1-querybatch/). Cargo's `packages` array also describes packages for other platforms, so only IDs in `resolve.nodes` are audited. See the [Cargo metadata contract](https://doc.rust-lang.org/cargo/commands/cargo-metadata.html#output-format).

There are no package, severity, or advisory exclusions. Any returned advisory, unsupported dependency source, incomplete result, or network failure fails the check. The script follows OSV pagination. This checks known advisories, not source-code safety or runtime acceptance.

## GTK dependency findings (reviewed 2026-10-13)

The all-platform lockfile includes these packages through Tauri's Linux GTK stack. Neither package is in the Windows resolved graph:

| Package                  | Advisory                                                                                         | Disposition                                                                                                      |
| ------------------------ | ------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------- |
| `glib 0.18.5`            | [RUSTSEC-2024-0429 / GHSA-wrw7-89jp-8q8g](https://rustsec.org/advisories/RUSTSEC-2024-0429.html) | Affected iterator implementation; fixed in `glib >=0.20`. Not compiled into the supported Windows build.         |
| `proc-macro-error 1.0.4` | [RUSTSEC-2024-0370](https://rustsec.org/advisories/RUSTSEC-2024-0370.html)                       | Unmaintained-package notice, not a patched-version vulnerability. Not compiled into the supported Windows build. |

Tauri 2.12.3 still uses GTK 0.18, and its [upstream advisory policy](https://github.com/tauri-apps/tauri/blob/tauri-v2.12.3/.cargo/audit.toml) records the GTK4 migration as the path off the affected glib series. Updating Tauri within this compatible release line does not remove the finding. Replacing glib 0.18 with 0.20 independently would cross an incompatible API boundary.

Keep the complete Cargo lockfile; do not delete Linux entries, falsify package versions, or apply a global advisory ignore. If either package becomes reachable in the Windows graph, the build gate queries it normally and fails on its advisory. Before adding Linux support, resolve these findings and add an audit for that target and its build environment.

GitHub's lockfile-based Dependabot alert can remain open even when a package is absent from the Windows build. This local disposition does not dismiss that alert or claim its upstream code is fixed. Revisit it when Tauri changes its GTK dependency chain; GitHub alert dismissal, if chosen after verifying the alert, is a separate repository security action.
