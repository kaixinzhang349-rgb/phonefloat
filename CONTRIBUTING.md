# Contributing to PhoneFloat

Thanks for taking a look. PhoneFloat is intentionally small: a zero-dependency Node server,
a plain browser console, and one minimal Android app. Contributions that make it more
reliable, safer or easier to self-host are welcome.

## Repository layout

| Path | What it is |
| --- | --- |
| `server.mjs` | HTTP + hand-written WebSocket server. Three transports: `device` (phone app over internet), `adb` (local), `mock` (demo). |
| `web/` | Console: `app.js` (v1 interactions, PiP, boss key, `window.PF` bridge) + `office.js` (devices, automation, macros, access tabs). Plain JS, no build step, no CDN. |
| `android/` | Android client (Kotlin, AGP 8.5, minSdk 26, OkHttp). Currently **not compiled/tested on a real device in this workspace**. |
| `tools/` | `sim-phone.mjs` (virtual phone), `device-test.mjs`, `ui-v2-test.mjs`, `smoke.mjs` — all zero-dependency. |
| `docs/` | `方案梳理.md` (design rationale, threat/transport comparisons), `功能矩阵.md` (features × personas). |
| `deploy/` | Reference configs for Nginx, frps/frpc, Docker Compose. |

## Development

Requirements: Node.js >= 18 (22 recommended) and a Chromium-based browser for UI tests.

```bash
node server.mjs                 # http://127.0.0.1:5173 (mock backend)
node tools/device-test.mjs      # server + protocol integration tests (40 checks)
node tools/ui-v2-test.mjs       # headless Chrome + simulated phone (35 checks, incl. iPhone emulation)
# with server.mjs already running in another terminal:
node tools/smoke.mjs            # legacy console / PiP / boss-key (18 checks)
```

All three test scripts spawn their own server (except `smoke.mjs`, which expects the default
`127.0.0.1:5173`); they use temporary data directories and do not touch `data/config.json`.

### Android app

Use Android Studio (Ladybug or newer, JDK 17) to open `android/`. Build → Build APK(s), or:

```bash
cd android
gradle wrapper && ./gradlew assembleDebug
```

The debug APK lands in `android/app/build/outputs/apk/debug/`. No `local.properties`
is committed; Android Studio will create it. Building the APK / real-device testing is the
highest-value contribution right now (reports of OEM keep-alive quirks and Android 13+
restricted-settings paths are very welcome).

## Ground rules

- **Keep `server.mjs` zero-dependency.** Hand-written WebSocket framing stays; do not pull
  in a framework. Node core only.
- **No external CDNs or trackers in `web/`.** Fonts are system fonts; all icons are inline SVG.
- **Protocol compatibility**: existing browser `/ws` commands (`swipe`, `tap`, `back`, `home`,
  `volume`, `setVolume`, `mute`) and the device protocol (`cmd`/`ack` with numeric `id`,
  `hello`, `pong`, `volume`) must keep working. Add new messages rather than renaming.
- **Security defaults matter**: keep `HOST=127.0.0.1` default; never add a public-management
  bypass; never log raw tokens or pairing codes. New public routes need an explicit threat
  model discussion in the PR.
- **No GPL/AGPL code.** By submitting a PR you agree your contribution is licensed under MIT.
- **UI**: keep the existing dark console style, Chinese copy (English strings can follow
  later), and make sure `node tools/ui-v2-test.mjs` + `node tools/smoke.mjs` still pass.
  If you change DOM ids used by the tests, update the tests.
- **Accessibility**: phone app actions stay on the whitelist; do not add screenshot reading,
  notification reading, shell execution or arbitrary text input without a separate design
  discussion.

## Good first issues / roadmap

- Compile the Android app and record a real-device demo (GIF) — top priority for a release.
- Macros: edit/reorder, per-macro enable, scheduled triggers (cron-like).
- HTTP API: additional status fields / webhook events; optional per-token scopes.
- Android: quick-settings tile for the foreground service, localisation, OEM keep-alive guide.
- Deployment: Docker image publishing, Helm/compose examples, Tailscale setup guide.
- English UI for the console.

## Reporting bugs

Open an issue with: OS + browser version, phone model + Android ROM, backend mode
(`mock`/`device`/`adb`), what you did, what happened, and relevant lines from the event log
(redact tokens/pairing codes/public IPs). Security issues go through `SECURITY.md`, not the
issue tracker.
