package com.p2pdrop.drop;

/**
 * Thrown when a client-chosen drop ID (used by the join-by-code flow) already
 * holds a drop. The caller should mint a fresh code and retry — collisions on
 * a 60-bit ID space are astronomically rare.
 */
public class DropIdTakenException extends RuntimeException {

    public DropIdTakenException(String dropId) {
        super("Drop ID already in use: " + dropId);
    }
}
