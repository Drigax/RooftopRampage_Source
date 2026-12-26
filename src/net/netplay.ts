import { createSession, Session, SessionState, asPlayerId } from "rollback-netcode";
import type { ConnectionMetrics, Game as RollbackGame, PlayerId, SessionConfig, TransportAdapter } from "rollback-netcode";
import { Player, PlayerInput } from "../player";
import { hashBytes } from "../simState";
import { encodeNetInput, decodeNetInput } from "./inputCodec";

/* The parts of Game the netcode drives. */
export interface NetplayGame {
    simTick: number;
    serialize(): Uint8Array;
    deserialize(bytes: Uint8Array): void;
    stepSimulation(inputs?: (PlayerInput | undefined)[]): void;
    /* Whether the session has ended (a player chose Exit); the state stays ended once it is. */
    isSessionEnded(): boolean;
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
    /* Milliseconds without new remote input, while playing, before the session ends as timed out. */
    silenceTimeoutMs?: number;
    /* Keep each sent input until its tick is confirmed and reuse it after a resync (see the class comment). Off only
       in tests that show what happens without it. */
    keepSentInputs?: boolean;
    /* After a resync, have the host resend its inputs from the resync tick (see the class comment). Off only in tests
       that show what happens without it. */
    resendAfterResync?: boolean;
    /* Test hook: runs before every simulation step, including re-simulation; it may change only simulation state, as a
       function of simulation state, so both peers make the same change on the same tick. */
    beforeStep?: () => void;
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
    /* The netcode ticks the reported desyncs were found on. */
    desyncTicks: number[];
    /* States received from the host to recover from a desync, and the netcode tick each arrived on. */
    resyncs: number;
    resyncTicks: number[];
    /* Host: resyncs the guest reported, each answered by resending inputs from the resync tick. */
    resends: number;
    /* Smoothed ticks this peer runs ahead of the other; positive means ahead. */
    frameAdvantage: number;
    /* Smoothed round trip to the other peer in ms, from the library's whole-millisecond samples: 0 is possible over loopback. */
    rtt: number;
    /* Round-trip samples the library holds for the other peer; nonzero once a round trip has been measured. */
    rttSamples: number;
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
 * - Sent inputs across a resync: a resync clears the engine's inputs, but inputs already sent for later ticks may
 *   still be in flight or held by the other peer. Each sent input is kept for KEPT_TICKS ticks, and a tick with no
 *   engine input after a resync uses the kept one, so each tick's input has one value on both peers. The window
 *   covers the oldest tick the other peer can still need: each peer runs at most maxSpeculationTicks past its own
 *   confirmed tick, so the remote confirmed tick trails this peer's tick by at most twice that plus the input delay.
 * - Host inputs across a state sync: a state sync (at the start or a resync) clears the host inputs the guest already
 *   received, and the library resends only the last inputRedundancy ticks. When the sync message arrives late (a
 *   reliable message waiting on a retransmission while unreliable inputs keep arriving), the host inputs between the
 *   sync tick and the newest one received are lost and the guest would stall at the speculation limit. So the guest
 *   tells the host the tick it synced to, and the host resends its inputs from that tick on each of its next
 *   RESEND_TICKS ticks. These control messages share the transport with the library's messages, told apart by a
 *   leading channel byte.
 * - Hash history: the engine drops snapshots, and with them its state hashes, pruneBufferTicks behind its confirmed
 *   tick (10 by default, not a session setting), and skips a remote hash it holds no hash of its own for. A hash
 *   message more than 10 ticks late would never be compared, so the constructor raises the engine's field to
 *   HASH_WINDOW_TICKS (the time the session keeps pending remote hashes), and the snapshot history holds that window
 *   plus the speculation limit.
 * - Time sync: each peer estimates how far it runs ahead of the other from the remote confirmed tick (less the input
 *   delay, which both peers share) and half the round trip. The peer that is ahead skips one tick at a time (at most
 *   one every SKIP_SPACING ticks) while its smoothed advantage stays over one tick; the other runs at full speed.
 * - Presentation: a step for a tick already simulated is a re-simulation and runs with Player.presentationMuted set.
 * - Stalls: when the next tick would speculate past maxSpeculationTicks, the tick is not run and its input is kept,
 *   so the input sent for a tick never changes.
 * - Session end: a peer whose state at the confirmed tick has ended (a player chose Exit) sends ENDED, and
 *   readyToFinish() turns true once the remote ENDED has arrived, the remote has gone, or END_GRACE_MS has passed. A
 *   predicted Exit that a rollback could undo never ends the session, and neither peer tears the connection down
 *   while the other still needs its last inputs to confirm the end. onEnded reports the remote player leaving, being
 *   dropped, disconnecting, or sending no new input for silenceTimeoutMs.
 */
export class NetplaySession {
    static readonly DEFAULT_INPUT_DELAY = 2;
    static readonly DEFAULT_SILENCE_TIMEOUT_MS = 5000;
    static readonly TICK_SECONDS = 1 / 60;
    static readonly MAX_TICKS_PER_FRAME = 8;
    static readonly SKIP_SPACING = 8;
    static readonly PING_INTERVAL_MS = 500;
    static readonly RESEND_TICKS = 30;
    static readonly KEPT_TICKS = 180;
    static readonly HASH_WINDOW_TICKS = 120;
    private static readonly CHANNEL_LIBRARY = 0;
    private static readonly CHANNEL_CONTROL = 1;
    private static readonly CONTROL_RESYNCED = 1;
    private static readonly CONTROL_ENDED = 2;
    static readonly END_GRACE_MS = 3000;

