// SPDX-License-Identifier: GPL-3.0-or-later
// Live P2P experimental (protocolo v1): o dono que transmite pelo gravecord avisa "p2p-ready" pela sala
// watch:<canal> e quem assiste negocia direto com ele, sem passar pelo SFU. Qualquer falha cai no LiveKit.
import type { Viewing } from "./viewer";

export interface P2PSignal {
    ready(owner: string): boolean;
    send(message: object): void;
    on(listener: (message: any) => void): () => void;
}

export const p2pOptions = {
    peer: () => new RTCPeerConnection({ iceServers: [{ urls: "stun:stun.l.google.com:19302" }, { urls: "stun:stun.cloudflare.com:3478" }] }),
    // Enquanto o P2P tenta, o Discord conta o prazo dele para a stream ficar pronta (video-stream-receiver-ready-timeout):
    // com 3 + 4 + 8 s a volta para o servidor chegava depois do prazo (29/11). STUN responde em ~200 ms, a resposta do
    // gravecord leva até ~1,5 s (o STUN dele) e um par que conecta conecta em 1–2 s.
    gather: 1500, answer: 3000, connect: 3000,
    // "disconnected" pode voltar sozinho, mas o "failed" do Chromium leva dezenas de segundos: a live ficaria congelada.
    disconnect: 5000
};

// O Chromium só decodifica Opus em estéreo quando a descrição local tem stereo=1 (sem isso, downmix para mono).
export function stereoOpus(sdp: string) {
    const type = sdp.match(/^a=rtpmap:(\d+) opus\/48000\/2/im)?.[1];
    return type ? sdp.replace(new RegExp(`^a=fmtp:${type} .*$`, "m"), line => /stereo=1/.test(line) ? line : `${line};stereo=1`) : sdp;
}

// Tipo do par de candidatos escolhido (host/srflx/relay, local→remoto), para validar se o P2P é direto.
export function candidatePair(report: RTCStatsReport) {
    const id = [...report.values()].find(stat => stat.type === "transport")?.selectedCandidatePairId;
    const pair = id ? report.get(id) : [...report.values()].find(stat => stat.type === "candidate-pair" && stat.nominated && stat.state === "succeeded");
    return pair ? `${report.get(pair.localCandidateId)?.candidateType ?? "?"}→${report.get(pair.remoteCandidateId)?.candidateType ?? "?"}` : "?";
}

