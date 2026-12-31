[简体中文](README.md) | English

![Orca WeChat Bridge](assets/cover.png)

# Orca WeChat Bridge

Talk to multiple local Orca bots from one personal WeChat account. Each bot keeps its own chat, so you can send a screenshot, follow up with a question and get the answer on your phone. The plugin connects directly to iLink and the WeChat CDN. No relay server, build step or third-party runtime packages are needed.

**We strongly recommend the [WeChat Bridge skill](https://github.com/uiuing/orca-wechat-bridge/tree/main/skills/orca-wechat-bridge)** for combining related requests, sharing progress and sending files. Optional [message retention](#message-retention-and-access) lets authorized bots search the bound chat and read long messages in sections. Extra storage is off by default.

```sh
orca plugin install uiuing/orca-wechat-bridge
```

Or open **Settings → Plugins → Install from Git URL** in Orca desktop and enter `https://github.com/uiuing/orca-wechat-bridge`. Check the publisher, repository and permissions. If the CLI requests approval, run the exact command it prints after reviewing the grants. To develop from a source checkout, run `orca plugin dev load . --json` at the project root.

## First connection

1. Use Orca desktop 1.4.328 or later with the Orca CLI on the worker’s PATH, a signed-in chat agent and at least one local bot.
2. Open **微信** (WeChat) in the sidebar. Pick a bot and press **New chat**, or choose an existing open chat and press **Bind**. The first bound bot becomes the default. **Advanced → Allow binding Home chat** makes Home selectable. Disabling it removes Home bindings.
3. Press **Connect**, scan with your own WeChat and confirm on your phone. Enter a verification code if requested. Send `/status` to check the binding.
4. **Highly recommended.** [Install the skill for this bot](#install-the-skill-for-one-bot), then grant progress or read access separately if needed.

The panel follows Orca’s theme and language. Select English or Simplified Chinese manually at any time. When the host supplies no locale, the default is Simplified Chinese.

| Binding and skill setup | Retention and access |
| --- | --- |
| ![Light panel with the bound chat and installation instructions](assets/shot-1-panel-light.png) | ![Dark panel showing the retention period and access for the selected bot](assets/shot-2-panel-dark.png) |

Both screenshots show the actual panel with fictional bots and sample data.

### Install the skill for one bot

Select the bot under **Bots and chats**, click **Copy instructions**, check the name and send both lines to an AI with permission to install the skill for that bot alone. Global settings stay unchanged. Copying does not install anything. Basic messaging works without the skill. The panel uses the same two-line request in both languages.

```text
请给「Demo Bot」Bot 安装微信桥接 Skill，装好后帮我确认是否生效。
https://github.com/uiuing/orca-wechat-bridge/tree/main/skills/orca-wechat-bridge
```

If no bot is selected, choose one first or replace the text inside 「」 with the exact bot name.

```text
请给「请替换为目标 Bot 名称」Bot 安装微信桥接 Skill，装好后帮我确认是否生效。
https://github.com/uiuing/orca-wechat-bridge/tree/main/skills/orca-wechat-bridge
```

Confirm the exact target before installing the [skill folder](skills/orca-wechat-bridge/) under that bot's home as `skills/orca-wechat-bridge/SKILL.md`. Preserve any custom version and compare changes before updating. A plugin upgrade does not update a separately installed skill.

Verify that the target bot lists `orca-wechat-bridge`, using a new session if needed. Do not send a test message. The panel cannot verify installation. Installation grants no permission to send messages, publish progress or read history.

## Message retention and access

1. After pairing, choose 3, 7 (recommended), 14 or 30 days under **Message retention**, or select **Custom duration…**, enter 1–365 whole days and click **Apply**. This applies to new messages across the current pairing's bound chats.
2. Select a bot and its bound chat, then turn on **Allow access to retained messages**. This separate permission defaults to off. Only an active WeChat turn for that bot and chat may query the records. Changing or removing the binding revokes access and retires its records. Unlinking or pairing again resets retention and grants.
3. Choose a shorter duration or **No extra copies** and confirm removal. Expired entries become inaccessible immediately. Files are cleaned up in batches. Disabling retention revokes all read grants. Extending or re-enabling it cannot restore removed records.

Local plaintext records include attributable incoming and outgoing text, voice transcripts, progress, message order and reply associations. Only attachment types and available sizes are kept. Retention never copies or removes the original files. Standalone sends, system command receipts and unassigned messages stay out of bot history. The quote cache (128 IDs), deduplication (1,024 entries), activity log (40 entries) and pending queue remain independent.

The body limit is 1 MiB per record. Larger messages retain metadata only. Across all bindings, the 64 MiB limit can evict older records before their scheduled expiry. The rolling window uses message time or first receipt when a reliable timestamp is unavailable. Cleanup resumes on startup. Low space, unsafe permissions and damaged files can cause gaps. Check **Activity**. Retrieved text may reach your model provider.

Ask the bot in plain language to locate a keyword or read a long message. The [read-only CLI](skills/orca-wechat-bridge/SKILL.md#look-up-retained-messages) supports paginated summaries, case-insensitive substring matching and reading by ID and offset. It requires Node.js 22.18 or newer, the original session identity and a supported local POSIX socket under the same OS user. History queries are unavailable on Windows.

## How messages travel

**The bridge keeps system diagnostics out of WeChat.** You see the bot’s replies, attachments and proactive messages, plus receipts and usage hints for slash commands you send. Check **Activity** in the Orca panel for missing bindings, timeouts, ambiguous replies and transfer failures. An expired login also triggers a desktop notification.

![WeChat exchanges messages with independent local Orca bots through the iLink worker](assets/architecture.png)

Each bot has an independent queue. Send `@Demo Bot hello` to address one message, or `/use Demo Bot` to change the default. The bridge groups rapid messages, tries live follow-ups through `--now`, checks replies across background agent mail and delivers text groups in order. Optional per-turn progress uses local IPC with deduplication. Idle compaction keeps a busy chat usable without changing its binding.

Keep Orca running. **Finish current & stop** stops receiving immediately and finishes all accepted messages, including any already queued. **Stop** cancels local waits and typing. A turn already accepted by Orca can still finish there. **Unlink** clears local pairing, bindings and preferences. Remove downloaded files separately. To remove the development plugin, run `orca plugin dev unload . --json`.

## Commands

| Message | Effect |
| --- | --- |
| `/bots` | List local bots, aliases, defaults and bindings. |
| `/use Demo Bot` | Set a default. Names can contain spaces. |
| `@Demo Bot hello` | Route one message to another bot. Aliases precede full names. Within each group the longest case-insensitive boundary match wins. |
| `/status` | Show the current binding, model settings and context usage. |
| `/new` | Bind a new side chat. Old chats remain in Orca. |
| `/continue` | Confirm the current binding. |
| `/agent` | List or change the bot’s chat engine. |
| `/model` | List or change its default model. |
| `/effort` | List or change its reasoning effort. |
| `/fast` | Inspect or change Fast mode for the bound chat. |
| `/compact` | Request native compaction in the bound idle chat, independent of automatic thresholds. |
| `/help` | List commands. |

Send a settings command alone for the available choices, then append a listed value, e.g. `@Demo Bot /effort high`. In **Aliases**, add one `alias = full bot name` per line.

Agent, model and effort update the bot’s **global Orca defaults**, including on the desktop. The bridge verifies each change through readback. Bots may also use those defaults for automations. A matching open chat can pick them up on the next turn. Start a new chat with `/new` after switching agents. Existing overrides may also require a new chat. Fast changes **only the bound chat** for the next turn. Availability depends on the selected agent, model and host. Fast may increase usage. The bridge never edits provider config files or global hooks.

## Conversation behavior

* A bot keeps the same chat until you change the binding. Use **New chat** or `/new` to start fresh, and `/continue` to confirm the current chat.
* A quote travels with its message. The bot gets the selected passage first, then falls back to inline text, a voice transcript or filename, the local cache, and finally the title. An unresolved quote appears as `> [Quoted message]` in English. Quoted commands never trigger bridge actions.
* **Advanced → Auto-compact when idle** is **on by default**. When enabled, each successful WeChat exchange schedules a silent background check for that bot. The current context must exceed **250,000 tokens** and inactivity must exceed **60 minutes**. In the panel, 250 with the fixed **k** suffix means 250,000. Both limits are strict. A busy chat or temporary host error defers the check for five minutes. Compaction requires an idle chat with new activity since the last compaction. Unknown usage or a native compaction that already brought usage down to or below the limit skips the request. Automatic checks write only to panel activity. Only manual `/compact` sends a WeChat confirmation. Earlier history, cumulative billing and window size never stand in for current usage. Approximate input counts are marked ≈.
* **Simplify Markdown** is **on by default**. It converts headings, emphasis and simple pipe tables to readable text while protecting links and fenced code. It affects only replies sent to WeChat. The bridge never adds style instructions to a bot’s input.
* Upgrades preserve explicit compaction choices, including off. The worker ignores obsolete style, automatic chat replacement and global progress settings. Only explicit per-bot progress choices carry over.
* The worker long-polls iLink for up to 35 seconds. A durable cursor and owner-only queue survive restarts. Ambiguous interrupted work is flagged and withheld from automatic resubmission. Different bots run independently. Turns for one bot stay ordered and read-only commands can run during a turn. The bridge waits up to two hours per submission in segments of at most five minutes. A timeout ends the local wait and leaves the Orca turn intact. An idle bridge runs no CLI polling or terminal sessions. Opening or refreshing the panel requests current catalogs.

## Consecutive messages

The bridge groups consecutive messages to one bot in receive order. It waits for 500 ms of quiet after text or 800 ms after media alone, up to 2.5 seconds from the first message. A slash command or a change of destination ends the current group. Read commands and messages to another bot leave running turns open to later follow-ups. Write commands and unrecognized slash commands close follow-ups for their bot. Changing the default with `/use` closes them for the old and new defaults. **Finish current & stop** skips the delay. **Stop** keeps unclaimed messages for the next start.

During a bridge turn, the worker collects follow-ups for 500 ms and tries `agent send --now` after saving attachments. A confirmed bridge follow-up shares one final reply using the latest valid reply context. When a WeChat message shares a turn with Orca agent mail or system events, the bridge verifies the message and its final reply. A separate turn gets its own reply. If desktop input intervenes in the shared turn or ownership is uncertain, the bridge withholds the affected reply and logs the reason in Orca.

A confirmed refusal before placement can return to the queue. An unproven or contradictory result is withheld to avoid repeating work. With history permission, the bot can combine current message IDs with earlier pending requests. A correction replaces only the affected requirement. Keep other topics open, prioritize stops and never treat historical material as fresh authorization. Separate host turns still require separate attribution.

## Final replies

The bot decides where to split. Even a multi-paragraph reply stays in one message through 1,800 Unicode code points. A standalone `[WECHAT_SPLIT]` line outside fenced code requests a break in short or long replies. Extra sections beyond four groups fold into the last group.

The first message goes out immediately. Later groups pause for 0–2 seconds based on context and the length of the next message. Technical replies get shorter pauses. Urgent messages and acknowledgments skip the delay. New input or **Finish current & stop** ends the wait without reordering the remaining messages.

Place each `[WECHAT_FILE:absolute path]` line where its file belongs. A file between two pieces of text forces a break even in short replies. The bridge finishes progress delivery before sending the final parts in order and sends each path once per turn. WeChat’s 1,800-point limit can require additional messages. An indivisible link, command or code block longer than that travels as a UTF-8 text attachment.

## Attachments and progress

Incoming attachments are decrypted into the private `inbox` directory. The local agent receives their paths. Incoming voice uses the transcript supplied by WeChat. A file is limited to 32 MiB. Place outgoing deliverables under `~/Downloads/WeChat Outbox/`. Use a standalone line with `[WECHAT_FILE:absolute path]` in a bot’s final response. The bridge removes the marker, checks the path and uploads the file. The outbox is a **sharing boundary**. Keep it free of unrelated or confidential files.

### Updates during a turn

Progress is **off by default for every bot**. In **Bots and chats**, select a bot and turn on **Allow turn progress updates**. Give it the [skill](skills/orca-wechat-bridge/SKILL.md) and specify when updates are authorized. Choices in `progressUpdates.bots` are keyed by bot ID and survive manual chat changes. Turning off the last enabled bot closes the local listener.

While listening, the worker adds a visible, random `WECHAT_PROGRESS` reference only to eligible turns with their own WeChat reply context. This is a routing hint. It grants no permission. Use only the current header and the original host session. The CLI requires a matching `ORCA_AGENT_SESSION_ID` or `ORCA_SESSION_ID`. Never supply an identity manually.

```sh
node bin/orca-wechat-bridge.mjs --progress '<ref>' --event step-1 --text '1/5 checked.'
```

Each event accepts short text (up to 600 Unicode code points), one outbox file, or text with a single image. Use a stable key of 1–64 ASCII letters, digits, dots, underscores or hyphens, starting with a letter or digit. The worker keeps up to 64 events per turn and 32 MiB of queued and active files. JSON status `accepted` or `duplicate` exits zero and only confirms local admission. Changing text, attachment name or file bytes under the same key returns `conflict`. A stale reference returns `closed`. Invalid input returns `rejected`. Never retry by changing keys or using the standalone command.

On POSIX the private state directory must be 0700 and the local `p.sock` is 0600. Use a short path (103 bytes maximum including the socket name). Windows and unsupported paths skip updates and retain final replies. Processes running as the same OS user share this trust boundary. The reference expires after at most two hours. Completion, cancellation, failure, drain, stop, expiry or binding changes discard pending updates. A send in flight gets up to 1.2 seconds to settle. The bridge cannot recall a request already accepted by WeChat or guarantee phone delivery order. Leave the final answer to the bridge and submit each attachment only once.

### Standalone delivery

Both CLI modes require Node.js 22.18 or later. To send a standalone message to the paired owner from a source checkout, run

```sh
node bin/orca-wechat-bridge.mjs --text 'The export is ready.'
node bin/orca-wechat-bridge.mjs --file "$HOME/Downloads/WeChat Outbox/report.pdf"
```

The CLI shares the worker’s protocol, safety checks and most recent WeChat context. A valid pairing and a usable WeChat reply window are required. Delivery remains subject to WeChat limits. The CLI can send even when receiving is paused. Avoid concurrent bridge instances for one account.

On supported POSIX systems, the receiving worker uses a private `q.sock` (0600) to cache standalone text for quotes. Each chunk with a valid receipt ID counts separately. The cache holds up to 128 entries of 4,000 UTF-16 code units each, in memory only. Stopping reception, restarting or pairing again clears it. A missing ID or unavailable socket can leave a quote unresolved without affecting delivery.

## Trust and data

| Orca capability | Purpose |
| --- | --- |
| `storage:own` | Cache the host locale. |
| `settings:own` | Read the private state directory setting. |
| `notifications:show` | Notify the desktop when pairing expires. |

The plugin runs as a **trusted worker** with the local OS user’s Node.js privileges, including filesystem and network access. The local CLI and a restricted set of local desktop RPCs handle bot and session operations. The latter use the profile supplied by Orca and can change across releases. Failures do not trigger a terminal fallback.

Only the paired WeChat user’s direct messages are accepted. That person can invoke whatever the chosen agent is allowed to do. Review the bot’s own permissions before pairing. Login redirects accept only HTTPS subdomains of `weixin.qq.com` and carry no bearer token. Authenticated requests use `ilinkai.weixin.qq.com` and encrypted media use `novac2c.cdn.weixin.qq.com/c2c`. AES-128-ECB is the iLink media format. Your configured agent provider still receives the bridged content.

Local state defaults to `~/.orca-wechat-bridge/` (0700 on POSIX). The atomic `state.json` (0600) contains plaintext credentials, cursor, queued messages, recent quote text, bot choices, settings and recent activity. Downloaded files are retained for the owner to manage. Protect the directory and backups. Use a private absolute `stateDir` in plugin settings and restart the worker to change locations. For progress and standalone sends, pass the same path with `--state-dir`. History queries do not take paths. Protect the separate plaintext `history/` folder and its backups. Processes sharing the same OS user remain trusted. Windows users should restrict directory ACLs to their account and expose a native `orca.exe` on the worker’s PATH. The worker does not run `.cmd` or `.bat` wrappers. Existing saved preferences survive upgrades. Missing settings take their current defaults.

## Frequently asked questions

**Why can’t my bot read messages after I copy the instructions?** Send both lines to an AI with permission to install them. Verify recognition, retention, the current binding, its access grant and the active turn. If clipboard access is blocked, copy the selected text manually.

**Does pending mean no answer was sent?** It means coverage is unconfirmed. Check candidate replies first. API acceptance does not indicate phone delivery or reading. Do not retry uncertain sends blindly.

**Does disabling retention erase Orca conversations?** No. Only the extra history under `history/` is removed. The queue, credentials, quote cache, original files, Orca transcripts and backups are separate.

## Changes in 0.2.0

Optional message retention, per-binding read access, search, long-message retrieval, cross-turn reply tracking and per-bot skill guidance are new. Unproven follow-ups no longer retry automatically. Existing preferences remain intact. Retention and read grants start off.

## Development

| Directory | Responsibilities |
| --- | --- |
| [src/bridge](src/bridge) | Routing, queues, follow-ups, progress, reply delivery and local state |
| [src/orca](src/orca) | Local CLI, session RPC, receipts and reply verification |
| [src/ilink](src/ilink) | WeChat login, polling, media and text transport |
| [panel](panel) | HTML panel with theme and language support |
| [bin](bin) | Progress, standalone delivery and read-only queries |
| [skills](skills) | Independently installable WeChat Bridge skill |

```sh
orca plugin validate .
orca plugin inspect . --json
orca plugin check .
orca plugin test .
orca plugin types .
tools=$(mktemp -d)
npm install --prefix "$tools" --no-save --no-package-lock --ignore-scripts typescript@5 @types/node@22
"$tools/node_modules/.bin/tsc" -p . --strict --noEmit --typeRoots "$PWD/.orca/types,$tools/node_modules/@types"
rm -rf "$tools"
```

The tests use fixtures and private temporary directories. Development mode loads subsequent edits. See the [verification notes](docs/verification.md) for platform coverage and limitations.

[MIT](LICENSE) © 2026 uiuing