    readonly localSlot: number;
    readonly remoteSlot: number;
    readonly stats: NetplayStats;
    readonly session: Session;
    /* Called once when the remote player leaves, is dropped, disconnects or goes silent: "left", "dropped",
       "disconnected" or "timeout". */
    onEnded: ((reason: string) => void) | null = null;
    onDesync: ((tick: number) => void) | null = null;

    private _game: NetplayGame;
    private _transport: TransportAdapter;
    private _channels: ChannelTransport;
    private _resendAfterResync: boolean;
    private _resyncedToTick: number | null = null;
    private _resendFrom = 0;
    private _resendTicksLeft = 0;
    private _beforeStep: (() => void) | null;
    private _endConfirmedAt: number | null = null;
    private _remoteEnded = false;
    private _localId: PlayerId;
    private _remoteId: PlayerId;
    private _host: boolean;
    private _inputSource: () => PlayerInput | undefined;
    private _inputDelay: number;
    private _silenceTimeoutMs: number;
    private _keepSentInputs: boolean;
    private _sentInputs = new Map<number, Uint8Array>();
    private _internals: { engine: { pruneBufferTicks: number, setLocalInput(tick: number, input: Uint8Array): void, getLocalInput(tick: number): Uint8Array | undefined },
                          broadcastInput(tick: number, input: Uint8Array): void, peerRttData: Map<string, { samples: number[] }> };
    private _accumulator = 0;
    private _ticksSinceSkip = 0;
    private _maxSpeculation: number;
    private _pinger: ReturnType<typeof setInterval> | null = null;
    private _ended = false;
    private _inTick = false;
    private _highestSimTick = -1;
    private _hashes = new Map<number, number>();
    private _endedAt = new Map<number, boolean>();
    private _hashHistory: number;
    private _lastConfirmed = -1;
    private _lastProgressAt = 0;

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
        this._silenceTimeoutMs = options.silenceTimeoutMs ?? NetplaySession.DEFAULT_SILENCE_TIMEOUT_MS;
        this._keepSentInputs = options.keepSentInputs ?? true;
        this._resendAfterResync = options.resendAfterResync ?? true;
        this._beforeStep = options.beforeStep ?? null;
        this._channels = new ChannelTransport(this._transport, NetplaySession.CHANNEL_LIBRARY, (from, bytes) => this._onControl(from, bytes));
        const config: Partial<SessionConfig> = { maxPlayers: 2, snapshotHistorySize: NetplaySession.HASH_WINDOW_TICKS * 2, ...options.config };
        this._maxSpeculation = config.maxSpeculationTicks ?? 60;
        this.stats = { ticks: 0, rollbacks: 0, rolledBackTicks: 0, maxRollback: 0, skippedTicks: 0, stalledTicks: 0, desyncs: 0,
            desyncTicks: [], resyncs: 0, resyncTicks: [], resends: 0, frameAdvantage: 0, rtt: 0, rttSamples: 0, currentTick: 0, confirmedTick: -1 };
        this.session = createSession({ game: this._wrapGame(), transport: this._channels, localPlayerId: this._localId, config });
        const internals = this.session as unknown as NetplaySession["_internals"];
        if (typeof internals.engine?.setLocalInput !== "function" || typeof internals.engine?.getLocalInput !== "function"
            || typeof internals.broadcastInput !== "function" || typeof internals.engine?.pruneBufferTicks !== "number"
            || !(internals.peerRttData instanceof Map)) {
            throw new Error("rollback-netcode no longer has Session.engine (setLocalInput, getLocalInput, pruneBufferTicks), Session.broadcastInput and Session.peerRttData, which the adapter needs");
        }
        internals.engine.pruneBufferTicks = NetplaySession.HASH_WINDOW_TICKS;
        this._internals = internals;
        this.session.on("desync", (tick) => {
            this.stats.desyncs++;
            this.stats.desyncTicks.push(tick);
            this.onDesync?.(tick);
        });
        this.session.on("gameStart", () => { this._lastProgressAt = Date.now(); });
        this.session.on("playerLeft", (player) => { if (player.id === this._remoteId) this._end("left"); });
        this.session.on("playerDropped", (id) => { if (id === this._remoteId) this._end("dropped"); });
        const previousDisconnect = this._channels.onDisconnect;
        /* Checked before the library's handler, which reports a lost peer as playerLeft. */
        this._channels.onDisconnect = (peerId) => {
            if (peerId === (this._remoteId as string)) this._end("disconnected");
            previousDisconnect?.(peerId);
        };
    }

