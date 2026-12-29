# IntroHater player audit

Production baseline arm103, local base `736612a`, branch `chatgpt/player-audit-fixes-2026-12-28`. Local review only. The ignored private engine matched the inventory MD5 and stays out of Git.

## Scope and sequence

1. High. Reproduce and bound direct attach through first frame on every entry path.
2. Medium. Bind Now playing to the established source.
3. Performance. Measure cold season reads and require byte equality across season sizes and series skip.
4. Performance. Measure search coverage and verify response equivalence before optimizing.
5. High. Trace late iOS audio codec knowledge and avoid serial probes.
6. Inspect the remaining player and server read paths for stacked waits, stale events and state, repeated work, recovery, layout and accessibility. Preserve arm99 through arm103 behavior unless evidence below identifies a defect.

## Findings and verification

### 1. High, direct playback could hang or abandon a new choice

- Evidence. In `web/src/player/App.tsx` at base lines 1078-1089, the one-shot timer silently passed readyState 3 with dimensions even without playing. Provider renditions, whole blobs, cloud rows, local files and preloaded episodes bypassed it (1386, 1620, 1676, 2080, 2147, 2247). A global advancing flag also suppressed recursive fast failures on the next candidate. These are concrete ways to get stuck. The screenshot alone cannot identify the exact path.
- Fix. All URL attachments share `lib/player/direct.ts`, with `convert-policy.ts` defining a 15s inactivity window and absolute 45s cap. Only growth of the contiguous range at the playhead extends it. A picture in playing state or a decoded paused frame awaiting a tap retires the clock. Media and fatal HLS errors fail immediately. Teardown removes handlers, invalidates old probes and stops the file. Resume and picker use startCandidate, and `binge.ts` retains the ranked fallback list. Standalone files without alternatives get a visible error. Removed unused duplicate timers from `pipeline.ts`.
- Verification. `node node_modules/jest/bin/jest.js --runInBand convert-policy direct-watch` passed 26 tests, including fake media, cap, stalled ready state, late playing, immediate error and private constant parity. Static check found one direct src assignment. No physical iPhone or live provider test.
- Setup. The supplied Linux native packages prevented Jest resolution on Windows. Installed Windows binaries and TypeScript locally with npm --no-save --package-lock=false --ignore-scripts. No manifest or lock changes. Initial TypeScript check reported event target and provider typing errors, reviewed below.

### 2. Medium, Now playing described an unstarted or superseded file

- Evidence. `web/src/player/App.tsx` set the label immediately after src assignment at base lines 1066, 2087, 2148 and 2248. The conversion pool could then choose a different candidate without changing it.
- Fix. Teardown, reset and ended clear it. Only onPicture publishes a name, after playing with video dimensions. The direct listener captures the specific filename and the conversion paths carry the selected file's full name independently of the short log label. The first append log no longer claims playback.
- Verification. `node node_modules/jest/bin/jest.js --runInBand direct-watch` passed 5 tests including replacing a pending file and waiting for a gesture. Checked every setNowPlaying site and both onPicture callers in the component.

### 3. Medium, serial cold season reads

- Evidence. `src/routes/v1.js` at base 759/776 and 802/831 awaited the slice before the summary and medians before the batch. Neither pair requires the other result. The brief reports roughly 11s for One Piece. No production access used.
- Fix. Join each pair with allSettled, retaining independent failures, the live series-skip scan, sorted union, fallback fan-out and all existing serving, merge, and shaping logic. No change to the 500-ID chunks, summary content or caching. This removes two serial waits. It does not remove the cost of loading hundreds of whole documents.
- Verification. Before and after, `node node_modules/jest/bin/jest.js --runInBand show-summary-routes season-batch-service` passed 25 tests. Adding player-v2-api exposed synchronous service failures in the first draft. Wrapped calls so synchronous errors also settle independently. All 40 tests then passed. `node node_modules/.audit-tools/compare.cjs season` (local ignored harness, MongoDB 7.0.24) compared JSON bytes from the 736612a and working route handlers using the real repositories, serving and merge, with cold app caches and synthetic baked and store-only data. Exact matches for 3 episodes (1,075 bytes), 1,101 (358,552) and 501 with series skips (162,860). Single local large run 114 to 65 ms, subject to database warming, no production latency claim.

### 4. Medium, expensive coverage aggregation per search result

