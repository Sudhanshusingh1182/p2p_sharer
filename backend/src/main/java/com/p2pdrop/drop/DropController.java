package com.p2pdrop.drop;

import java.io.IOException;
import java.time.Duration;

import com.p2pdrop.config.RateLimiter;
import jakarta.servlet.http.HttpServletRequest;

import org.springframework.beans.factory.annotation.Value;
import org.springframework.http.HttpStatus;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.multipart.MultipartFile;
import org.springframework.web.server.ResponseStatusException;

/**
 * Dead Drop API — the zero-knowledge boundary of the backend.
 *
 * <ul>
 *   <li>{@code POST /api/drops} accepts opaque ciphertext (multipart) plus
 *       TTL/burn metadata and returns a short drop ID.</li>
 *   <li>{@code GET /api/drops/{id}} serves the ciphertext once and deletes it
 *       immediately when burn-after-read is set; a second read is a 404.</li>
 * </ul>
 *
 * <p>The server never sees plaintext, filenames, or keys — only binary
 * ciphertext and TTL metadata.
 *
 * <p>Hardening (Milestone 5): per-IP rate limits on both endpoints (429) and
 * a heap byte budget enforced by the service (507) keep floods of large
 * drops from taking the process down.
 */
@RestController
@RequestMapping("/api/drops")
public class DropController {

    private static final Duration RATE_WINDOW = Duration.ofMinutes(1);

    private final DropService dropService;
    private final RateLimiter rateLimiter;

    @Value("${app.drop.min-ttl-seconds}")
    private long minTtlSeconds;

    @Value("${app.drop.max-ttl-seconds}")
    private long maxTtlSeconds;

    @Value("${app.drop.default-ttl-seconds}")
    private long defaultTtlSeconds;

    @Value("${app.rate-limit.drop-creates-per-minute}")
    private int createLimit;

    @Value("${app.rate-limit.drop-reads-per-minute}")
    private int readLimit;

    @Value("${app.rate-limit.use-forwarded-for}")
    private boolean useForwardedFor;

    public DropController(DropService dropService, RateLimiter rateLimiter) {
        this.dropService = dropService;
        this.rateLimiter = rateLimiter;
    }

    public record CreateDropResponse(String dropId) {
    }

    /** Same shape as the server-minted IDs (10 URL-safe chars ≈ 60 bits). */
    private static final java.util.regex.Pattern CLIENT_DROP_ID =
            java.util.regex.Pattern.compile("^[A-Za-z0-9]{10}$");

    @PostMapping
    public ResponseEntity<?> createDrop(
            @RequestParam("file") MultipartFile file,
            @RequestParam(value = "ttlSeconds", required = false) Long ttlSeconds,
            @RequestParam(value = "burnAfterRead", defaultValue = "false") boolean burn,
            @RequestParam(value = "dropId", required = false) String requestedId,
            HttpServletRequest request)
            throws IOException {

        requireQuota("drop-create", createLimit, request);

        long ttl = ttlSeconds == null ? defaultTtlSeconds : ttlSeconds;
        if (ttl < minTtlSeconds || ttl > maxTtlSeconds) {
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST,
                    "ttlSeconds must be between " + minTtlSeconds + " and " + maxTtlSeconds);
        }
        if (requestedId != null && !CLIENT_DROP_ID.matcher(requestedId).matches()) {
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST,
                    "dropId must be exactly 10 URL-safe characters");
        }

        byte[] ciphertext = file.getBytes();
        if (ciphertext.length == 0) {
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "Drop payload is empty");
        }

        String dropId;
        try {
            dropId = dropService.createDrop(ciphertext, Duration.ofSeconds(ttl), burn, requestedId);
        } catch (DropIdTakenException e) {
            // Join-by-code collision — the client mints a fresh code and retries.
            throw new ResponseStatusException(HttpStatus.CONFLICT, "dropId is already in use");
        } catch (StorageFullException e) {
            throw new ResponseStatusException(HttpStatus.INSUFFICIENT_STORAGE,
                    "Server storage is full — try a smaller drop later");
        }
        return ResponseEntity.status(HttpStatus.CREATED).body(new CreateDropResponse(dropId));
    }

    @GetMapping("/{id}")
    public ResponseEntity<byte[]> getDrop(@PathVariable String id, HttpServletRequest request) {
        requireQuota("drop-read", readLimit, request);
        return dropService.consumeDrop(id)
                .map(read -> ResponseEntity.ok()
                        .contentType(MediaType.APPLICATION_OCTET_STREAM)
                        .header("X-Burn-After-Read", String.valueOf(read.burn()))
                        .body(read.data()))
                .orElseGet(() -> ResponseEntity.notFound().build());
    }

    /** 429 when this client has exhausted its per-minute allowance. */
    private void requireQuota(String bucket, int limit, HttpServletRequest request) {
        String ip = RateLimiter.clientIp(
                request.getHeader("X-Forwarded-For"), request.getRemoteAddr(), useForwardedFor);
        if (!rateLimiter.tryAcquire(bucket, ip, limit, RATE_WINDOW)) {
            throw new ResponseStatusException(HttpStatus.TOO_MANY_REQUESTS,
                    "Too many requests — wait a minute and try again");
        }
    }
}
