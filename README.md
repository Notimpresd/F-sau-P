# F sau Punct — V3 Design + V4 Secure Multiplayer

This project contains the upgraded browser client and a Node.js WebSocket server.

## What's included

### V3 — interface and experience
- Pastel, Ocean and Dark themes.
- Master sound-volume control.
- Optional vibration feedback on supported mobile devices.
- Reduced-motion setting.
- Settings persist in local storage.
- Random codes use `crypto.getRandomValues()` when available.
- Existing typing indicators, sounds, chat, reactions, notepad, bot and local two-player modes are retained.

### V4 — authoritative multiplayer server
- Online rooms use a same-origin WebSocket endpoint at `/ws` when the game is served by this project.
- The server generates player and room IDs and issues per-seat resume tokens.
- Secret codes are stored on the server and are never included in public room state. A player receives only their own secret.
- The server validates secret codes and guesses, calculates P/F, enforces turns, computes winners and updates scores.
- Repeated move action IDs are acknowledged without applying the move twice.
- Reconnection can resume a seat during the configured grace period.
- Spectators receive public game state without secrets.
- Chat, typing indicators, reactions and lobby messages are relayed through the server.
- Basic origin validation, payload limits, per-connection rate limiting and WebSocket heartbeat are included.

## Run locally

Requires Node.js 20+.

```bash
npm install
npm start
```

Open `http://localhost:3000` in two separate browser profiles on the same computer. The web client automatically uses the same-origin WebSocket endpoint when served from this Node server.

### Test with a phone or another computer on your Wi-Fi

1. Start the server on the computer that contains this project.
2. Find that computer's IPv4 address with `ipconfig` on Windows.
3. On both devices, open `http://<COMPUTER-IP>:3000` (for example, `http://192.168.1.25:3000`).
4. Allow Node.js through Windows Firewall on a **Private network** if prompted.

The `start-windows.bat` helper installs the dependency (if needed) and starts the server on Windows. The `public/index.html` file can also be opened directly with `file://`; in that case the older public-MQTT path is used for compatibility. For V4 online rooms, serve the page through this backend.

## Deploy behind HTTPS

Deploy the Node process behind a reverse proxy that supports WebSocket upgrades. Serve the page and `/ws` from the same HTTPS origin. The browser then selects `wss://your-domain/ws` automatically.

Set `ALLOWED_ORIGINS` to the exact public origin(s), for example:

```bash
ALLOWED_ORIGINS=https://game.example.com
```

Do not expose the Node port directly to the public internet without TLS termination, firewalling and an appropriate deployment configuration. Use a process manager (systemd, Docker, PM2, or the hosting platform's process runner) for production restarts and logs.

## Important operational limits

- Room state is held in server memory. Restarting the process closes active rooms. Add Redis or a database before running multiple server instances or requiring durable match history.
- Resume tokens are bearer credentials. They are stored in browser local storage so a player can reconnect; protect the player's device and serve only over HTTPS in production.
- This implementation is server-authoritative for secret validation, P/F scoring, turn order and winners, but it is not a full competitive anti-cheat system. Add authentication, account ownership, persistent storage, moderation, telemetry and stronger abuse controls before a public ranked release.
- Lobby online status and room lists are periodically broadcast; tune intervals and rate limits based on expected player count.
- The client keeps a compatibility MQTT path only when no server URL is configured (for example, opening the HTML directly). Do not use that compatibility path for a security-sensitive public release.

## Run the checks

```bash
npm test
npm run check
```

The automated tests cover inline client syntax, duplicate HTML IDs, code validation, P/F scoring and the starter/last-chance win-draw rules.

## Useful endpoints

- `GET /health` — basic process health and counts.
- `GET /` — browser game.
- `WS /ws` — realtime messages tied to per-seat resume tokens.