- Evidence. `src/services/skip-service.js:getShowCoverage` only uses distinct visible video ids. `src/repositories/skip.repository.js:getSegmentsForShow` matched an alternation regex and transferred every visible segment with labels, sources and verification. Summary documents cannot substitute for this read because bare movie ids count.
- Fix. For coverage of IMDb ids use the indexed exact id and colon-to-semicolon range from the episodes read. Retain the identical unwind and visibility filter, group by fullId, project only videoId and use a large cursor batch. Other consumers retain their projection. The coverage fold and search response shaping are unchanged.
- Verification. `node node_modules/.audit-tools/compare.cjs search` ran the search route with each repository implementation against the same loopback MongoDB 7.0.24 fullId index. Twenty synthetic hits, including a movie, specials, duplicate labels, hidden and catalog-only cases, and 30,000 extra prefix-neighbor docs. Two warmups then ten alternating measurements per implementation. Median 105.72 ms baseline, 11.91 ms optimized, all 24 responses identical (3,245 bytes). These are local measurements. `node node_modules/jest/bin/jest.js --runInBand player-v2-coverage player-v2-api show-rows-repository` passed all 28 tests.

The commit hook flagged a pre-existing unused catch binding at skip-service.js:628. Removed just that binding without changing the fallback.

### 5. High, silent iOS audio and incorrect fallback property

- Evidence. `web/src/player/lib/player/probe.ts` descended to stbl but skipped the stsd full-box header and sample entries. Standard ac-3 and ec-3 tags were missed. `App.tsx` only merged late audio metadata, and the known-audio rejection reported container, potentially excluding an AAC MP4. `ranker.ts` overwrote metadata hints and missed hyphenated tags and DD+. The private engine uses demuxed codec ids for audio conversion.
- Fix. Walk bounded sample entries and distinguish mixed recognized audio. Preserve known codecs during ranking. Use no-audio for known and newly confirmed incompatible iOS audio, including preloaded episodes. Only the still-current candidate can act. No extra serialized probe and no reliance on browser AC3 support claims. A confirmed unsupported track can replace a silent picture.
- Limits. With blocked range reads, a trailing moov outside the first 512 KiB, unknown entries, or mixed codecs, the selected audio may remain unknown. Avoid interrupting playback on ambiguous evidence. Standalone files without a ranked ladder still rely on native decoding.
- Verification. `node node_modules/jest/bin/jest.js --runInBand player-media` passed 5 tests for nested AVC/AAC/AC3/E-AC3, mixed and truncated data, hints, filename parsing and an AAC fallback in the same container. Device audio was not tested.

### 6. High, valid seasons triggered hundreds of unnecessary requests

- Evidence. `src/routes/v1.js:shapeEpisode` returns an episode map of label arrays. `web/src/player/lib/player/catalog.ts:parseSeasonPayload` only accepted an episode with a segments array. A valid grouped response fell through to episode discovery and four-worker reads of every episode. Concurrent warm, duration and setup calls duplicated this work. `App.tsx` also cached failed shows forever and bypassed the season TTL.
- Fix. Parse and order label groups with references and observations, recognize valid empty seasons, share in-flight reads and briefly reuse successful show reads including ShowPage. Degraded season reads request only the active episode. No server payload change.
- Verification. `node node_modules/jest/bin/jest.js --runInBand player-media` passed 9 tests. Two concurrent consumers made one request, grouped labels and durations survived, failure retried, and a valid empty response caused no fan-out.

### 7. High, incorrect runtime could reject a correct file

- Evidence. `lib/player/probe.ts:parseMp4` read version 0/1 movie timescales at payload offsets 16/28 instead of 12/20, mistaking duration or rate for timebase. `App.tsx:startCandidate` also treated the last skip end as episode runtime. A 90s intro alone made a 24-minute episode fail the 180% upper bound.
- Fix. Read the correct 32/64-bit fields within the box, and only compare against actual runtime or reference duration. Retain the placeholder floor.
- Verification. The same player-media suite reads 1,400 seconds from both mvhd versions. Inspected the duration-band callers.

### 8. High, waits before playback and overlapping provider work

- Evidence. `web/src/player/lib/player/catalog.ts`, `lib/api.ts`, `lib/debrid/{mcp,oauth,providers}.ts` had unbounded fetches. The add-on manifest timer ended at headers. In `App.tsx` a cloud row, transcode, capability query or download-link lookup could hold the ladder before the first-frame budget. TorBox add polling alone could take 8 x 3s. Caching-panel requests overlapped every 3s.
- Fix. `lib/resolver.ts` supplies a 15s abort signal through body consumption. Keep the existing shorter manifest timeout. Bound playback-critical provider operations and decodingInfo by the existing 8s resolve timeout and gather ranking inputs concurrently. Stop obsolete door polling, avoid polling rejected adds and serialize progress polls. Snapshot add-on results at the render deadline. The underlying provider request can finish after the resolve deadline, but its late result cannot attach. Long season reads exceeding 15s degrade to the requested episode.
- Verification. Reviewed the request and polling sites, ran `node_modules/.bin/tsc.cmd --noEmit -p web/tsconfig.json` successfully. No external provider account calls.

