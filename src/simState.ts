/* Binary snapshots of the simulation, for rollback and for checking that two machines agree.
   Every value is written as a float64, so a snapshot restores the exact numbers it saved. */

export class SimWriter {
    private _values: number[] = [];

    /* Writes a number; undefined is written as NaN. */
    num(value: number | undefined): void {
        this._values.push(value === undefined ? NaN : value);
    }

    /* Writes a boolean as 1 or 0; undefined is written as NaN. */
    bool(value: boolean | undefined): void {
        this._values.push(value === undefined ? NaN : value ? 1 : 0);
    }

    bytes(): Uint8Array {
        return new Uint8Array(new Float64Array(this._values).buffer);
    }
}

export class SimReader {
    private _values: Float64Array;
    private _next = 0;

    constructor(bytes: Uint8Array) {
        /* Copy so the view is aligned for Float64Array whatever the source buffer's offset. */
        this._values = new Float64Array(bytes.slice().buffer);
    }

    /* Reads a number written by SimWriter.num; NaN reads back as undefined. */
    num(): number | undefined {
        const value = this._values[this._next++];
        return Number.isNaN(value) ? undefined : value;
    }

    bool(): boolean | undefined {
        const value = this._values[this._next++];
        return Number.isNaN(value) ? undefined : value !== 0;
    }

    /* True once every value has been read. */
    done(): boolean {
        return this._next === this._values.length;
    }
}

/* 32-bit FNV-1a hash of BYTES. */
export function hashBytes(bytes: Uint8Array): number {
    let hash = 0x811c9dc5;
    for (let i = 0; i < bytes.length; i++) {
        hash ^= bytes[i];
        hash = Math.imul(hash, 0x01000193);
    }
    return hash >>> 0;
}
