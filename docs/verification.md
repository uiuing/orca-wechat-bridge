# Design and verification notes

## Channel context

The reference checkout (Orca 1.4.214, revision `66d8dca1f1`) and the installed desktop (1.4.328) differ. The former contains the Slack bot preamble and turn routing. Its Muse entry is a provider integration with launch and hook handling. Inspection did not find a separate Muse IM style template, or the newer Feishu, Telegram and iMessage connectors in that checkout.

The installed runtime contains the additional connectors. Its common external-message formatting identifies the app, location and sender and labels quoted history. Delivery notes indicate where the final reply goes. Slack has explicit instructions for thread replies, files and cards. Telegram formats the delivered message and Feishu/Lark also handles long replies as files. The iMessage connector participates in the same source-aware delivery path. No common mandatory word count was found.

Orca CLI chat sends accept message text and delivery controls. They have no dedicated per-turn system-instruction flag. Style injection is off by default. When enabled, a compact visible header is the available way to give context while retaining standard send receipts. A template fingerprint controls expansion. First use, a changed template and the first turn after bridge compaction get full text. Following turns get a one-line cue. The effect is scoped in the wording. Prior messages remain part of the chat history, so dedicated side chats are recommended. The separate formatter only processes outbound text. Command turns bypass the template.

The default Chinese text is

> 本轮在微信回复。像给熟悉的同事发消息，先说结论或下一步，用短段和自然的语气。简单的事一两句即可，复杂问题按需展开，保留关键事实、数字、条件与不确定性。比较时按项分行，少用标题、星号和表格。代码保持原样，链接直接写完整网址。用户要收附件时，将可分享文件放入 {{outbox}}，另起一行写 [WECHAT_FILE:文件绝对路径]。

The English default and the exact channel cues live in [format.ts](../src/bridge/format.ts). The outbox placeholder expands locally.

## Transport and identity

* The CLI roster is intersected by ID and name with the local runtime’s `bots.list` records. This provides the local folder and launch defaults. `bot chats` yields unprefixed session IDs with `home` and `closed`. Each delivery validates the saved binding. Other machines, groups, unverified targets and silent Home fallback are excluded.
* A folder launch with `--surface chat` produced a structured session in an isolated test. Orca’s own CLI help documents possible terminal fallback. The bridge uses only `agentSession.create` for a new chat. It supplies the bot folder selector and a fresh operation envelope, then checks the returned ID against the bot’s open, non-Home rows. `bot new-chat` would reset Home and is deliberately unused.
* `agent send` returns a receipt under `result.receipt`. `agent wait` can exit 2 with a normal JSON timeout. The client continues with the same request ID for up to two hours. It passes the original message via `--text=value`, including when the value begins with a dash. Only a successful owned turn is eligible for automatic delivery. For an independently submitted desktop turn or repeated message, the operation ID links the user item, turn and assistant items in the local journal. The client reads the transcript before and after sending and uses the baseline overlap with a unique user anchor if no associated journal answer is available. If the lifecycle row is off the tail page, the client checks `latestTurn` and can follow up to five older pages of 200 journal items. Only a successful matching turn and an assistant message qualify. An ambiguous answer is withheld.
* `agent installed` reports host agent IDs. `agent models` supplies model IDs, effort choices and available service tiers or Fast flags. A signed-out agent may return an empty catalog. The three bot settings go through `bot set` with readback. The tested CLI exposes no Fast flag. For Fast, the worker verifies the bound chat’s live provider and model, uses its current runtime fence with `agentSession.setOption`, and reads `agentSession.options` again. Codex uses the model’s Fast service tier (observed `priority`, reset `default`). Its legacy `fastMode` can stay false while the tier changes. A provider explicitly advertising only a boolean uses `fastMode`.
* The local RPC client follows the native socket transport on the host’s injected profile, with a bounded response and deadline. No profile discovery, remote runtime fallback, settings file edits, terminal operations or agent mail are used.

## Context and compaction

The latest main turn from `agentSession.history` carries `page.latestTurn.turn.contextUsage.used`. A report supplies `usedTokens`. An estimate sums only the last request’s input, cache-read and cache-creation input. A percentage, window capacity, missing field or reset yields no usable count. The estimate follows Orca’s shared context accounting and is shown explicitly as approximate.

