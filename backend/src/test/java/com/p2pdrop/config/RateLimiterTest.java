package com.p2pdrop.config;

import static org.assertj.core.api.Assertions.assertThat;

import java.time.Duration;

import org.junit.jupiter.api.Test;

class RateLimiterTest {

    /** Limiter driven by a fake clock so window rollover needs no sleeping. */
    private static final class FakeClockLimiter extends RateLimiter {
        long now = 1_000_000_000_000L; // arbitrary epoch, aligned to no window

        @Override
        long now() {
            return now;
        }
    }

    private final FakeClockLimiter limiter = new FakeClockLimiter();
    private static final Duration MINUTE = Duration.ofMinutes(1);

    @Test
    void allowsUpToTheLimitThenBlocks() {
        for (int i = 0; i < 5; i++) {
            assertThat(limiter.tryAcquire("b", "1.2.3.4", 5, MINUTE))
                    .as("call %d should pass", i + 1)
                    .isTrue();
        }
        assertThat(limiter.tryAcquire("b", "1.2.3.4", 5, MINUTE)).isFalse();
        assertThat(limiter.tryAcquire("b", "1.2.3.4", 5, MINUTE)).isFalse();
    }

    @Test
    void windowRolloverResetsTheCounter() {
        for (int i = 0; i < 3; i++) {
            assertThat(limiter.tryAcquire("b", "ip", 3, MINUTE)).isTrue();
        }
        assertThat(limiter.tryAcquire("b", "ip", 3, MINUTE)).isFalse();

        limiter.now += MINUTE.toMillis(); // next window
        assertThat(limiter.tryAcquire("b", "ip", 3, MINUTE)).isTrue();
    }

    @Test
    void bucketsAndKeysAreIndependent() {
        assertThat(limiter.tryAcquire("create", "ip-a", 1, MINUTE)).isTrue();
        assertThat(limiter.tryAcquire("create", "ip-a", 1, MINUTE)).isFalse();

        // Same bucket, different IP: unaffected.
        assertThat(limiter.tryAcquire("create", "ip-b", 1, MINUTE)).isTrue();
        // Different bucket, same IP: unaffected.
        assertThat(limiter.tryAcquire("read", "ip-a", 1, MINUTE)).isTrue();
    }

    @Test
    void staleWindowsAreEvicted() {
        limiter.tryAcquire("b", "old-ip", 1, MINUTE);
        assertThat(limiter.tryAcquire("b", "new-ip", 1, MINUTE)).isTrue();

        limiter.now += 10 * MINUTE.toMillis();
        limiter.evictStaleWindows();
        // A fresh acquire after eviction still works (new window anyway) and
        // the internal map must not keep ancient keys around.
        assertThat(limiter.tryAcquire("b", "new-ip", 1, MINUTE)).isTrue();
        assertThat(limiter.windowCount()).isLessThanOrEqualTo(2);
    }

    @Test
    void clientIpUsesForwardedHeaderOnlyWhenTrusted() {
        // Proxy mode: first X-Forwarded-For hop wins.
        assertThat(RateLimiter.clientIp("9.9.9.9, 10.0.0.1", "127.0.0.1", true))
                .isEqualTo("9.9.9.9");
        // Direct mode: the header is attacker-controlled and must be ignored.
        assertThat(RateLimiter.clientIp("9.9.9.9", "127.0.0.1", false))
                .isEqualTo("127.0.0.1");
        // Blank/missing values fall back to the remote address.
        assertThat(RateLimiter.clientIp("  ", "127.0.0.1", true)).isEqualTo("127.0.0.1");
        assertThat(RateLimiter.clientIp(null, null, true)).isEqualTo("unknown");
    }
}
