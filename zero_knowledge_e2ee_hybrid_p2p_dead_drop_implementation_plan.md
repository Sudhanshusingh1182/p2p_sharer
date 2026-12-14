# Technical Implementation Plan: Zero-Knowledge E2EE Hybrid P2P & Dead Drop Sharing App

**End-to-End Encrypted Text, Clipboard & Small-File Sharing via WebRTC DataChannels, Web Crypto API & Spring Boot**

| Attribute | Specification | 
| ----- | ----- | 
| **Target Scope** | Zero-account, ephemeral text, clipboard, and small-file sharing (up to 25–50 MB) | 
| **Transfer Modes** | **Mode A:** Live P2P Session (WebRTC) | **Mode B:** Async Encrypted Dead Drop (REST + TTL) | 
| **Frontend Stack** | Vite + React + TypeScript + Tailwind CSS + Native WebRTC & Web Crypto API | 
| **Backend Stack** | Java 17 with Spring Boot 3.x (`spring-boot-starter-web`, `spring-boot-starter-websocket`) | 
| **Security Model** | Application-layer `AES-256-GCM` encryption; key shared via URL `#fragment` or Passkey | 

## 1. Executive Summary & Product Scope

This document outlines the end-to-end architecture, security design, and phased implementation plan for a lightweight, zero-knowledge web application that enables instant sharing of text snippets, clipboard images, and small files (under 25–50 MB) across devices. By combining two transport modes behind a single client-side cryptographic engine, the app solves both real-time device-to-device transfers (**Live P2P**) and asynchronous pick-up-later transfers (**Encrypted Dead Drop**) without requiring user accounts or persistent databases.

### In-Scope Features (v1)

* **Live P2P Mode:** Direct browser-to-browser transfer using raw WebRTC `RTCDataChannel` with sub-3-second pairing via 6-character code or QR code.

* **Async Dead Drop Mode:** Client-side encrypted upload to temporary server storage with configurable TTL (e.g., 10 min to 1 hr) and optional burn-after-reading.

* **True End-to-End Encryption:** Application-layer `AES-256-GCM` via `window.crypto.subtle` so the backend never sees plaintext, filenames, or encryption keys.

* **Frictionless UX:** Global `Ctrl+V` / `Cmd+V` paste-to-send for screenshots and text, drag-and-drop file upload, and live transfer progress indicators.

### Explicit Non-Goals (Keeping Scope Focused)

* **Multi-gigabyte video streaming:** Files are capped at 25–50 MB so payloads fit safely in browser memory without OPFS disk streaming or resumable chunk persistence.

* **User accounts or history:** No authentication database, no permanent cloud storage, and no message history once a session closes or a drop expires.

## 2. System Architecture & Data Flow

Both transfer modes share the exact same client-side encryption module. The Spring Boot backend acts strictly as an untrusted relay: it coordinates WebRTC handshakes over raw WebSockets and temporarily holds opaque ciphertext blobs for Dead Drops.

| Component | Responsibility | Zero-Knowledge Boundary (What It Sees) | 
| ----- | ----- | ----- | 
| **Frontend SPA** (React + TS) | UI, QR generation, file chunking, Web Crypto encryption/decryption, WebRTC state machine. | Plaintext text/files and the 256-bit key (strictly inside browser memory). | 
| **Signaling Server** (Spring Boot `TextWebSocketHandler`) | Holds ephemeral room IDs and relays SDP offers/answers and ICE candidates between 2 peers. | Room IDs and network IPs only. Never sees keys, text, or files. | 
| **Dead Drop API** (Spring Boot `@RestController`) | Accepts encrypted blobs with TTL & burn-after-read flags; serves and deletes them on read. | Opaque binary ciphertext (`application/octet-stream`) and TTL metadata only. | 
| **STUN / TURN** (NAT Traversal) | Discovers public IP/port pairs (STUN) or relays encrypted packets across strict NATs (TURN). | Encrypted WebRTC/DTLS + AES-GCM ciphertext packets only. | 

### Mode A: Live P2P Session Flow

1. **Room Creation (Device A):** Generates a random 6-char `roomId` and a 256-bit `AES-GCM` key. Connects to `WS /ws/room/{roomId}` and displays a QR code + link formatted as `https://app.com/p2p/{roomId}#{base64UrlKey}`.

2. **Pairing (Device B):** Scans the QR code or opens the link. Extracts the key from `window.location.hash` locally (browsers never send the `#` fragment to the server) and joins `WS /ws/room/{roomId}`.

3. **WebRTC Handshake:** Server notifies Device A (`peer_joined`). Device A creates an `RTCPeerConnection` and `RTCDataChannel`, sending an SDP Offer via WebSocket. Device B replies with an SDP Answer, and both sides exchange ICE candidates.

