import { createSession, Session, SessionState, asPlayerId } from "rollback-netcode";
import type { Game as RollbackGame, PlayerId, SessionConfig, TransportAdapter } from "rollback-netcode";
import { Player, PlayerInput } from "../player";
import { hashBytes } from "../simState";
import { encodeNetInput, decodeNetInput } from "./inputCodec";

/* The parts of Game the netcode drives. */
export interface NetplayGame {
    simTick: number;
    serialize(): Uint8Array;
    deserialize(bytes: Uint8Array): void;
    stepSimulation(inputs?: (PlayerInput | undefined)[]): void;
}

export interface NetplayOptions {
    game: NetplayGame;
    transport: TransportAdapter;
    localId: string;
    remoteId: string;
    /* The host is player 1 (slot 0), creates the room and starts the game; the guest is player 2 (slot 1). */
    host: boolean;
    /* Reads the local player's input frame for the next tick. */
    inputSource: () => PlayerInput | undefined;
    /* Ticks between a local press and the tick it acts on. */
    inputDelay?: number;
    config?: Partial<SessionConfig>;
    /* How many recent ticks of state hashes to keep for confirmedHashes(). */
    hashHistory?: number;
}

export interface NetplayStats {
    /* Ticks simulated forward, not counting re-simulation. */
    ticks: number;
    rollbacks: number;
    rolledBackTicks: number;
    maxRollback: number;
    /* Ticks skipped to let the other peer catch up. */
    skippedTicks: number;
    /* Ticks not run because the remote inputs were too far behind. */
    stalledTicks: number;
    desyncs: number;
    /* Smoothed ticks this peer runs ahead of the other; positive means ahead. */
    frameAdvantage: number;
    rtt: number;
    currentTick: number;
    confirmedTick: number;
}

/*
 * Two-player rollback netplay over rollback-netcode. The library runs the GGPO loop (predict the remote input, roll
 * back to a snapshot on a misprediction, re-simulate, compare state hashes and resynchronize from the host on a
 * desync). This adapter adds what the library leaves to the game:
 *
 * - Input delay: the input sampled on tick t is stored and sent for tick t + INPUT_DELAY, so it reaches the other peer
 *   that many ticks before it is needed, and arrivals within that time are never mispredicted. Session.tick only sets
 *   input for the current tick, so this goes through two members the library does not export (the session's engine
 *   and broadcastInput); the constructor checks they exist, and the package version is pinned exactly.
 * - Time sync: each peer estimates how far it runs ahead of the other from the remote confirmed tick (less the input
 *   delay, which both peers share) and half the round trip. The peer that is ahead skips one tick at a time (at most one every SKIP_SPACING ticks) while its
 *   smoothed advantage stays over one tick; the other peer runs at full speed.
 * - Presentation: a step for a tick already simulated is a re-simulation and runs with Player.presentationMuted set.
 * - Stalls: when the next tick would speculate past maxSpeculationTicks, the tick is not run and its input is kept,
 *   so the input sent for a tick never changes.
 */
export class NetplaySession {
    static readonly DEFAULT_INPUT_DELAY = 2;
    static readonly TICK_SECONDS = 1 / 60;
    static readonly MAX_TICKS_PER_FRAME = 8;
    static readonly SKIP_SPACING = 8;
    static readonly PING_INTERVAL_MS = 500;

    readonly localSlot: number;
    readonly remoteSlot: number;
    readonly stats: NetplayStats;
    readonly session: Session;
    /* Called once when the remote player leaves or disconnects. */
    onEnded: ((reason: string) => void) | null = null;
    onDesync: ((tick: number) => void) | null = null;

    private _game: NetplayGame;
    private _transport: TransportAdapter;
    private _localId: PlayerId;
    private _remoteId: PlayerId;
    private _host: boolean;
    private _inputSource: () => PlayerInput | undefined;
    private _inputDelay: number;
    private _internals: { engine: { setLocalInput(tick: number, input: Uint8Array): void, getLocalInput(tick: number): Uint8Array | undefined },
                          broadcastInput(tick: number, input: Uint8Array): void };
    private _accumulator = 0;
    private _ticksSinceSkip = 0;
    private _maxSpeculation: number;
    private _pinger: ReturnType<typeof setInterval> | null = null;
    private _ended = false;
    private _highestSimTick = -1;
    private _hashes = new Map<number, number>();
    private _hashHistory: number;

