package com.p2pdrop.signaling;

import java.net.URI;
import java.util.concurrent.BlockingQueue;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.TimeUnit;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.web.server.LocalServerPort;
import org.springframework.web.socket.CloseStatus;
import org.springframework.web.socket.TextMessage;
import org.springframework.web.socket.WebSocketHttpHeaders;
import org.springframework.web.socket.WebSocketSession;
import org.springframework.web.socket.client.standard.StandardWebSocketClient;
import org.springframework.web.socket.handler.TextWebSocketHandler;

import static org.assertj.core.api.Assertions.assertThat;

/**
 * End-to-end signaling tests over real WebSocket connections — the handshake
 * path template, room limits, relay, and cleanup are all exercised exactly as
 * the browser clients will drive them.
 */
@SpringBootTest(webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT, properties = {
        "app.rate-limit.ws-connects-per-minute=1000"
})
class SignalingHandlerTest {

    private static final ObjectMapper JSON = new ObjectMapper();

    @LocalServerPort
    private int port;

    @Autowired
    private SignalingHandler handler;

    private final StandardWebSocketClient client = new StandardWebSocketClient();

    /** A connected peer: queues every text frame it receives. */
    private static final class TestPeer {
        final BlockingQueue<String> messages = new LinkedBlockingQueue<>();
        final CountDownLatch open = new CountDownLatch(1);
        final CountDownLatch closed = new CountDownLatch(1);
        volatile WebSocketSession session;
    }

    private TestPeer connect(String roomId) throws Exception {
        TestPeer peer = new TestPeer();
        var wsHandler = new TextWebSocketHandler() {
            @Override
            public void afterConnectionEstablished(WebSocketSession session) {
                peer.session = session;
                peer.open.countDown();
            }

            @Override
            protected void handleTextMessage(WebSocketSession session, TextMessage message) {
                peer.messages.add(message.getPayload());
            }

            @Override
            public void afterConnectionClosed(WebSocketSession session, CloseStatus status) {
                peer.closed.countDown();
            }

            @Override
            public void handleTransportError(WebSocketSession session, Throwable exception) {
                peer.closed.countDown();
            }
        };
        URI uri = URI.create("ws://localhost:" + port + "/ws/room/" + roomId);
        client.execute(wsHandler, new WebSocketHttpHeaders(), uri).get(5, TimeUnit.SECONDS);
        assertThat(peer.open.await(5, TimeUnit.SECONDS)).isTrue();
        return peer;
    }

    private static String awaitMessage(TestPeer peer) throws InterruptedException {
        String message = peer.messages.poll(3, TimeUnit.SECONDS);
        assertThat(message).as("expected a signaling message").isNotNull();
        return message;
    }

    private static void assertSilent(TestPeer peer) throws InterruptedException {
        assertThat(peer.messages.poll(400, TimeUnit.MILLISECONDS))
                .as("expected no message")
                .isNull();
    }

    private static JsonNode json(String payload) throws Exception {
        return JSON.readTree(payload);
    }

    @Test
    void secondPeerTriggersPeerJoinedForTheFirst() throws Exception {
        TestPeer host = connect("roomAA");
        TestPeer joiner = connect("roomAA");

        JsonNode event = json(awaitMessage(host));
        assertThat(event.get("type").asText()).isEqualTo("peer_joined");
        assertSilent(joiner); // only the waiting peer is notified
    }

    @Test
    void thirdPeerIsRejectedWithRoomFull() throws Exception {
        TestPeer host = connect("roomBB");
        connect("roomBB");
        awaitMessage(host); // peer_joined

        TestPeer third = connect("roomBB");
        JsonNode error = json(awaitMessage(third));
        assertThat(error.get("type").asText()).isEqualTo("error");
        assertThat(error.get("code").asText()).isEqualTo("room_full");
        assertThat(third.closed.await(3, TimeUnit.SECONDS)).isTrue();
    }

    @Test
    void offerAnswerAndIceAreRelayedToTheOtherPeer() throws Exception {
        TestPeer host = connect("roomCC");
        TestPeer joiner = connect("roomCC");
        awaitMessage(host);

        String offer = "{\"type\":\"offer\",\"sdp\":\"v=0 fake-offer\"}";
        host.session.sendMessage(new TextMessage(offer));
        assertThat(awaitMessage(joiner)).isEqualTo(offer);

        String answer = "{\"type\":\"answer\",\"sdp\":\"v=0 fake-answer\"}";
        joiner.session.sendMessage(new TextMessage(answer));
        assertThat(awaitMessage(host)).isEqualTo(answer);

        String ice = "{\"type\":\"ice\",\"candidate\":{\"candidate\":\"candidate:1 1 udp 1 1.2.3.4 5 port typ host\"}}";
        host.session.sendMessage(new TextMessage(ice));
        assertThat(awaitMessage(joiner)).isEqualTo(ice);
    }

