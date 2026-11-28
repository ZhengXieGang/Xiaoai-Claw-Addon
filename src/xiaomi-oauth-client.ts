import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);

const PYTHON = "/opt/mi-home-cli/bin/python";
const CONFIG_DIR = "/root/.config/mi-home-cli";
const PROFILE = "default";
const TARGET_DID = "981488349";

const BRIDGE = String.raw`
import json
import sys
from pathlib import Path
from mi_home_cli.store import Profile
from mi_home_cli.core.session import Session
from mi_home_cli.core.cloud import CloudApi

req = json.loads(sys.argv[1])

profile = Profile(
    req["profile"],
    root=Path(req["config_dir"])
)

try:
    with Session(
        profile,
        region="cn",
        timeout=req["timeout"]
    ) as session:
        api = CloudApi(session)

        op = req["operation"]
        data = req["data"]

        if op == "action":
            result = api.call_action(
                data["did"],
                data["siid"],
                data["aiid"],
                data["args"]
            )
        elif op == "get":
            result = api.get_props(data)
        elif op == "set":
            result = api.set_props(data)
        else:
            raise ValueError("Unsupported OAuth operation")

        print(json.dumps(result, ensure_ascii=False))

except Exception as error:
    print(
        type(error).__name__,
        file=sys.stderr
    )
    sys.exit(1)
`;

type PropertyRef = {
    did: string;
    siid: number;
    piid: number;
};

type PropertyWrite = PropertyRef & {
    value: any;
};

type RequestOptions = {
    timeoutMs?: number;
};

// Shared queue prevents concurrent OAuth refresh
// within this plugin process.
let queue: Promise<void> = Promise.resolve();

export class XiaomiOAuthClient {
    supports(did: string): boolean {
        return String(did) === TARGET_DID;
    }

    private request<T>(
        operation: "action" | "get" | "set",
        data: unknown,
        options?: RequestOptions
    ): Promise<T> {
        const timeoutMs = Math.max(
            1,
            options?.timeoutMs ?? 30000
        );

        const deadline = Date.now() + timeoutMs;

        const task = queue.then(async () => {
            const remaining = deadline - Date.now();

            if (remaining <= 0) {
                throw new Error(
                    "Xiaomi OAuth request expired in queue."
                );
            }

            const payload = JSON.stringify({
                operation,
                data,
                profile: PROFILE,
                config_dir: CONFIG_DIR,
                timeout: Math.max(0.001, remaining / 1000),
            });

            try {
                const { stdout } = await run(
                    PYTHON,
                    ["-c", BRIDGE, payload],
                    {
                        timeout: remaining,
                        encoding: "utf8",
                        maxBuffer: 1024 * 1024,
                    }
                );

                return JSON.parse(stdout) as T;
            } catch {
                throw new Error(
                    `Xiaomi OAuth ${operation} request failed.`
                );
            }
        });

        queue = task.then(
            () => undefined,
            () => undefined
        );

        return task;
    }

    private async properties(
        operation: "get" | "set",
        params: PropertyRef[],
        options?: RequestOptions
    ): Promise<any[]> {
        const result = await this.request<any[]>(
            operation,
            params,
            options
        );

        if (!Array.isArray(result)) {
            throw new Error(
                "Invalid Xiaomi OAuth property response."
            );
        }

        // Preserve original request order.
        return params.map(param => {
            const item = result.find(value =>
                String(value.did) === String(param.did) &&
                value.siid === param.siid &&
                value.piid === param.piid
            );

            if (!item || typeof item.code !== "number") {
                throw new Error(
                    "Incomplete Xiaomi OAuth property response."
                );
            }

            return item;
        });
    }

    getProps(
        params: PropertyRef[],
        options?: RequestOptions
    ) {
        return this.properties("get", params, options);
    }

    setProps(
        params: PropertyWrite[],
        options?: RequestOptions
    ) {
        return this.properties("set", params, options);
    }

    async action(
        did: string,
        siid: number,
        aiid: number,
        args: any[],
        options?: RequestOptions
    ): Promise<{ code: number; [key: string]: any }> {
        const result = await this.request<{
            code: number;
            [key: string]: any;
        }>(
            "action",
            { did, siid, aiid, args },
            options
        );

        if (!result || typeof result.code !== "number") {
            throw new Error(
                "Invalid Xiaomi OAuth action response."
            );
        }

        return result;
    }
}
