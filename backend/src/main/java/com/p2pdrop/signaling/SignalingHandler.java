package com.p2pdrop.signaling;

import java.io.IOException;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.regex.Pattern;

import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Component;
import org.springframework.web.socket.CloseStatus;
import org.springframework.web.socket.PingMessage;
import org.springframework.web.socket.PongMessage;
import org.springframework.web.socket.TextMessage;
import org.springframework.web.socket.WebSocketSession;
import org.springframework.web.socket.handler.TextWebSocketHandler;

/**
 * Raw WebSocket signaling relay for Live P2P rooms (Milestone 3).
 *
 * <p>Deliberately dumb: rooms are ephemeral, hold at most two peers, and the
 * server only forwards SDP/ICE JSON between them. It never sees the AES-GCM
 * key (that travels in the URL {@code #fragment}), the chat text, or the
 * files — those flow directly between browsers over the WebRTC data channel
 * once the handshake completes.
 *
 * <p>Room membership is guarded by a single lock on {@link #rooms}: joins and
 * leaves are rare and tiny, and one lock removes the subtle race where a
 * room empties concurrently with a new peer joining it.
 */
@Component
public class SignalingHandler extends TextWebSocketHandler {

    private static final Logger log = LoggerFactory.getLogger(SignalingHandler.class);

    /** At most two peers per room: one offerer, one answerer. */
    static final int MAX_PEERS = 2;

    /** Session attribute remembering which room a socket belongs to. */
    private static final String ROOM_ATTR = "roomId";

    /** Room IDs are short base62 tokens (6 chars on the client). */
    private static final Pattern ROOM_ID_PATTERN = Pattern.compile("[A-Za-z0-9_-]{2,64}");

    /** Guard against absurd payloads before JSON parsing (SDP is a few KB). */
    private static final int MAX_SIGNAL_BYTES = 16 * 1024;

    /**
     * Liveness bookkeeping (Milestone 5): the server pings sessions that have
     * been silent, and browsers answer with pongs automatically, so a healthy
     * waiting peer stays connected indefinitely while a dead one (killed tab,
     * dropped network) is reclaimed after {@link #IDLE_TIMEOUT_MS} instead of
     * leaking its room slot and socket forever.
     */
    static final long KEEPALIVE_INTERVAL_MS = 30_000;
    static final long IDLE_TIMEOUT_MS = 90_000;

    private final Map<String, List<WebSocketSession>> rooms = new HashMap<>();
    private final ConcurrentHashMap<String, WebSocketSession> sessions = new ConcurrentHashMap<>();
    private final ConcurrentHashMap<String, Long> lastActivity = new ConcurrentHashMap<>();
    private final ObjectMapper mapper;

    public SignalingHandler(ObjectMapper mapper) {
        this.mapper = mapper;
    }

    @Override
    public void afterConnectionEstablished(WebSocketSession session) throws Exception {
        String roomId = roomIdOf(session);
        if (roomId == null) {
            log.warn("Rejecting connection with invalid room id: {}", session.getUri());
            sendJson(session, error("bad_room"));
            session.close(CloseStatus.BAD_DATA.withReason("invalid room id"));
            return;
        }

        boolean rejected = false;
        WebSocketSession firstPeer = null;
        int peerCount = 0;
        synchronized (rooms) {
            List<WebSocketSession> peers = rooms.computeIfAbsent(roomId, id -> new ArrayList<>());
            if (peers.size() >= MAX_PEERS) {
                rejected = true;
            } else {
                peers.add(session);
                peerCount = peers.size();
                session.getAttributes().put(ROOM_ATTR, roomId);
                if (peerCount == MAX_PEERS) {
                    firstPeer = peers.get(0);
                }
            }
        }

        if (rejected) {
            log.info("Room {} already has {} peers — rejecting third connection", roomId, MAX_PEERS);
            sendJson(session, error("room_full"));
            session.close(CloseStatus.POLICY_VIOLATION.withReason("room full"));
            return;
        }

        log.info("Peer joined room {} ({}/{})", roomId, peerCount, MAX_PEERS);
        sessions.put(session.getId(), session);
        touch(session);
        if (firstPeer != null) {
            // The peer already waiting becomes the WebRTC offerer.
            sendJson(firstPeer, event("peer_joined"));
        }
    }

    @Override
    protected void handleTextMessage(WebSocketSession session, TextMessage message) {
        touch(session);
        String roomId = (String) session.getAttributes().get(ROOM_ATTR);
        if (roomId == null) {
            return;
        }
        String payload = message.getPayload();
        if (!isRelayable(payload)) {
            log.debug("Dropping non-relayable payload from session {}", session.getId());
            return;
        }

        WebSocketSession other = null;
        synchronized (rooms) {
            List<WebSocketSession> peers = rooms.get(roomId);
            if (peers != null) {
                for (WebSocketSession peer : peers) {
                    if (peer != session) {
                        other = peer;
                        break;
                    }
                }
            }
        }
        if (other != null) {
            sendText(other, payload);
        }
    }

    @Override
    protected void handlePongMessage(WebSocketSession session, PongMessage message) {
        touch(session); // protocol-level answer to our keepalive ping
    }

