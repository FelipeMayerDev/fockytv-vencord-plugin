// SPDX-License-Identifier: GPL-3.0-or-later
import { catchUpRate } from "./music";
import type { musicPlayer } from "./music";
import { soundboardClip, SoundboardClip } from "./soundboard";

export interface WatchTrack { uid: string; id: string; title: string; }
export interface WatchState { uid?: string; queue?: WatchTrack[]; type: "yt"; action: "state"; videoId: string; playing: boolean; pos: number; }
export function watchPosition(state: WatchState | null, elapsed: number) {
    return state ? state.pos + (state.playing ? Math.max(0, elapsed) / 1000 : 0) : 0;
}
export function youtubeId(text: string) {
    if (/^[\w-]{11}$/.test(text.trim())) return text.trim();
    try {
        const url = new URL(text);
        if (!["https:", "http:"].includes(url.protocol)) return null;
        if (url.hostname === "youtu.be") return /^[\w-]{11}$/.test(url.pathname.slice(1)) ? url.pathname.slice(1) : null;
        if (!["youtube.com", "www.youtube.com", "m.youtube.com"].includes(url.hostname)) return null;
        const id = url.searchParams.get("v") ?? url.pathname.match(/^\/(?:shorts|embed|live)\/([\w-]{11})\/?$/)?.[1];
        return id && /^[\w-]{11}$/.test(id) ? id : null;
    } catch { return null; }
}

