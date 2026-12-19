import { PlayerInput } from "../player";

/* An input frame on the wire: 4 bytes, the stick axes as int8, the button bits, and the pointer (a clicked menu
   option + 1, or 0). An empty array, which the netcode uses before a player's first input, decodes as idle. */
export const INPUT_BYTES = 4;

export function encodeNetInput(input: PlayerInput | undefined): Uint8Array {
    const bytes = new Uint8Array(INPUT_BYTES);
    if (input) {
        bytes[0] = input.x & 0xff;
        bytes[1] = input.y & 0xff;
        bytes[2] = input.buttons & 0xff;
        bytes[3] = (input.pointer || 0) & 0xff;
    }
    return bytes;
}

export function decodeNetInput(bytes: Uint8Array | undefined): PlayerInput {
    if (!bytes || bytes.length < INPUT_BYTES) {
        return { x: 0, y: 0, buttons: 0 };
    }
    const axis = (b: number) => (b << 24) >> 24;
    const input: PlayerInput = { x: axis(bytes[0]), y: axis(bytes[1]), buttons: bytes[2] };
    if (bytes[3]) {
        input.pointer = bytes[3];
    }
    return input;
}
