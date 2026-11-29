export interface WakeConfirmationConfig {
    enabled: boolean;
    assistantName: string;
    prefixes: string[];
    allowBareWakeWord: boolean;
    replyTemplate: string;
    exitPhrases: string[];
    exitReply: string;
}

export type ConversationRoute =
    | "wake-confirmation"
    | "wake-word"
    | "dialog-window"
    | "proxy"
    | "native"
    | "exit"
    | "failed";

const DEFAULT_PREFIXES = ["呼叫", "叫一下", "召唤", "呼唤"];
const DEFAULT_EXIT_PHRASES = ["结束对话", "退出对话", "退下吧"];
const DEFAULT_REPLY = "{assistantName}在呢，接下来{dialogWindowSeconds}秒可以直接和我对话。";

function text(value: unknown, fallback: string) {
    return typeof value === "string" && value.trim() ? value.trim() : fallback;
}

function phrases(value: unknown, fallback: string[]) {
    return Array.isArray(value)
        ? [...new Set(value.filter((item): item is string => typeof item === "string")
            .map(item => item.trim()).filter(Boolean))]
        : fallback.slice();
}

export function resolveWakeConfirmation(value: unknown): WakeConfirmationConfig | undefined {
    if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
    const config = value as Partial<WakeConfirmationConfig>;
    if (config.enabled === false) return undefined;
    return {
        enabled: true,
        assistantName: text(config.assistantName, "我"),
        prefixes: phrases(config.prefixes, DEFAULT_PREFIXES),
        allowBareWakeWord: config.allowBareWakeWord !== false,
        replyTemplate: text(config.replyTemplate, DEFAULT_REPLY),
        exitPhrases: phrases(config.exitPhrases, DEFAULT_EXIT_PHRASES),
        exitReply: text(config.exitReply, "好的，有事再叫我。"),
    };
}

// Ignore ASR punctuation at phrase boundaries, never discard words in a task.
function trimPhrase(value: string) {
    return value.normalize("NFKC").replace(/^[\s，,。.!！?？、:：;；]+|[\s，,。.!！?？、:：;；]+$/gu, "");
}

function prefixedCandidates(query: string, config: WakeConfirmationConfig) {
    return config.prefixes.map(trimPhrase).filter(Boolean)
        .filter(prefix => query.startsWith(prefix))
        .map(prefix => trimPhrase(query.slice(prefix.length)));
}

export function matchLocalWakeCommand(
    query: string,
    wakeWordPattern: string,
    config: WakeConfirmationConfig,
    windowActive: boolean
): "confirm" | "exit" | undefined {
    const normalized = trimPhrase(query);
    if (!normalized) return undefined;
    if (windowActive && config.exitPhrases.some(phrase => trimPhrase(phrase) === normalized)) {
        return "exit";
    }
    const wholeWakeWord = new RegExp(`^(?:${wakeWordPattern})$`);
    if (config.allowBareWakeWord && wholeWakeWord.test(normalized)) return "confirm";
    return prefixedCandidates(normalized, config).some(candidate => wholeWakeWord.test(candidate))
        ? "confirm" : undefined;
}

// Test the name separately from a literal prefix, so ^name also accepts 呼叫name + task.
export function matchesPrefixedWakeWord(
    query: string,
    wakeWordPattern: string,
    config: WakeConfirmationConfig
) {
    const pattern = new RegExp(wakeWordPattern);
    return prefixedCandidates(trimPhrase(query), config).some(candidate => pattern.test(candidate));
}

export function renderWakeReply(config: WakeConfirmationConfig, dialogWindowSeconds: number) {
    return config.replyTemplate.replace(/\{(assistantName|dialogWindowSeconds)\}/gu,
        (_, key: string) => key === "assistantName" ? config.assistantName : String(dialogWindowSeconds));
}

// Native TTS has no reliable end event on every model. Reserve four characters
// per second plus startup time; the console identifies this anchor as estimated.
export function estimateWakeReplyDurationMs(reply: string) {
    return Math.max(1_000, Array.from(reply).length * 250 + 600);
}