### 9. High, speculative adds and provider failure handling

- Evidence. `App.tsx:prefetchDoor` passed allowAdd even for unattempted sources and the pool admitted manual-only picks. `lib/debrid/providers.ts` treated lookup failure as absence and forwarded provider error text to activity. `components/connect.tsx` erased saved sign-in on any failed account check including network outages.
- Fix. Prefetch only resolves existing links, retrying a miss when that candidate is attempted. Exclude unselected manual-only candidates. Do not add after a failed lookup or log raw provider errors in door notes. Only an explicit MCP auth refusal removes stored credentials. The separately designed next-episode warm-up remains, guarded against target changes.
- Verification. Traced allowAdd, error notes and McpAuthError through the provider and connection code. No live add or account tests.

### 10. Low, web type check failed

- Evidence and fix. TypeScript identified nullable generic event targets in App and components Home, Modals and SettingsPanel, an omitted error result in providers.ts and a non-type import in torboxMcp.ts. Use currentTarget on the input, declare the existing error variant and use a type import.
- Verification. TypeScript 5.9.3 strict web check passed without suppressions.

### 11. High, conversion startup could outlive the deadline or replace newer playback

- Evidence. Reviewed the ignored `web/src/player/lib/player/private/convert.impl.ts`. Script loading (51-62), cached or direct engine startup (80-84, 113), sourceopen (900-907), updateend (928-931) and append settlement (1027) can wait beyond the absolute read-loop deadline. The engine writes src before returning the handle. Base `App.tsx` checked ownership after await, so a late worker could replace the current video, set its playable flag or clear its progress. Early append failure called back into the already advancing ladder.
- Fix. Tracked `lib/player/conversion-attempt.ts` and App enforce the existing deadline around imports and engine promises. Only an attached stream gets a final bounded 250ms settle allowance (convert-policy.ts). Guard element writes, play and callbacks by attempt, reject pre-start errors through the current attempt, detach late handles, release local and converted object URLs, and keep a working picture on a late worker error. Whole-file fallback retains its own bounded attempt. No private source copied or changed.
- Verification. `node node_modules/jest/bin/jest.js --runInBand conversion-attempt convert-policy direct-watch player-media` passed 40 tests including delayed startup, missing updateend, successful settlement, late callbacks and late detach. Type check passed.
- Remaining medium risk. A private worker stuck before it returns a handle cannot be forcibly terminated through the public interface. Pending engine work can consume resources until it unwinds. The outer guard protects playback and the ladder. A full cancellation API requires a coordinated private engine change.
- Remaining medium risk. Private inputSize at 170-183 can interpret a 206 response's Content-Length as total size when Content-Range is hidden by CORS. The correct fix is inside the private range probe, using HEAD when the total is unavailable. Left documented because that file must stay outside the deliverable and a second public probe would duplicate arm103 work.

### 12. High, late async work and stale episode state

- Evidence. In `web/src/player/App.tsx`, gathering/ranking could call startCandidate after a second play, identification could relabel a newer file, a closed picker could reopen, and segment setup could publish a previous episode's skips. Manual switching had a partial copy of reset. Long-lived handlers captured the initial account and preferences. Metadata/thumbnail readiness could earn release memory without a picture.
- Fix. Check play generations after asynchronous boundaries, share reset across all entries, clear old segment, chooser, prompt, seek and binge state, and have persistent handlers read current callbacks. Ignore time events before a picture or outside Watch and pause late starts outside Watch. Require an active picture for release memory. Eliminate the indefinite 250ms missing-element retry.
- Verification. Inspected all entry points and late writes. Strict TypeScript passed. The local component simulations below exercise teardown, reattachment and reset.

### 13. High, startup could remain visible after a terminal result or lose resume position

