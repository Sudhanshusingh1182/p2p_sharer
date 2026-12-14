package com.p2pdrop.signaling;

import java.net.URI;
import java.util.concurrent.TimeUnit;

import org.junit.jupiter.api.Test;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.web.server.LocalServerPort;
import org.springframework.web.socket.client.standard.StandardWebSocketClient;
import org.springframework.web.socket.handler.TextWebSocketHandler;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.catchThrowable;

/**
 * Milestone 5: handshake-level rate limiting — a client that opens sockets
 * too fast is refused with HTTP 429 before a session is ever established.
 *
 * <p>Limit is set to 2/minute so the third connection in the test trips it.
 */
@SpringBootTest(webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT, properties = {
        "app.rate-limit.ws-connects-per-minute=2"
})
class WsRateLimitTest {

    @LocalServerPort
    private int port;

    private final StandardWebSocketClient client = new StandardWebSocketClient();

    private Throwable tryConnect(String roomId) {
        return catchThrowable(() -> client
                .execute(new TextWebSocketHandler(), new org.springframework.web.socket.WebSocketHttpHeaders(),
                        URI.create("ws://localhost:" + port + "/ws/room/" + roomId))
                .get(5, TimeUnit.SECONDS));
    }

    @Test
    void thirdHandshakeInOneMinuteIsRefusedWith429() {
        // Two handshakes fit the quota (each in its own room — the 2-peer cap
        // would otherwise reject the second one for a different reason).
        assertThat(tryConnect("rlAA")).isNull();
        assertThat(tryConnect("rlBB")).isNull();

        // Third: rate limited at the handshake, no session is created.
        Throwable refused = tryConnect("rlCC");
        assertThat(refused).isNotNull();
        String messages = "";
        for (Throwable t = refused; t != null; t = t.getCause()) {
            messages += t.getMessage() + "\n";
        }
        assertThat(messages).contains("429");
    }
}
