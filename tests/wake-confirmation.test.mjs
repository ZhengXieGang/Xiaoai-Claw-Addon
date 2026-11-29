import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createXiaoaiCloudPlugin } from "../dist/src/provider.js";
import { savePersistedConsoleState, loadPersistedConsoleState } from "../dist/src/state-store.js";
import {
    estimateWakeReplyDurationMs,
    matchLocalWakeCommand,
    matchesPrefixedWakeWord,
    renderWakeReply,
    resolveWakeConfirmation,
} from "../dist/src/wake-confirmation.js";
import { flattenConversationMessages, formatVoiceTakeover } from "../assets/ui/xiaoai-console.js";

const pattern = "^[大那他它她][总縂宗][管馆冠]";
const confirmation = resolveWakeConfirmation({ assistantName: "大总管" });

function fixture(value = confirmation) {
    const plugin = createXiaoaiCloudPlugin({});
    const speech = [];
    const forwards = [];
    const events = [];
    plugin.config = { wakeConfirmation: value, wakeWordPattern: pattern, openclawAgent: "voice-test" };
    plugin.wakeWordPatternSource = pattern;
    plugin.wakeWordRegex = new RegExp(pattern);
    plugin.device = { minaDeviceId: "speaker-test", miDid: "did-test", speakerFeatures: {} };
    plugin.ensureActionContext = async () => ({ device: plugin.device, mina: {}, miio: {} });
    plugin.buildConversationInterceptGuardPlan = () => ({ primarySilenceDelayMs: 0 });
    plugin.sendFastSpeakerInterruptCommand = async () => ({ accepted: true });
    plugin.playText = async text => { speech.push(text); return true; };
    plugin.interceptAndForward = async (text, options) => { forwards.push({ text, options }); };
    plugin.appendDebugTrace = async () => {};
    plugin.recordConsoleEvent = (...args) => { events.push(args); };
    return { plugin, speech, forwards, events };
}

test("optional configuration and exact command recognition", () => {
    for (const value of [undefined, null, false, [], { enabled: false }]) {
        assert.equal(resolveWakeConfirmation(value), undefined);
    }
    assert.equal(resolveWakeConfirmation({}).enabled, true);
    for (const query of ["大总管", "呼叫大总管", "叫一下那总管", "呼唤她宗馆", "召唤，大总管！"]) {
        assert.equal(matchLocalWakeCommand(query, pattern, confirmation, false), "confirm", query);
    }
    for (const query of ["大总管查内存", "呼叫大总管帮我查内存", "请解释呼叫大总管是什么意思", "大总管，你是谁", ""]) {
        assert.equal(matchLocalWakeCommand(query, pattern, confirmation, false), undefined, query);
    }
    assert.equal(matchesPrefixedWakeWord("呼叫大总管帮我查内存", pattern, confirmation), true);
    assert.equal(matchLocalWakeCommand("退出对话", pattern, confirmation, false), undefined);
    assert.equal(matchLocalWakeCommand("退出对话。", pattern, confirmation, true), "exit");
    assert.equal(matchLocalWakeCommand("不要退出对话", pattern, confirmation, true), undefined);
    const noBare = resolveWakeConfirmation({ allowBareWakeWord: false });
    assert.equal(matchLocalWakeCommand("大总管", pattern, noBare, false), undefined);
    assert.equal(matchLocalWakeCommand("呼叫大总管", pattern, noBare, false), "confirm");
    const noPhrases = resolveWakeConfirmation({ prefixes: [], exitPhrases: [] });
    assert.equal(matchLocalWakeCommand("呼叫大总管", pattern, noPhrases, true), undefined);
    assert.equal(matchLocalWakeCommand("退出对话", pattern, noPhrases, true), undefined);
    assert.equal(renderWakeReply(confirmation, 45), "大总管在呢，接下来45秒可以直接和我对话。");
});