// Único ponto de escolha do transporte: P2P se o dono avisou que aceita, senão o servidor (LiveKit).
// Devolve o mesmo Viewing; se o P2P cair no meio, as faixas do servidor entram no mesmo MediaStream,
// então tile, volume, selo de qualidade e miniaturas não percebem a troca.
export async function watchPreferP2P(p2p: P2PSignal | undefined, owner: string, server: (onEnded: () => void) => Promise<Viewing>,
    onEnded: () => void, abort?: AbortSignal, options = p2pOptions): Promise<Viewing> {
    if (!p2p?.ready(owner)) return server(onEnded);
    abort?.throwIfAborted();
    const pc = options.peer();
    const media = new MediaStream();
    let fallback: Viewing | undefined, transport = "P2P", live = false, closed = false, dropped = false, switching = false, offered = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let fail!: (reason: string) => void, answer!: (sdp: string) => void, up!: () => void;
    const failed = new Promise<never>((_, reject) => { fail = reason => reject(new Error(reason)); });
    failed.catch(() => {});
    const answered = new Promise<string>(resolve => { answer = resolve; });
    const connected = new Promise<void>(resolve => { up = resolve; });
    const within = <T>(promise: Promise<T>, ms: number, reason: string) => {
        let timeout: ReturnType<typeof setTimeout> | undefined;
        return Promise.race([promise, failed, new Promise<never>((_, reject) => { timeout = setTimeout(() => reject(new Error(reason)), ms); })])
            .finally(() => clearTimeout(timeout));
    };
    const stop = (reason: string) => { if (live) void toServer(reason); else fail(reason); };
    const off = p2p.on(message => {
        // Só o dono a quem mandamos a offer fala nesta negociação (o servidor preenche o from).
        if (message?.from !== owner) return;
        if (message.type === "p2p-answer" && typeof message.sdp === "string") answer(message.sdp);
        else if (message.type === "p2p-refused") stop(`recusado (${message.reason})`);
        else if (message.type === "p2p-bye") stop("o dono encerrou o P2P");
    });
    pc.addEventListener("connectionstatechange", () => {
        clearTimeout(timer);
        if (pc.connectionState === "connected") up();
        else if (pc.connectionState === "failed") stop("conexão P2P falhou");
        else if (pc.connectionState === "disconnected") timer = setTimeout(() => stop("conexão P2P caiu"), options.disconnect);
    });
    const drop = () => {
        if (dropped) return;
        dropped = true;
        off();
        clearTimeout(timer);
        pc.close();
        if (offered) p2p.send({ type: "p2p-bye", to: owner });
    };
    const close = () => {
        if (closed) return;
        closed = true;
        abort?.removeEventListener("abort", close);
        drop();
        fallback?.close();
        media.getTracks().forEach(track => { track.stop(); media.removeTrack(track); });
        fail("Transmissão cancelada.");
    };
    async function toServer(reason: string) {
        if (closed || switching) return;
        switching = true;
        transport = "servidor";
        console.info("FockyTV P2P: fallback para o servidor:", reason);
        drop();
        try {
            const viewing = await server(onEnded);
            if (closed) { viewing.close(); return; }
            fallback = viewing;
            // O viewer LiveKit emite addtrack sem a faixa: espelha o conjunto inteiro a cada evento.
            const mirror = () => {
                const tracks = viewing.media.getTracks();
                media.getTracks().filter(track => !tracks.includes(track)).forEach(track => media.removeTrack(track));
                tracks.filter(track => !media.getTracks().includes(track)).forEach(track => media.addTrack(track));
                media.dispatchEvent(new Event("addtrack"));
            };
            viewing.media.addEventListener("addtrack", mirror);
            viewing.media.addEventListener("removetrack", mirror);
            mirror();
        } catch (error) {
            // Se nem o servidor tem a live, ela acabou de verdade.
            console.warn("FockyTV P2P: servidor também falhou", error);
            if (!closed) { close(); onEnded(); }
        }
    }
    abort?.addEventListener("abort", close, { once: true });
    // As faixas dos receptores existem desde o addTransceiver; o vídeo vem antes, como pede o protocolo.
    for (const kind of ["video", "audio"]) media.addTrack(pc.addTransceiver(kind, { direction: "recvonly" }).receiver.track);
    try {
        const offer = await pc.createOffer();
        await pc.setLocalDescription({ type: "offer", sdp: stereoOpus(offer.sdp ?? "") });
        // Sem trickle: a offer vai com os candidatos que juntarmos em até 3 s.
        await Promise.race([failed, new Promise<void>(resolve => {
            const timeout = setTimeout(resolve, options.gather);
            const check = () => { if (pc.iceGatheringState === "complete") { clearTimeout(timeout); resolve(); } };
            pc.addEventListener("icegatheringstatechange", check);
            check();
        })]);
        p2p.send({ type: "p2p-offer", to: owner, sdp: pc.localDescription!.sdp });
        offered = true;
        console.info("FockyTV P2P: offer enviada para", owner);
        const sdp = await within(answered, options.answer, `sem resposta em ${options.answer / 1000} s`);
        console.info("FockyTV P2P: resposta de", owner);
        await pc.setRemoteDescription({ type: "answer", sdp });
        await within(connected, options.connect, `sem conexão em ${options.connect / 1000} s após a resposta`);
        live = true;
    } catch (error: any) {
        if (closed) throw new Error("Transmissão cancelada.");
        console.info("FockyTV P2P: fallback para o servidor:", error?.message ?? error);
        close();
        return server(onEnded);
    }
    void pc.getStats().then(report => console.info("FockyTV P2P: conectado,", candidatePair(report))).catch(() => {});
    return {
        media, close,
        getStats: () => fallback ? fallback.getStats() : pc.getStats(),
        transport: () => transport
    };
}
