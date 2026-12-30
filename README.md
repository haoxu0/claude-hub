# Claude Hub

Chat with the Claude Code sessions on your computer from a phone or browser, in real-time two-way sync with the terminal. Does not use Remote Control.

```sh
npm install && npm link   # install the hub command
hub serve --lan           # start the web app, then scan the QR code with your phone
hub                       # open a synced session in the current directory (use instead of claude)
```

Run `hub --help` for all commands.

## How it works

- Sessions run with `claude --bg`. The terminal and the web app both `claude attach` to the same process.
- Chat content is read from `~/.claude/projects/**/*.jsonl`. Messages are typed in through a hidden attached terminal.
- Sessions opened with plain `claude` or an IDE are read-only on the web. Once they exit, you can wake them from the web under the same session ID.

## Security

- The token in the login link gives full control of this computer. It is stored in `~/.claude-hub/token`. Delete the file and restart to rotate it, which also signs out existing logins.
- The server listens on localhost only by default. `--lan` is plaintext HTTP, so use it only on Wi-Fi you trust. Away from home, use an encrypted network such as Tailscale. Never expose it directly to the internet.

## Limitations

- The transcript format, the `claude agents --json` fields and the attach UI may change between Claude Code versions.
- The terminal and the web share one input box. If there is an unsent draft in the terminal, a web message is appended to it.
- The computer cannot be reached while it is asleep.
