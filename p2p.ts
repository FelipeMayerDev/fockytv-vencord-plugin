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

// Único ponto de escolha do transporte. A live abre sempre pelo servidor (LiveKit), na hora: o Discord conta um prazo
// para a stream ficar pronta (video-stream-receiver-ready-timeout), e com o P2P na frente uma conexão que não fecha
// (celular com CGNAT, sem TURN) só chegava ao servidor depois dele (29/11). Se o dono avisou que aceita P2P, a negociação
// corre por trás e assume quando o vídeo direto já está chegando; aí a sessão do servidor fecha. O Viewing devolvido tem
// um MediaStream próprio que espelha a fonte da vez, então tile, volume, selo de qualidade e miniaturas não percebem as
// trocas. Se o P2P cair no meio, a live volta ao servidor do mesmo jeito.
export async function watchPreferP2P(p2p: P2PSignal | undefined, owner: string, server: (onEnded: () => void) => Promise<Viewing>,
    onEnded: () => void, abort?: AbortSignal, options = p2pOptions): Promise<Viewing> {
    let current: Viewing | undefined = await server(onEnded);
    if (!p2p?.ready(owner)) return current;
    const media = new MediaStream();
    let source: MediaStream | undefined, transport = "servidor", closed = false;
    let pc: RTCPeerConnection | undefined, off: (() => void) | undefined, offered = false, timer: ReturnType<typeof setTimeout> | undefined;
    // O viewer LiveKit emite addtrack sem a faixa: espelha o conjunto inteiro a cada evento.
    const mirror = () => {
        const tracks = source?.getTracks() ?? [];
        media.getTracks().filter(track => !tracks.includes(track)).forEach(track => media.removeTrack(track));
        tracks.filter(track => !media.getTracks().includes(track)).forEach(track => media.addTrack(track));
        media.dispatchEvent(new Event("addtrack"));
    };
    const follow = (stream: MediaStream) => {
        source?.removeEventListener("addtrack", mirror);
        source?.removeEventListener("removetrack", mirror);
        source = stream;
        stream.addEventListener("addtrack", mirror);
        stream.addEventListener("removetrack", mirror);
        mirror();
    };
    const drop = () => {
        off?.();
        off = undefined;
        clearTimeout(timer);
        pc?.close();
        pc = undefined;
        if (offered) p2p.send({ type: "p2p-bye", to: owner });
        offered = false;
    };
    const close = () => {
        if (closed) return;
        closed = true;
        abort?.removeEventListener("abort", close);
        drop();
        current?.close();
        current = undefined;
        media.getTracks().forEach(track => { track.stop(); media.removeTrack(track); });
    };
    // P2P que caiu depois de assumir: a live volta ao servidor; se nem ele tem a live, ela acabou de verdade.
    async function back(reason: string) {
        if (closed || transport !== "P2P") return;
        transport = "servidor";
        console.info("FockyTV P2P: voltando para o servidor:", reason);
        drop();
        try {
            const viewing = await server(onEnded);
            if (closed) { viewing.close(); return; }
            current = viewing;
            follow(viewing.media);
        } catch (error) {
            console.warn("FockyTV P2P: servidor também falhou", error);
            if (!closed) { close(); onEnded(); }
        }
    }
    async function attempt() {
        const peer = pc = options.peer();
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
        const stop = (reason: string) => { if (transport === "P2P") void back(reason); else fail(reason); };
        off = p2p!.on(message => {
            // Só o dono a quem mandamos a offer fala nesta negociação (o servidor preenche o from).
            if (message?.from !== owner) return;
            if (message.type === "p2p-answer" && typeof message.sdp === "string") answer(message.sdp);
            else if (message.type === "p2p-refused") stop(`recusado (${message.reason})`);
            else if (message.type === "p2p-bye") stop("o dono encerrou o P2P");
        });
        peer.addEventListener("connectionstatechange", () => {
            clearTimeout(timer);
            if (peer.connectionState === "connected") up();
            else if (peer.connectionState === "failed") stop("conexão P2P falhou");
            else if (peer.connectionState === "disconnected") timer = setTimeout(() => stop("conexão P2P caiu"), options.disconnect);
        });
        const direct = new MediaStream();
        // As faixas dos receptores existem desde o addTransceiver; o vídeo vem antes, como pede o protocolo.
        for (const kind of ["video", "audio"]) direct.addTrack(peer.addTransceiver(kind, { direction: "recvonly" }).receiver.track);
        const video = direct.getTracks()[0];
        // A faixa recebida nasce muda e só desmuta quando o primeiro RTP chega: é o sinal de que trocar não deixa o tile preto.
        const flowing = new Promise<void>(resolve => { if (!video.muted) resolve(); else video.addEventListener("unmute", () => resolve(), { once: true }); });
        try {
            const offer = await peer.createOffer();
            await peer.setLocalDescription({ type: "offer", sdp: stereoOpus(offer.sdp ?? "") });
            // Sem trickle: a offer vai com os candidatos juntados no prazo.
            await Promise.race([failed, new Promise<void>(resolve => {
                const timeout = setTimeout(resolve, options.gather);
                const check = () => { if (peer.iceGatheringState === "complete") { clearTimeout(timeout); resolve(); } };
                peer.addEventListener("icegatheringstatechange", check);
                check();
            })]);
            if (closed) return;
            p2p!.send({ type: "p2p-offer", to: owner, sdp: peer.localDescription!.sdp });
            offered = true;
            console.info("FockyTV P2P: offer enviada para", owner);
            const sdp = await within(answered, options.answer, `sem resposta em ${options.answer / 1000} s`);
            console.info("FockyTV P2P: resposta de", owner);
            await peer.setRemoteDescription({ type: "answer", sdp });
            await within(connected.then(() => flowing), options.connect, `sem vídeo direto em ${options.connect / 1000} s após a resposta`);
            if (closed || pc !== peer) return;
            transport = "P2P";
            follow(direct);
            const previous = current;
            current = undefined;
            previous?.close();
            void peer.getStats().then(report => console.info("FockyTV P2P: conectado,", candidatePair(report))).catch(() => {});
        } catch (error: any) {
            if (closed || pc !== peer) return;
            console.info("FockyTV P2P: seguindo pelo servidor:", error?.message ?? error);
            drop();
        }
    }
    abort?.addEventListener("abort", close, { once: true });
    follow(current.media);
    void attempt();
    return {
        media, close,
        getStats: () => transport === "P2P" && pc ? pc.getStats() : current?.getStats() ?? Promise.resolve(new Map() as unknown as RTCStatsReport),
        transport: () => transport
    };
}
