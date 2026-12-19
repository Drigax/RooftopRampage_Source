/* Client for the matchmaking and signalling server (server/src/matchmaker.js, protocol 1): JSON messages over one
   WebSocket. */

export const MATCHMAKING_PROTOCOL = 1;

export interface Welcome {
    id: string;
    online: number;
    searching: number;
    iceServers: RTCIceServer[];
}

export interface Match {
    matchId: string;
    role: "host" | "guest";
    opponent: string;
    seed: number;
}

/*
 * One connection to the server. connect() resolves with the welcome; search() resolves with the match, or rejects when
 * the search is cancelled or the connection closes. While matched, signal() relays data to the opponent and onSignal
 * receives the opponent's; done() reports this peer connected, and the server ends the match once both peers have.
 * onPeerLeft and onMatchFailed report the opponent leaving or the match timing out before both peers were done.
 * onCount receives the server's player count whenever it changes.
 */
export class MatchmakingClient {
    onSignal: ((data: unknown) => void) | null = null;
    onPeerLeft: (() => void) | null = null;
    onMatchFailed: ((reason: string) => void) | null = null;
    onMatchEnded: (() => void) | null = null;
    onClose: (() => void) | null = null;
    onCount: ((online: number, searching: number) => void) | null = null;

    private _socket: WebSocket | null = null;
    private _search: { resolve: (match: Match) => void, reject: (error: Error) => void } | null = null;

    constructor(private _url: string, private _build: string) {}

    connect(): Promise<Welcome> {
        return new Promise((resolve, reject) => {
            const socket = new WebSocket(this._url);
            this._socket = socket;
            let welcomed = false;
            socket.onopen = () => this._send({ type: "hello", protocol: MATCHMAKING_PROTOCOL, build: this._build });
            socket.onerror = () => { if (!welcomed) reject(new Error(`Cannot reach the matchmaking server at ${this._url}`)); };
            socket.onclose = () => {
                if (!welcomed) reject(new Error("The matchmaking server closed the connection"));
                this._search?.reject(new Error("The matchmaking server closed the connection"));
                this._search = null;
                this.onClose?.();
            };
            socket.onmessage = (event) => {
                let message: any;
                try {
                    message = JSON.parse(String(event.data));
                } catch {
                    return;
                }
                if (message.type === "welcome") {
                    welcomed = true;
                    resolve({ id: message.id, online: message.online, searching: message.searching, iceServers: message.iceServers || [] });
                } else if (message.type === "error" && message.reason === "protocol") {
                    reject(new Error(`The matchmaking server speaks protocol ${message.expected}, this build ${MATCHMAKING_PROTOCOL}`));
                } else {
                    this._handle(message);
                }
            };
        });
    }

    search(): Promise<Match> {
        this._search?.reject(new Error("Search replaced"));
        return new Promise((resolve, reject) => {
            this._search = { resolve, reject };
            this._send({ type: "search" });
        });
    }

    cancel(): void {
        this._send({ type: "cancel" });
    }

    signal(data: unknown): void {
        this._send({ type: "signal", data });
    }

    done(): void {
        this._send({ type: "done" });
    }

    leave(): void {
        this._send({ type: "leave" });
    }

    close(): void {
        const socket = this._socket;
        this._socket = null;
        if (socket && socket.readyState <= WebSocket.OPEN) socket.close();
    }

    private _handle(message: any): void {
        switch (message.type) {
            case "matched":
                this._search?.resolve({ matchId: message.matchId, role: message.role, opponent: message.opponent, seed: message.seed >>> 0 });
                this._search = null;
                break;
            case "cancelled":
                this._search?.reject(new Error("Search cancelled"));
                this._search = null;
                break;
            case "signal":
                this.onSignal?.(message.data);
                break;
            case "peerLeft":
                this.onPeerLeft?.();
                break;
            case "matchFailed":
                this.onMatchFailed?.(message.reason);
                break;
            case "matchEnded":
                this.onMatchEnded?.();
                break;
            case "count":
                this.onCount?.(message.online, message.searching);
                break;
        }
    }

    private _send(message: object): void {
        if (this._socket && this._socket.readyState === WebSocket.OPEN) this._socket.send(JSON.stringify(message));
    }
}