    constructor(options: NetplayOptions) {
        this._game = options.game;
        this._transport = options.transport;
        this._localId = asPlayerId(options.localId);
        this._remoteId = asPlayerId(options.remoteId);
        this._host = options.host;
        this._inputSource = options.inputSource;
        this.localSlot = options.host ? 0 : 1;
        this.remoteSlot = 1 - this.localSlot;
        this._hashHistory = options.hashHistory ?? 600;
        this._inputDelay = options.inputDelay ?? NetplaySession.DEFAULT_INPUT_DELAY;
        const config: Partial<SessionConfig> = { maxPlayers: 2, ...options.config };
        this._maxSpeculation = config.maxSpeculationTicks ?? 60;
        this.stats = { ticks: 0, rollbacks: 0, rolledBackTicks: 0, maxRollback: 0, skippedTicks: 0, stalledTicks: 0, desyncs: 0,
            frameAdvantage: 0, rtt: 0, currentTick: 0, confirmedTick: -1 };
        this.session = createSession({ game: this._wrapGame(), transport: this._transport, localPlayerId: this._localId, config });
        const internals = this.session as unknown as NetplaySession["_internals"];
        if (typeof internals.engine?.setLocalInput !== "function" || typeof internals.engine?.getLocalInput !== "function"
            || typeof internals.broadcastInput !== "function") {
            throw new Error("rollback-netcode no longer has Session.engine and Session.broadcastInput, which input delay needs");
        }
        this._internals = internals;
        this.session.on("desync", (tick) => {
            this.stats.desyncs++;
            this.onDesync?.(tick);
        });
        this.session.on("playerLeft", (player) => { if (player.id === this._remoteId) this._end("left"); });
        this.session.on("playerDropped", (id) => { if (id === this._remoteId) this._end("dropped"); });
        const previousDisconnect = this._transport.onDisconnect;
        this._transport.onDisconnect = (peerId) => {
            previousDisconnect?.(peerId);
            if (peerId === (this._remoteId as string)) this._end("disconnected");
        };
    }

    /* Host: opens the room and starts the game when the guest joins. Guest: joins the host. The game must already be
       at the session's start on both peers (Game.beginNetplaySession with the same seed). Resolves when play starts. */
    async start(): Promise<void> {
        const started = new Promise<void>((resolve) => this.session.on("gameStart", () => resolve()));
        if (this._host) {
            this.session.on("playerJoined", (player) => {
                if (player.id === this._remoteId && this.session.state === SessionState.Lobby) {
                    this.session.start();
                }
            });
            await this.session.createRoom();
        } else {
            await this.session.joinRoom("rooftop", this._remoteId as string);
        }
        this._pinger = setInterval(() => {
            if (this._transport.connectedPeers.has(this._remoteId as string)) this.session.sendPing(this._remoteId as string);
        }, NetplaySession.PING_INTERVAL_MS);
        return started;
    }

    get playing(): boolean {
        return this.session.state === SessionState.Playing;
    }

    /* Runs the ticks that ELAPSED seconds of real time call for. Replaces Game's own fixed-step loop while netplay is on. */
    advance(elapsed: number): void {
        if (!this.playing || this._ended) {
            return;
        }
        this._accumulator = Math.min(this._accumulator + elapsed, NetplaySession.TICK_SECONDS * NetplaySession.MAX_TICKS_PER_FRAME);
        while (this._accumulator >= NetplaySession.TICK_SECONDS) {
            this._accumulator -= NetplaySession.TICK_SECONDS;
            this.tick();
        }
    }