4. **Direct Transfer & Socket Cleanup:** Once `dataChannel.onopen` fires, both clients close the WebSocket connection. Encrypted text and 16 KB file chunks flow directly peer-to-peer.

### Mode B: Async Dead Drop Flow

1. **Encrypt Locally (Sender):** Generates a 256-bit `AES-GCM` key (or derives one from a user passphrase), bundles metadata (filename, MIME type) + payload, and encrypts it into a single binary blob.

2. **Upload Ciphertext:** Sends `POST /api/drops` with the ciphertext blob, `ttlSeconds`, and `burnAfterRead` flag. Receives a short `dropId`.

3. **Share Link:** Constructs `https://app.com/d/{dropId}#{base64UrlKey}` and displays a QR code / copy button.

4. **Retrieve & Decrypt (Receiver):** Opens the link, fetches `GET /api/drops/{dropId}` (which immediately deletes the blob if `burnAfterRead` is true), decrypts locally using the `#` fragment key, and renders text or triggers file download.

## 3. Cryptography & Security Specification

> **Why WebRTC's Built-In DTLS Is Not Enough:**
> WebRTC encrypts transport traffic with DTLS by default, but the DTLS certificate fingerprints are exchanged inside the SDP offer/answer through your signaling server. If the signaling server is compromised, an attacker can swap the fingerprints and perform a Man-in-the-Middle (MITM) attack. Adding application-layer `AES-256-GCM` with an out-of-band key eliminates this risk.

### Encryption Primitives (Native Web Crypto API)

* **Cipher:** `AES-256-GCM` (authenticated encryption providing both confidentiality and tamper detection).

* **IV / Nonce:** Fresh 12-byte (96-bit) cryptographically random IV generated via `crypto.getRandomValues()` for every single message, chunk, or Dead Drop. Never reuse an IV with the same key.

* **Key Sharing (Default):** Random 256-bit key generated via `crypto.subtle.generateKey()`, exported as raw bytes, Base64URL-encoded, and placed in the URL `#fragment`.

* **Key Sharing (Optional Passkey Mode):** If the user prefers typing a short passphrase instead of scanning a QR code, derive the 256-bit key via `PBKDF2-SHA256` (600,000 iterations + random 16-byte salt) or upgrade later to `SPAKE2` (PAKE) for brute-force resistance.

* **File Integrity:** Compute `SHA-256` over the plaintext file before chunking, include the hash in the encrypted file-header message, and verify it after reassembly on the receiver.

### Threat Model

| Threat Vector | Mitigation Strategy | Residual Risk | 
| ----- | ----- | ----- | 
| **Compromised Signaling Server (MITM)** | Application-layer `AES-256-GCM` using key from URL `#fragment` (never sent to server). | Malicious server could still serve tampered JS if not mitigated by SRI / HTTPS. | 
| **Server Data Breach (Dead Drop)** | Only opaque ciphertext stored in RAM/R2 with strict TTL and burn-after-read. | Attacker sees blob size and approximate timestamp (metadata). | 
| **Ciphertext Tampering in Transit** | AES-GCM authentication tag rejects modified chunks; SHA-256 verifies full file. | None (tampered payloads fail decryption immediately). | 
| **Weak User Passphrases** | Default to random 256-bit URL fragment key; enforce PBKDF2/SPAKE2 for passphrases. | Short manual passcodes without PAKE are vulnerable to offline brute force. | 

## 4. Custom Binary Protocol & Chunking Spec

WebRTC `RTCDataChannel` runs over SCTP, which enforces strict per-message size limits across browsers. Converting files to Base64 JSON also bloats payload size by \~33%. Instead, transmit raw binary `ArrayBuffer`s sliced into **16 KB chunks** (the universal safe floor across Chrome, Firefox, and Safari).

### 21-Byte Binary Frame Layout

| Byte Offset | Length | Field | Description | 
| ----- | ----- | ----- | ----- | 
| `0` | 1 byte | **Message Type** | `0x01` = Text, `0x02` = File Header (JSON), `0x03` = File Chunk, `0x04` = Transfer Ack/Done | 
| `1 - 4` | 4 bytes | **Chunk Index (`Uint32`)** | 0-based sequence index of the current chunk (`0` for text/header messages). | 
| `5 - 8` | 4 bytes | **Total Chunks (`Uint32`)** | Total number of chunks expected for this transfer. | 
| `9 - 20` | 12 bytes | **AES-GCM IV** | Unique 96-bit initialization vector for decrypting this specific frame. | 
| `21 - End` | Variable | **Ciphertext + Auth Tag** | `AES-256-GCM` encrypted payload (up to 16 KB plaintext + 16-byte GCM tag). | 

