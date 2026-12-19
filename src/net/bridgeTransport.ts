import type { TransportAdapter } from "rollback-netcode";

/* A transport for tests: messages leave through SEND (which a test harness relays to the other page, adding latency,
   jitter and loss) and arrive through deliver(). A connect is announced to the other side as a control message, so
   both ends see onConnect. Used only by the debug hooks. */
export class BridgeTransport implements TransportAdapter {
    readonly localPeerId: string;
    onMessage: ((peerId: string, message: Uint8Array) => void) | null = null;
    onConnect: ((peerId: string) => void) | null = null;
    onDisconnect: ((peerId: string) => void) | null = null;
    onError: ((peerId: string | null, error: Error, context: string) => void) | null = null;
    private _peers = new Set<string>();
    private _send: (to: string, kind: "connect" | "disconnect" | "message", bytes: number[], reliable: boolean) => void;

    constructor(localPeerId: string, send: (to: string, kind: "connect" | "disconnect" | "message", bytes: number[], reliable: boolean) => void) {
        this.localPeerId = localPeerId;
        this._send = send;
    }

    get connectedPeers(): ReadonlySet<string> {
        return this._peers;
    }

    async connect(peerId: string): Promise<void> {
        this._send(peerId, "connect", [], true);
        this._add(peerId);
    }

    disconnect(peerId: string): void {
        if (this._peers.delete(peerId)) {
            this._send(peerId, "disconnect", [], true);
            this.onDisconnect?.(peerId);
        }
    }

    disconnectAll(): void {
        [...this._peers].forEach((peerId) => this.disconnect(peerId));
    }

    send(peerId: string, message: Uint8Array, reliable: boolean): void {
        if (this._peers.has(peerId)) {
            this._send(peerId, "message", Array.from(message), reliable);
        }
    }

    broadcast(message: Uint8Array, reliable: boolean): void {
        this._peers.forEach((peerId) => this.send(peerId, message, reliable));
    }

    /* A message from the harness. */
    deliver(from: string, kind: "connect" | "disconnect" | "message", bytes: number[]): void {
        if (kind === "connect") {
            this._add(from);
        } else if (kind === "disconnect") {
            if (this._peers.delete(from)) this.onDisconnect?.(from);
        } else if (this._peers.has(from)) {
            this.onMessage?.(from, new Uint8Array(bytes));
        }
    }

    private _add(peerId: string): void {
        if (!this._peers.has(peerId)) {
            this._peers.add(peerId);
            this.onConnect?.(peerId);
        }
    }
}