    /* One tick of real time: skips, stalls or runs the next simulation tick. */
    tick(): void {
        this._updateAdvantage();
        this._ticksSinceSkip++;
        if (this.stats.frameAdvantage > 1 && this._ticksSinceSkip >= NetplaySession.SKIP_SPACING) {
            this._ticksSinceSkip = 0;
            this.stats.skippedTicks++;
            return;
        }
        if (this.session.currentTick - this.session.confirmedTick >= this._maxSpeculation - 1) {
            this.stats.stalledTicks++;
            return;
        }
        const tick = this.session.currentTick;
        if (this._inputDelay > 0) {
            const future = tick + this._inputDelay;
            const sampled = encodeNetInput(this._inputSource());
            this._internals.engine.setLocalInput(future, sampled);
            this._internals.broadcastInput(future, sampled);
        }
        const input = this._inputDelay > 0 ? this._internals.engine.getLocalInput(tick) ?? encodeNetInput(undefined) : encodeNetInput(this._inputSource());
        const result = this.session.tick(input);
        this.stats.ticks++;
        if (result.rolledBack) {
            const depth = result.rollbackTicks ?? 0;
            this.stats.rollbacks++;
            this.stats.rolledBackTicks += depth;
            this.stats.maxRollback = Math.max(this.stats.maxRollback, depth);
        }
        this.stats.currentTick = this.session.currentTick;
        this.stats.confirmedTick = this.session.confirmedTick;
    }

    /* State hashes after each confirmed simulation tick still in the history, keyed by Game.simTick. */
    confirmedHashes(): Record<number, number> {
        const out: Record<number, number> = {};
        const confirmedSimTick = this._game.simTick - (this.session.currentTick - 1 - this.session.confirmedTick);
        for (const [tick, hash] of this._hashes) {
            if (tick <= confirmedSimTick) out[tick] = hash;
        }
        return out;
    }

    dispose(): void {
        if (this._pinger) clearInterval(this._pinger);
        this._pinger = null;
        this._ended = true;
        this.session.destroy();
        this._transport.disconnectAll();
    }

    private _end(reason: string): void {
        if (this._ended) return;
        this._ended = true;
        this.onEnded?.(reason);
    }

    private _updateAdvantage(): void {
        const rtt = this.session.getRtt(this._remoteId as string);
        this.stats.rtt = rtt;
        if (this.session.confirmedTick < 0) {
            return;
        }
        const remoteNow = this.session.confirmedTick - this._inputDelay + 1 + (rtt / 2) / (NetplaySession.TICK_SECONDS * 1000);
        const advantage = this.session.currentTick - remoteNow;
        this.stats.frameAdvantage = this.stats.frameAdvantage * 0.95 + advantage * 0.05;
    }

    /* The game as rollback-netcode sees it: serialize and hash share one state copy per tick, and inputs map from
       player ids to slots. */
    private _wrapGame(): RollbackGame {
        let cached: Uint8Array | null = null;
        let steppedSinceHash = false;
        const game = this._game;
        const current = () => cached ?? (cached = game.serialize());
        return {
            serialize: () => current().slice(),
            deserialize: (bytes: Uint8Array) => {
                game.deserialize(bytes);
                cached = bytes.slice();
                steppedSinceHash = false;
            },
            step: (inputs: Map<PlayerId, Uint8Array>) => {
                const frame: PlayerInput[] = [];
                frame[this.localSlot] = decodeNetInput(inputs.get(this._localId));
                frame[this.remoteSlot] = decodeNetInput(inputs.get(this._remoteId));
                const resimulating = game.simTick < this._highestSimTick;
                const muted = Player.presentationMuted;
                Player.presentationMuted = muted || resimulating;
                try {
                    game.stepSimulation(frame);
                } finally {
                    Player.presentationMuted = muted;
                }
                this._highestSimTick = Math.max(this._highestSimTick, game.simTick);
                cached = null;
                steppedSinceHash = true;
            },
            hash: () => {
                const hash = hashBytes(current());
                if (steppedSinceHash) {
                    steppedSinceHash = false;
                    this._hashes.set(game.simTick, hash);
                    this._hashes.delete(game.simTick - this._hashHistory);
                }
                return hash;
            }
        };
    }
}
