# Design and verification notes

## Bridge responsibilities

The bridge carries incoming content to the bound chat and delivers its final answer. The only optional turn header locates the progress channel. Bot instructions and style belong to the bot’s SOUL or skills. The default outbound formatter simplifies Markdown after the bot answers. Neither elapsed time nor turn count creates a new chat.

Upgrade fixtures load legacy settings and bindings, then save and reload them. Obsolete templates, fingerprints, rotation counters and the global progress flag are discarded. Only explicit per-bot progress choices are retained. A saved preference to disable automatic compaction stays disabled.

## Transport and identity

* The CLI roster is intersected by ID and name with the local runtime’s `bots.list` records. This provides the local folder and launch defaults. `bot chats` yields unprefixed session IDs with `home` and `closed`. Each delivery validates the saved binding. Other machines, groups, unverified targets and silent Home fallback are excluded.
* A folder launch with `--surface chat` produced a structured session in an isolated test. Orca’s own CLI help documents possible terminal fallback. The bridge uses only `agentSession.create` for a new chat. It supplies the bot folder selector and a fresh operation envelope, then checks the returned ID against the bot’s open, non-Home rows. `bot new-chat` would reset Home and is deliberately unused.
* `agent send` returns a receipt under `result.receipt`. `agent wait` can exit 2 with a normal JSON timeout. The client continues with the same request ID for up to two hours. It passes the original message via `--text=value`, including when the value begins with a dash. Automatic delivery requires a successful wait and a verified reply. For an independently submitted desktop turn or repeated message, the operation ID links the user item, turn and assistant items in the local journal. The client reads the transcript before and after sending and uses the baseline overlap with a unique user anchor if no associated journal answer is available. If the lifecycle row is off the tail page, the client checks `latestTurn` and can follow up to five older pages of 200 journal items. Only a successful matching turn and an assistant message qualify. An ambiguous answer is withheld.
* `agent installed` and `agent models` supply bot launch choices. A signed-out agent may return an empty catalog. The three bot settings go through `bot set` with readback.
* Fast follows the bound chat. The panel and WeChat check the provider with a one-entry `agent read`, then use `agentSession.options` for the selected model, session restrictions and service tiers. Only a host that omits the session inventory falls back to the launch catalog. A cold Codex chat can lack a saved listing. The bridge requests `agentSession.modelCatalog` for that session, waits if discovery is in progress and rereads options. It never guesses the selected model from the bot default. A missing model, failed read and explicit refusal have distinct messages.
* A Fast write requires an idle chat and its current runtime fence. The bridge sends `agentSession.setOption` and verifies the model, tier choice and value through a fresh read. Codex uses the model’s Fast tier (observed `priority`, reset `default`). Its legacy `fastMode` can stay false while the tier changes. A provider explicitly advertising only a boolean uses `fastMode`.
* The local RPC client follows the native socket transport on the host’s injected profile, with a bounded response and deadline. No profile discovery, remote runtime fallback, settings file edits, terminal operations or agent mail are used.

## Inbound quotes

The wire parser preserves integer `message_id`, `msg_id`, `svr_id` and `seq` values as strings. The bridge caches the original text or transcript under `message_id` and the first nonblank outer `msg_id` if it differs or the top-level ID is absent. Both keys count toward the same 128-entry limit. Each entry keeps the first 4,000 UTF-16 code units. Quoted content and attachment paths are excluded from these writes.

For each nonempty `ref_msg` object, the selected `partial_text` takes precedence over inline text, transcript or filename. Next come cache lookups by `svr_id` and `message_item.msg_id`, then the title. A miss adds a localized marker only to the bot input. Empty objects, arrays and non-object references are ignored. Fixtures cover adjacent uint64 IDs, eviction, split and progress replies, grouped and running turns, routing, and mixed attachments. Only outer media are downloaded. These checks use simulated iLink traffic.

## Inbound grouping and steering

The poller preserves accepted iLink order across polls. It cannot infer phone send order from opaque message IDs. Consecutive ordinary messages reserve a slot in the target bot’s FIFO. A group waits for 500 ms of quiet after text or 800 ms after media alone, capped at 2.5 seconds. Groups stop at 16 members or a 48 KiB input budget including quote expansion. A single larger message travels alone. Attachments retain their existing per-file limits. Commands and bot switches separate groups. Each bot keeps its own active queue. Reads and traffic for other bots cut the group without ending steering. Writes close the target queue and a default change closes both affected queues. Each group claims all original jobs together and retains their individual deduplication and quote keys.

