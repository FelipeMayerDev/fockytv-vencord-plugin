// SPDX-License-Identifier: GPL-3.0-or-later
import assert from "node:assert/strict";
import test from "node:test";
import { candidatePair, P2PSignal, stereoOpus, watchPreferP2P } from "./p2p";
import type { Viewing } from "./viewer";

class FakeStream extends EventTarget {
    tracks: any[] = [];
    getTracks() { return [...this.tracks]; }
    addTrack(track: any) { this.tracks.push(track); }
    removeTrack(track: any) { this.tracks = this.tracks.filter(other => other !== track); }
}
(globalThis as any).MediaStream ??= FakeStream;

const track = (kind: string) => ({ kind, stopped: false, stop() { this.stopped = true; } });
// A faixa de um receptor nasce muda e desmuta no primeiro RTP.
const received = (kind: string) => Object.assign(new EventTarget(), { kind, muted: true, stopped: false, stop() { this.stopped = true; } });
class FakePeer extends EventTarget {
    connectionState = "new";
    iceGatheringState = "new";
    localDescription?: { type: string; sdp: string; };
    remote?: { type: string; sdp: string; };
    closed = false;
    kinds: string[] = [];
    tracks: any[] = [];
    addTransceiver(kind: string) { this.kinds.push(kind); const t = received(kind); this.tracks.push(t); return { receiver: { track: t } }; }
    flow() { this.tracks[0].muted = false; this.tracks[0].dispatchEvent(new Event("unmute")); }
    async createOffer() { return { type: "offer", sdp: "v=0\r\na=rtpmap:111 opus/48000/2\r\na=fmtp:111 minptime=10;useinbandfec=1\r\n" }; }
    async setLocalDescription(description: any) {
        this.localDescription = description;
        setTimeout(() => { this.iceGatheringState = "complete"; this.dispatchEvent(new Event("icegatheringstatechange")); }, 1);
    }
    async setRemoteDescription(description: any) { this.remote = description; }
    async getStats() { return new Map([["p2p", { type: "p2p" }]]) as any; }
    close() { this.closed = true; }
    state(value: string) { this.connectionState = value; this.dispatchEvent(new Event("connectionstatechange")); }
}

function setup(ready = true) {
    const sent: any[] = [], listeners = new Set<(message: any) => void>(), peers: FakePeer[] = [];
    const signal: P2PSignal = { ready: () => ready, send: message => sent.push(message), on(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; } };
    const emit = (message: object) => listeners.forEach(listener => listener(message));
    const servers: { media: FakeStream; closed: boolean; }[] = [];
    let ended = 0;
    const server = async () => {
        const entry = { media: new FakeStream(), closed: false };
        entry.media.addTrack(track("video"));
        servers.push(entry);
        return { media: entry.media as any, getStats: async () => new Map([["sfu", { type: "sfu" }]]) as any, close() { entry.closed = true; } } satisfies Viewing;
    };
    const options = { peer: () => { const peer = new FakePeer(); peers.push(peer); return peer as any; }, gather: 50, answer: 40, connect: 40, disconnect: 20 };
    const offered = async () => { while (!sent.some(message => message.type === "p2p-offer")) await new Promise(resolve => setTimeout(resolve, 1)); };
    return { sent, emit, peers, servers, server, options, offered, ended: () => ended, onEnded: () => { ended++; }, signal, listeners };
}
const tick = (ms = 0) => new Promise(resolve => setTimeout(resolve, ms));

test("sem p2p-ready do dono vai direto ao servidor", async () => {
    const t = setup(false);
    const viewing = await watchPreferP2P(t.signal, "222222", t.server, t.onEnded, undefined, t.options);
    assert.equal(t.peers.length, 0);
    assert.equal(t.servers.length, 1);
    assert.equal(viewing.transport, undefined);
    assert.equal(await watchPreferP2P(undefined, "222222", t.server, t.onEnded, undefined, t.options).then(() => t.servers.length), 2);
});

// Até o P2P assumir: abre pelo servidor, negocia por trás e só troca com vídeo direto chegando.
async function upgraded(t: ReturnType<typeof setup>) {
    const viewing = await watchPreferP2P(t.signal, "222222", t.server, t.onEnded, undefined, t.options);
    await t.offered();
    t.emit({ type: "p2p-answer", from: "222222", sdp: "answer" });
    await tick();
    t.peers[0].state("connected");
    t.peers[0].flow();
    await tick();
    return viewing;
}

test("abre pelo servidor na hora e o P2P assume só com vídeo direto chegando", async () => {
    const t = setup();
    const viewing = await watchPreferP2P(t.signal, "222222", t.server, t.onEnded, undefined, t.options);
    assert.equal(viewing.transport?.(), "servidor", "o prazo do Discord nunca espera o P2P");
    assert.deepEqual(viewing.media.getTracks(), t.servers[0].media.getTracks());
    await t.offered();
    const peer = t.peers[0];
    assert.deepEqual(peer.kinds, ["video", "audio"]);
    const offer = t.sent.find(message => message.type === "p2p-offer");
    assert.equal(offer.to, "222222");
    assert.match(offer.sdp, /a=fmtp:111 minptime=10;useinbandfec=1;stereo=1\r\n/);
    t.emit({ type: "p2p-answer", from: "333333", sdp: "intruso" });
    t.emit({ type: "p2p-refused", from: "333333", reason: "full" });
    t.emit({ type: "p2p-answer", from: "222222", sdp: "answer" });
    await tick();
    assert.deepEqual(peer.remote, { type: "answer", sdp: "answer" });
    let events = 0;
    viewing.media.addEventListener("addtrack", () => events++);
    peer.state("connected");
    await tick();
    assert.equal(viewing.transport?.(), "servidor", "conectado sem RTP ainda deixaria o tile preto");
    peer.flow();
    await tick();
    assert.equal(viewing.transport?.(), "P2P");
    assert.deepEqual(viewing.media.getTracks().map(track => track.kind), ["video", "audio"]);
    assert.ok(events > 0, "tile e áudio ouvem a troca");
    assert.ok(t.servers[0].closed, "o servidor para de carregar o vídeo");
    assert.ok((await viewing.getStats()).has("p2p"));
    viewing.close();
    assert.ok(peer.closed);
    assert.deepEqual(t.sent.at(-1), { type: "p2p-bye", to: "222222" });
    assert.equal(t.listeners.size, 0);
    assert.equal(t.ended(), 0);
});