Auto-compaction is off by default. When enabled, the timer tracks the bound chat’s last activity, successful replies and most recent bridge compaction. On expiry the bridge rechecks bot membership, latest activity including desktop activity, current usage, `working`, and the same turn identity immediately before requesting compaction. Both thresholds must be exceeded. The panel accepts integer values 1–100,000 k and 1–30,000 minutes. Unknown usage cannot fire automatic compaction. A successful command resets the turn count and prompt fingerprint. Only a turn for that bot suspends its check. Read-only commands leave the idle baseline alone. A busy or temporarily unavailable chat retries after a five-minute delay. Automatic checks never send a WeChat message.

The worker checks `conversationCommands` before submitting a bare `/compact`. Orca may treat the string as an ordinary message on unsupported engines. A successful wait plus a matching compact command turn confirms success. The transcript itself may only show a new user entry and omit the post-command state.

## Regression checks

* The CLI parser preserved single and double leading dashes, a flag-shaped message and multiline content at a disposable local socket endpoint. The socket fixture accepted no real chat work.
* Tests hold a turn open while delivering to another bot and answering status requests, check per-bot order and timers, and restart from a persisted ambiguous claim. Transport cases include sockets, child-process cancellation, timeout receipts and array-valued payloads.
* File and media tests cover empty optional fields, hidden ancestors, file safety checks and paragraph-aware splitting. A separate Node process runs the notification CLI with network requests intercepted locally.
* The HTML tests exercise text labels, the two save buttons, invalid input rollback, background changes during editing, and manual language selection. A separate DOM harness connects the shipped panel script to the real isolated worker.

## Turn updates

The worker creates the optional POSIX listener only while receiving. It binds each random reference to the current pairing, claimed inbox job, bot, binding, session and original message context. A fallback context can still serve a normal reply. It cannot enable updates. The IPC client passes the host session identity. The owner-only socket protects against other OS users, while processes under the same account remain trusted.

Tests exercise a real CLI process and local socket with simulated iLink delivery. They cover concurrent duplicate and conflict handling, file snapshots, changed bytes, receipt matching, typing refresh, early closure before transcript reads, bounded waits, cancellation during upload, and stale socket recovery. They also check that a failed or ambiguous event stays reserved. On a hard kill the next listener recovers the stale socket without restoring references. Worker admission and iLink acceptance cannot prove phone delivery or remote ordering.

An isolated macOS desktop loaded the worker with no WeChat account. The 390 px English and Chinese captures in both themes settled with no frame errors. Repeated language and update-setting changes kept the plugin at zero development changes and restarts, with zero terminals before and after the capture sequence. Windows skips the update channel. The normal reply and standalone delivery paths remain available.

## Checks on macOS

| Check | Observation |
| --- | --- |
| Native child chat | An isolated desktop profile imported a synthetic bot fixture. The plugin created a side chat in its own folder, with `home=false` and `closed=false`. The panel bound and unbound it. |
| Chat round trips | Dedicated Codex and Antigravity test chats each returned the requested one-word response. Their normal and compact waits returned `done / own / success`. The temporary tabs were closed. Orca retains closed history. |
| Usage | Codex reported 14,710 active tokens and 18,954 after compaction. Antigravity supplied 15,467 estimated input tokens, then explicitly marked usage unknown after compaction. Claude was signed out. Its integration was checked in source and fixtures only. |
| Settings | The synthetic bot changed agent and model and switched effort between low and high. Session Fast was changed to priority and reset to default with readback. The isolated account was signed out of Codex, so the Fast integration test used the installed host’s probed model catalog and the isolated chat’s real session RPC. The bot default stayed unchanged. |
| Panel | HTML event tests cover the controls. A separate DOM harness drove the actual development worker through `plugin dev request`. A hidden desktop captured light and dark shots at 390 px. Both had `themeApplied=true`, settled and no frame errors. |
| QR | Apple Vision recognized PNGs from all ten supported QR versions. It decoded an 89-character iLink login payload from each live panel shot. Live login images were discarded. [Light](light.png) and [dark](dark.png) use a harmless example payload and sample data. |
| Lifecycle | The measured plugin run had zero terminals before and after, `devChangeCount=0` and `restarts=0`. Development copies were unloaded after use. |
| Protocol | The QR endpoint was exercised over HTTPS. Login confirmation, verification, expiry, media transfer, cursor replay, quoting, owner filtering and typing were tested with controlled fixtures. No personal account was paired or messaged. |

A current local Orca desktop is required. Remote hosts, Windows, Linux, live WeChat media delivery and the full one-hour elapsed interval have not been verified on devices. Timer tests use controlled activity times. CLI delivery and the final desktop activity check are separate operations, so a person can still submit a turn between them. The bridge withholds shared replies.
