package com.p2pdrop.health;

import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

/**
 * Liveness endpoint for deployment platforms and container orchestration
 * (Fly.io / Render / Docker healthchecks). Deliberately reveals nothing
 * about stored drops — the server's internals stay private.
 */
@RestController
@RequestMapping("/api/health")
public class HealthController {

    public record HealthResponse(String status) {
    }

    @GetMapping
    public HealthResponse health() {
        return new HealthResponse("ok");
    }
}
