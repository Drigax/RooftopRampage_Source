import gunmanSprites from "./data/gunman.sprites.json";
import gunmanTiming from "./data/gunman.timing.json";

/* A sprite sheet's manifest: each animation's cells in frame order, by name, and the palettes that color the sheet.
   The sheet stores palette indices; palettes[n][i] is color i of palette n, as "#rrggbb". */
export interface SpriteManifest {
    sheet: string;
    cellSize: number;
    columns: number;
    animations: { [name: string]: { cells: number[] } };
    palettes: string[][];
}

/* One animation state's timing. Frame indices count from the animation's first frame. */
export interface StateTiming {
    animation: string;
    /* Milliseconds of simulation time per frame. */
    delay: number;
    loop: boolean;
    reverse?: boolean;
    startup?: number;
    active?: number;
    recovery?: number;
}

/* A character's timing data: each animation state's timing, by state name. */
export interface TimingData {
    states: { [name: string]: StateTiming };
}

/* The fields of an animation state or attack that timing data sets. */
export interface TimedState {
    from: number;
    to: number;
    speed: number;
    reverse: boolean;
    loop: boolean;
    startupFrame?: number;
    activeFrame?: number;
    recoveryFrame?: number;
}

const STATE_KEYS = new Set(["animation", "delay", "loop", "reverse", "startup", "active", "recovery"]);

/* A character's sprite manifest and timing data, checked against each other when constructed: every state names an
   animation in the manifest, each animation's cells are consecutive, every phase index falls within its
   animation's frames, and the palettes are "#rrggbb" colors, the same number in each. A failed check throws, naming
   the character and the state. */
export class AnimationData {
    private readonly _applied = new Set<string>();

    constructor(readonly character: string, readonly sprites: SpriteManifest, readonly timing: TimingData) {
        const size = sprites.palettes?.[0]?.length ?? 0;
        if (!size || sprites.palettes.some((palette) => palette.length !== size || palette.some((c) => !/^#[0-9a-f]{6}$/i.test(c)))) {
            this._fail("palettes need the same number of #rrggbb colors each");
        }
        for (const [name, anim] of Object.entries(sprites.animations)) {
            const cells = anim.cells;
            if (!cells.length || cells.some((cell, i) => i > 0 && cell !== cells[i - 1] + 1)) {
                this._fail(`animation ${name} needs consecutive cells`);
            }
        }
        for (const [name, state] of Object.entries(timing.states)) {
            const unknown = Object.keys(state).filter((key) => !STATE_KEYS.has(key));
            if (unknown.length) {
                this._fail(`state ${name} has unknown fields ${unknown.join(", ")}`);
            }
            const anim = sprites.animations[state.animation];
            if (!anim) {
                this._fail(`state ${name} names missing animation ${state.animation}`);
            }
            if (!(state.delay > 0)) {
                this._fail(`state ${name} needs a positive delay`);
            }
            for (const phase of ["startup", "active", "recovery"] as const) {
                const index = state[phase];
                if (index !== undefined && !(Number.isInteger(index) && index >= 0 && index < anim.cells.length)) {
                    this._fail(`state ${name} has ${phase} ${index} outside its ${anim.cells.length} frames`);
                }
            }
        }
    }

    /* Sets STATE's cell range, delay, loop and direction, and an attack's phase cells, from the state named NAME. */
    public apply(state: TimedState, name: string): void {
        const timing = this.timing.states[name];
        if (!timing) {
            this._fail(`no timing for state ${name}`);
        }
        const cells = this.sprites.animations[timing.animation].cells;
        state.from = cells[0];
        state.to = cells[cells.length - 1];
        state.speed = timing.delay;
        state.loop = timing.loop;
        state.reverse = !!timing.reverse;
        if (timing.active !== undefined) {
            state.startupFrame = state.from + (timing.startup ?? 0);
            state.activeFrame = state.from + timing.active;
            state.recoveryFrame = state.from + (timing.recovery ?? cells.length - 1);
        }
        this._applied.add(name);
    }

    /* Throws when a state in the timing data was never applied, which means a misnamed state in the data or the kit. */
    public checkAllApplied(): void {
        const unused = Object.keys(this.timing.states).filter((name) => !this._applied.has(name));
        if (unused.length) {
            this._fail(`timing for states no kit uses: ${unused.join(", ")}`);
        }
    }

    private _fail(message: string): never {
        throw new Error(`${this.character} animation data: ${message}`);
    }
}

export const GUNMAN_ANIMATIONS = new AnimationData("gunman", gunmanSprites as SpriteManifest, gunmanTiming as TimingData);