test("legacy mode remains unchanged without enabled configuration", async () => {
    for (const value of [undefined, resolveWakeConfirmation({ enabled: false })]) {
        const { plugin, speech, forwards } = fixture(value);
        // Passing undefined explicitly uses fixture's default, so remove it here.
        plugin.config.wakeConfirmation = value;
        await plugin.handleIncomingQuery("呼叫大总管");
        assert.equal(forwards.length, 0, "anchored legacy pattern cannot match a prefixed name outside the window");
        await plugin.handleIncomingQuery("大总管");
        await plugin.handleIncomingQuery("呼叫大总管");
        assert.deepEqual(forwards.map(item => item.text), ["大总管", "呼叫大总管"]);
        assert.deepEqual(speech, []);
    }
});

test("pure wake stays local; acknowledgement uses dynamic duration and reserves playback time", async () => {
    const { plugin, speech, forwards, events } = fixture();
    plugin.continuousDialogWindow = 45;
    await plugin.handleIncomingQuery("叫一下那总管", { conversationId: "record-1" });
    assert.deepEqual(forwards, []);
    assert.equal(speech[0], "大总管在呢，接下来45秒可以直接和我对话。");
    const state = plugin.buildVoiceTakeoverState();
    assert.equal(state.state, "speaking");
    assert.equal(state.timing, "estimated");
    assert.equal(state.expiresAt - state.opensAt, 45000);
    assert.ok(state.opensAt > Date.now() + estimateWakeReplyDurationMs(speech[0]) - 200);
    assert.equal(plugin.waitingForResponse, false);
    assert.ok(events.some(([kind]) => kind === "wake.confirmed"));
    assert.ok(events.some(([kind, , , , options]) => kind === "conversation.route" && options.conversationId === "record-1"));
    const previous = plugin.lastDialogWindowOpenedAt;
    await plugin.handleIncomingQuery("呼叫大总管");
    assert.ok(plugin.lastDialogWindowOpenedAt > previous);
    assert.equal(speech.length, 2);
    assert.deepEqual(forwards, []);
    plugin.stopPolling();
});

test("direct tasks, bare-word opt-out, window expiry, proxy and silent routing", async () => {
    const { plugin, speech, forwards } = fixture();
    await plugin.handleIncomingQuery("呼叫大总管帮我查内存");
    await plugin.handleIncomingQuery("帮我查内存");
    assert.equal(forwards.length, 2);
    plugin.lastDialogWindowOpenedAt = Date.now() / 1000 - 31;
    await plugin.handleIncomingQuery("帮我查内存");
    assert.equal(forwards.length, 2);
    plugin.config.wakeConfirmation = resolveWakeConfirmation({ allowBareWakeWord: false });
    await plugin.handleIncomingQuery("大总管");
    assert.equal(forwards.length, 3);
    plugin.applyInterceptMode("proxy");
    await plugin.handleIncomingQuery("呼叫大总管");
    assert.equal(forwards.length, 4);
    plugin.applyInterceptMode("silent");
    await plugin.handleIncomingQuery("呼叫大总管");
    assert.equal(forwards.length, 4);
    assert.deepEqual(speech, []);
    plugin.stopPolling();
});

test("rejected or throwing TTS cannot open a fresh window or dispatch an agent", async () => {
    for (const error of [false, new Error("offline")]) {
        const { plugin, forwards, events } = fixture();
        plugin.playText = async () => {
            assert.equal(plugin.buildVoiceTakeoverState().state, "confirming");
            assert.equal(plugin.lastDialogWindowOpenedAt, 0);
            if (error) throw error;
            return false;
        };
        await plugin.handleIncomingQuery("呼叫大总管");
        assert.equal(plugin.lastDialogWindowOpenedAt, 0);
        assert.equal(plugin.buildVoiceTakeoverState().state, "idle");
        assert.deepEqual(forwards, []);
        assert.ok(events.some(([kind]) => kind === "wake.failed"));
        assert.ok(!events.some(([kind]) => kind === "wake.confirmed"));
    }
});