During a bridge turn, a 500 ms follow-up window precedes attachment download and a journal check for the opening operation. The first follow-up wait uses a one-second timeout. Only a matched `timed_out / turn_running` allows another admission while the first wait is outstanding. Queued and submitted stages cannot establish placement. Each later submission checks the opener again. Each turn admits up to eight follow-up groups to bound concurrent CLI waits. The rest stay queued. The installed CLI was exercised against a disposable socket with simulated replies. It forwarded `--now` as `now: true`. Send acceptance alone does not prove inclusion. A successful wait reports `status: done` and `turn: shared` or `turn: own`. A refused wait returns JSON even with exit code 1. Controlled tests cover late waits, the opener’s final assistant message, separate answers, rejected or unproven sends returning to the backlog, and immediate drain versus stop. No live provider steer or personal WeChat conversation was used.

The host reports `done/own` or `done/shared` only after the receiving turn ends. The opener waits for all outstanding verdicts before choosing its context and extracting its answer. A long independent turn can therefore delay an already completed opener until the independent wait finishes or reaches its deadline. A shared verdict does not identify the receiving turn. After an independent turn followed by an ambiguous join, the bridge keeps the opener separate and logs the uncertain reply’s status in Orca without sending it.

For a shared opener, the fresh transcript must contain exactly one complete WeChat opener and all confirmed follow-ups in order. A scoped journal answer must agree. An Orca mail header with its agent mail envelope or an Orca event header invalidates earlier interim text. The final assistant message must follow the last such input. Missing or shortened replies, blank text, `NO_REPLY`, and later desktop input withhold the shared answer. Home chat fixtures exercise both wait verdicts, two mail deliveries between an interim and final answer, and a WeChat message joining background work.

Only the opening batch can register progress, using its last original job. A joined follow-up changes the final reply destination context without changing that registration. An unproven send can have taken effect before retry. A contradictory verdict after confirmed placement is withheld from retry to preserve order. The journal check and CLI send are separate operations, so another desktop turn can race them. A deadline, replaced chat or failed turn never authorizes extracting an unrelated reply.

## Outbound messages

Only bot content and replies to explicit, supported WeChat slash commands may reach the chat. Ordinary failures, including missing bindings, unverified turns, failed transfers and interrupted work, go to the bilingual activity log. The worker finishes typing and keeps the original claim and deduplication rules. An expired login also triggers the existing desktop notification. Tests check the outbound calls, both log languages, typing teardown, replay suppression and command error receipts.

## Ordered final replies

Formatted replies up to 1,800 Unicode code points stay together, regardless of paragraph count. Only the bot can request a conversational break, with a standalone `[WECHAT_SPLIT]` line outside fences. Empty sections disappear and sections beyond four fold into the last one. An interleaved attachment always forces a boundary so its position is preserved.

The 1,800-point transport limit applies independently. Normal lines and fenced blocks stay together when they fit. Oversized prose splits at grapheme boundaries and protects URLs and inline code. An indivisible oversized unit becomes a UTF-8 document made directly from the answer in memory. The existing file-size limit applies. Every agent-supplied file path still goes through the outbox check.

The first delivered text has no delay. The interruptible pause between explicit groups ranges from 0–2 seconds. The next group’s length sets a 500–2,000 ms gap for casual text or 100–350 ms for technical and work messages. Urgent requests and acknowledgments skip the delay. Transport chunks and attachments add no delay. Each bot reuses its inbound queue timer. New input or a drain wakes it and pending work suppresses further waits. Cancellation or expiry preserves uncertain claims. Tests extend the timer to verify early wakeup and listener cleanup.

Tests hold text and file sends open to verify ordering, retain each delivered part’s quote ID and interrupt the second send with cancellation or expiry. The bridge awaits progress closure before the first final part. It skips a matching first acknowledgment already sent as progress and a file path already submitted to WeChat during this turn. A queued update discarded at close cannot suppress an attachment. These tests simulate iLink and cannot guarantee phone-side ordering or delivery after a network failure.

## Context and compaction

The latest main turn from `agentSession.history` carries `page.latestTurn.turn.contextUsage.used`. A report supplies `usedTokens`. An estimate sums only the last request’s input, cache-read and cache-creation input. A percentage, window capacity, missing field or reset yields no usable count. The estimate follows Orca’s shared context accounting and is shown explicitly as approximate.

Auto-compaction is on by default under **Advanced**, with strict limits of 250,000 active tokens and 60 minutes of inactivity. A native compaction that reduces usage below the limit prevents another request. When enabled, the timer tracks the bound chat’s last activity, successful replies and most recent bridge compaction. On expiry the bridge rechecks bot membership, latest activity including desktop activity, current usage, `working`, and the same turn identity immediately before requesting compaction. Both thresholds must be exceeded. The panel accepts integer values 1–100,000 k and 1–30,000 minutes. Unknown usage cannot fire automatic compaction. A successful command resets the turn count. Only a turn for that bot suspends its check. Read-only commands leave the idle baseline alone. A busy or temporarily unavailable chat retries after a five-minute delay. Automatic checks never send a WeChat message.

The worker checks `conversationCommands` before submitting a bare `/compact`. Orca may treat the string as an ordinary message on unsupported engines. A successful wait plus a matching compact command turn confirms success. The transcript itself may only show a new user entry and omit the post-command state.

