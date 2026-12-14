package com.p2pdrop.signaling;

import java.time.Duration;
import java.util.Map;

import com.p2pdrop.config.RateLimiter;
import jakarta.servlet.ServletContext;
import jakarta.websocket.server.ServerContainer;

import org.springframework.beans.factory.SmartInitializingSingleton;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.context.annotation.Configuration;
import org.springframework.http.HttpStatus;
import org.springframework.http.server.ServerHttpRequest;
import org.springframework.http.server.ServerHttpResponse;
import org.springframework.web.context.ServletContextAware;
import org.springframework.web.socket.WebSocketHandler;
import org.springframework.web.socket.config.annotation.EnableWebSocket;
import org.springframework.web.socket.config.annotation.WebSocketConfigurer;
import org.springframework.web.socket.config.annotation.WebSocketHandlerRegistry;
import org.springframework.web.socket.server.HandshakeInterceptor;

/**
 * Wires the raw signaling handler at {@code /ws/room/{roomId}}.
 *
 * <p>Raw {@code TextWebSocketHandler} on purpose — no STOMP, no SockJS: the
 * protocol is a handful of JSON events, and skipping those stacks keeps the
 * relay trivial to audit (an untrusted server should see as little logic as
 * possible).
 *
 * <p>Message buffer sizes are applied by looking the {@link ServerContainer}
 * attribute up directly instead of declaring a
 * {@code ServletServerContainerFactoryBean}: that factory bean hard-fails when
 * no container attribute exists (MockMvc tests), while this runs only when a
 * real WebSocket container is present.
 *
 * <p>Hardening (Milestone 5):
 * <ul>
 *   <li>strict {@code setAllowedOrigins(...)} — the same explicit origin list
 *       as the REST API (no wildcard patterns), so a foreign page cannot
 *       open a signaling socket;</li>
 *   <li>per-IP handshake rate limiting (429) against socket floods.</li>
 * </ul>
 */
@Configuration
@EnableWebSocket
public class SignalingConfig
        implements WebSocketConfigurer, ServletContextAware, SmartInitializingSingleton {

    /** Tomcat defaults to an 8 KB text buffer — SDP offers need headroom. */
    private static final int MAX_MESSAGE_BUFFER_BYTES = 64 * 1024;

    private static final Duration CONNECT_RATE_WINDOW = Duration.ofMinutes(1);

    private final SignalingHandler signalingHandler;
    private final RateLimiter rateLimiter;
    private ServletContext servletContext;

    @Value("${app.cors.allowed-origins}")
    private String[] allowedOrigins;

    @Value("${app.rate-limit.ws-connects-per-minute}")
    private int connectLimit;

    @Value("${app.rate-limit.use-forwarded-for}")
    private boolean useForwardedFor;

    public SignalingConfig(SignalingHandler signalingHandler, RateLimiter rateLimiter) {
        this.signalingHandler = signalingHandler;
        this.rateLimiter = rateLimiter;
    }

    @Override
    public void registerWebSocketHandlers(WebSocketHandlerRegistry registry) {
        registry.addHandler(signalingHandler, "/ws/room/{roomId}")
                // Exact origins only (same list as the REST API): Spring 403s
                // any handshake whose Origin header is not in this list.
                .setAllowedOrigins(allowedOrigins)
                .addInterceptors(rateLimitInterceptor());
    }

    /** Rejects handshake attempts from clients that exhausted their quota. */
    private HandshakeInterceptor rateLimitInterceptor() {
        return new HandshakeInterceptor() {
            @Override
            public boolean beforeHandshake(ServerHttpRequest request, ServerHttpResponse response,
                    WebSocketHandler wsHandler,
                    Map<String, Object> attributes) {
                String forwarded = request.getHeaders().getFirst("X-Forwarded-For");
                String remote = request.getRemoteAddress() != null
                        ? request.getRemoteAddress().getAddress().getHostAddress()
                        : null;
                String ip = RateLimiter.clientIp(forwarded, remote, useForwardedFor);
                if (rateLimiter.tryAcquire("ws-connect", ip, connectLimit, CONNECT_RATE_WINDOW)) {
                    return true;
                }
                response.setStatusCode(HttpStatus.TOO_MANY_REQUESTS);
                return false;
            }

            @Override
            public void afterHandshake(ServerHttpRequest request, ServerHttpResponse response,
                    WebSocketHandler wsHandler,
                    Exception exception) {
                // nothing to clean up
            }
        };
    }

    @Override
    public void setServletContext(ServletContext servletContext) {
        this.servletContext = servletContext;
    }

    /** After all beans exist (and the embedded container has started). */
    @Override
    public void afterSingletonsInstantiated() {
        if (servletContext == null) {
            return; // non-web or mock context — no container to tune
        }
        Object container = servletContext.getAttribute(ServerContainer.class.getName());
        if (container instanceof ServerContainer serverContainer) {
            serverContainer.setDefaultMaxTextMessageBufferSize(MAX_MESSAGE_BUFFER_BYTES);
            serverContainer.setDefaultMaxBinaryMessageBufferSize(MAX_MESSAGE_BUFFER_BYTES);
        }
    }

    /** Exposed so tests can assert the exact origin list in effect. */
    String[] allowedOrigins() {
        return allowedOrigins.clone();
    }
}