test("exit closes locally, survives late agent speech and failed exit TTS, new wake can reopen", async () => {
    const { plugin, speech, forwards } = fixture();
    plugin.armDialogWindow();
    await plugin.handleIncomingQuery("退出对话");
    assert.deepEqual(speech, ["好的，有事再叫我。"]);
    assert.equal(plugin.lastDialogWindowOpenedAt, 0);
    plugin.armDialogWindow(); // A late result from the previous agent run.
    assert.equal(plugin.lastDialogWindowOpenedAt, 0);
    await plugin.handleIncomingQuery("帮我查内存");
    assert.deepEqual(forwards, []);
    await plugin.handleIncomingQuery("大总管帮我查内存");
    assert.equal(forwards.length, 1);
    assert.ok(plugin.lastDialogWindowOpenedAt > 0);
    plugin.playText = async () => false;
    await plugin.handleIncomingQuery("结束对话");
    assert.equal(plugin.lastDialogWindowOpenedAt, 0);
    plugin.armDialogWindow();
    assert.equal(plugin.lastDialogWindowOpenedAt, 0);
    plugin.stopPolling();
});

test("local acknowledgement drains all parallel pause commands and cancels old guards", async () => {
    const { plugin, speech } = fixture();
    const oldSession = plugin.createConversationInterceptSession("speaker-test");
    let release;
    const slowPause = new Promise(resolve => { release = () => resolve({ code: 0 }); });
    let settled = false;
    const mina = { playerPause: (_id, options) => options.media === "common"
        ? Promise.resolve({ code: 0 }) : slowPause.then(result => { settled = true; return result; }) };
    plugin.ensureActionContext = async () => ({ device: plugin.device, mina, miio: { usesOAuth: () => true } });
    delete plugin.sendFastSpeakerInterruptCommand; // Use actual parallel MiNA dispatch.
    plugin.playText = async text => {
        assert.equal(settled, true);
        assert.equal(plugin.isConversationInterceptSessionActive(oldSession), false);
        speech.push(text);
        return true;
    };
    const pending = plugin.handleIncomingQuery("呼叫大总管");
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(speech.length, 0);
    release();
    await pending;
    assert.equal(speech.length, 1);
    plugin.stopPolling();
});

test("mode changes and service shutdown invalidate an acknowledgement in progress", async () => {
    for (const invalidate of [plugin => plugin.applyInterceptMode("silent"), plugin => { plugin.serviceGeneration++; }]) {
        const { plugin, speech } = fixture();
        plugin.sendFastSpeakerInterruptCommand = async () => { invalidate(plugin); return { accepted: true }; };
        await plugin.handleIncomingQuery("呼叫大总管");
        assert.deepEqual(speech, []);
        assert.equal(plugin.lastDialogWindowOpenedAt, 0);
    }
});

test("native OAuth TTS records confirmation in existing echo suppression, without MiNA TTS fallback", async () => {
    const { plugin, forwards } = fixture();
    plugin.device.speakerFeatures.playText = { siid: 5, aiid: 3 };
    const spoken = [];
    plugin.ensureActionContext = async () => ({
        device: plugin.device,
        miio: { usesOAuth: () => true, miotAction: async (_did, _siid, _aiid, args) => { spoken.push(args[0]); return { code: 0 }; } },
        mina: { textToSpeech: () => { throw new Error("Unexpected fallback"); } },
    });
    delete plugin.playText;
    await plugin.handleIncomingQuery("呼叫大总管");
    assert.equal(spoken.length, 1);
    assert.equal(plugin.shouldIgnoreSelfTriggeredQuery(spoken[0], Date.now()), true);
    assert.equal(plugin.shouldIgnoreSelfTriggeredQuery("大总管", Date.now()), false,
        "the assistant name inside an acknowledgement must not suppress a new bare wake");
    assert.equal(plugin.shouldIgnoreSelfTriggeredQuery(spoken[0], Date.now() + 9000), true,
        "long acknowledgements need echo suppression through their playback tail");
    assert.deepEqual(forwards, []);
    plugin.stopPolling();
});