- Evidence. Activity history itself kept the spinner visible after no sources or closing a manual-only picker. In a jsdom render of the real App, resuming at 61s then timing out yielded 0s on the next MP4. The first candidate consumed the seek and its replacement overwrote it.
- Fix. Drive the overlay from outstanding work, clear it at terminal results and distinguish link resolution from file load. Keep the requested seek across direct attempts until playing. Surface terminal stream errors without advancing over a working picture. A still-growing converted file cannot reliably seek to a future fragment, so no automatic seek beyond the available media is attempted there.
- Verification. `node node_modules/.audit-tools/component.cjs timeout` and `node node_modules/.audit-tools/component.cjs error` passed. Local ignored harness uses esbuild, jsdom, a fake clock, stub conversion and synthetic media/add-on responses. Resume with two MP4s, abandon the first after 15s or an immediate error, verify no premature label, play the second at 61s, advance 60s without replacement, then go to an empty next episode and check the name and spinner disappear.

### 14. High, growing durations could mark unfinished playback complete

- Evidence. `App.tsx:onTime` sent the growing duration to both binge and Continue Watching. `lib/player/state.ts` removes entries above 95%. An early fragment at its live edge could therefore remove the episode and arm preloading at once. hasNext was hardcoded true. The prior next target could outlive a switch.
- Fix. While converting, retain elapsed position with unknown total, hide the percentage in `components/Home.tsx` and defer duration-based binge decisions until completion. Use only a contiguous buffered range, compute the next target for direct and converted sources, and guard it by generation. Reset the binge machine on every switch. Ignore partial lengths when classifying or clamping skip targets.
- Verification. Checked the timeupdate and seek handlers, the 95% predicate and next-state transitions. Both component runs switched to the expected next episode. Full `npm.cmd run test:unit -- --runInBand` passed 750 tests in 79 suites at this point.

### 15. Medium, stale controls and inaccessible interactions

- Evidence. `web/src/player/App.tsx:PlayerControls` polled every 250ms while hidden and never cleared duration or buffer on empty media. A 14px click-only seek bar had no keyboard path, conversion markers could render beyond 100%, and elapsed seconds updated a live region every second. `player.css` hid focused controls and left video height to metadata. `components/Modals.tsx` lacked dialog semantics and focus management. Four file inputs inside labels were removed from keyboard navigation by display:none.
- Fix. Sync controls on media events including emptied. Clamp markers to available media, add keyboard and accessible slider state, label volume and keep focus visible. Enlarge the seek hit area, reserve a contained 16:9 surface, move the readout onto its own line on narrow screens, and keep elapsed ticks out of live announcements. Label dialogs, cycle and restore focus, and keep file inputs keyboard reachable. Preserve one-line status, fixed activity height and the Beta tag.
- Verification. Both local component simulations also checked a 10s keyboard seek, opening the picker, initial dialog focus, Escape and focus restoration. TypeScript and build passed. CSS inspection only for device geometry, no physical touch or screen-reader pass.

### 16. Low, repeated full-series filtering

- Evidence. `web/src/player/components/ShowPage.tsx` filtered all episodes separately for each season pill on every render, in addition to active-season and intro counts.
- Fix. Build a memoized per-season map and intro count once per show. Preserve original order within each season and numeric season order.
- Verification. Inspected the filter, resume and pill consumers. Strict web check and Astro build passed.

### 17. Medium, a late picture size could cause a false timeout

- Evidence. In `web/src/player/lib/player/direct.ts`, playing with zero videoWidth followed by nonzero dimensions left the watchdog waiting for another playing event. The timer could then fail a running video.
- Fix. Remember the playing event and recheck readiness and dimensions while unpaused. A new attachment starts with no such evidence.
- Verification. The added `tests/unit/direct-watch.test.js` case advances the clock 60s after dimensions arrive, with one start and zero failures.

### 18. High, stale cloud and add-on sources could survive account or configuration changes

- Evidence. In `web/src/player/App.tsx` and `components/connect.tsx`, the sign-in callback ran before the new key had rendered. It could restart the wrong ranked entry. No scan generation protected row closures after disconnect. The 45s stream cache could reuse an old account, removed add-on or empty result. A preloaded next episode could retain the same old sources.
- Fix. Refresh from the rendered connection, discard superseded scans and clear old rows, cached lists, picker and preloads on configuration changes. Only retry a still-pending request, preserving the selected candidate. Refresh lists after successful scans, isolate late cache writes and avoid caching empty results.
- Verification. `node node_modules/.audit-tools/cloud.cjs` rendered App with a simulated connection and deferred row loads. Returning the old account last did not replace the current row. Disconnect removed the row and a late refresh did not restore it. Inspected the add, remove, move and retry handlers. No credentials or live sign-in used.

### 19. Medium, fallback and failure history could refer to the wrong source

