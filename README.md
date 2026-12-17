# p2p-drop — Zero-Knowledge E2EE Hybrid P2P + Dead Drop

Share files and messages two ways, with **end-to-end encryption that the server
can never break**:

| Mode | How it works | Route |
| ---- | ------------ | ----- |
| **Dead Drop** | Sender encrypts in-browser, uploads opaque ciphertext; recipient opens a link whose `#fragment` carries the key. The server stores bytes it cannot read. Burns after read (optional) + TTL. | `/d/{id}` |
| **Live P2P** | Two peers pair over a WebRTC data channel (signaling via the server, files never touch it). Chat, files, drag-drop, paste-anywhere. | `/p2p/{roomId}` |

- **Cipher:** AES-256-GCM (Web Crypto API), key generated per drop/session and
  transported **only** in the URL fragment — fragments are never sent to servers.
- **Live transfers:** 21-byte framed, 16 KB encrypted chunks, SHA-256 verified
  end-to-end, `bufferedAmount` backpressure, TURN relay fallback with a
  connection-type badge (Direct Local / Direct P2P / Encrypted Relay).
- **Caps:** 25 MB per drop, TTL 1 min – 1 hour, burn-after-read, 2-peer rooms.

## Repository layout

```
p2p-file-sharer/
├── backend/          Java 17 · Spring Boot 3.x · Dockerfile
│   └── src/...       drop API, signaling relay, M5 hardening
├── frontend/         Vite · React · TypeScript · Tailwind (Web Crypto)
└── README.md
```

## Development

**Backend** (Java 17+, port 8080):

```powershell
cd backend
.\mvnw.cmd spring-boot:run     # or any Maven 3.9: mvn spring-boot:run
.\mvnw.cmd test                # unit + MockMvc + real-WebSocket suites
```

**Frontend** (Node 20+, port 5173):

```powershell
cd frontend
npm install
npm run dev                    # Vite dev server
npm test                       # vitest unit tests
npm run lint && npm run build  # oxlint + production build
```

Copy `frontend/.env.example` to `.env` to point at another API origin or to
replace the built-in TURN relay with your own.

## Production hardening (M5)

