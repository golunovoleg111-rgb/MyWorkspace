# MW-DEV-006

Base `e1578db5d85b2a3c35f1b68a6fd2fb2588ddb9dc`, branch `workspace-web-edition`.

- P0: Scanner Bridge. Use synthetic transport locally. The live boxes response envelope and account attribution require owner verification.
- Next: XLSX profiles, local source selection, diagnostic analytics and evening gates, Google read-only provider.
- Checks: frozen pnpm 10 install, existing and new Node suites, production build and Chromium checks.

## Checkpoint

- Scanner Bridge: full/resume state machine, local checkpoints, user-granted HTTPS origin, capped requests, export/import path, mock transport tests. Live Scanner envelope and authorized smoke pending.
- Workbook adapters: FBO and orders use existing bounded OOXML reader. Original revalidation checks SHA-256, and orders are projected onto allowlisted fields.
- Local Web: explicit file selection, diagnostics, evening readiness gates, synthetic output round-trip, immutable history, anonymized summary integrity and read-only Google provider.
- Open: authoritative business flags and replenishment capacity/demand, deeper history comparisons, source lifecycle actions, full shared write workflow, live acceptance. Keep version 2.0.0.
- Next acceptance: verify live Scanner response and permission behavior on owner test scope, approve WB template/policy, verify Google ACL and OAuth from the owner origin.
