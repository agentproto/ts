---
"@agentproto/catalog-sync": minor
---

Two ways to read a per-host price audit without re-measuring it:

- `audit-endpoints --report <saved.json>` renders a report a previous run saved
  instead of fetching again. A scheduled job can now take one live pass over the
  routes and still print both the machine report and the human one, and the two
  cannot disagree about what was measured.
- `audit-outcome <saved.json> <exit-code>` prints what the run **proved**:
  `clean`, `breach`, `incomplete` or `did-not-run`. The exit code alone is not
  evidence — a crash, a missing build or an unreadable report leaves a non-zero
  status too — so the verdict is read from the report on disk, and a status that
  contradicts it is reported as "did not run" rather than as moved prices.
