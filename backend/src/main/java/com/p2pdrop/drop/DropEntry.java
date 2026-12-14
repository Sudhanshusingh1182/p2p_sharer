package com.p2pdrop.drop;

import java.time.Instant;

/**
 * An encrypted dead drop held in memory.
 *
 * <p>The server is an untrusted relay: {@code data} is opaque AES-256-GCM
 * ciphertext produced in the browser. No plaintext, filename, or key ever
 * reaches this record.
 *
 * @param data       ciphertext blob (IV prepended by the client)
 * @param expiresAt  hard TTL — the drop stops existing after this instant
 * @param burn       burn-after-read: destroyed by the first successful fetch
 */
public record DropEntry(byte[] data, Instant expiresAt, boolean burn) {
}
