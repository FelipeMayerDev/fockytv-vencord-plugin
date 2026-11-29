// SPDX-License-Identifier: GPL-3.0-or-later
import { PcmBuffer } from "./pcm";

interface NativeAudio {
    startAudio(sourceId: string): Promise<{ id: string; rate: number; channels: number; }>;
    readAudio(id: string): Promise<Uint8Array>;
    stopAudio(id: string): Promise<void>;
}

export async function screenAudio(native: NativeAudio, capture: MediaStream, sourceId: string, enabled: boolean, onError: (error: unknown) => void) {
    if (!enabled) {
        for (const track of capture.getAudioTracks()) { capture.removeTrack(track); track.stop(); }
        return;
    }
    // Áudio que o seletor já trouxe (venmic do Vesktop) fica; sem ele, o capturador nativo (WASAPI ou PipeWire).
    if (capture.getAudioTracks().length) return;
    const audio = await captureAudio(native, sourceId, onError);
    capture.addTrack(audio.track);
    return audio.stop;
}

export async function captureAudio(native: NativeAudio, sourceId: string, onError: (error: unknown) => void) {
    // AudioData/TrackGenerator preservam o rate e os canais do capturador WASAPI.
    const Generator = window.MediaStreamTrackGenerator;
    const Frame = window.AudioData;
    if (!Generator || !Frame) throw new Error("Este Chromium não suporta captura de áudio PCM.");
    const track: MediaStreamTrack & { writable: WritableStream; } = new Generator({ kind: "audio" });
    let metadata: Awaited<ReturnType<NativeAudio["startAudio"]>>;
    try { metadata = await native.startAudio(sourceId); }
    catch (error) { track.stop(); throw error; }
    const { id, rate, channels } = metadata;
    const writer = track.writable.getWriter();
    let stopped = false, framesWritten = 0, received = 0, playing = false, startedAt = 0;
    const queue: Uint8Array[] = [];
    // Sempre blocos de 10 ms: cada mudança no tamanho do AudioData reconfigura o áudio do Chromium e descarta
    // o resto do bloco de 10 ms do WebRTC — o mix da tela inteira (pedaços de ~750 frames) estalava a cada 10–20 ms.
    const block = Math.round(rate / 100) * channels * 4, blocks = new PcmBuffer(block, rate * channels * 4);
    // Cada ms na fila é atraso do som contra o vídeo na live (o viewer sincroniza pela hora de entrada no WebRTC):
    // 250 ms de folga davam o "atraso de bluetooth". 60 ms cobrem o loop de 20 ms + IPC; acima de 150 ms descarta.
    const lead = rate * 0.06, maxLag = rate * 0.15;
    const stop = () => {
        if (stopped) return;
        stopped = true;
        track.stop();
        void writer.close().catch(() => {});
        void native.stopAudio(id).catch(error => console.warn("FockyTV: encerrar áudio", error));
    };
    const pump = async () => {
        try {
            while (!stopped) {
                blocks.push(await native.readAudio(id));
                if (stopped) break;
                const ready = blocks.drain();
                for (let offset = 0; offset < ready.length; offset += block) queue.push(ready.subarray(offset, offset + block));
                received += ready.length / (channels * 4);
                // Descartar é pular no tempo: o relógio de saída avança junto. Sem isso o capturador um pouco acima do
                // tempo real (medido ao vivo: ~4%) deixava framesWritten sempre à frente do alvo e o som parava.
                while (received - framesWritten > maxLag && queue.length > 1) {
                    const frames = queue.shift()!.length / (channels * 4);
                    framesWritten += frames;
                    startedAt -= frames / rate * 1000;
                }
                if (!playing && received - framesWritten >= lead) {
                    playing = true;
                    startedAt = performance.now() - framesWritten / rate * 1000;
                }
                if (playing) {
                    const target = (performance.now() - startedAt) / 1000 * rate;
                    while (queue.length && framesWritten < target && !stopped) {
                        const bytes = queue.shift()!;
                        const frames = bytes.length / (channels * 4);
                        const frame = new Frame({ format: "f32", sampleRate: rate, numberOfFrames: frames, numberOfChannels: channels, timestamp: Math.round(framesWritten / rate * 1e6), data: Uint8Array.from(bytes) });
                        try { await writer.write(frame); }
                        finally { frame.close(); }
                        framesWritten += frames;
                    }
                    if (framesWritten < target) playing = false;
                }
                await new Promise(resolve => setTimeout(resolve, 20));
            }
        } catch (error) { if (!stopped) onError(error); stop(); }
    };
    void pump();
    return { track, stop };
}
