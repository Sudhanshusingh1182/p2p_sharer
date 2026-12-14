package com.p2pdrop.drop;

/**
 * Raised when accepting a drop would push stored ciphertext past the heap
 * budget ({@code app.drop.max-total-bytes}). Maps to HTTP 507 — the server
 * refuses politely instead of dying with an OutOfMemoryError.
 */
public class StorageFullException extends RuntimeException {

    public StorageFullException() {
        super("Dead drop storage is full");
    }
}
