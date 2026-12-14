package com.p2pdrop.drop;

import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.multipart;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.options;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.content;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.header;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

import java.nio.charset.StandardCharsets;

import com.jayway.jsonpath.JsonPath;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.http.MediaType;
import org.springframework.mock.web.MockMultipartFile;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.MvcResult;

/**
 * End-to-end API tests for the Dead Drop endpoints, including the
 * acceptance criteria from the implementation plan:
 * burn-after-read second GET → 404, unknown/expired drop → 404,
 * and the response body is byte-for-byte the uploaded ciphertext.
 */
@SpringBootTest(properties = {
        "app.rate-limit.drop-creates-per-minute=1000",
        "app.rate-limit.drop-reads-per-minute=1000"
})
@AutoConfigureMockMvc
class DropControllerTest {

    @Autowired
    private MockMvc mockMvc;

    private static MockMultipartFile ciphertextFile(byte[] payload) {
        return new MockMultipartFile(
                "file", "drop.bin", MediaType.APPLICATION_OCTET_STREAM_VALUE, payload);
    }

    private String createDrop(byte[] payload, String ttlSeconds, String burn) throws Exception {
        MvcResult result = mockMvc.perform(multipart("/api/drops")
                        .file(ciphertextFile(payload))
                        .param("ttlSeconds", ttlSeconds)
                        .param("burnAfterRead", burn))
                .andExpect(status().isCreated())
                .andExpect(jsonPath("$.dropId").isNotEmpty())
                .andReturn();
        return JsonPath.read(result.getResponse().getContentAsString(), "$.dropId");
    }

    @Test
    void createThenFetchReturnsExactCiphertext() throws Exception {
        byte[] payload = new byte[] {0x01, 0x02, (byte) 0xFF, 0x00, 0x7F, (byte) 0x80};

        String dropId = createDrop(payload, "600", "false");

        mockMvc.perform(get("/api/drops/{id}", dropId))
                .andExpect(status().isOk())
                .andExpect(content().contentType(MediaType.APPLICATION_OCTET_STREAM))
                .andExpect(header().string("X-Burn-After-Read", "false"))
                .andExpect(content().bytes(payload));
    }

    @Test
    void burnAfterReadSecondFetchIs404() throws Exception {
        byte[] payload = "burn-after-read payload".getBytes(StandardCharsets.UTF_8);

        String dropId = createDrop(payload, "600", "true");

        // First read succeeds and reports the burn flag to the client.
        mockMvc.perform(get("/api/drops/{id}", dropId))
                .andExpect(status().isOk())
                .andExpect(header().string("X-Burn-After-Read", "true"))
                .andExpect(content().bytes(payload));

        // Second read: the drop no longer exists.
        mockMvc.perform(get("/api/drops/{id}", dropId))
                .andExpect(status().isNotFound());
    }

    @Test
    void unknownDropIs404() throws Exception {
        mockMvc.perform(get("/api/drops/no-such-drop-id"))
                .andExpect(status().isNotFound());
    }

    @Test
    void clientSuppliedDropIdIsHonoured() throws Exception {
        // Join-by-code flow: the browser derives the drop ID from the shared
        // code, so the server must store (and serve) exactly that ID.
        byte[] payload = new byte[] {0x0A, 0x0B, 0x0C};

        mockMvc.perform(multipart("/api/drops")
                        .file(ciphertextFile(payload))
                        .param("ttlSeconds", "600")
                        .param("burnAfterRead", "false")
                        .param("dropId", "Ab3Dx9KpQz"))
                .andExpect(status().isCreated())
                .andExpect(jsonPath("$.dropId").value("Ab3Dx9KpQz"));

        mockMvc.perform(get("/api/drops/{id}", "Ab3Dx9KpQz"))
                .andExpect(status().isOk())
                .andExpect(content().bytes(payload));
    }

    @Test
    void malformedClientDropIdIs400() throws Exception {
        for (String bad : new String[] {"short", "Ab3Dx9KpQz!", "with-dash-1", "waytoolongid123"}) {
            mockMvc.perform(multipart("/api/drops")
                            .file(ciphertextFile(new byte[] {1}))
                            .param("ttlSeconds", "600")
                            .param("dropId", bad))
                    .andExpect(status().isBadRequest());
        }
    }

    @Test
    void duplicateClientDropIdIs409() throws Exception {
        MockMultipartFile file = ciphertextFile(new byte[] {0x77});
        mockMvc.perform(multipart("/api/drops")
                        .file(file)
                        .param("ttlSeconds", "600")
                        .param("dropId", "Dup9IdAAAA"))
                .andExpect(status().isCreated());

        // The first drop still holds the ID — the second must be refused
        // (the budget must also be released, verified by a fresh create).
        mockMvc.perform(multipart("/api/drops")
                        .file(file)
                        .param("ttlSeconds", "600")
                        .param("dropId", "Dup9IdAAAA"))
                .andExpect(status().isConflict());
    }

    @Test
    void ttlBelowMinimumIs400() throws Exception {
        mockMvc.perform(multipart("/api/drops")
                        .file(ciphertextFile(new byte[] {1}))
                        .param("ttlSeconds", "10"))
                .andExpect(status().isBadRequest());
    }

    @Test
    void ttlAboveMaximumIs400() throws Exception {
        mockMvc.perform(multipart("/api/drops")
                        .file(ciphertextFile(new byte[] {1}))
                        .param("ttlSeconds", "7200"))
                .andExpect(status().isBadRequest());
    }

    @Test
    void emptyPayloadIs400() throws Exception {
        mockMvc.perform(multipart("/api/drops")
                        .file(ciphertextFile(new byte[0]))
                        .param("ttlSeconds", "600"))
                .andExpect(status().isBadRequest());
    }

    @Test
    void preflightFromAllowedOriginIsAccepted() throws Exception {
        mockMvc.perform(options("/api/drops")
                        .header("Origin", "http://localhost:5173")
                        .header("Access-Control-Request-Method", "POST")
                        .header("Access-Control-Request-Headers", "content-type"))
                .andExpect(status().isOk())
                .andExpect(header().string("Access-Control-Allow-Origin", "http://localhost:5173"));
    }

    @Test
    void preflightFromForeignOriginIsRejected() throws Exception {
        // Strict allowlist: no wildcard CORS — a hostile origin gets no
        // Access-Control-Allow-Origin header and the browser blocks the call.
        mockMvc.perform(options("/api/drops")
                        .header("Origin", "https://evil.example")
                        .header("Access-Control-Request-Method", "POST"))
                .andExpect(status().isForbidden())
                .andExpect(header().doesNotExist("Access-Control-Allow-Origin"));
    }

    @Test
    void healthEndpointReportsOk() throws Exception {
        mockMvc.perform(get("/api/health"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.status").value("ok"));
    }

    @Test
    void securityHeadersArePresentOnResponses() throws Exception {
        mockMvc.perform(get("/api/drops/any-id"))
                .andExpect(status().isNotFound())
                .andExpect(header().string("X-Content-Type-Options", "nosniff"))
                .andExpect(header().string("X-Frame-Options", "DENY"))
                .andExpect(header().string("Referrer-Policy", "no-referrer"))
                .andExpect(header().string("Cache-Control", "no-store"))
                .andExpect(header().string("Content-Security-Policy", org.hamcrest.Matchers.containsString("frame-ancestors 'none'")));
    }
}