export function watchParty({ base, fetch, Socket, makeAudio = () => new Audio() }: Parameters<typeof musicPlayer>[0] & { makeAudio?: () => HTMLAudioElement; }) {
    let channel: string | undefined, user: { id: string; name: string; } | undefined;
    let socket: InstanceType<typeof Socket> | undefined;
    let reconnect: ReturnType<typeof setTimeout> | undefined, heartbeat: ReturnType<typeof setInterval> | undefined, delay = 3000;
    let ticker: ReturnType<typeof setInterval> | undefined;
    let state: WatchState | null = null, receivedAt = 0, connected = false;
    let media: HTMLVideoElement | undefined, audio: HTMLAudioElement | undefined, requested = "", title = "", error = "", loading = false, generation = 0;
    let volume = 0.5, output = 1, watching = false;
    let viewers: string[] = [];
    let retryAt = 0, notified = "";
    const subscribers = new Set<() => void>();
    // Anotações da live: mensagens type "draw" passam adiante sem validação aqui —
    // quem conhece o protocolo é o board (annotations.ts).
    const drawListeners = new Set<(message: object) => void>();
    const peers = new Set<string>();
    const soundListeners = new Set<(clip: SoundboardClip, from: string) => void>();
    // Donos que aceitam P2P (p2p.ts); o resto das mensagens p2p-* vai para quem negocia.
    const p2pReady = new Set<string>();
    const p2pListeners = new Set<(message: any) => void>();
    const notify = () => subscribers.forEach(fn => fn());
    const position = () => watchPosition(state, performance.now() - receivedAt);
    const send = (message: object) => { if (connected && socket?.readyState === 1) socket.send(JSON.stringify(message)); };
    function unload() {
        generation++;
        requested = "";
        loading = false;
        media?.pause();
        media?.removeAttribute("src");
        media?.load();
        audio?.pause();
        audio?.removeAttribute("src");
        audio?.load();
    }
    function sync() {
        if (!watching || !media || !state) return;
        if (!media.src) { if (!loading && performance.now() >= retryAt) void load(); return; }
        if (media.readyState < 1) return;
        const target = Math.min(position(), Number.isFinite(media.duration) ? media.duration : Infinity);
        const rate = catchUpRate(target - media.currentTime);
        if (rate === null || (!state.playing && Math.abs(target - media.currentTime) > 0.05)) media.currentTime = target;
        media.playbackRate = rate ?? 1;
        if (!connected || !state.playing) media.pause();
        else if (media.paused && !media.ended) void media.play().then(() => { if (error) { error = ""; notify(); } }).catch(cause => { error = `Não deu para iniciar o vídeo: ${cause.message}`; notify(); });
        // Som separado do vídeo (o YouTube não publica mais formato combinado):
        // o áudio segue o vídeo — mesma taxa e, acima de 0,25 s, busca direta.
        if (audio?.src) {
            audio.playbackRate = rate ?? 1;
            if (Math.abs(audio.currentTime - media.currentTime) > 0.25) audio.currentTime = media.currentTime;
            if (!connected || !state.playing || media.paused) audio.pause();
            else if (audio.paused && !audio.ended) void audio.play().catch(() => {});
        }
    }
    async function load() {
        if (!watching || !media || !state || requested === state.videoId) return;
        unload();
        requested = state.videoId;
        const token = generation, id = requested;
        loading = true;
        error = "";
        notify();
        try {
            // Stream temporária: o servidor resolve a URL do googlevideo (formato
            // combinado) e o proxy repassa com Range — o browser pede só os pedaços
            // que precisa e nada do vídeo é baixado ou guardado.
            const response = await fetch(`${base()}/api/fixed/jam/yt?${new URLSearchParams({ id, video: "1" })}`);
            if (token !== generation || !media) return;
            if (response.status !== 200) {
                let reason = `HTTP ${response.status}`;
                try { reason = JSON.parse(new TextDecoder().decode(response.body)).error ?? reason; } catch { }
                throw new Error(`Não deu para abrir a stream do vídeo: ${reason}`);
            }
            const meta = JSON.parse(new TextDecoder().decode(response.body));
            if (typeof meta?.url !== "string" || !/^https:\/\/[\w.-]+\.googlevideo\.com\//.test(meta.url))
                throw new Error("stream do vídeo indisponível");
            title = typeof meta.title === "string" && meta.title ? meta.title : id;
            // Sem trilha separada o som vem do próprio vídeo (fallback muxed).
            const separateAudio = typeof meta.audioUrl === "string" && /^https:\/\/[\w.-]+\.googlevideo\.com\//.test(meta.audioUrl);
            notify();
            media.muted = separateAudio;
            media.src = `${base()}/api/fixed/jam/yt/stream?u=${encodeURIComponent(meta.url)}`;
            media.load();
            if (audio) {
                if (separateAudio) {
                    audio.volume = Math.min(1, volume * output);
                    audio.src = `${base()}/api/fixed/jam/yt/stream?u=${encodeURIComponent(meta.audioUrl)}`;
                } else audio.removeAttribute("src");
                audio.load();
            }
        } catch (cause: any) {
            if (token === generation) { error = String(cause?.message ?? cause); requested = ""; retryAt = performance.now() + 5000; }
        } finally {
            if (token === generation) { loading = false; notify(); }
        }
    }
    function open() {
        const url = new URL(`${base().replace(/^http/, "ws")}/api/fixed/ws/jam`);
        url.search = new URLSearchParams({ room: `watch:${channel}`, nick: user!.id, watch: "1" }).toString();
        const ws = socket = new Socket(url.href);
        ws.onopen = () => {
            if (socket !== ws) return;
            connected = true;
            delay = 3000;
            heartbeat = setInterval(() => send({ type: "ping" }), 25_000);
            send({ type: "yt", action: "listen", on: watching });
            drawListeners.forEach(listener => listener({ type: "peer-joined" })); // reconectei: a sala pode ter perdido o anúncio
            notify();
        };
        ws.onmessage = event => {
            if (socket !== ws) return;
            let message;
            try { message = JSON.parse(String(event.data)); } catch { return; }
            if (message?.type === "peers" && Array.isArray(message.peers)) {
                peers.clear();
                for (const id of message.peers) if (typeof id === "string" && /^\d{5,25}$/.test(id) && id !== user?.id) peers.add(id);
                return;
            }
            if ((message?.type === "peer-joined" || message?.type === "peer-left") && typeof message.nick === "string" && /^\d{5,25}$/.test(message.nick)) {
                // peer-joined também vai para o draw: o dono da live reanuncia quem pode anotar.
                if (message.type === "peer-joined" && message.nick !== user?.id) { peers.add(message.nick); drawListeners.forEach(listener => listener(message)); }
                else { peers.delete(message.nick); p2pReady.delete(message.nick); }
                return;
            }
            if (typeof message?.type === "string" && message.type.startsWith("p2p-") && typeof message.from === "string") {
                if (message.type === "p2p-ready") p2pReady.add(message.from);
                else if (message.type === "p2p-gone") p2pReady.delete(message.from);
                else p2pListeners.forEach(listener => listener(message));
                return;
            }
            if (message?.type === "soundboard") {
                const clip = soundboardClip(message.clip);
                if (clip && message.to === user?.id && peers.has(message.from)) soundListeners.forEach(listener => listener(clip, message.from));
                return;
            }
            if (message?.type === "draw") {
                drawListeners.forEach(listener => listener(message));
                return;
            }
            if (message?.type === "yt" && message.action === "members") {
                if (Array.isArray(message.viewers) && message.viewers.every((id: unknown) => typeof id === "string" && /^\d{5,25}$/.test(id))) {
                    // Audiência igual não re-renderiza.
                    if (viewers.join() !== message.viewers.join()) { viewers = message.viewers; notify(); }
                }
                return;
            }
            if (message?.type !== "yt" || message.action !== "state" || typeof message.videoId !== "string" || !/^[\w-]{11}$/.test(message.videoId) ||
                typeof message.playing !== "boolean" || !Number.isFinite(message.pos) || message.pos < 0) return;
            if (message.uid !== undefined && typeof message.uid !== "string") return;
            if (message.queue !== undefined && (!Array.isArray(message.queue) || message.queue.length > 100 || message.queue.some((track: any) =>
                !track || typeof track.uid !== "string" || typeof track.id !== "string" || !/^[\w-]{11}$/.test(track.id) || typeof track.title !== "string"))) return;
            state = message;
            receivedAt = performance.now();
            if (requested !== message.videoId) { title = ""; void load(); }
            sync();
            // Estado repetido (só a posição andou) não re-renderiza: quem mostra a posição anda no relógio local.
            const mark = [message.videoId, message.playing, message.uid ?? "", (message.queue ?? []).map(track => `${track.uid}|${track.title}`).join("\n")].join("|");
            if (mark !== notified) { notified = mark; notify(); }
        };
        ws.onerror = () => ws.close();
        ws.onclose = () => {
            if (socket !== ws) return;
            clearInterval(heartbeat);
            connected = false;
            peers.clear();
            p2pReady.clear();
            viewers = [];
            socket = undefined;
            state = null;
            title = "";
            unload();
            notify();
            // Reconexão dobra o intervalo (3 s → 30 s) enquanto o servidor estiver fora; o open zera.
            notified = "";
            reconnect = setTimeout(open, delay);
            delay = Math.min(delay * 2, 30_000);
        };
    }
    function next() { if (state?.uid) send({ type: "yt", action: "next", uid: state.uid }); }
    return {
        connect(channelId?: string, me?: { id: string; name: string; }) {
            if (channel === channelId && user?.id === me?.id) return;
            clearTimeout(reconnect);
            clearInterval(heartbeat);
            const old = socket;
            socket = undefined;
            old?.close();
            unload();
            state = null;
            watching = false;
            viewers = [];
            retryAt = 0;
            connected = false;
            peers.clear();
            p2pReady.clear();
            title = error = "";
            channel = channelId;
            user = me;
            if (channel && user) open();
            notify();
        },
        attach(video?: HTMLVideoElement) {
            clearInterval(ticker);
            if (media) { media.onloadedmetadata = media.onerror = media.onended = null; }
            unload();
            media = video;
            audio = media ? makeAudio() : undefined;
            if (media) {
                media.volume = Math.min(1, volume * output);
                media.preservesPitch = false;
                media.onloadedmetadata = () => { error = ""; sync(); notify(); };
                media.onended = () => { if (watching && state?.playing) next(); };
                media.onerror = () => { unload(); retryAt = performance.now() + 5000; error = "Não deu para reproduzir o vídeo. Tentando novamente…"; notify(); };
                ticker = setInterval(sync, 1000);
                void load();
            }
        },
        snapshot: () => ({ channel, state, connected, title, error, loading, watching, viewers, volume }),
        subscribe(fn: () => void) { subscribers.add(fn); return () => { subscribers.delete(fn); }; },
        sendDraw(message: object) { send(message); },
        onDraw(listener: (message: object) => void) { drawListeners.add(listener); return () => { drawListeners.delete(listener); }; },
        sendSound(clip: SoundboardClip) {
            if (!connected || socket?.readyState !== 1 || !soundboardClip(clip)) return false;
            // O jam já encaminha mensagens com "to" e define "from" no servidor.
            for (const to of peers) send({ type: "soundboard", to, clip });
            return true;
        },
        onSound(listener: (clip: SoundboardClip, from: string) => void) { soundListeners.add(listener); return () => { soundListeners.delete(listener); }; },
        p2p: {
            ready: (owner: string) => p2pReady.has(owner),
            send,
            on(listener: (message: any) => void) { p2pListeners.add(listener); return () => { p2pListeners.delete(listener); }; }
        },
        position,
        duration: () => Number.isFinite(media?.duration) ? media!.duration : 0,
        load(id: string) { if (/^[\w-]{11}$/.test(id)) send({ type: "yt", action: "load", videoId: id }); },
        control(playing: boolean, pos = position()) {
            if (state) send({ type: "yt", action: "state", videoId: state.videoId, playing, pos });
        },
        listen(on: boolean) {
            watching = on;
            send({ type: "yt", action: "listen", on });
            if (on) { retryAt = 0; void load(); sync(); } else unload();
            notify();
        },
        add(id: string, label = id) {
            if (/^[\w-]{11}$/.test(id)) send({ type: "yt", action: "add", videoId: id, title: label });
        },
        next,
        setVolume(value: number, outputValue = output) {
            const previous = volume;
            volume = Math.min(1, Math.max(0, value)); output = Math.min(1, Math.max(0, outputValue));
            if (media) media.volume = volume * output;
            if (audio) audio.volume = volume * output;
            // Volume igual não re-renderiza (só o snapshot mostra o volume).
            if (volume !== previous) notify();
        }
    };
}
