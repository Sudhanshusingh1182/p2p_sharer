package com.p2pdrop.drop;

/**
 * Result of a successful drop read.
 *
 * @param data ciphertext payload
 * @param burn whether the drop was burned (destroyed) by this read
 */
public record DropRead(byte[] data, boolean burn) {
}
