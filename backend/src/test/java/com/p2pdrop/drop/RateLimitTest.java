package com.p2pdrop.drop;

import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.multipart;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.mock.web.MockMultipartFile;
import org.springframework.test.web.servlet.MockMvc;

/**
 * Milestone 5 abuse protection: per-IP rate limits return 429 instead of
 * letting one client flood the store or hammer reads.
 *
 * <p>Deliberately tiny limits so the test fits inside a single window.
 */
@SpringBootTest(properties = {
        "app.rate-limit.drop-creates-per-minute=2",
        "app.rate-limit.drop-reads-per-minute=1"
})
@AutoConfigureMockMvc
class RateLimitTest {

    @Autowired
    private MockMvc mockMvc;

    private static MockMultipartFile file() {
        return new MockMultipartFile(
                "file", "drop.bin", "application/octet-stream", new byte[] {1, 2, 3});
    }

    @Test
    void thirdCreateInOneMinuteIs429() throws Exception {
        mockMvc.perform(multipart("/api/drops").file(file()).param("ttlSeconds", "600"))
                .andExpect(status().isCreated());
        mockMvc.perform(multipart("/api/drops").file(file()).param("ttlSeconds", "600"))
                .andExpect(status().isCreated());
        mockMvc.perform(multipart("/api/drops").file(file()).param("ttlSeconds", "600"))
                .andExpect(status().isTooManyRequests());
    }

    @Test
    void secondReadInOneMinuteIs429() throws Exception {
        // Quota is checked before anything else — even unknown ids count.
        mockMvc.perform(get("/api/drops/never-exists"))
                .andExpect(status().isNotFound());
        mockMvc.perform(get("/api/drops/never-exists"))
                .andExpect(status().isTooManyRequests());
    }
}
