// Native messaging framing: 4-byte native-endian uint32 length + UTF-8 JSON.
import os from 'node:os';

// Chrome limits host-to-browser native messages to 1 MiB. Inbound messages
// from the extension may be larger, so the decoder keeps its own limit.
export const MAX_MESSAGE_BYTES = 1024 * 1024;
export const MAX_OUTBOUND_MESSAGE_BYTES = MAX_MESSAGE_BYTES;
export const MAX_INBOUND_MESSAGE_BYTES = 64 * 1024 * 1024;
const ENDIAN = os.endianness() === 'BE' ? 'BE' : 'LE';

/** Encode one protocol message into a length-prefixed Buffer. */
export function encodeMessage(message) {
  const json = Buffer.from(JSON.stringify(message), 'utf8');
  if (json.length > MAX_OUTBOUND_MESSAGE_BYTES) {
    throw new Error(`Message is too large (${json.length} bytes, limit ${MAX_OUTBOUND_MESSAGE_BYTES})`);
  }
  const frame = Buffer.allocUnsafe(4 + json.length);
  if (ENDIAN === 'BE') {
    frame.writeUInt32BE(json.length, 0);
  } else {
    frame.writeUInt32LE(json.length, 0);
  }
  json.copy(frame, 4);
  return frame;
}

/**
 * Incremental decoder for native messaging frames.
 * push(chunk) accepts arbitrary Buffer chunks (split headers, multiple frames, ...).
 */
export class MessageDecoder {
  constructor({ onMessage, onError, maxBytes = MAX_INBOUND_MESSAGE_BYTES } = {}) {
    this.onMessage = onMessage || (() => {});
    this.onError = onError || (() => {});
    this.maxBytes = maxBytes;
    this.buffer = Buffer.alloc(0);
  }

  push(chunk) {
    if (!chunk || chunk.length === 0) return;
    const piece = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    this.buffer = this.buffer.length === 0 ? piece : Buffer.concat([this.buffer, piece]);
    this.#drain();
  }

  #drain() {
    while (this.buffer.length >= 4) {
      const length = ENDIAN === 'BE' ? this.buffer.readUInt32BE(0) : this.buffer.readUInt32LE(0);
      if (length > this.maxBytes) {
        this.onError(new Error(`Message length ${length} exceeds maximum ${this.maxBytes}`));
        this.buffer = Buffer.alloc(0);
        return;
      }
      if (this.buffer.length < 4 + length) return;
      const raw = this.buffer.subarray(4, 4 + length);
      this.buffer = this.buffer.subarray(4 + length);
      let message;
      try {
        message = JSON.parse(raw.toString('utf8'));
      } catch (err) {
        this.onError(err, raw.toString('utf8'));
        continue;
      }
      this.onMessage(message);
    }
  }
}

/** Writer that only emits framed protocol messages on the given stream. */
export function createMessageWriter(stream) {
  return {
    write(message) {
      const frame = encodeMessage(message);
      return stream.write(frame);
    },
  };
}
