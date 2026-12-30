# Claude Hub

Chat with the Claude Code sessions on your computer from a phone or browser, in real-time two-way sync with the terminal. Does not use Remote Control.

> **Unofficial project.** Not affiliated with, endorsed by or supported by Anthropic. Claude is a trademark of Anthropic.
>
> **Use at your own risk.** Anyone who gets your login link can run commands on your computer. Read [Security](#security) before using `--lan`.

## Requirements

- macOS (the only platform tested)
- Node.js (tested with v24)
- [Claude Code](https://claude.com/claude-code), installed and logged in (tested with 2.1.302)

## Usage

```sh
npm install && npm link   # install the hub command
hub serve --lan           # start the web app, then scan the QR code with your phone
hub                       # open a synced session in the current directory (use instead of claude)
```

Run `hub --help` for all commands.

### Away from home with Tailscale

```sh
hub remote
```

This makes the web app reachable over HTTPS from your own [Tailscale](https://tailscale.com/download) devices, prints a QR code, and keeps the computer awake until you press Ctrl+C. Install Tailscale on the computer and the phone first, and log in to the same account on both. The hub is not exposed to the public internet.

### Away from home with WireGuard, no third-party service

```sh
hub remote --direct
```

This connects the phone straight to your computer. If the WireGuard tools are missing, it offers to install them with [Homebrew](https://brew.sh). It needs macOS, the WireGuard app on the phone, a public IPv4 address at home, and one router rule: forward UDP 51820 to this computer. The first run shows a QR code for the WireGuard app. It asks for your administrator password to open the tunnel, and closes the tunnel when you press Ctrl+C.

- Run `hub remote --direct --pair` to pair a new phone. The old one stops working.
- If your home address changes, update the Endpoint in the WireGuard app. With a dynamic DNS name, pass `--endpoint <hostname>`.
- Your public address is looked up through `checkip.amazonaws.com` unless you pass `--endpoint`.
- The tunnel lets the paired phone reach other services on this computer too, as if it were on your Wi-Fi.

## How it works

- Sessions run with `claude --bg`. The terminal and the web app both `claude attach` to the same process.
- Chat content is read from `~/.claude/projects/**/*.jsonl`. Messages are typed in through a hidden attached terminal.
- Sessions opened with plain `claude` or an IDE are read-only on the web. Once they exit, you can wake them from the web under the same session ID.

## Security

- The token in the login link gives full control of this computer. It is stored in `~/.claude-hub/token`. Delete the file and restart to rotate it, which also signs out existing logins.
- The server listens on localhost only by default. `--lan` is plaintext HTTP, so use it only on Wi-Fi you trust. Away from home, use `hub remote` or `hub remote --direct`. Never expose it directly to the internet.
- Browsers share `localhost` cookies across ports, so another local web server opened in the same browser can receive the hub's login cookie. Avoid opening untrusted local servers in that browser.

## Limitations

- The transcript format, the `claude agents --json` fields and the attach UI may change between Claude Code versions.
- The terminal and the web share one input box. If there is an unsent draft in the terminal, a web message is appended to it.
- The computer cannot be reached while it is asleep.

## License

[MIT](LICENSE)
