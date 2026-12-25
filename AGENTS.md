# TrueSpace workspace guide

Read [README](README.md) for workspace layout, development, verification, and deployment entry points. Use the repository's existing tools and dependency caches.

## Local validation outputs

Put one-off review screenshots, dry-run bundles, and diagnostics in an ignored `work/runs/<UTC-timestamp>-<task>/` directory. Record the owner, task, original creation time, 14-day review date, and any retained evidence. When tooling needs a fixed output path, reconcile the temporary outputs after use.

Classify the existing `.cache/` contents individually. Preserve reusable desktop dependencies, build caches, current release material, deployment configuration, and required verification evidence. Review only confirmed temporary outputs for isolation.