    /* Host: opens the room and starts the game when the guest joins. Guest: joins the host. The game must already be
       at the session's start on both peers (Game.beginNetplaySession with the same seed). Resolves when play starts. */
    async start(): Promise<void> {
        const started = new Promise<void>((resolve) => this.session.on("gameStart", () => resolve()));
        if (this._host) {
            this.session.on("playerJoined", (player) => {
                /* Started from a later task: the library's join handling continues after this event, and sends the
                   guest a second state sync if the room is already playing. */
                if (player.id === this._remoteId) {
                    setTimeout(() => { if (this.session.state === SessionState.Lobby) this.session.start(); }, 0);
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

    get ended(): boolean {
        return this._ended;
    }

    /* Runs the ticks that ELAPSED seconds of real time call for. Replaces Game's own fixed-step loop while netplay is on. */
    advance(elapsed: number): void {
        if (!this.playing || this._ended || this.readyToFinish()) {
            return;
        }
        if (this._endConfirmedAt === null && Date.now() - this._lastProgressAt > this._silenceTimeoutMs) {
            this._end("timeout");
            return;
        }
        this._accumulator = Math.min(this._accumulator + elapsed, NetplaySession.TICK_SECONDS * NetplaySession.MAX_TICKS_PER_FRAME);
        while (this._accumulator >= NetplaySession.TICK_SECONDS && !this._ended) {
            this._accumulator -= NetplaySession.TICK_SECONDS;
            this.tick();
        }
    }

    /* One tick of real time: skips, stalls or runs the next simulation tick. */
    tick(): void {
        /* State sync reports and resends go out on stalled and skipped ticks too, or two stalled peers would wait on
           each other. */
        if (this._resyncedToTick !== null) {
            const resynced = new Uint8Array([NetplaySession.CHANNEL_CONTROL, NetplaySession.CONTROL_RESYNCED, 0, 0, 0, 0]);
            new DataView(resynced.buffer).setUint32(2, this._resyncedToTick);
            this._resyncedToTick = null;
            if (this._resendAfterResync) this._transport.send(this._remoteId as string, resynced, true);
        }
        if (this._resendTicksLeft > 0) {
            this._resendTicksLeft--;
            this._resendInputs();
        }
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
        let input: Uint8Array;
        if (this._inputDelay > 0) {
            const future = tick + this._inputDelay;
            const sampled = this._keepSentInputs ? this._sentInputs.get(future) ?? encodeNetInput(this._inputSource()) : encodeNetInput(this._inputSource());
            this._internals.engine.setLocalInput(future, sampled);
            this._internals.broadcastInput(future, sampled);
            this._sentInputs.set(future, sampled);
            this._sentInputs.delete(future - NetplaySession.KEPT_TICKS);
            input = this._internals.engine.getLocalInput(tick) ?? (this._keepSentInputs ? this._sentInputs.get(tick) : undefined) ?? encodeNetInput(undefined);
        } else {
            input = encodeNetInput(this._inputSource());
        }
        if (!this._sentInputs.has(tick)) {
            this._sentInputs.set(tick, input);
            this._sentInputs.delete(tick - NetplaySession.KEPT_TICKS);
        }
        this._inTick = true;
        let result;
        try {
            result = this.session.tick(input);
        } finally {
            this._inTick = false;
        }
        this.stats.ticks++;
        if (result.rolledBack) {
            const depth = result.rollbackTicks ?? 0;
            this.stats.rollbacks++;
            this.stats.rolledBackTicks += depth;
            this.stats.maxRollback = Math.max(this.stats.maxRollback, depth);
        }
        const confirmed = this.session.confirmedTick;
        if (confirmed > this._lastConfirmed) {
            this._lastConfirmed = confirmed;
            this._lastProgressAt = Date.now();
        }
        this.stats.currentTick = this.session.currentTick;
        this.stats.confirmedTick = confirmed;
        if (this._endConfirmedAt === null && this._endedAt.get(this.confirmedSimTick) === true) {
            this._endConfirmedAt = Date.now();
            this._transport.send(this._remoteId as string, new Uint8Array([NetplaySession.CHANNEL_CONTROL, NetplaySession.CONTROL_ENDED]), true);
        }
    }

    /* Game.simTick of the newest state whose inputs are all confirmed. */
    get confirmedSimTick(): number {
        return this._game.simTick - (this.session.currentTick - 1 - this.session.confirmedTick);
    }

    /* Whether the state at the confirmed tick has ended. Ending is permanent, so once true it stays true. */
    sessionEndConfirmed(): boolean {
        return this._endConfirmedAt !== null || this._endedAt.get(this.confirmedSimTick) === true;
    }

    /* Whether the remote peer has confirmed the end (its ENDED arrived). */
    get remoteEnded(): boolean {
        return this._remoteEnded;
    }

    /* Whether the session can end as an Exit: the end is confirmed here, and the remote confirmed it too, has gone,
       or has had END_GRACE_MS to do so. */
    readyToFinish(): boolean {
        return this._endConfirmedAt !== null && (this._remoteEnded || this._ended || Date.now() - this._endConfirmedAt >= NetplaySession.END_GRACE_MS);
    }

    /* The first simulation tick, among those still held, whose state has ended; null if none. */
    get endedSimTick(): number | null {
        let first: number | null = null;
        for (const [tick, ended] of this._endedAt) {
            if (ended && (first === null || tick < first)) first = tick;
        }
        return first;
    }

    /* State hashes after each confirmed simulation tick still in the history, keyed by Game.simTick. */
    confirmedHashes(): Record<number, number> {
        const out: Record<number, number> = {};
        const confirmedSimTick = this.confirmedSimTick;
        for (const [tick, hash] of this._hashes) {
            if (tick <= confirmedSimTick) out[tick] = hash;
        }
        return out;
    }

    /* Tells the remote player this peer is leaving, then closes the session and its connections. */
    dispose(): void {
        if (this._pinger) clearInterval(this._pinger);
        this._pinger = null;
        this._ended = true;
        try {
            this.session.leaveRoom();
        } finally {
            this.session.destroy();
            this._transport.disconnectAll();
        }
    }

    /* A control message from the remote peer. ENDED: the remote confirmed the end. RESYNCED (to the host): the
       netcode tick the guest resynced to. */
    private _onControl(_from: string, bytes: Uint8Array): void {
        if (bytes.length >= 2 && bytes[1] === NetplaySession.CONTROL_ENDED) {
            this._remoteEnded = true;
        } else if (bytes.length >= 6 && bytes[1] === NetplaySession.CONTROL_RESYNCED && this._host) {
            this._resendFrom = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(2);
            this._resendTicksLeft = NetplaySession.RESEND_TICKS;
            this.stats.resends++;
        }
    }

    /* Sends every kept local input from _resendFrom to the newest one, in broadcastInput calls that each carry
       inputRedundancy ticks. broadcastInput reads the earlier ticks from the engine, which prunes confirmed ticks, so
       the kept inputs go back into the engine first (the values it already used for those ticks). */
    private _resendInputs(): void {
        const newest = this.session.currentTick - 1 + this._inputDelay;
        const redundancy = (this.session as unknown as { inputRedundancy?: number }).inputRedundancy ?? 3;
        for (let tick = Math.max(this._resendFrom, newest - NetplaySession.KEPT_TICKS + 1); tick <= newest; tick++) {
            const kept = this._sentInputs.get(tick);
            if (kept && !this._internals.engine.getLocalInput(tick)) this._internals.engine.setLocalInput(tick, kept);
        }
        for (let tick = Math.min(newest, this._resendFrom + redundancy - 1); tick < newest + redundancy; tick += redundancy) {
            const last = Math.min(tick, newest);
            const input = this._internals.engine.getLocalInput(last);
            if (input) this._internals.broadcastInput(last, input);
        }
    }

    private _end(reason: string): void {
        if (this._ended) return;
        this._ended = true;
        this.onEnded?.(reason);
    }

    private _updateAdvantage(): void {
        const rtt = this.session.getRtt(this._remoteId as string);
        this.stats.rtt = rtt;
        this.stats.rttSamples = this._internals.peerRttData.get(this._remoteId as string)?.samples.length ?? 0;
        if (this.session.confirmedTick < 0) {
            return;
        }
        const remoteNow = this.session.confirmedTick - this._inputDelay + 1 + (rtt / 2) / (NetplaySession.TICK_SECONDS * 1000);
        const advantage = this.session.currentTick - remoteNow;
        this.stats.frameAdvantage = this.stats.frameAdvantage * 0.95 + advantage * 0.05;
    }

    /* The game as rollback-netcode sees it: serialize and hash share one state copy per tick, and inputs map from
       player ids to slots. A deserialize outside a tick is a state sync from the host: the start, or a resync. */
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
                if (!this._inTick && this.session) {
                    if (this.stats.ticks > 0) {
                        this.stats.resyncs++;
                        this.stats.resyncTicks.push(game.simTick);
                    }
                    this._highestSimTick = game.simTick;
                    /* The engine sets its tick after this call; the next tick() reports it, for the start sync too. */
                    queueMicrotask(() => { this._resyncedToTick = this.session.currentTick; });
                }
            },
            step: (inputs: Map<PlayerId, Uint8Array>) => {
                const frame: PlayerInput[] = [];
                frame[this.localSlot] = decodeNetInput(inputs.get(this._localId));
                frame[this.remoteSlot] = decodeNetInput(inputs.get(this._remoteId));
                const resimulating = game.simTick < this._highestSimTick;
                const muted = Player.presentationMuted;
                Player.presentationMuted = muted || resimulating;
                try {
                    this._beforeStep?.();
                    game.stepSimulation(frame);
                } finally {
                    Player.presentationMuted = muted;
                }
                this._highestSimTick = Math.max(this._highestSimTick, game.simTick);
                this._endedAt.set(game.simTick, game.isSessionEnded());
                this._endedAt.delete(game.simTick - this._hashHistory);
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

/* Shares one transport between the library and the adapter's control messages: every message starts with a channel
   byte. The library sees this object as its transport, so its messages gain the LIBRARY byte on the way out and lose
   it on the way in; messages with any other channel byte go to onControl whole. */
class ChannelTransport implements TransportAdapter {
    onMessage: ((peerId: string, message: Uint8Array) => void) | null = null;
    onConnect: ((peerId: string) => void) | null = null;
    onDisconnect: ((peerId: string) => void) | null = null;

    constructor(private _inner: TransportAdapter, private _channel: number, private _onControl: (peerId: string, message: Uint8Array) => void) {
        _inner.onMessage = (peerId, message) => {
            if (message.length > 0 && message[0] === this._channel) {
                this.onMessage?.(peerId, message.subarray(1));
            } else if (message.length > 0) {
                this._onControl(peerId, message);
            }
        };
        _inner.onConnect = (peerId) => this.onConnect?.(peerId);
        _inner.onDisconnect = (peerId) => this.onDisconnect?.(peerId);
    }

    get localPeerId(): string {
        return (this._inner as unknown as { localPeerId?: string }).localPeerId;
    }

    get connectedPeers(): ReadonlySet<string> {
        return this._inner.connectedPeers;
    }

    connect(peerId: string): Promise<void> {
        return this._inner.connect(peerId);
    }

    disconnect(peerId: string): void {
        this._inner.disconnect(peerId);
    }

    disconnectAll(): void {
        this._inner.disconnectAll();
    }

    send(peerId: string, message: Uint8Array, reliable: boolean): void {
        this._inner.send(peerId, this._tag(message), reliable);
    }

    broadcast(message: Uint8Array, reliable: boolean): void {
        this._inner.broadcast(this._tag(message), reliable);
    }

    getConnectionMetrics(peerId: string): ConnectionMetrics | null {
        return this._inner.getConnectionMetrics ? this._inner.getConnectionMetrics(peerId) : null;
    }

    private _tag(message: Uint8Array): Uint8Array {
        const tagged = new Uint8Array(message.length + 1);
        tagged[0] = this._channel;
        tagged.set(message, 1);
        return tagged;
    }
}
