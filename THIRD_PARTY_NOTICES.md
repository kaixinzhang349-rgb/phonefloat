# Third-party notices

PhoneFloat's own code (server, web console, Android client, tools, docs) is licensed
under the MIT License (see `LICENSE`).

The following third-party components are used at build/runtime or optionally:

| Component | Where used | License / notes |
| --- | --- | --- |
| OkHttp 4.12.0 (Square) | Android client (`android/app/build.gradle.kts`) | Apache License 2.0 — https://square.github.io/okhttp/ |
| Kotlin stdlib / Android Gradle Plugin / Gradle | Android build only (not redistributed by this repo) | Apache License 2.0 |
| Node.js | Runtime host for `server.mjs` (not bundled) | MIT-style Node.js license |

Optional external tools (NOT included in this repository, connected by URL/iframe):

- **scrcpy / ws-scrcpy / ws-scrcpy-web** — optional screen mirroring used only when you
  enter its URL in the console's embed box. Their licenses and terms are their own.
- **frp / rathole / Cloudflare Tunnel / Tailscale / Nginx** — deployment examples only;
  no code is bundled.

No GPL/AGPL code is copied into this repository. Browser features used (WebSocket,
Document Picture-in-Picture) are platform APIs, not bundled libraries.
