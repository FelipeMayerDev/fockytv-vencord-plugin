// SPDX-License-Identifier: GPL-3.0-or-later
import { spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";

interface Installation { source: string; node: string; client: "discord" | "vesktop"; target: string; revision: string; branch?: string; }
const repository = "FelipeMayerDev/fockytv-vencord-plugin";
let installing = false;

function installation(directory: string): Installation {
    const file = join(directory, "fockytv-update.json");
    if (!existsSync(file)) throw new Error("Execute o instalador novamente para habilitar as atualizações pelo plugin.");
    const state = JSON.parse(readFileSync(file, "utf8")) as Installation;
    if (!/^[a-f0-9]{40}$/.test(state.revision) || !["discord", "vesktop"].includes(state.client) ||
        (state.branch !== undefined && !["main", "insider"].includes(state.branch)) ||
        typeof state.source !== "string" || !isAbsolute(state.source) || typeof state.node !== "string" || !isAbsolute(state.node) ||
        typeof state.target !== "string" || !isAbsolute(state.target) ||
        !existsSync(state.node) || !existsSync(join(state.source, "package.json")))
        throw new Error("Dados da instalação inválidos. Execute o instalador novamente.");
    return state;
}

async function latestRevision(branch: string) {
    if (!["main", "insider"].includes(branch)) throw new Error("Canal de atualização inválido.");
    const response = await fetch(`https://api.github.com/repos/${repository}/commits/${branch}?t=${Date.now()}`, { cache: "no-store", signal: AbortSignal.timeout(15_000) });
    if (!response.ok) throw new Error(`Não foi possível verificar atualizações (HTTP ${response.status}).`);
    const { sha } = await response.json();
    if (typeof sha !== "string" || !/^[a-f0-9]{40}$/.test(sha)) throw new Error("Versão de atualização inválida.");
    return sha;
}

// Sem tags, a versão é o número de commits até a revisão; trocar de canal pode diminuir o número.
// As mudanças são os commits entre a instalada e a nova; sem elas a notificação continua funcionando.
async function details(installed: string, revision: string) {
    const api = `https://api.github.com/repos/${repository}`;
    try {
        const [count, compare] = await Promise.all([
            fetch(`${api}/commits?sha=${revision}&per_page=1`, { signal: AbortSignal.timeout(15_000) }),
            installed === revision ? undefined : fetch(`${api}/compare/${installed}...${revision}`, { signal: AbortSignal.timeout(15_000) })
        ]);
        if (!count.ok) return {};
        const version = Number(count.headers.get("link")?.match(/[?&]page=(\d+)>; rel="last"/)?.[1] ?? 1);
        if (!compare) return { version, current: version };
        if (!compare.ok) return { version };
        const { status, ahead_by: ahead, commits } = await compare.json();
        const changes = (Array.isArray(commits) ? commits : []).map(commit => String(commit?.commit?.message ?? "").split("\n")[0].trim())
            .filter(message => message && !/^(Update packaged plugin zip|Merge )/.test(message)).reverse().slice(0, 20);
        return { version, current: status === "ahead" && Number.isInteger(ahead) ? version - ahead : undefined, changes };
    } catch { return {}; }
}

export async function checkUpdate(directory: string, branch = "main") {
    const state = installation(directory);
    const revision = await latestRevision(branch);
    return { available: revision !== state.revision || branch !== (state.branch ?? "main"), branch, revision, ...await details(state.revision, revision) } as
        { available: boolean; branch: string; revision: string; version?: number; current?: number; changes?: string[]; };
}

// running: o cliente em que o botão foi clicado, quando difere do registro (ver native.ts).
export async function installUpdate(directory: string, branch = "main", running?: Pick<Installation, "client" | "target">) {
    if (installing) throw new Error("Uma atualização já está em andamento.");
    installing = true;
    try {
        const state = installation(directory);
        const { client, target } = running ?? state;
        const revision = await latestRevision(branch);
        if (revision === state.revision && branch === (state.branch ?? "main")) { installing = false; return { started: false }; }
        const response = await fetch(`https://raw.githubusercontent.com/${repository}/${revision}/installer/install.mjs`, { signal: AbortSignal.timeout(30_000) });
        if (!response.ok) throw new Error(`Download do instalador falhou (HTTP ${response.status}).`);
        const script = await response.text();
        if (!script.length || Buffer.byteLength(script) > 512 * 1024) throw new Error("Instalador de atualização inválido.");
        const folder = join(state.source, ".fockytv-updater");
        mkdirSync(folder, { recursive: true });
        const file = join(folder, "install.mjs");
        writeFileSync(`${file}.download`, script);
        renameSync(`${file}.download`, file);
        const log = openSync(join(folder, "update.log"), "w", 0o600);
        try {
            const child = spawn(state.node, [file, "--client", client, "--source", state.source, "--target", target,
                "--branch", branch, "--revision", revision,
                "--restart", process.env.APPIMAGE || process.execPath], {
                detached: true, windowsHide: true, stdio: ["ignore", log, log]
            });
            child.once("exit", () => { installing = false; });
            await new Promise<void>((resolve, reject) => { child.once("spawn", resolve); child.once("error", reject); });
            child.unref();
        } finally { closeSync(log); }
        return { started: true };
    } catch (error) { installing = false; throw error; }
}