    @Test
    void spoofedEventsAndMalformedPayloadsAreNotRelayed() throws Exception {
        TestPeer host = connect("roomDD");
        TestPeer joiner = connect("roomDD");
        awaitMessage(host);

        // A peer must not be able to inject server-side events at the other peer.
        host.session.sendMessage(new TextMessage("{\"type\":\"peer_joined\"}"));
        // Malformed / non-object / oversized payloads are dropped too.
        host.session.sendMessage(new TextMessage("not json at all"));
        host.session.sendMessage(new TextMessage("[1,2,3]"));
        host.session.sendMessage(new TextMessage(
                "{\"type\":\"offer\",\"sdp\":\"" + "x".repeat(20 * 1024) + "\"}"));

        assertSilent(joiner);
        // The room still works after the junk.
        String ice = "{\"type\":\"ice\",\"candidate\":{\"candidate\":\"c\"}}";
        host.session.sendMessage(new TextMessage(ice));
        assertThat(awaitMessage(joiner)).isEqualTo(ice);
    }

    @Test
    void disconnectNotifiesRemainingPeerAndFreesTheSlot() throws Exception {
        TestPeer host = connect("roomEE");
        TestPeer joiner = connect("roomEE");
        awaitMessage(host);

        joiner.session.close();
        JsonNode event = json(awaitMessage(host));
        assertThat(event.get("type").asText()).isEqualTo("peer_left");

        // The room is down to one peer again: a fresh peer can join and the
        // remaining one is promoted back to offerer.
        TestPeer next = connect("roomEE");
        JsonNode rejoin = json(awaitMessage(host));
        assertThat(rejoin.get("type").asText()).isEqualTo("peer_joined");
        assertSilent(next);
        assertThat(handler.roomCount()).isGreaterThanOrEqualTo(1);
    }

    @Test
    void invalidRoomIdIsRejectedDuringHandshake() throws Exception {
        TestPeer bad = connect("x.y"); // dot is outside the room-id pattern

        JsonNode error = json(awaitMessage(bad));
        assertThat(error.get("type").asText()).isEqualTo("error");
        assertThat(error.get("code").asText()).isEqualTo("bad_room");
        assertThat(bad.closed.await(3, TimeUnit.SECONDS)).isTrue();
    }

    @Test
    void emptyRoomsAreEvictedFromMemory() throws Exception {
        int before = handler.roomCount();
        TestPeer host = connect("roomFF");
        TestPeer joiner = connect("roomFF");
        awaitMessage(host);
        assertThat(handler.roomCount()).isGreaterThan(before);

        host.session.close();
        joiner.session.close();
        long deadline = System.currentTimeMillis() + 3000;
        while (handler.roomCount() > before && System.currentTimeMillis() < deadline) {
            Thread.sleep(50);
        }
        assertThat(handler.roomCount()).isEqualTo(before);
    }

    @Test
    void handshakeFromAllowedOriginSucceeds() throws Exception {
        WebSocketHttpHeaders headers = new WebSocketHttpHeaders();
        headers.setOrigin("http://localhost:5173");

        TestPeer peer = connectWithHeaders("roomGG2", headers);

        // Fully usable: the peer joins and is visible to a second connection.
        TestPeer other = connect("roomGG2");
        JsonNode event = json(awaitMessage(peer));
        assertThat(event.get("type").asText()).isEqualTo("peer_joined");
        assertSilent(other);
    }

    @Test
    void handshakeFromForeignOriginIsRejected() throws Exception {
        WebSocketHttpHeaders headers = new WebSocketHttpHeaders();
        headers.setOrigin("https://evil.example");

        Throwable thrown = org.assertj.core.api.Assertions.catchThrowable(
                () -> connectWithHeaders("roomHH2", headers));

        assertThat(thrown).isNotNull();
        assertThat(rootMessages(thrown)).contains("403");
    }

    /** Unwrap nested causes so assertions work across client implementations. */
    private static String rootMessages(Throwable t) {
        StringBuilder sb = new StringBuilder();
        while (t != null) {
            sb.append(t.getMessage()).append('\n');
            t = t.getCause();
        }
        return sb.toString();
    }

    private TestPeer connectWithHeaders(String roomId, WebSocketHttpHeaders headers)
            throws Exception {
        TestPeer peer = new TestPeer();
        var wsHandler = new TextWebSocketHandler() {
            @Override
            public void afterConnectionEstablished(WebSocketSession session) {
                peer.session = session;
                peer.open.countDown();
            }

            @Override
            protected void handleTextMessage(WebSocketSession session, TextMessage message) {
                peer.messages.add(message.getPayload());
            }
        };
        URI uri = URI.create("ws://localhost:" + port + "/ws/room/" + roomId);
        client.execute(wsHandler, headers, uri).get(5, TimeUnit.SECONDS);
        assertThat(peer.open.await(5, TimeUnit.SECONDS)).isTrue();
        return peer;
    }
}
