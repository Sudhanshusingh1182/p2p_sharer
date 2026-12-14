package com.p2pdrop.drop;

import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.multipart;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.header;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

import com.jayway.jsonpath.JsonPath;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.mock.web.MockMultipartFile;
import org.springframework.test.web.servlet.MockMvc;

/**
 * Milestone 5 heap protection: the byte budget refuses new drops with 507
 * before the process can die of OutOfMemoryError, and frees space again when
 * drops are burned or expire.
 */
@SpringBootTest(properties = {
        "app.drop.max-total-bytes=1024",
        "app.rate-limit.drop-creates-per-minute=100",
        "app.rate-limit.drop-reads-per-minute=100"
})
@AutoConfigureMockMvc
class StorageCapTest {

    @Autowired
    private MockMvc mockMvc;

    private static MockMultipartFile fileOf(int bytes) {
        return new MockMultipartFile(
                "file", "drop.bin", "application/octet-stream", new byte[bytes]);
    }

    @Test
    void overBudgetCreateIs507AndBurningFreesSpace() throws Exception {
        // 600 bytes fits (budget 1024).
        String body = mockMvc.perform(multipart("/api/drops")
                        .file(fileOf(600))
                        .param("ttlSeconds", "600")
                        .param("burnAfterRead", "true"))
                .andExpect(status().isCreated())
                .andReturn()
                .getResponse()
                .getContentAsString();
        String dropId = JsonPath.read(body, "$.dropId");

        // Another 600 would exceed the budget → polite 507, not a crash.
        mockMvc.perform(multipart("/api/drops")
                        .file(fileOf(600))
                        .param("ttlSeconds", "600"))
                .andExpect(status().isInsufficientStorage());

        // Reading (and burning) the first drop releases its budget…
        mockMvc.perform(get("/api/drops/{id}", dropId))
                .andExpect(status().isOk())
                .andExpect(header().string("X-Burn-After-Read", "true"));

        // …so a new 600-byte drop fits again.
        mockMvc.perform(multipart("/api/drops")
                        .file(fileOf(600))
                        .param("ttlSeconds", "600"))
                .andExpect(status().isCreated());
    }
}
