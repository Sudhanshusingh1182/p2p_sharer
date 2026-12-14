package com.p2pdrop.drop;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.HashSet;
import java.util.Optional;
import java.util.Set;

import org.junit.jupiter.api.Test;

class DropServiceTest {

    private final DropService service = new DropService(Long.MAX_VALUE);

    private static final byte[] PAYLOAD = "opaque-ciphertext-blob".getBytes(StandardCharsets.UTF_8);

    @Test
    void createAndConsumeRoundTrip() {
        String id = service.createDrop(PAYLOAD, Duration.ofMinutes(10), false);

        assertThat(id).hasSize(10);
        Optional<DropRead> read = service.consumeDrop(id);
        assertThat(read).isPresent();
        assertThat(read.get().data()).isEqualTo(PAYLOAD);
        assertThat(read.get().burn()).isFalse();

        // Non-burning drop survives its first read.
        assertThat(service.consumeDrop(id)).isPresent();
        assertThat(service.count()).isEqualTo(1);
    }

    @Test
    void burnDropIsDestroyedByFirstRead() {
        String id = service.createDrop(PAYLOAD, Duration.ofMinutes(10), true);

        Optional<DropRead> first = service.consumeDrop(id);
        assertThat(first).isPresent();
        assertThat(first.get().burn()).isTrue();

        // Second read: the payload is gone.
        assertThat(service.consumeDrop(id)).isEmpty();
        assertThat(service.count()).isZero();
    }

    @Test
    void expiredDropIsNotServed() {
        String id = service.createDrop(PAYLOAD, Duration.ofSeconds(-1), false);

        assertThat(service.consumeDrop(id)).isEmpty();
        // Lazy removal happened during the read attempt.
        assertThat(service.count()).isZero();
    }

    @Test
    void evictExpiredRemovesOnlyExpiredDrops() {
        String expired = service.createDrop(PAYLOAD, Duration.ofSeconds(-5), false);
        String alive = service.createDrop(PAYLOAD, Duration.ofHours(1), false);

        service.evictExpired();

        assertThat(service.count()).isEqualTo(1);
        assertThat(service.consumeDrop(alive)).isPresent();
        assertThat(service.consumeDrop(expired)).isEmpty();
    }

    @Test
    void generatedIdsAreUnique() {
        Set<String> ids = new HashSet<>();
        for (int i = 0; i < 1_000; i++) {
            ids.add(service.createDrop(PAYLOAD, Duration.ofMinutes(5), false));
        }
        assertThat(ids).hasSize(1_000);
    }

    @Test
    void storageBudgetRefusesOverBudgetCreateAndFreesOnBurn() {
        DropService capped = new DropService(100);

        String id = capped.createDrop(new byte[60], Duration.ofMinutes(10), true);
        assertThat(capped.storedBytes()).isEqualTo(60);

        // Second 60-byte drop would exceed the 100-byte budget.
        assertThatThrownBy(() -> capped.createDrop(new byte[60], Duration.ofMinutes(10), false))
                .isInstanceOf(StorageFullException.class);
        assertThat(capped.count()).isEqualTo(1); // the refused drop left nothing behind

        // Burning the existing drop releases its budget.
        assertThat(capped.consumeDrop(id)).isPresent();
        assertThat(capped.storedBytes()).isZero();

        // And now there is room again.
        capped.createDrop(new byte[60], Duration.ofMinutes(10), false);
        assertThat(capped.storedBytes()).isEqualTo(60);
    }

    @Test
    void expiredDropsReleaseTheirBudget() {
        DropService capped = new DropService(100);
        String lazyId = capped.createDrop(new byte[60], Duration.ofSeconds(-1), false);
        assertThat(capped.storedBytes()).isEqualTo(60);

        assertThat(capped.consumeDrop(lazyId)).isEmpty(); // lazy expiry path
        assertThat(capped.storedBytes()).isZero();

        capped.createDrop(new byte[60], Duration.ofSeconds(-5), false);
        capped.evictExpired(); // sweep path
        assertThat(capped.storedBytes()).isZero();
    }

    @Test
    void nonBurnReadsKeepTheirBudget() {
        DropService capped = new DropService(100);
        String id = capped.createDrop(new byte[60], Duration.ofMinutes(10), false);

        assertThat(capped.consumeDrop(id)).isPresent();
        assertThat(capped.consumeDrop(id)).isPresent(); // readable many times
        assertThat(capped.storedBytes()).isEqualTo(60); // budget held until TTL
    }
}
