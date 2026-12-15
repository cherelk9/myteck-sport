# Bookmaker UI-only release — 2026-12-15

This release publishes the bookmaker market presentation update already present in the preceding application commit.

Scope: frontend presentation and bookmaker label normalization only (`src/App.tsx`, `src/bookmakerDisplay.ts`, `src/bookmakerDisplay.test.ts`, `src/styles.css`).

No D1 schema, migration, data-routing, Neon synchronization, or database journal changes are included in this release commit. The deployment workflow may therefore skip applying D1 migrations for this publication.

The release is being promoted through the normal protected CI/deploy workflow; the D1 migration step is intentionally skipped for this code-only publication.