package com.p2pdrop.drop;

import java.security.SecureRandom;
import java.time.Duration;
import java.time.Instant;
import java.util.Optional;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.atomic.AtomicLong;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Service;

/**
 * In-memory dead drop store.
 *
 * <p>Thread-safe via {@link ConcurrentHashMap}: reads never block writers,
 * burn-after-read removal uses the two-argument {@code remove(key, value)}
 * so exactly one of two concurrent readers wins the race, and expired drops
 * are evicted by a sweep every 60 seconds.
 *
 * <p>Hardening (Milestone 5): a byte budget ({@code app.drop.max-total-bytes})
 * caps how much ciphertext the heap may hold, so a flood of large drops
 * results in polite 507 refusals instead of an {@link OutOfMemoryError}.
 * The budget is released whenever an entry is removed — burned, expired, or
 * swept.
 */
@Service
public class DropService {

    private static final Logger log = LoggerFactory.getLogger(DropService.class);

    /** URL-safe alphabet for short share IDs (62 chars ≈ 59 bits over 10 chars). */
    private static final String ID_ALPHABET =
            "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
    private static final int ID_LENGTH = 10;

    private final ConcurrentHashMap<String, DropEntry> drops = new ConcurrentHashMap<>();
    private final SecureRandom random = new SecureRandom();
    private final AtomicLong totalBytes = new AtomicLong();
    private final long maxTotalBytes;

    public DropService(@Value("${app.drop.max-total-bytes:536870912}") long maxTotalBytes) {
        this.maxTotalBytes = maxTotalBytes;
    }

    /**
     * Store an encrypted blob until its TTL elapses (or it is read, if burning).
     *
     * @return the short drop ID used in share links
     * @throws StorageFullException if the byte budget would be exceeded
     */
    public String createDrop(byte[] ciphertext, Duration ttl, boolean burn) {
        return createDrop(ciphertext, ttl, burn, null);
    }

    /**
     * Store an encrypted blob under a client-chosen ID (join-by-code flow).
     *
     * <p>The ID is derived from the shared code in the browser, so both peers
     * can recompute it; it carries no key material (the mapping is one-way via
     * PBKDF2) and has the same 60-bit space as a {@link #randomId()}-minted one.
     *
     * @param preferredId 10 URL-safe characters, or {@code null} to mint a random ID
     * @throws DropIdTakenException if the preferred ID is already occupied
     */
    public String createDrop(byte[] ciphertext, Duration ttl, boolean burn, String preferredId) {
        reserve(ciphertext.length);
        Instant expiresAt = Instant.now().plus(ttl);
        if (preferredId != null) {
            if (drops.putIfAbsent(preferredId, new DropEntry(ciphertext, expiresAt, burn)) != null) {
                release(ciphertext.length);
                throw new DropIdTakenException(preferredId);
            }
            return preferredId;
        }
        String id;
        do {
            id = randomId();
        } while (drops.putIfAbsent(id, new DropEntry(ciphertext, expiresAt, burn)) != null);
        return id;
    }

    /**
     * Fetch a drop, honouring TTL and burn-after-read semantics.
     *
     * <p>A burn drop is removed <em>atomically</em> before being returned: if
     * two readers request it concurrently, only one receives the payload and
     * the other observes a miss — exactly like a second read after burning.
     *
     * @return the payload, or empty if the drop is unknown, expired, or gone
     */
    public Optional<DropRead> consumeDrop(String id) {
        DropEntry entry = drops.get(id);
        if (entry == null) {
            return Optional.empty();
        }
        if (!entry.expiresAt().isAfter(Instant.now())) {
            if (drops.remove(id, entry)) {
                release(entry.data().length);
            }
            return Optional.empty();
        }
        if (entry.burn() && !drops.remove(id, entry)) {
            // Lost the race against a concurrent reader — the drop is gone.
            return Optional.empty();
        }
        if (entry.burn()) {
            release(entry.data().length);
        }
        return Optional.of(new DropRead(entry.data(), entry.burn()));
    }

    /** Periodic sweep so expired ciphertext leaves the heap unattended. */
    @Scheduled(fixedRate = 60_000)
    public void evictExpired() {
        Instant now = Instant.now();
        int removed = 0;
        for (var entry : drops.entrySet()) {
            if (!entry.getValue().expiresAt().isAfter(now)
                    && drops.remove(entry.getKey(), entry.getValue())) {
                release(entry.getValue().data().length);
                removed++;
            }
        }
        if (removed > 0) {
            log.info("Evicted {} expired dead drop(s); {} remaining", removed, drops.size());
        }
    }

    /** Number of drops currently held (diagnostics/tests). */
    public int count() {
        return drops.size();
    }

    /** Ciphertext bytes currently held (diagnostics/tests). */
    public long storedBytes() {
        return totalBytes.get();
    }

    /** Claim budget for a new drop or throw — never lets the heap oversubscribe. */
    private void reserve(int length) {
        while (true) {
            long current = totalBytes.get();
            if (current + length > maxTotalBytes) {
                log.warn("Drop storage full: {} of {} bytes used, refusing {} more",
                        current, maxTotalBytes, length);
                throw new StorageFullException();
            }
            if (totalBytes.compareAndSet(current, current + length)) {
                return;
            }
        }
    }

    private void release(int length) {
        totalBytes.addAndGet(-length);
    }

    private String randomId() {
        StringBuilder sb = new StringBuilder(ID_LENGTH);
        for (int i = 0; i < ID_LENGTH; i++) {
            sb.append(ID_ALPHABET.charAt(random.nextInt(ID_ALPHABET.length())));
        }
        return sb.toString();
    }
}
