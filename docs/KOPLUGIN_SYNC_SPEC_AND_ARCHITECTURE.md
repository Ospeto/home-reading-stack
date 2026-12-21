# KOReader highlight sync · Step 1

Baseline `18d3050`, v1.18.0. Only automatic highlight change detection, pending path retention and Wi-Fi retry pacing are in scope. No release, source changes, server edits, KOSync changes or live access.

## Contract and flow

- `lighthouse_synced_highlights` remains a path → fingerprint map. Count, newest datetime and byte length miss equal-size edits. Fingerprint the normalized entries in stable order with unambiguous field boundaries for text, notes, chapter, page and datetime. Store a compact content hash only after a successful POST. Legacy values allow one refresh. Keep unchanged suppression, manual force and `/api/highlights/sync` payload intact.
- `lighthouse_highlight_outbox` remains an ordered unique path list. Remove the oldest-item eviction. Retain all 101+ distinct paths including the first across reload. Growth follows distinct pending books. An existing book with a failed sidecar read stays queued. Preserve cleanup for confirmed empty records and deleted books. Allow later healthy paths to progress past retained failures.
- On Wi-Fi reconnect, inspect at most three paths per flush. Stop on a network failure and retain pending paths. Use a short automatic timeout. Yield between healthy batches using the existing UI scheduler. Coalesce duplicate pending callbacks, recheck auto-sync and connectivity, and stop after a finite pass even with unreadable records. Preserve flushed and remaining counts.

## Execution and checks

1. Dev Builder owns `uploader/koplugin-sync.test.lua` and relevant assertions in `uploader/koplugin.test.ts`. Capture all red results against untouched template before fixes. Replace the obsolete cap assertion with retention and order. Use mock settings, sidecars, network and scheduler only.
2. After red, Dev Builder owns the interdependent `uploader/koplugin-template/{lighthouse_sync,lighthouse_outbox,main}.lua` changes. Keep dependencies unchanged. Check same-length text and notes, failed POST then retry, unchanged and force, unreadable then recovery, dedup, 100 timeouts, successful multi-batch drain and offline/disabled behavior.
3. From repo root run `cd uploader && luajit koplugin-sync.test.lua && bun test ./koplugin*.test.ts` and `git diff --check`. Dev QA independently reproduces baseline and fixed outcomes. Dev Reviewer checks the same pinned candidate. Require both PASS and no Blocker/Major within three rounds. No deployment. Device latency remains unmeasured.
