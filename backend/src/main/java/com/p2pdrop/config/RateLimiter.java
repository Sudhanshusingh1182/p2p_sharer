package com.p2pdrop.config;

import java.time.Duration;
import java.util.concurrent.ConcurrentHashMap;

import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Component;

/**
 * Tiny fixed-window per-key rate limiter (Milestone 5 abuse protection).
 *
 * <p>Single-JVM by design: counters live in the heap next to the drops they
 * protect, so no extra infrastructure is needed for a single instance. The
 * plan's production upgrade (Bucket4j + Redis) slots in behind the same
 * {@link #tryAcquire} signature when scaling to multiple replicas.
 *
 * <p>Keys are client IPs (see {@link #clientIp}); window state is evicted
 * periodically so per-IP bookkeeping cannot grow without bound either.
 */
@Component
public class RateLimiter {

    /** Evict windows older than twice their length every 5 minutes. */
    private static final long EVICT_AFTER_WINDOWS = 2;

    private final ConcurrentHashMap<String, Window> windows = new ConcurrentHashMap<>();

    /**
     * Consume one unit from {@code bucket} for {@code key}.
     *
     * @return {@code true} if the call may proceed, {@code false} if the
     *         caller has exhausted its allowance for this window
     */
    public boolean tryAcquire(String bucket, String key, int limit, Duration window) {
        long now = now();
        long windowMs = window.toMillis();
        long start = now - (now % windowMs);
        Window w = windows.computeIfAbsent(bucket + ' ' + key, ignored -> new Window(start, windowMs));
        synchronized (w) {
            if (w.start != start) {
                w.start = start; // new window: reset the counter
                w.count = 0;
            }
            if (w.count >= limit) {
                return false;
            }
            w.count++;
            return true;
        }
    }

    /** Drop window state that can no longer match a live window. */
    @Scheduled(fixedRate = 300_000)
    public void evictStaleWindows() {
        long now = now();
        windows.entrySet().removeIf(entry -> {
            Window w = entry.getValue();
            return now - w.start > EVICT_AFTER_WINDOWS * w.windowMs;
        });
    }

    /**
     * Client IP for rate-limit keying. {@code X-Forwarded-For} is only
     * trusted when explicitly enabled (i.e. behind a proxy that overwrites
     * it) — otherwise a client could spoof the header and mint fresh buckets.
     */
    public static String clientIp(String forwardedFor, String remoteAddr, boolean useForwardedFor) {
        if (useForwardedFor && forwardedFor != null && !forwardedFor.isBlank()) {
            int comma = forwardedFor.indexOf(',');
            String first = comma > 0 ? forwardedFor.substring(0, comma) : forwardedFor;
            String trimmed = first.trim();
            if (!trimmed.isEmpty()) {
                return trimmed;
            }
        }
        return remoteAddr == null ? "unknown" : remoteAddr;
    }

    /** Test seam — override to drive a fake clock. */
    long now() {
        return System.currentTimeMillis();
    }

    /** Diagnostics/tests: how many per-key windows are tracked. */
    int windowCount() {
        return windows.size();
    }

    private static final class Window {
        long start;
        final long windowMs;
        int count;

        Window(long start, long windowMs) {
            this.start = start;
            this.windowMs = windowMs;
        }
    }
}
