import { utf8Decode, utf8Encode } from "../../../../packages/client-runtime/src/relayCrypto.ts";

export const BIN_OP_HTTP_REQ = 0x01;
export const BIN_OP_HTTP_FRAME = 0x02;

export const RELAY_FEATURE_HTTP_ACK = "http_ack";
export const RELAY_FEATURE_HTTP_ACK_SEQ = "http_ack_seq";
export const RELAY_FEATURE_LARGE_FRAMES = "http_large_frames";

export const encodeRelayBinaryFrame = (
  opcode: number,
  reqId: string,
  payload: Uint8Array,
): Uint8Array => {
  const idBytes = utf8Encode(reqId);
  const out = new Uint8Array(2 + idBytes.byteLength + payload.byteLength);
  out[0] = opcode;
  out[1] = idBytes.byteLength;
  out.set(idBytes, 2);
  out.set(payload, 2 + idBytes.byteLength);
  return out;
};

export const decodeRelayBinaryFrame = (
  bytes: Uint8Array,
  expectedOpcode: number,
): { readonly reqId: string; readonly payload: Uint8Array } | undefined => {
  if (bytes.byteLength < 2 || bytes[0] !== expectedOpcode) return undefined;
  const idLen = bytes[1]!;
  if (idLen === 0 || 2 + idLen > bytes.byteLength) return undefined;
  return {
    reqId: utf8Decode(bytes.subarray(2, 2 + idLen)),
    payload: bytes.subarray(2 + idLen),
  };
};