## Regression checks

* The CLI parser preserved single and double leading dashes, a flag-shaped message and multiline content at a disposable local socket endpoint. The socket fixture accepted no real chat work.
* Tests hold a turn open while delivering to another bot and answering status requests, check per-bot order and timers, and restart from a persisted ambiguous claim. Transport cases include sockets, child-process cancellation, timeout receipts and array-valued payloads.
* File and media tests cover empty optional fields, hidden ancestors, file safety checks and paragraph-aware splitting. A separate Node process runs the notification CLI with network requests intercepted locally.
* The HTML tests exercise text labels, alias saving, progress control locking during changes, invalid input rollback, background changes during editing, and manual language selection. A separate DOM harness connects the shipped panel script to the real isolated worker.
* The panel reads usage from history and settings from options independently. A fixture starts with a failed options read, then completes a Home turn. The change event refreshes both values, preserves a focused chat selector and rejects a late reply after rebinding. WeChat settings changes trigger a refresh even when usage stays the same. Ordinary log and cursor saves leave the current detail alone.

## Turn updates

The worker creates the optional POSIX listener only while receiving and at least one bot has opted in. The panel saves a single bot ID at a time. The worker merges those keys under the lifecycle lock. It binds each random reference to the current pairing, claimed inbox job, bot, binding, session and original message context. A fallback context can still serve a normal reply. It cannot enable updates. The IPC client passes the host session identity. The owner-only socket protects against other OS users, while processes under the same account remain trusted.

Tests exercise a real CLI process and local socket with simulated iLink delivery. They cover concurrent duplicate and conflict handling, file snapshots, changed bytes, receipt matching, typing refresh, early closure before transcript reads, bounded waits, cancellation during upload, and stale socket recovery. The digest covers normalized text, the attachment basename and its bytes. Regression tests cover cancellation on peer disconnect during file reads, early rejection of new events at the 64-key limit, typing refresh during a network request, and quote caching during the final 1.2-second grace period. A failed or ambiguous event stays reserved. On a hard kill the next listener recovers the stale socket without restoring references. Worker admission and iLink acceptance cannot prove phone delivery or remote ordering.

An isolated macOS desktop loaded the worker with no WeChat account. The 390 × 970 English and Chinese captures in both themes settled with no frame errors. Repeated language and update-setting changes kept the plugin at zero development changes and restarts, with zero terminals before and after the capture sequence. Windows skips the update channel. The normal reply and standalone delivery paths remain available.

## Panel previews

The [light](../assets/shot-1-panel-light.png) and [dark](../assets/shot-2-panel-dark.png) screenshots use the shipped HTML and panel script in an isolated headless Chrome profile. A local fixture supplies theme colors, fictitious bot names, chat bindings, usage and activity. No account or login code was used. The dark preview expands the advanced settings. Panel tests cover automatic language selection, the Simplified Chinese fallback and manual overrides.

## Earlier integration checks on macOS

| Check | Observation |
| --- | --- |
| Native child chat | An isolated desktop profile imported a synthetic bot fixture. The plugin created a side chat in its own folder, with `home=false` and `closed=false`. The panel bound and unbound it. |
| Chat round trips | Dedicated Codex and Antigravity test chats each returned the requested one-word response. Their normal and compact waits returned `done / own / success`. The temporary tabs were closed. Orca retains closed history. |
| Usage | Codex reported 14,710 active tokens and 18,954 after compaction. Antigravity supplied 15,467 estimated input tokens, then explicitly marked usage unknown after compaction. Claude was signed out. Its integration was checked in source and fixtures only. |
| Settings | The synthetic bot changed agent and model and switched effort between low and high. Session Fast was changed to priority and reset to default with readback. The isolated account was signed out of Codex, so the Fast integration test used the installed host’s probed model catalog and the isolated chat’s real session RPC. The bot default stayed unchanged. |
| Panel | HTML event tests cover the controls. A separate DOM harness drove the actual development worker through `plugin dev request`. A hidden desktop captured light and dark shots at 390 px. Both had `themeApplied=true`, settled and no frame errors. |
| QR | Apple Vision recognized PNGs from all ten supported QR versions. It decoded an 89-character iLink login payload from each live panel shot. Live login images were discarded. |
| Lifecycle | The measured plugin run had zero terminals before and after, `devChangeCount=0` and `restarts=0`. Development copies were unloaded after use. |
| Protocol | The QR endpoint was exercised over HTTPS. Login confirmation, verification, expiry, media transfer, cursor replay, quoting, owner filtering and typing were tested with controlled fixtures. No personal account was paired or messaged. |

A current local Orca desktop is required. Remote hosts, Windows, Linux, live WeChat media delivery and the full one-hour elapsed interval have not been verified on devices. Timer tests use controlled activity times. CLI delivery and the final desktop activity check are separate operations, so a person can still submit a turn between them.
