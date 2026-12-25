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

1. **Management surface stays on loopback.** By default `127.0.0.1:5173` serves the
   management plane. `/api/*` management endpoints require the API token
   (`x-api-token` or Bearer); `/ws` requires a one-time short-lived ticket (from
   `POST /api/ws-ticket`) or the API token header, plus same-origin `Origin` check
   for browser origins. The static page `/` itself has no login page — **still never
   expose `/`, `/ws` or management `/api/*` to the public internet or an untrusted LAN.**
   For LAN phone pairing (`Local Direct` prep), use the separate **device-plane listener**
   (`DEVICE_HOST` = specific local RFC1918 NIC IPv4, `DEVICE_PORT`): it never binds
   `0.0.0.0`, refuses to start on non-local/public IPs, and serves **only**
   `POST /api/pair`, `/device` and a minimal `GET /health` (`/ws` and management APIs are rejected).
2. **Public ingress must whitelist exactly two paths:** `POST /api/pair` and the
   WebSocket `/device` (plus its TLS handshake). The sample `deploy/nginx-phonefloat.conf`
   returns `403` for everything else. When using frp, set `proxyBindAddr = "127.0.0.1"`
   and firewall the mapped port (e.g. 7010) so it is only reachable from the reverse proxy.
   Forwarding raw port `5173` publicly is a misconfiguration with the same effect as
   exposing your keyboard.
3. **Pairing code**: 6 digits, valid for 10 minutes, rotated after each successful pair,
   at most 8 failed attempts per minute **per client IP bucket** (`429` afterwards).
   When behind a trusted reverse proxy, set `TRUST_PROXY=1` so `X-Real-IP` is used for
   rate-limit/audit IP attribution. `PAIR_CODE` env is for local isolated tests
   only — it never expires and bypasses rotation, so never use it in production.
4. **Tokens**:
   - Device tokens (`pfd_…`, 24 random bytes) are stored **only as SHA-256 hashes** in
     `data/config.json`; the raw token exists only on the paired phone and in transit
     over TLS. Removing a device in the console invalidates its token immediately
     (subsequent `/device` handshakes return HTTP 401). New Android builds prefer
     `Authorization: Bearer` over `/device` so tokens do not appear in URL query logs;
     `?token=` remains supported for legacy clients.
   - The HTTP API token (`pf_…`) is stored in plaintext in `data/config.json` because the
     server compares against it. Protect that file (OS permissions / container volume);
     rotate via `POST /api/token/rotate` (or WS `rotateApiToken`), or delete `apiToken` and
     restart (old token stops working immediately; device pairings are unaffected).
   - Over an authenticated `/ws` connection the server still includes `apiToken` and
     `pairCode` in `hello` for the management UI; another reason `/ws` must never be public.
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
7. **Denial of service**: local Node runs in a single process. HTTP JSON bodies are
   size-limited (4–8 KB), and inbound WebSocket frames and fragmented messages are limited
   (default **64 KB**, close `1009`; frame headers are checked before payload buffering),
   with strict client `mask`/`RSV`/control-frame validation and a 1 MB queued-write
   slow-consumer cutoff. There are still no per-user API command quotas (full command
   rate limiting is scheduled for stage F) — do not expose management endpoints publicly.
8. **Data at rest and audit log**: `data/config.json` contains device names, token hashes,
   macros, public URL and the API token, and `config.json.bak` holds the previous snapshot;
   back up the whole data directory as sensitive. Operational events are persisted to
   `<DATA_DIR>/audit.jsonl` (JSON lines, sensitive keys/URL userinfo redacted, rotated at
   ~5 MB keeping up to 4 files). Treat `audit.jsonl` backups as sensitive too.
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