- Evidence. `web/src/player/lib/player/pipeline.ts` reconstructed cloud results without TorBox item and file IDs needed by the transcode rung. In `App.tsx`, the conversion pool retained the failed candidate when converting another file. A successful retry never cleared failure memory, which `ranker.ts` treats as manual-only indefinitely.
- Fix. Carry the provider PlayResult through `types.ts` and the pipeline. Bind the active candidate to the successful conversion and clear only its failure entry when a picture plays.
- Verification. `tests/unit/player-media.test.js` checks lazy resolution and preservation of both IDs including file zero. `node node_modules/.audit-tools/manual.cjs timeout` and `node node_modules/.audit-tools/manual.cjs error` extend the component runs in finding 13. Both retried the previously failed file through the picker, preserved 71s, hid its label until playing and cleared the persisted failure.

## Final checks and local commits

Branch `chatgpt/player-audit-fixes-2026-12-28`, based on `736612a` (arm103). Twelve local fix commits address 19 findings, including all five priorities. Direct attaches now have a 15s inactivity budget and 45s maximum, and the filename follows the playing picture. Season and search optimizations preserved response bytes in the local comparisons. The iOS change narrows the silent-audio case when the probe can identify an unsupported track. No push, deployment or production change.

### Verification on the final player changes

| Command | Outcome |
|---|---|
| `npm.cmd run test:unit -- --runInBand` | 752 passed in 79 suites. Jest warned about delayed exit, then exited with code 0 without force. |
| `node node_modules/jest/bin/jest.js --runInBand --detectOpenHandles direct-watch player-media conversion-attempt convert-policy show-rows-repository show-summary-routes` | 61 passed in 6 suites, no open handles reported. |
| `npm.cmd run test:integration -- --runInBand` | 10 passed in 3 suites. Two existing valid report and submission cases are explicitly skipped in `tests/integration/api.test.js`. Some service initialization logs report no MongoDB connection. The isolated database comparisons are separate. |
| `node_modules/.bin/tsc.cmd --noEmit -p web/tsconfig.json` | Passed. |
| `npm.cmd run build` with `ASTRO_TELEMETRY_DISABLED=1` | 18 pages built. The wrapper restored the public conversion stub. Vite warned about the 741.00 kB player chunk (234.40 kB gzip). |
| `git diff --check 736612a..HEAD` | Passed. Inspected all changed paths in the commit range. No private engine, environment files, generated output or dependency changes. No credential literals found in added lines. |
| `git check-ignore -v web/src/player/lib/player/private/convert.impl.ts` and `Get-FileHash -Algorithm MD5 web/src/player/lib/player/private/convert.impl.ts` | Ignored by .gitignore line 50, untracked, unchanged MD5 `53bfb591a61ef60d0150da8feb32b402`. |

The local simulation and comparison scripts referenced above remain in ignored `node_modules/.audit-tools` in this working copy. The regression suites in `tests/unit` are committed. No private engine source is needed by the simulations.

### Remaining limits and deferred work

- **Medium.** Finding 11 documents two private engine limitations. The public interface cannot cancel a worker before it returns a handle, and a hidden Content-Range can mislead its size probe. Both require coordinated private changes.
- **Medium.** Findings 3 and 5 retain the cost of reading store-only episode documents and uncertainty for unreadable or mixed audio headers. Further reduction needs representative production profiling or reliable track selection evidence. Neither production latency nor physical iOS playback, touch, screen reader or real provider behavior was measured.
- **Low.** The build warning identifies a large player bundle. No measured startup regression justified changing the loading strategy in this audit. The full Jest run also logged process listener warnings. The targeted handle check did not isolate a player leak, so no shared test infrastructure was changed.

### Fix commits in order

| Commit | Change |
|---|---|
| `bf5059a` | Direct watchdog and episode fallback ladder |
| `527024e` | Filename tied to actual playback |
| `ec67aff` | Concurrent season reads with independent fallback |
| `c5babc6` | Indexed search coverage reads |
| `39db473` | MP4 sample entries and late iOS audio recovery |
| `14724ad` | Grouped season parsing and runtime validation |
| `83042b9` | Provider and catalog timeouts, read-only link prefetch |
| `634b926` | Conversion deadlines and media ownership |
| `0422451` | Retry isolation, resume and episode progress |
| `5c839b3` | Accessible controls and per-season episode indexing |
| `c606551` | Picture dimensions arriving after playing |
| `6dda170` | Source cache invalidation, provider IDs and successful retry history |

The final documentation-only commit records this summary.
