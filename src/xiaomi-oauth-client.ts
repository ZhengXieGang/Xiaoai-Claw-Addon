import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";

export type XiaomiOAuthOptions = {
    pythonPath?: string;
    configDir?: string;
    profile?: string;
};

type ErrorKind = "auth" | "rate_limit" | "timeout" | "network" | "dependency" | "protocol" | "cloud";

export class XiaomiOAuthError extends Error {
    constructor(public readonly kind: ErrorKind, public readonly code?: number) {
        const message = kind === "rate_limit" ? "Xiaomi OAuth rate limited" :
            kind === "timeout" ? "Xiaomi OAuth timeout" :
            kind === "network" ? "Xiaomi OAuth network error" :
            kind === "auth" ? "Xiaomi OAuth authorization failed; check profile" :
            kind === "dependency" ? "Xiaomi OAuth dependency/configuration unavailable" :
            kind === "cloud" ? "Xiaomi OAuth cloud error" : "Xiaomi OAuth invalid protocol response";
        super(message + (code !== undefined ? (code >= 400 && code <= 599 ? ` (HTTP ${code})` : ` (API code ${code})`) : ""));
        this.name = "XiaomiOAuthError";
    }
}

// One lock per profile, shared with cooperating processes using the same lock path.
// Import errors are handled without printing secrets, URLs, or spoken text.
const BRIDGE = String.raw`
import json
import os
import sys
import time
from pathlib import Path

def output(value):
    print(json.dumps(value, ensure_ascii=False), flush=True)

try:
    import fcntl
    from mi_home_cli.store import Profile
    from mi_home_cli.core.session import Session
    from mi_home_cli.core.cloud import CloudApi
    from mi_home_cli.errors import CloudError, NetworkError, NotAuthenticated
except ImportError:
    output({"ok": False, "kind": "dependency"})
    sys.exit(0)

try:
    req = json.load(sys.stdin)
    profile = Profile(req["profile"], root=Path(req["configDir"]))
    if not profile.auth_path.is_file():
        raise NotAuthenticated()
    deadline = time.monotonic() + req["timeout"]
    lock_path = profile.path / ".xiaoai-oauth.lock"
    fd = os.open(lock_path, os.O_CREAT | os.O_RDWR | getattr(os, "O_NOFOLLOW", 0), 0o600)
    try:
        while True:
            try:
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except BlockingIOError:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise TimeoutError()
                time.sleep(min(0.025, remaining))
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise TimeoutError()
        with Session(profile, region=req["region"], timeout=remaining) as session:
            # Do not silently use an authorization for a different region.
            if session.auth.region != req["region"]:
                raise NotAuthenticated()
            api = CloudApi(session)
            op, data = req["operation"], req["data"]
            if op == "action":
                result = api.call_action(data["did"], data["siid"], data["aiid"], data["args"])
            elif op == "get":
                result = api.get_props(data)
            elif op == "set":
                result = api.set_props(data)
            else:
                raise ValueError()
        output({"ok": True, "result": result})
    finally:
        os.close(fd)
except NotAuthenticated:
    output({"ok": False, "kind": "auth"})
except TimeoutError:
    output({"ok": False, "kind": "timeout"})
except NetworkError:
    output({"ok": False, "kind": "network"})
except CloudError as error:
    code = error.code if isinstance(error.code, int) else None
    kind = "rate_limit" if code in (429, -127) else "auth" if code in (401, 403) else "cloud"
    output({"ok": False, "kind": kind, "code": code})
except OSError:
    output({"ok": False, "kind": "dependency"})
except Exception:
    output({"ok": False, "kind": "protocol"})
`;

type PropertyRef = { did: string; siid: number; piid: number };
type PropertyWrite = PropertyRef & { value: any };
type RequestOptions = { timeoutMs?: number };
type Operation = "action" | "get" | "set";
const kinds = new Set<ErrorKind>(["auth", "rate_limit", "timeout", "network", "dependency", "protocol", "cloud"]);
const queues = new Map<string, Promise<void>>();

export class XiaomiOAuthClient {
    private readonly pythonPath: string;
    private readonly configDir: string;
    private readonly profile: string;
    private readonly queueKey: string;

