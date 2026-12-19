import { WebRTCTransport } from "rollback-netcode";
import type { SignalMessage } from "rollback-netcode";
import { MatchmakingClient, Match, Welcome } from "./matchmakingClient";

export const DEFAULT_MATCHMAKING_URL = "wss://rrmm.nicklowbar.com/";

export interface OnlineMatch {
    match: Match;
    localId: string;
    remoteId: string;
    host: boolean;
    seed: number;
    transport: WebRTCTransport;
    /* Call once the netplay session has started: tells the server this peer is connected. */
    connected(): void;
    /* Call when the session fails to start: tells the server this peer left the match. */
    abandon(): void;
}

/*
 * The page's connection to the matchmaking server, open from page load: it keeps the player count current for the
 * main menu and carries the search, so a searching player is counted once. A lost connection is retried, 5 s after
 * the first failure and doubling up to 60 s. onChange reports a change to available, online or searching.
 */
export class OnlineLobby {
    available = false;
    online = 0;
    searching = 0;
    onChange: (() => void) | null = null;

    private _client: MatchmakingClient | null = null;
    private _welcome: Welcome | null = null;
    private _retryMs = 5000;
    private _retry: ReturnType<typeof setTimeout> | null = null;
    private _stopped = false;
    private _searching = false;

    constructor(readonly url: string, private _build: string) {}

    start(): void {
        this._stopped = false;
        this._connect();
    }

    stop(): void {
        this._stopped = true;
        if (this._retry) clearTimeout(this._retry);
        this._client?.close();
        this._client = null;
        this._setAvailable(false);
    }

    /*
     * Searches for an opponent and prepares the WebRTC transport to them. Peer ids are the server's client ids.
     * Offers, answers and ICE candidates travel as the server's signal messages; the guest's session makes the offer
     * when it joins the host, and the host's transport answers it. The ICE servers come from the server's welcome.
     * ONSTATUS reports "searching" and "matched". Rejects when the lobby is offline or cancel() is called.
     */
    async findMatch(onStatus?: (status: string) => void): Promise<OnlineMatch> {
        const client = this._client;
        const welcome = this._welcome;
        if (!client || !welcome || !this.available) {
            throw new Error("The matchmaking server is offline");
        }
        onStatus?.("searching");
        this._searching = true;
        let match: Match;
        try {
            match = await client.search();
        } finally {
            this._searching = false;
        }
        onStatus?.("matched");
        const transport = new WebRTCTransport(welcome.id, {
            rtcConfiguration: { iceServers: welcome.iceServers },
            connectionTimeout: 15000
        });
        transport.setSignalingCallbacks({
            onSignal: (_peerId: string, signal: SignalMessage) => client.signal(signal)
        });
        client.onSignal = (data) => {
            const signal = data as SignalMessage;
            if (signal?.type === "description") {
                transport.handleRemoteDescription(match.opponent, signal.description).catch(() => { /* Reported by the connection timeout. */ });
            } else if (signal?.type === "candidate") {
                transport.handleRemoteCandidate(match.opponent, signal.candidate).catch(() => { /* Reported by the connection timeout. */ });
            }
        };
        return {
            match, localId: welcome.id, remoteId: match.opponent, host: match.role === "host", seed: match.seed, transport,
            connected: () => { client.onSignal = null; client.done(); },
            abandon: () => { client.onSignal = null; client.leave(); }
        };
    }

    /* Ends a search in progress; findMatch rejects. */
    cancel(): void {
        if (this._searching) this._client?.cancel();
    }

    /* The client, for the match-time callbacks (onPeerLeft, onMatchFailed). */
    get client(): MatchmakingClient | null {
        return this._client;
    }

    private _connect(): void {
        const client = new MatchmakingClient(this.url, this._build);
        this._client = client;
        client.onCount = (online, searching) => {
            this.online = online;
            this.searching = searching;
            this.onChange?.();
        };
        client.onClose = () => {
            if (this._client !== client) return;
            this._client = null;
            this._welcome = null;
            this._setAvailable(false);
            this._scheduleRetry();
        };
        client.connect().then((welcome) => {
            if (this._client !== client) return;
            this._welcome = welcome;
            this._retryMs = 5000;
            this.online = welcome.online;
            this.searching = welcome.searching;
            this._setAvailable(true);
        }, () => { /* onClose follows and schedules the retry. */ });
    }

    private _scheduleRetry(): void {
        if (this._stopped || this._retry) return;
        this._retry = setTimeout(() => {
            this._retry = null;
            if (!this._stopped) this._connect();
        }, this._retryMs);
        this._retryMs = Math.min(60000, this._retryMs * 2);
    }

    private _setAvailable(available: boolean): void {
        this.available = available;
        this.onChange?.();
    }
}