### Backpressure & Memory Safety

* **Buffer Monitoring:** Before calling `dataChannel.send(frame)`, check `dataChannel.bufferedAmount`. If it exceeds 1 MB (`1_048_576` bytes), pause the chunk loop.

* **Resume Trigger:** Set `dataChannel.bufferedAmountLowThreshold = 256 * 1024` (256 KB) and await the `bufferedamountlow` event before resuming.

## 5. Phased Implementation Roadmap

### Milestone 1: Project Setup & Shared Web Crypto Engine (Day 1)

* **Scaffold Frontend:** Initialize Vite + React + TypeScript + Tailwind CSS. Configure strict TypeScript types.

* **Build `src/lib/crypto.ts`:** Implement `generateKey()`, `exportKeyToFragment()`, `importKeyFromFragment()`, `encryptBytes(key, data)`, `decryptBytes(key, iv, ciphertext)`, and `sha256(data)`.

* **Verification:** Write unit tests (Vitest) confirming round-trip encryption/decryption for UTF-8 strings and 5 MB random `ArrayBuffer`s, plus failure on tampered bytes.

### Milestone 2: Spring Boot Backend & Async Dead Drop Mode (Days 2–3)

* **Scaffold Spring Boot:** Initialize a Java 17 Maven/Gradle project with `spring-boot-starter-web` and `spring-boot-starter-websocket`. Configure `spring.servlet.multipart.max-file-size=25MB` and `max-request-size=26MB` in `application.yml`.

* **Build `DropController.java` & `DropService.java`:** Implement `POST /api/drops` and `GET /api/drops/{id}` backed by a thread-safe `ConcurrentHashMap<String, DropEntry>`. Add an `@EnableScheduling` + `@Scheduled(fixedRate = 60_000)` task to evict expired blobs.

* **Build Dead Drop UI:** Create a dropzone + text box that encrypts content client-side, uploads ciphertext via `fetch`, and displays the shareable `#fragment` URL + QR code (`qrcode.react`).

* **Build Receiver View (`/d/:id`):** Reads `dropId` from path and key from `window.location.hash`, fetches ciphertext, decrypts, and renders text (with Copy button) or triggers a `Blob` download.

### Milestone 3: Live P2P Mode — Raw WebRTC & Signaling (Days 4–5)

* **Signaling Handler (`SignalingHandler.java`):** Extend Spring's `TextWebSocketHandler` (skipping STOMP/SockJS to keep it lightweight and raw). Register it at `/ws/room/{roomId}` via `WebSocketConfigurer`. Use a `ConcurrentHashMap<String, List<WebSocketSession>>` to enforce max 2 peers, send `peer_joined`/`peer_left` JSON events, and relay raw SDP/ICE text messages.

* **WebRTC Manager (`src/lib/webrtc.ts`):** Encapsulate `RTCPeerConnection`, STUN config (`stun:stun.l.google.com:19302`), `RTCDataChannel` creation, SDP offer/answer exchange, and ICE candidate trickling.

* **Encrypted Live Chat:** Wire the shared `crypto.ts` module into `dataChannel.send()` and `onmessage`. Close the WebSocket automatically once the DataChannel opens.

### Milestone 4: Small-File Transfer & UX Polish (Days 6–7)

* **Binary Framing (`src/lib/protocol.ts`):** Implement `DataView` encoder/decoder for the 21-byte header + encrypted 16 KB chunk format, plus `bufferedAmount` backpressure.

* **Paste-Anywhere UX:** Add a global `window` `paste` listener so pressing `Ctrl+V` / `Cmd+V` with a copied screenshot or text snippet immediately sends it over the active session.

* **Connection Diagnostics:** Inspect `pc.getStats()` on connection open to display a trust badge: *Direct (Local Wi-Fi)*, *Direct (P2P)*, or *Encrypted Relay (TURN)*.

* **TURN Fallback:** Add free-tier TURN credentials (Cloudflare TURN or Metered.ca) so transfers succeed between Wi-Fi and 5G/CGNAT.

### Milestone 5: Production Hardening & Scaling to 10,000+ Users (Optional Upgrade)

