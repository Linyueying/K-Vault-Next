# Native Workspace Stage 2

> 历史记录：此处“三分区”是阶段 2 的当时设计。当前工作台的一层五区导航、旧地址归属与回归范围以 [Native Workspace: Five Sections](native-workspace-five-sections.md) 为准。

## Provenance and promotion

The native single-interface plan supersedes the loader-and-template architecture, not the public endpoints or storage contract. The original baseline is `81c13e7`. Baseline PR #147 (`f427b20`) is an ancestor of `dev`. The exact #149 extraction changes are already present via `865aa11`; equivalent #148 product extraction and verification are present via `7ecf0c5` and `8e7489c`. Do not remerge their original branch heads on top of the accumulated equivalent content. The #149 performance evidence is still pinned to the original #149 head and the frozen baseline, even though Stage 2 builds from a different revision. The independent 360×800 dark-guest retest used four rounds of sixteen cold pairs (AB/BA balanced). FCP paired median was 0 ms (bootstrap 95% interval −8 to +16 ms). The old +24 ms was not reproduced, but the rule against regression is not satisfied by these data. The old 15 pairs and a contaminated retest block were not pooled.

The development base for this candidate is `c53f03583c727efebfe7fdb6ba744377e7d0ad9b`. #152 was merged under a one-time exception; its combination of prior acceptance does not count for this new plan. This candidate is a forward-only branch. Preserve any newer shared changes and repeat tests on the exact integrated revision before it can be promoted. A separate PR covers each stage; this document does not authorize a promotion or rollback.

## Parallel legacy pages

During Stage 2 and Stage 3 the existing admin and upload HTML remain available in parallel with the native entry, not as component markup or extra chrome inside it. The independent HTML files use the last verified standalone documents in old Stage 3. The legacy GET/HEAD routes keep the original address, strip client headers from the internal static asset lookup, preserve no-store, retain a fail-closed response for a bad static document, and never route legacy HTML POST to upload. The direct /upload POST implementation is byte-identical to the development base from its export through the end of the file. Existing static module URL compatibility remains for already-open old clients.

The native routes use root query links while legacy routes remain independent. Stage 4 alone changes the legacy public navigation targets to the native entry and retires the two standalone files. Share, collect, Vault, preview, login, Show and other independent documents are not reparented.

## Acceptance evidence

Use all four evidence columns independently. A fixture response is not a real hosted environment:

| Check | Local | GitHub CI | Hosted Preview | Real providers / devices |
| --- | --- | --- | --- | --- |
| Existing routes and exact POST boundary | 23 checks on separate local Pages; POST implementation bytes match dev base | Pending | Pending | Not a substitute for QA |
| Initial paint, navigation, shell module requests, shared component state, dark/light and narrow/desktop | Passed four viewport and theme combinations in local Pages; exact-head rerun required before promotion | Pending | Pending | Pending |
| Auth held, rejected, guest, open, administrator; no protected reads during pending or after loss | Local browser fixture and isolated Pages cases; exact-head rerun required before promotion | Pending | Pending | Pending |
| Same-condition comparison with phase 0 first paint and usable workbench | Pending | N/A for timings | Pending | Pending |
| Actual provider operations and access boundaries | Local bindings only until tested | Fixtures only | Pending isolation confirmation | Pending |
| Independent Muse second review | Pending | N/A | N/A | N/A |

The intended global navigation is the same primary control set shown as desktop header tabs and mobile bottom dock, never both and never recreated by a child view. Local settings group navigation is not a second workbench nav. Retained legacy documents can still host specialized actions during this phase; that is not permission to retire them before parity.

Document exact commit IDs, timings under a fixed paired protocol, gates and limits before proposing a merge.

Stage 2 uses the existing legacy upload page for actual transfer after clicking the native upload entry, and keeps specialized settings actions on the retained admin document. Native drag selection, persistent queue, retry/history and URL transfers move in Stage 3. Do not retire either document until those and the settings parity list are accepted.