test("console countdown follows server time, estimated playback tail, expiry and stale connection", () => {
    // The browser clock differs from the server by a full day.
    const receivedAt = 86400000;
    const data = { state: "speaking", serverTime: 1000, opensAt: 3000, expiresAt: 6000, timing: "estimated" };
    assert.match(formatVoiceTakeover(data, receivedAt, receivedAt).label, /确认播报已提交/);
    const active = formatVoiceTakeover(data, receivedAt, receivedAt + 2500);
    assert.match(active.label, /剩余 3 秒/);
    assert.match(active.hint, /估算/);
    assert.match(formatVoiceTakeover(data, receivedAt, receivedAt + 6000).label, /等待唤醒/);
    assert.match(formatVoiceTakeover(data, receivedAt, receivedAt + 11000).label, /暂未更新/);
    assert.match(formatVoiceTakeover({ ...data, state: "confirming" }, receivedAt, receivedAt).label, /正在本地确认/);
    assert.match(formatVoiceTakeover({ ...data, state: "silent" }, receivedAt, receivedAt).label, /静默模式/);
});

test("console keeps native replies distinct from local acknowledgement, transition and the configured agent", () => {
    const messages = flattenConversationMessages([
        { id: "1", query: "呼叫大总管", answers: ["我还在学习中"], source: "xiaomi", route: "wake-confirmation" },
        { id: "2", answers: ["大总管在呢"], source: "wake-confirmation" },
        { id: "3", answers: ["好的，我想想"], source: "transition" },
        { id: "4", answers: ["查询完成"], source: "openclaw", agentId: "voice-test" },
        { id: "5", answers: ["好的，有事再叫我"], source: "wake-confirmation", route: "exit" },
    ]);
    assert.equal(messages.length, 6);
    assert.match(messages[0].label, /未调用 LLM/);
    assert.match(messages[1].label, /小米原生回复.*实际播放状态未知/);
    assert.match(messages[2].label, /本地唤醒确认/);
    assert.match(messages[3].label, /插件过渡播报/);
    assert.match(messages[4].label, /voice-test Agent/);
    assert.match(messages[5].label, /本地退出对话/);
});

test("conversation provenance and route metadata survive persistence and feed merging", async () => {
    const dir = await mkdtemp(join(tmpdir(), "xiaoai-wake-test-"));
    try {
        const { plugin } = fixture();
        const withoutRequestId = { time: Date.now(), query: "呼叫大总管" };
        assert.equal(plugin.normalizeConversationRecord(withoutRequestId, 0).id,
            plugin.normalizeConversationRecord(withoutRequestId, 15).id,
            "route correlation must not depend on a record's index in history");
        const path = join(dir, "console.json");
        const time = new Date().toISOString();
        await savePersistedConsoleState(path, { events: [
            { id: "route", time, kind: "conversation.route", title: "route", level: "info", conversationId: "cloud-1", route: "wake-confirmation" },
            { id: "ack", time, kind: "wake.confirmed", title: "ack", detail: "大总管在呢", level: "success" },
            { id: "transition", time, kind: "conversation.transition", title: "transition", detail: "稍等", level: "success" },
            { id: "agent", time, kind: "tool.reply", title: "agent", detail: "查询完成", level: "success", agentId: "voice-test" },
        ] });
        plugin.loadConsoleState = () => loadPersistedConsoleState(path);
        plugin.minaClient = {};
        plugin.fetchConversationHistory = async () => [{ id: "cloud-1", time, query: "呼叫大总管", answers: ["我还在学习中"], source: "xiaomi" }];
        const feed = await plugin.getConsoleConversationFeed();
        assert.equal(feed.find(item => item.id === "cloud-1").route, "wake-confirmation");
        assert.equal(feed.find(item => item.source === "openclaw").agentId, "voice-test");
        assert.ok(feed.some(item => item.source === "wake-confirmation"));
        assert.ok(feed.some(item => item.source === "transition"));
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});