| Concern | Implementation |
| ------- | ------------------ |
| Abuse / floods | Per-IP fixed-window rate limits (`RateLimiter`): drop creates 10/min, reads 60/min, WS handshakes 30/min → HTTP 429. `X-Forwarded-For` trusted only when `app.rate-limit.use-forwarded-for=true` behind a proxy that overwrites it. |
| Heap exhaustion | Byte budget on stored ciphertext (`app.drop.max-total-bytes`, default 512 MB) → HTTP 507 instead of `OutOfMemoryError`; budget freed on burn/expiry. |
| CORS / WS origins | Exact allowlist, no wildcards — same origin list for REST preflight and WebSocket handshake (foreign origin → 403). |
| Socket exhaustion | 64 KB WS text/binary buffer caps, 16 KB signal payload cap, server ping keepalive every 30 s, idle sessions closed after 90 s (4408). |
| Security headers | `nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, CSP `default-src 'none'; frame-ancestors 'none'`, `Cache-Control: no-store` on `/api/**`. |
| Tomcat tuning | `threads.max=200`, `max-connections=8192`, `accept-count=100` (also raise `ulimit -n` on the host). |
| Health | `GET /api/health` for container/platform healthchecks. |

## Deployment checklist

### 1. Frontend — Cloudflare Pages or Vercel

1. Build command `npm run build`, output directory `dist` (Vite default).
2. **HTTPS is mandatory** — Web Crypto (`crypto.subtle`) only exists in secure
   contexts; both hosts provide this automatically.
3. Set environment variables:
   - `VITE_API_BASE=https://api.yourdomain.com`
   - `VITE_TURN_URL`, `VITE_TURN_USERNAME`, `VITE_TURN_CREDENTIAL` (optional —
     overrides the built-in Metered TURN relay)

### 2. Backend — Fly.io or Render (Dockerfile included)

1. Deploy `backend/` as a Docker service (`eclipse-temurin:17-jre-alpine`,
   non-root, healthcheck on `/api/health`). Both platforms proxy WebSockets to
   `wss://` natively.
2. Configure environment variables:
   - `APP_CORS_ALLOWED_ORIGINS=https://your-frontend.pages.dev` — **exact**
     origins only; this same list gates WebSocket handshakes.
   - `APP_RATE_LIMIT_USE_FORWARDED_FOR=true` — only because Fly/Render terminate
     TLS and overwrite `X-Forwarded-For`.
   - `APP_DROP_MAX_TOTAL_BYTES` — heap budget sized to the instance memory.
3. Verify after deploy:
   - `GET /api/health` → `{"status":"ok"}`
   - CORS preflight from your real frontend origin succeeds; from any other
     origin it is rejected.
   - A dead-drop create/read round-trip works over HTTPS.

### 3. NAT traversal — STUN/TURN

- STUN: Google + Metered (`stun:stun.relay.metered.ca:80`) — free, discovers
  public addresses across networks.
- TURN for hard NATs (CGNAT ↔ CGNAT, e.g. mobile ↔ mobile): the **Metered
  free tier is the built-in default** (`turn(s):global.relay.metered.ca` on
  UDP/TCP 80, UDP 443 and TLS 443), so restrictive networks work with zero
  configuration. The browser only uses the relay when no direct path exists.
  - Credentials are client-visible by WebRTC design (the browser needs them
    to allocate a relay) — they authorize relaying only, never decryption.
    Rotate them in the Metered dashboard if needed.
  - To use your own relay instead: set `VITE_TURN_URL` (comma-separated),
    `VITE_TURN_USERNAME`, `VITE_TURN_CREDENTIAL` — e.g. self-host **coturn**
    on a high-bandwidth VPS with ephemeral HMAC credentials for unlimited
    quota.

### 4. Scaling beyond one instance (optional upgrades)

The prototype store is in-JVM by design (single instance). For 10k+ concurrent
users the plan's upgrade path is:

- **Dead drops → Cloudflare R2 / AWS S3** presigned `PUT`/`GET` URLs so ciphertext
  never proxies through Spring (`S3Presigner`).
- **Drop metadata → Redis `SETEX`/`GETDEL`** — native TTL + atomic burn-after-read.
- **Multi-instance signaling → Redis pub/sub** (`room:{id}` channels) so any
  replica can relay a peer's offers.
- **Rate limiting → Bucket4j + Redis** behind the existing `tryAcquire` seam.

## Security test matrix

| Test | Expected | Where it is verified |
| ---- | -------- | -------------------- |
| Zero-knowledge | `POST /api/drops` body is unreadable binary; no `#fragment` in server logs | Manual DevTools check (below) + server only ever handles `byte[]` |
| Burn-after-read | 1st `GET` succeeds, 2nd returns 404 | `DropControllerTest`, `DropServiceTest` |
| Tampered ciphertext | AES-GCM `decrypt()` throws `OperationError`, payload rejected | `dropFormat`/crypto frontend tests |
| Rate limiting | 429 after quota (creates/reads/WS handshakes) | `RateLimitTest`, `WsRateLimitTest` |
| Storage flood | 507 when byte budget exceeded, freed on burn/expiry | `StorageCapTest`, `DropServiceTest` |
| Foreign origin | REST preflight and WS handshake rejected | `DropControllerTest`, `SignalingHandlerTest` |
| Security headers | nosniff / DENY / no-referrer / no-store / CSP present | `DropControllerTest` |

**Manual zero-knowledge check:** open DevTools → Network, create a drop, and
confirm the `POST /api/drops` payload is opaque binary with no plaintext, no
filename, and no key; the key exists only in the URL after `#`, which browsers
never transmit.

## Milestone status

- **M1** Crypto foundation (AES-256-GCM, URL-fragment keys) ✅
- **M2** Dead Drop (create/receive, TTL, burn-after-read) ✅
- **M3** Signaling + WebRTC pairing (2-peer rooms) ✅
- **M4** File transfer (framing, chunking, integrity, backpressure, TURN) ✅
- **M5** Production hardening & scaling (rate limits, origins, WS lifecycle,
  storage budget, headers, Tomcat tuning, Docker/deploy docs) ✅