    constructor(private readonly region: string, options: XiaomiOAuthOptions = {}) {
        this.pythonPath = options.pythonPath || "python3";
        this.configDir = resolve(options.configDir || process.env.MI_HOME_CONFIG_DIR || join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "mi-home-cli"));
        this.profile = options.profile || "default";
        if (!/^[A-Za-z0-9_-]+$/.test(this.profile)) {
            throw new XiaomiOAuthError("dependency");
        }
        this.queueKey = join(this.configDir, "profiles", this.profile);
    }

    private request<T>(operation: Operation, data: unknown, options?: RequestOptions): Promise<T> {
        const timeoutMs = Math.min(300_000, Math.max(1, Number.isFinite(options?.timeoutMs) ? Number(options?.timeoutMs) : 30_000));
        const deadline = performance.now() + timeoutMs;
        const previous = queues.get(this.queueKey) || Promise.resolve();
        let cancelled = false;
        let kill: (() => void) | undefined;
        let timer: ReturnType<typeof setTimeout>;
        let resolveResult!: (value: T) => void;
        let rejectResult!: (reason: unknown) => void;
        const result = new Promise<T>((res, rej) => { resolveResult = res; rejectResult = rej; });
        timer = setTimeout(() => {
            cancelled = true;
            rejectResult(new XiaomiOAuthError("timeout"));
            kill?.();
        }, timeoutMs);
        const task = previous.then(async () => {
            if (cancelled || deadline <= performance.now()) {
                rejectResult(new XiaomiOAuthError("timeout"));
                return;
            }
            const payload = JSON.stringify({ operation, data, profile: this.profile, configDir: this.configDir, region: this.region, timeout: (deadline - performance.now()) / 1000 });
            // Keep the queue occupied until the child has exited and released its file lock.
            const envelope = await new Promise<any>((res, rej) => {
                const child = spawn(this.pythonPath, ["-c", BRIDGE], { stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
                kill = () => { child.kill("SIGKILL"); };
                const chunks: Buffer[] = [];
                let bytes = 0;
                let failed: XiaomiOAuthError | undefined;
                child.on("error", () => { failed = new XiaomiOAuthError("dependency"); });
                child.stdin.on("error", () => { /* close handler reports failure */ });
                child.stdout.on("data", (chunk: Buffer) => {
                    bytes += chunk.length;
                    if (bytes > 1024 * 1024) {
                        failed = new XiaomiOAuthError("protocol");
                        kill?.();
                        return;
                    }
                    chunks.push(chunk);
                });
                child.once("close", code => {
                    kill = undefined;
                    if (failed) { rej(failed); return; }
                    if (cancelled) { rej(new XiaomiOAuthError("timeout")); return; }
                    if (code !== 0) { rej(new XiaomiOAuthError("dependency")); return; }
                    try { res(JSON.parse(Buffer.concat(chunks).toString("utf8"))); }
                    catch { rej(new XiaomiOAuthError("protocol")); }
                });
                child.stdin.end(payload);
            });
            if (cancelled || performance.now() >= deadline) throw new XiaomiOAuthError("timeout");
            if (!envelope || typeof envelope !== "object") throw new XiaomiOAuthError("protocol");
            if (envelope.ok !== true) {
                const kind = kinds.has(envelope.kind) ? envelope.kind as ErrorKind : "protocol";
                const code = Number.isSafeInteger(envelope.code) ? envelope.code as number : undefined;
                throw new XiaomiOAuthError(kind, code);
            }
            resolveResult(envelope.result as T);
        }).catch(error => {
            rejectResult(error instanceof XiaomiOAuthError ? error : new XiaomiOAuthError("protocol"));
        }).finally(() => clearTimeout(timer));
        queues.set(this.queueKey, task);
        void task.then(() => { if (queues.get(this.queueKey) === task) queues.delete(this.queueKey); });
        return result;
    }

    private async properties(operation: "get" | "set", params: PropertyRef[], options?: RequestOptions): Promise<any[]> {
        if (!params.length) return [];
        const result = await this.request<any[]>(operation, params, options);
        if (!Array.isArray(result)) throw new XiaomiOAuthError("protocol");
        return params.map(param => {
            const item = result.find(value => value && String(value.did) === String(param.did) && value.siid === param.siid && value.piid === param.piid);
            if (!item || typeof item.code !== "number") throw new XiaomiOAuthError("protocol");
            return item;
        });
    }

    getProps(params: PropertyRef[], options?: RequestOptions) { return this.properties("get", params, options); }
    setProps(params: PropertyWrite[], options?: RequestOptions) { return this.properties("set", params, options); }
    async action(did: string, siid: number, aiid: number, args: any[], options?: RequestOptions): Promise<{ code: number; [key: string]: any }> {
        const result = await this.request<{ code: number; [key: string]: any }>("action", { did, siid, aiid, args }, options);
        if (!result || typeof result.code !== "number") throw new XiaomiOAuthError("protocol");
        return result;
    }
}