test("recusa, falta de resposta e falta de vídeo direto seguem pelo servidor", async () => {
    for (const [name, act] of [
        ["recusado", (t: ReturnType<typeof setup>) => t.emit({ type: "p2p-refused", from: "222222", reason: "full" })],
        ["sem resposta", () => {}],
        ["sem conexão", (t: ReturnType<typeof setup>) => t.emit({ type: "p2p-answer", from: "222222", sdp: "answer" })]
    ] as const) {
        const t = setup();
        const viewing = await watchPreferP2P(t.signal, "222222", t.server, t.onEnded, undefined, t.options);
        await t.offered();
        act(t);
        await tick(60);
        assert.equal(viewing.transport?.(), "servidor", name);
        assert.equal(t.servers.length, 1, name);
        assert.equal(t.servers[0].closed, false, name);
        assert.deepEqual(viewing.media.getTracks(), t.servers[0].media.getTracks(), name);
        assert.ok(t.peers[0].closed, name);
        assert.equal(t.listeners.size, 0, name);
        assert.deepEqual(t.sent.at(-1), { type: "p2p-bye", to: "222222" }, name);
        viewing.close();
    }
});

test("P2P que cai no meio volta para o servidor no mesmo MediaStream", async () => {
    for (const fail of [(peer: FakePeer) => peer.state("failed"), (peer: FakePeer) => peer.state("disconnected"), (_: FakePeer, t: ReturnType<typeof setup>) => t.emit({ type: "p2p-bye", from: "222222" })]) {
        const t = setup();
        const viewing = await upgraded(t);
        assert.equal(viewing.transport?.(), "P2P");
        let events = 0;
        viewing.media.addEventListener("addtrack", () => events++);
        fail(t.peers[0], t);
        await tick(40);
        assert.equal(viewing.transport?.(), "servidor");
        assert.ok(t.peers[0].closed);
        assert.equal(t.servers.length, 2);
        assert.deepEqual(viewing.media.getTracks(), t.servers[1].media.getTracks());
        assert.ok(events > 0, "tile e áudio ouvem a troca");
        assert.ok((await viewing.getStats()).has("sfu"));
        // Faixa nova do servidor (o áudio chega depois) também é espelhada.
        t.servers[1].media.addTrack(track("audio"));
        t.servers[1].media.dispatchEvent(new Event("addtrack"));
        assert.equal(viewing.media.getTracks().length, 2);
        viewing.close();
        assert.ok(t.servers[1].closed);
        assert.equal(t.ended(), 0);
    }
});

test("servidor sem a live depois da queda encerra; fechar durante a negociação encerra o P2P", async () => {
    const t = setup();
    let first = true;
    const server = async (onEnded: () => void) => { if (first) { first = false; return t.server(); } throw new Error("A live terminou."); };
    const viewing = await watchPreferP2P(t.signal, "222222", server, t.onEnded, undefined, t.options);
    await t.offered();
    t.emit({ type: "p2p-answer", from: "222222", sdp: "answer" });
    await tick();
    t.peers[0].state("connected");
    t.peers[0].flow();
    await tick();
    assert.equal(viewing.transport?.(), "P2P");
    t.emit({ type: "p2p-bye", from: "222222" });
    await tick();
    assert.equal(t.ended(), 1);
    assert.equal(viewing.media.getTracks().length, 0);

    const other = setup();
    const controller = new AbortController();
    const watching = await watchPreferP2P(other.signal, "222222", other.server, other.onEnded, controller.signal, other.options);
    await other.offered();
    controller.abort();
    assert.ok(other.peers[0].closed);
    assert.ok(other.servers[0].closed);
    assert.equal(watching.media.getTracks().length, 0);
    assert.deepEqual(other.sent.at(-1), { type: "p2p-bye", to: "222222" });
});

test("SDP estéreo e par de candidatos", () => {
    const sdp = "a=rtpmap:109 opus/48000/2\r\na=fmtp:109 useinbandfec=1\r\na=fmtp:96 profile-level-id=42e01f\r\n";
    assert.equal(stereoOpus(sdp), "a=rtpmap:109 opus/48000/2\r\na=fmtp:109 useinbandfec=1;stereo=1\r\na=fmtp:96 profile-level-id=42e01f\r\n");
    assert.equal(stereoOpus(stereoOpus(sdp)), stereoOpus(sdp));
    assert.equal(stereoOpus("v=0\r\n"), "v=0\r\n");
    const report = new Map<string, any>([
        ["t", { type: "transport", selectedCandidatePairId: "p" }],
        ["p", { type: "candidate-pair", localCandidateId: "l", remoteCandidateId: "r" }],
        ["l", { type: "local-candidate", candidateType: "srflx" }], ["r", { type: "remote-candidate", candidateType: "host" }]
    ]);
    assert.equal(candidatePair(report as any), "srflx→host");
    assert.equal(candidatePair(new Map() as any), "?");
});