| Bottleneck at Scale | Prototype Implementation | Production Solution (10k+ Concurrent Users) | 
| ----- | ----- | ----- | 
| **Dead Drop Heap OOM** | `ConcurrentHashMap` in JVM heap | **Cloudflare R2 / AWS S3** via AWS SDK v2 `S3Presigner` (short-lived Presigned `PUT`/`GET` URLs; zero bytes proxied through Spring Boot). | 
| **Multi-Instance WebSockets** | Single Spring Boot instance | Multiple replicas coordinated via **Spring Data Redis Pub/Sub** (`RedisMessageListenerContainer` subscribed to `room:{id}` channels). | 
| **Drop Metadata & Cleanup** | `@Scheduled` eviction loop | **Redis `SETEX`** with automatic TTL expiration and atomic `GETDEL` for burn-after-read. | 
| **Concurrency & Threads** | Default Tomcat thread pool | Tune Tomcat's NIO connector & thread pool (`server.tomcat.threads.max`, `max-connections`) or migrate to **Spring WebFlux (Netty)** for non-blocking I/O, and raise Linux `ulimit -n`. | 
| **Abuse & Socket Exhaustion** | Open endpoints | **Bucket4j + Redis** IP rate limiting, strict `setAllowedOrigins(...)`, max WebSocket text buffer size, and 60s idle session timeouts. | 
| **TURN Bandwidth Quotas** | Free-tier TURN | Self-hosted `coturn` on high-bandwidth VPS with ephemeral HMAC credentials generated by Spring Boot. | 

## 6. Recommended Repository Structure

```
p2p-drop/
├── backend/
│   ├── pom.xml
│   ├── Dockerfile                                      # eclipse-temurin:17-jre-alpine
│   └── src/main/
│       ├── java/com/p2pdrop/
│       │   ├── P2pDropApplication.java                 # Main entry point + @EnableScheduling
│       │   ├── config/
│       │   │   ├── WebSocketConfig.java                # Registers /ws/room/{roomId} + CORS
│       │   │   └── CorsConfig.java                     # REST CORS configuration
│       │   ├── drop/
│       │   │   ├── DropController.java                 # POST /api/drops, GET /api/drops/{id}
│       │   │   ├── DropService.java                    # ConcurrentHashMap store + @Scheduled cleanup
│       │   │   └── DropEntry.java                      # Java record (byte[] data, Instant expiresAt, boolean burn)
│       │   └── signaling/
│       │       └── SignalingHandler.java               # Raw TextWebSocketHandler for 2-peer rooms
│       └── resources/
│           └── application.yml                         # Multipart limits, port, Tomcat thread pool
├── frontend/
│   ├── src/
│   │   ├── lib/
│   │   │   ├── crypto.ts      # Web Crypto API (AES-256-GCM, SHA-256, Base64URL)
│   │   │   ├── protocol.ts    # 21-byte binary framing & 16 KB chunking
│   │   │   ├── webrtc.ts      # Raw RTCPeerConnection + backpressure manager
│   │   │   └── api.ts         # Dead Drop REST client
│   │   ├── components/
│   │   │   ├── LiveRoom.tsx   # P2P chat, file dropzone, paste listener, badge
│   │   │   ├── DeadDrop.tsx   # Async encrypted drop creator & receiver
│   │   │   └── QrModal.tsx    # QR code & shareable link display
│   │   └── App.tsx            # Mode switcher & routing (/p2p/:id, /d/:id)
│   ├── package.json
│   └── vite.config.ts
└── README.md

```

## 7. Testing & Deployment Checklist

### Cross-Network & Security Test Matrix

| Test Scenario | Expected Behavior | 
| ----- | ----- | 
| **Same Wi-Fi (Laptop** $\leftrightarrow$ **Phone)** | WebRTC selects local host ICE candidates; badge shows *Direct (Local Wi-Fi)*; transfer completes at LAN speed. | 
| **Wi-Fi** $\leftrightarrow$ **5G Mobile (CGNAT)** | Falls back cleanly to TURN relay if direct hole-punching fails; badge shows *Encrypted Relay*. | 
| **Zero-Knowledge Verification** | Inspect Network tab in DevTools: `POST /api/drops` body is unreadable binary; server logs never contain the `#fragment` key. | 
| **Burn-After-Reading** | First `GET /api/drops/{id}` succeeds and decrypts; second request returns HTTP `404`. | 
| **Tampered Ciphertext** | Flip 1 byte of ciphertext in transit; AES-GCM `decrypt()` throws `OperationError` and rejects the payload. | 

### Free-Tier Deployment Stack

* **Frontend:** Deploy Vite build to **Cloudflare Pages** or **Vercel** (automatic HTTPS, required for Web Crypto API).

* **Backend:** Deploy Spring Boot Docker container (`eclipse-temurin:17-jre-alpine`) to **Fly.io** or **Render** (supports WSS WebSockets out of the box).

* **NAT Traversal:** Google/Cloudflare public STUN + Cloudflare TURN / Metered.ca free tier.