    @Override
    public void afterConnectionClosed(WebSocketSession session, CloseStatus status) throws Exception {
        sessions.remove(session.getId());
        lastActivity.remove(session.getId());
        String roomId = (String) session.getAttributes().get(ROOM_ATTR);
        if (roomId == null) {
            return;
        }
        WebSocketSession remaining = null;
        int peerCount = 0;
        synchronized (rooms) {
            List<WebSocketSession> peers = rooms.get(roomId);
            if (peers != null) {
                peers.remove(session);
                peerCount = peers.size();
                if (peerCount == 0) {
                    rooms.remove(roomId);
                } else {
                    remaining = peers.get(0);
                }
            }
        }
        log.info("Peer left room {} ({} remaining)", roomId, peerCount);
        if (remaining != null) {
            sendJson(remaining, event("peer_left"));
        }
    }

    @Override
    public void handleTransportError(WebSocketSession session, Throwable exception) throws Exception {
        log.debug("Transport error in room {}: {}",
                session.getAttributes().get(ROOM_ATTR), exception.getMessage());
        if (session.isOpen()) {
            session.close(CloseStatus.SERVER_ERROR);
        }
    }

    /**
     * Ping silent sessions and close the dead ones (Milestone 5: socket-exhaustion
     * protection). A live browser answers pings with pongs, refreshing its
     * activity stamp; a vanished peer hits the timeout and frees its slot.
     */
    @Scheduled(fixedRate = KEEPALIVE_INTERVAL_MS)
    public void sweepIdleSessions() {
        long now = System.currentTimeMillis();
        sessions.forEach((id, session) -> {
            Long last = lastActivity.get(id);
            if (last == null || !session.isOpen()) {
                return;
            }
            long idle = now - last;
            if (idle >= IDLE_TIMEOUT_MS) {
                log.info("Closing signaling session {} after {}ms of silence", id, idle);
                lastActivity.remove(id);
                sessions.remove(id);
                try {
                    session.close(new CloseStatus(4408, "Idle timeout"));
                } catch (IOException e) {
                    log.debug("Session {} already gone: {}", id, e.getMessage());
                }
            } else if (idle >= KEEPALIVE_INTERVAL_MS) {
                try {
                    synchronized (session) {
                        session.sendMessage(new PingMessage(
                                java.nio.ByteBuffer.wrap("ka".getBytes(java.nio.charset.StandardCharsets.UTF_8))));
                    }
                } catch (IOException | IllegalStateException e) {
                    // Socket died between isOpen and send — the close path cleans up.
                    log.debug("Keepalive ping to {} failed: {}", id, e.getMessage());
                }
            }
        });
    }

    private void touch(WebSocketSession session) {
        lastActivity.put(session.getId(), System.currentTimeMillis());
    }

    /**
     * Only raw SDP/ICE envelopes are forwarded, and only verbatim — the
     * server never constructs or interprets signaling content itself.
     */
    private boolean isRelayable(String payload) {
        if (payload.length() > MAX_SIGNAL_BYTES) {
            return false;
        }
        JsonNode node;
        try {
            node = mapper.readTree(payload);
        } catch (JsonProcessingException e) {
            return false;
        }
        if (node == null || !node.isObject()) {
            return false;
        }
        JsonNode type = node.get("type");
        if (type == null || !type.isTextual()) {
            return false;
        }
        return switch (type.asText()) {
            case "offer", "answer" -> node.get("sdp") != null && node.get("sdp").isTextual();
            case "ice" -> node.get("candidate") != null && node.get("candidate").isObject();
            default -> false;
        };
    }

    /** Last path segment of {@code /ws/room/{roomId}}, validated against the room pattern. */
    private String roomIdOf(WebSocketSession session) {
        String path = session.getUri() != null ? session.getUri().getPath() : null;
        if (path == null) {
            return null;
        }
        int slash = path.lastIndexOf('/');
        String roomId = slash >= 0 ? path.substring(slash + 1) : "";
        return ROOM_ID_PATTERN.matcher(roomId).matches() ? roomId : null;
    }

    private void sendJson(WebSocketSession session, ObjectNode node) {
        sendText(session, node.toString());
    }

    /** Sends to a single peer; {@code WebSocketSession} is not thread-safe, so lock it. */
    private void sendText(WebSocketSession session, String payload) {
        if (!session.isOpen()) {
            return;
        }
        try {
            synchronized (session) {
                session.sendMessage(new TextMessage(payload));
            }
        } catch (IOException | IllegalStateException e) {
            // IOException: socket died mid-send. IllegalStateException: the
            // session closed between the isOpen() check and the send (the two
            // sides often disconnect at the same instant) — both are benign.
            log.debug("Failed to send to session {}: {}", session.getId(), e.getMessage());
        }
    }

    private ObjectNode event(String type) {
        return mapper.createObjectNode().put("type", type);
    }

    private ObjectNode error(String code) {
        return mapper.createObjectNode().put("type", "error").put("code", code);
    }

    /** Number of rooms currently held (diagnostics/tests). */
    public int roomCount() {
        synchronized (rooms) {
            return rooms.size();
        }
    }
}
