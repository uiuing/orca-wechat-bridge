---
name: orca-wechat-bridge
description: Send an explicitly requested WeChat update or attachment to the locally paired owner through the installed Orca WeChat Bridge.
---

Use only when the owner requested a WeChat delivery. Check the intended content, avoid secrets, and keep progress updates brief. The CLI cannot choose a recipient. It uses the account previously paired in the panel.

From the plugin root, run Node.js 22.18 or newer.

```sh
node bin/orca-wechat-bridge.mjs --text 'The report is ready.'
node bin/orca-wechat-bridge.mjs --file "$HOME/Downloads/WeChat Outbox/report.pdf"
```

Use `--state-dir` only if the owner configured a dedicated private directory. Do not inspect or print the state file. Put only intended deliverables in the outbox. Never move credentials, private keys or hidden files there. A file can be at most 32 MiB. If the owner asks for a file in an active bridge conversation, an independent line containing `[WECHAT_FILE:absolute path]` in the final reply is sufficient. Choose one delivery method per attachment.

Exit code zero means the API accepted the request. A timeout may be ambiguous. Check with the owner before repeating delivery. If pairing expired, direct the owner to scan again in the WeChat panel.
