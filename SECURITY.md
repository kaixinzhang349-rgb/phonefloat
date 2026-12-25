# Security Policy

## Supported versions

Security fixes target the latest release on the default branch (currently **0.2.x**).

## Reporting a vulnerability

Please **do not** open a public issue for a vulnerability. After the repository is
published, use GitHub's **Security → Report a vulnerability** (private advisories)
or contact the maintainer privately. Include:

- affected version / commit;
- a minimal reproduction (redact tokens, pairing codes and public IPs);
- impact and any suggested fix.

Best-effort acknowledgement within 72 hours.

## Threat model and deployment rules

PhoneFloat is a **single-user, self-hosted** tool. Its management surface is intentionally
minimal and **not multi-tenant**.

1. **The local management surface is not authenticated.** `/`, `/ws`, `/api/command`,
   `/api/status`, `/health`, `/api/pair` and `/device` all listen on `127.0.0.1:5173`
   by default. The browser console at `/` (and its `/ws`) can send commands and read
   the API token. **Never expose `/`, `/ws`, `/api/command` or `/api/status` to the
   public internet or to an untrusted LAN.**
2. **Public ingress must whitelist exactly two paths:** `POST /api/pair` and the
   WebSocket `/device` (plus its TLS handshake). The sample `deploy/nginx-phonefloat.conf`
   returns `403` for everything else. When using frp, set `proxyBindAddr = "127.0.0.1"`
   and firewall the mapped port (e.g. 7010) so it is only reachable from the reverse proxy.
   Forwarding raw port `5173` publicly is a misconfiguration with the same effect as
   exposing your keyboard.
3. **Pairing code**: 6 digits, valid for 10 minutes, rotated after each successful pair,
   at most 8 failed attempts per minute globally (`429` afterwards). This is a light
   anti-abuse guard for personal use, not enterprise authentication. In hostile networks,
   put `/api/pair` behind your own access layer (VPN / zero-trust / IP allowlist) or pair
   while temporarily exposing the port, then close it. `PAIR_CODE` env is for local tests
   only — it never expires, so do not use a weak code with public exposure.
4. **Tokens**:
   - Device tokens (`pfd_…`, 24 random bytes) are stored **only as SHA-256 hashes** in
     `data/config.json`; the raw token exists only on the paired phone and in transit
     over TLS. Removing a device in the console invalidates its token immediately.
   - The HTTP API token (`pf_…`) is stored in plaintext in `data/config.json` because the
     server compares against it. Protect that file (OS permissions / container volume);
     rotate by deleting `apiToken` and restarting (device pairings are unaffected).
   - The API token and pairing code are sent to **local** browser clients over `/ws`;
     another reason not to expose `/ws`.
5. **Transport encryption**: terminate TLS (`https`/`wss`) at your own reverse proxy with a
   real certificate (e.g. Let's Encrypt). The relay/VPS and reverse proxy can see
   plaintext after TLS termination. If that is unacceptable, use a private overlay
   (Tailscale / WireGuard) instead of a public VPS/relay.
6. **Phone app**: Android's AccessibilityService is powerful by design. This app only
   implements a fixed allowlist of actions (swipe, tap, back, home, volume) with
   `canRetrieveWindowContent=false`; it does not take screenshots, read notifications,
   read the clipboard or upload data. Only install an APK you built from this source
   (or one you trust). Android 13+ sideloading requires enabling "Allow restricted
   settings" for the accessibility toggle.
7. **Denial of service**: `server.mjs` is a single process with no per-user quotas. Malformed
   messages are size-limited; do not expose it to untrusted users. A flooded `/device` or
   `/api/pair` can consume CPU or fill `data/config.json`; rate limiting is basic.
8. **Data at rest**: `data/config.json` contains device names, token hashes, macros,
   public URL and the API token. Backups of that folder should be treated as sensitive.
   There is no audit log beyond the in-memory browser event log (10 entries, lost on restart).
9. **Not provided**: end-to-end encryption beyond the TLS hop at your ingress, multi-user
   accounts, RBAC, tamper-evident logs, automatic key rotation, CSRF protections for a
   public management UI (there is no public management UI by design).

## Responsible use

- Use PhoneFloat only on phones and computers you own or are explicitly authorized to control.
- Many employers restrict personal devices, remote-control software, accessibility-based
  automation or network tunneling on company equipment. Check your organization's policy
  before installing anything. The authors do not condone using it to bypass security
  controls or to violate company rules.
- The "低干扰 / 老板键" features are local display helpers; they do not hide traffic from
  network monitoring or endpoint agents. Traffic from the PC to your relay is still visible
  to that network.
