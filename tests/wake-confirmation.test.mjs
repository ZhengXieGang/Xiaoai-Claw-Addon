import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { setImmediate as nextTurn } from "node:timers/promises";
import { createXiaoaiCloudPlugin } from "../dist/src/provider.js";
import {
    loadPersistedConsoleState,
    loadPersistedProfile,
    savePersistedConsoleState,
    savePersistedProfile,
} from "../dist/src/state-store.js";
import {
    estimateSpeechDurationMs,
    matchLocalWakeCommand,
    matchesPrefixedWakeWord,
    renderWakeReply,
    resolveWakeConfirmation,
} from "../dist/src/wake-confirmation.js";
import { flattenConversationMessages, formatVoiceTakeover } from "../assets/ui/xiaoai-console.js";

const pattern = "^小[龙龍][虾蝦]";
const confirmation = resolveWakeConfirmation({});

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
    const plugin = createXiaoaiCloudPlugin({});
    assert.equal(plugin.wakeWordPatternSource, "小龙虾");
    assert.equal(confirmation.enabled, true);
    assert.equal(confirmation.assistantName, "小龙虾");
    for (const query of ["小龙虾", "呼叫小龙虾", "叫一下小龍蝦", "呼唤小龙蝦", "召唤，小龙虾！"]) {
        assert.equal(matchLocalWakeCommand(query, pattern, confirmation, false), "confirm", query);
    }
    for (const query of ["小龙虾查内存", "呼叫小龙虾帮我查内存", "请解释呼叫小龙虾是什么意思", "小龙虾，你是谁", ""]) {
        assert.equal(matchLocalWakeCommand(query, pattern, confirmation, false), undefined, query);
    }
    assert.equal(matchesPrefixedWakeWord("呼叫小龙虾帮我查内存", pattern, confirmation), true);
    assert.equal(matchLocalWakeCommand("退出对话", pattern, confirmation, false), undefined);
    assert.equal(matchLocalWakeCommand("退出对话。", pattern, confirmation, true), "exit");
    assert.equal(matchLocalWakeCommand("不要退出对话", pattern, confirmation, true), undefined);
    const noBare = resolveWakeConfirmation({ allowBareWakeWord: false });
    assert.equal(matchLocalWakeCommand("小龙虾", pattern, noBare, false), undefined);
    assert.equal(matchLocalWakeCommand("呼叫小龙虾", pattern, noBare, false), "confirm");
    const noPhrases = resolveWakeConfirmation({ prefixes: [], exitPhrases: [] });
    assert.equal(matchLocalWakeCommand("呼叫小龙虾", pattern, noPhrases, true), undefined);
    assert.equal(matchLocalWakeCommand("退出对话", pattern, noPhrases, true), undefined);
    assert.equal(renderWakeReply(confirmation, 45), "小龙虾在呢，接下来45秒可以直接和我对话。");
});

test("legacy mode remains unchanged without enabled configuration", async () => {
    for (const value of [undefined, resolveWakeConfirmation({ enabled: false })]) {
        const { plugin, speech, forwards } = fixture(value);
        // Passing undefined explicitly uses fixture's default, so remove it here.
        plugin.config.wakeConfirmation = value;
        await plugin.handleIncomingQuery("呼叫小龙虾");
        assert.equal(forwards.length, 0, "anchored legacy pattern cannot match a prefixed name outside the window");
        await plugin.handleIncomingQuery("小龙虾");
        await plugin.handleIncomingQuery("呼叫小龙虾");
        assert.deepEqual(forwards.map(item => item.text), ["小龙虾", "呼叫小龙虾"]);
        assert.deepEqual(speech, []);
    }
});

test("pure wake stays local; acknowledgement uses dynamic duration and reserves playback time", async () => {
    const { plugin, speech, forwards, events } = fixture();
    plugin.continuousDialogWindow = 45;
    await plugin.handleIncomingQuery("叫一下小龍蝦", { conversationId: "record-1" });
    assert.deepEqual(forwards, []);
    assert.equal(speech[0], "小龙虾在呢，接下来45秒可以直接和我对话。");
    const state = plugin.buildVoiceTakeoverState();
    assert.equal(state.state, "speaking");
    assert.equal(state.timing, "estimated");
    assert.equal(state.expiresAt - state.opensAt, 45000);
    assert.ok(state.opensAt > Date.now() + estimateSpeechDurationMs(speech[0]) - 200);
    assert.equal(plugin.waitingForResponse, false);
    assert.ok(events.some(([kind]) => kind === "wake.confirmed"));
    assert.ok(events.some(([kind, , , , options]) => kind === "conversation.route" && options.conversationId === "record-1"));
    const previous = plugin.lastDialogWindowOpenedAt;
    await plugin.handleIncomingQuery("呼叫小龙虾");
    assert.ok(plugin.lastDialogWindowOpenedAt > previous);
    assert.equal(speech.length, 2);
    assert.deepEqual(forwards, []);
    plugin.stopPolling();
});

test("direct tasks, bare-word opt-out, window expiry, proxy and silent routing", async () => {
    const { plugin, speech, forwards } = fixture();
    await plugin.handleIncomingQuery("呼叫小龙虾帮我查内存");
    await plugin.handleIncomingQuery("帮我查内存");
    assert.equal(forwards.length, 2);
    plugin.lastDialogWindowOpenedAt = Date.now() / 1000 - 31;
    await plugin.handleIncomingQuery("帮我查内存");
    assert.equal(forwards.length, 2);
    plugin.config.wakeConfirmation = resolveWakeConfirmation({ allowBareWakeWord: false });
    await plugin.handleIncomingQuery("小龙虾");
    assert.equal(forwards.length, 3);
    plugin.applyInterceptMode("proxy");
    await plugin.handleIncomingQuery("呼叫小龙虾");
    assert.equal(forwards.length, 4);
    plugin.applyInterceptMode("silent");
    await plugin.handleIncomingQuery("呼叫小龙虾");
    assert.equal(forwards.length, 4);
    assert.deepEqual(speech, []);
    plugin.stopPolling();
});

test("both OpenClaw text reply paths give long replies a full follow-up window", async (t) => {
    const acknowledgedAt = 100_000;
    const reply = "今天吃了两杯酸奶，一杯在早餐后，另一杯在下午。".repeat(12);
    const duration = estimateSpeechDurationMs(reply);
    assert.ok(duration > 35_000);
    t.mock.timers.enable({ apis: ["Date"], now: acknowledgedAt });

    for (const playReply of [
        (plugin, text) => plugin.finalizeSpokenToolReply(text),
        (plugin, text) => plugin.handleOpenclawFinalPayloads({ firstSpeakObserved: false }, [{ text }]),
    ]) {
        t.mock.timers.setTime(acknowledgedAt);
        const { plugin, speech, forwards, events } = fixture();
        plugin.continuousDialogWindow = 35;
        plugin.sendOpenclawNotification = async () => false;
        await plugin.handleIncomingQuery("呼叫小龙虾查下我今天吃了什么");
        await playReply(plugin, reply);

        const state = plugin.buildVoiceTakeoverState();
        assert.deepEqual(speech, [reply]);
        assert.equal(plugin.lastOpenclawSpeech.timeMs, acknowledgedAt);
        assert.equal(plugin.lastOpenclawSpeakTime * 1000, acknowledgedAt);
        assert.equal(state.state, "speaking");
        assert.equal(state.timing, "estimated");
        assert.equal(state.opensAt, acknowledgedAt + duration);
        assert.equal(state.expiresAt, state.opensAt + 35_000);

        t.mock.timers.setTime(state.opensAt + 100);
        const followUp = "你刚说今天吃了多少酸奶";
        await plugin.handleIncomingQuery(followUp);
        assert.equal(plugin.buildVoiceTakeoverState().state, "active");
        assert.equal(forwards.length, 2);
        assert.equal(forwards[1].text, followUp);
        assert.equal(events.at(-1)[4].route, "dialog-window");

        await playReply(plugin, "两杯。");
        const next = plugin.buildVoiceTakeoverState();
        assert.equal(next.expiresAt - next.opensAt, 35_000);
        assert.equal(plugin.isDialogWindowActive((next.expiresAt - 1) / 1000), true);
        t.mock.timers.setTime(next.expiresAt + 1);
        await plugin.handleIncomingQuery(followUp);
        assert.equal(forwards.length, 2);
        assert.equal(events.at(-1)[4].route, "native");
    }
});

test("a rejected OpenClaw text reply does not refresh the window", async () => {
    const { plugin } = fixture();
    plugin.sendOpenclawNotification = async () => false;
    plugin.playText = async () => false;
    plugin.armDialogWindow(Date.now() / 1000 - 5);
    const previous = plugin.lastDialogWindowOpenedAt;
    await assert.rejects(plugin.finalizeSpokenToolReply("两杯。"), /语音播报请求失败/);
    await plugin.handleOpenclawFinalPayloads({ firstSpeakObserved: false }, [{ text: "两杯。" }]);
    assert.equal(plugin.lastDialogWindowOpenedAt, previous);
});

test("long replies in silent mode do not extend active voice polling", async (t) => {
    const acknowledgedAt = 100_000;
    t.mock.timers.enable({ apis: ["Date"], now: acknowledgedAt });
    const { plugin } = fixture();
    plugin.applyInterceptMode("silent");
    plugin.continuousDialogWindow = 35;
    plugin.sendOpenclawNotification = async () => false;
    await plugin.finalizeSpokenToolReply("今天的长回复内容。".repeat(30));

    t.mock.timers.setTime(acknowledgedAt + 40_000);
    assert.equal(plugin.isActiveVoicePollingWindow(), false);
});

test("OpenClaw audio replies reserve the remaining playback before starting the countdown", async (t) => {
    const acknowledgedAt = 100_000;
    t.mock.timers.enable({ apis: ["Date"], now: acknowledgedAt });
    const url = "https://example.test/audio-relay/reply.mp3";
    const playing = { status: 1, duration: 60_000, position: 8_000, loopType: 3, trackList: [] };
    for (const { snapshot, relayDurationMs, estimatedPlaybackDurationMs, remainingMs } of [
        { snapshot: playing, remainingMs: 52_000 },
        { snapshot: null, relayDurationMs: 60_000, remainingMs: 60_000 },
        { snapshot: null, estimatedPlaybackDurationMs: 55_000, remainingMs: 55_000 },
    ]) {
        const { plugin } = fixture();
        plugin.continuousDialogWindow = 35;
        plugin.audioRelayEntries.set("reply", {
            id: "reply", extension: ".mp3", durationMs: relayDurationMs, expiresAtMs: 200_000,
        });
        plugin.ensureActionContext = async () => ({
            device: plugin.device,
            mina: { playerPlayMusic: async () => ({ code: 0 }) },
        });
        plugin.resolveManagedAudioRelayCandidateUrls = async () => [url];
        plugin.readSpeakerPlaybackSnapshotWithTiming = async () => null;
        plugin.verifySpeakerPlaybackStarted = async () => ({
            started: true,
            snapshot,
            startedByRelayHit: !snapshot,
            relayHitObserved: !snapshot,
        });
        plugin.armExternalAudioLoopGuard = () => {};
        plugin.resumeSpeaker = async () => true;
        const played = await plugin.playAudioUrl(url, {
            interrupt: false, armDialogWindow: true, estimatedPlaybackDurationMs,
        });
        assert.equal(Boolean(played.pending), !snapshot);
        const state = plugin.buildVoiceTakeoverState();
        assert.equal(state.opensAt, acknowledgedAt + remainingMs);
        assert.equal(state.expiresAt - state.opensAt, 35_000);
    }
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
        await plugin.handleIncomingQuery("呼叫小龙虾");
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
    await plugin.handleIncomingQuery("小龙虾帮我查内存");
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
    const pending = plugin.handleIncomingQuery("呼叫小龙虾");
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(speech.length, 0);
    release();
    await pending;
    assert.equal(speech.length, 1);
    plugin.stopPolling();
});

test("rejected fast pauses trigger one bounded stop before best-effort confirmation", async () => {
    for (const stopCode of [0, 1]) {
        const { plugin, events } = fixture();
        const calls = [];
        const fallbacks = [];
        plugin.device.speakerFeatures.stop = { siid: 5, aiid: 2 };
        const mina = {
            playerPause: async () => { calls.push("pause"); return { code: 1 }; },
            playerStop: async (_device, { timeoutMs, maxAttempts }) => {
                assert.ok(timeoutMs > 0 && timeoutMs <= 1000);
                assert.equal(maxAttempts, 1);
                calls.push("MiNA stop");
                return { code: 1 };
            },
        };
        const miio = {
            usesOAuth: () => true,
            miotAction: async (_device, _siid, _aiid, _args, { timeoutMs, maxAttempts }) => {
                assert.ok(timeoutMs > 0 && timeoutMs <= 1000);
                assert.equal(maxAttempts, 1);
                calls.push("OAuth stop");
                return { code: stopCode };
            },
        };
        delete plugin.sendFastSpeakerInterruptCommand;
        plugin.ensureActionContext = async () => ({ device: plugin.device, mina, miio });
        plugin.playText = async () => { calls.push("speak"); return true; };
        plugin.appendDebugTrace = async (kind, detail) => {
            if (kind === "local_wake_interrupt_fallback") fallbacks.push(detail.accepted);
        };

        await plugin.handleIncomingQuery("呼叫小龙虾");
        assert.deepEqual(calls, ["pause", "pause", "MiNA stop", "MiNA stop", "OAuth stop", "speak"]);
        assert.deepEqual(fallbacks, [stopCode === 0]);
        assert.ok(events.some(([kind]) => kind === "wake.confirmed"));
    }
});

test("mode changes and service shutdown invalidate an acknowledgement in progress", async () => {
    for (const invalidate of [plugin => plugin.applyInterceptMode("silent"), plugin => { plugin.serviceGeneration++; }]) {
        const { plugin, speech } = fixture();
        plugin.sendFastSpeakerInterruptCommand = async () => { invalidate(plugin); return { accepted: true }; };
        await plugin.handleIncomingQuery("呼叫小龙虾");
        assert.deepEqual(speech, []);
        assert.equal(plugin.lastDialogWindowOpenedAt, 0);
    }
});

test("Gateway startup and shutdown can finish during Xiaomi device discovery", async () => {
    for (const stopBeforeDiscovery of [false, true]) {
        const { plugin, events } = fixture();
        const device = { name: "speaker-test", hardware: "L05B", model: "xiaomi.wifispeaker.l05b" };
        const discoveryStarted = Promise.withResolvers();
        const discovery = Promise.withResolvers();
        let pollingStarts = 0;
        plugin.registerTools = () => {};
        plugin.ensureGatewayRouteRegisteredFromCurrentConfig = async () => {};
        plugin.loadConfig = async () => ({ serverCountry: "cn", debugLogEnabled: false });
        plugin.migrateLegacyOpenclawAudioToolPrompts = async config => config;
        plugin.logMicoapiHelperStatus = async () => {};
        plugin.resolveDeviceContextFor = () => {
            discoveryStarted.resolve();
            return discovery.promise;
        };
        plugin.primeConversationCursor = async () => {};
        plugin.persistResolvedProfile = async () => {};
        plugin.startPolling = () => { pollingStarts++; };

        const startup = plugin.startService();
        await discoveryStarted.promise;
        const ready = plugin.initPromise;
        try {
            assert.equal(await Promise.race([startup.then(() => true), nextTurn(false)]), true);
            assert.equal(pollingStarts, 0);
            if (stopBeforeDiscovery) {
                const stop = plugin.stopService();
                assert.equal(await Promise.race([stop.then(() => true), nextTurn(false)]), true);
            }
        } finally {
            discovery.resolve(device);
        }

        if (stopBeforeDiscovery) {
            await assert.rejects(ready, { name: "AbortError" });
            assert.equal(plugin.device, undefined);
            assert.equal(pollingStarts, 0);
            assert.ok(!events.some(([kind]) => kind === "system.ready"));
        } else {
            await ready;
            await nextTurn();
            assert.equal(plugin.device, device);
            assert.equal(pollingStarts, 1);
            await plugin.stopService();
        }
    }
});

test("initialization preserves concurrent console saves during device discovery", async () => {
    const dir = await mkdtemp(join(tmpdir(), "xiaoai-init-profile-"));
    try {
        const stateStorePath = join(dir, "profile.json");
        await savePersistedProfile(stateStorePath, { dialogWindowSeconds: 30 });
        const pluginConfig = { stateStorePath, debugLogEnabled: false };
        const plugin = createXiaoaiCloudPlugin({
            pluginConfig,
            runtime: { state: { resolveStateDir: () => dir } },
        });
        const device = { name: "speaker-test", hardware: "L05B", minaDeviceId: "speaker-test", miDid: "did-test" };
        const discoveryStarted = Promise.withResolvers();
        const discovery = Promise.withResolvers();
        plugin.migrateLegacyOpenclawAudioToolPrompts = async config => config;
        plugin.logMicoapiHelperStatus = async () => {};
        plugin.resolveDeviceContextFor = () => {
            discoveryStarted.resolve();
            return discovery.promise;
        };
        plugin.primeConversationCursor = async () => {};
        plugin.recordConsoleEvent = () => {};
        plugin.appendConsoleEvent = async () => {};
        plugin.resolveConsoleAuthorization = async () => ({
            authorized: true, expected: "test-token", fromHeader: "test-token",
        });

        const ready = plugin.ensureReady();
        try {
            await Promise.race([discoveryStarted.promise, ready]);
            const updates = [
                ["/api/device/dialog-window", { seconds: 60 }],
                ["/api/device/wake-word", { pattern: "书房助手" }],
            ];
            await Promise.all(updates.map(async ([path, body]) => {
                const request = Readable.from([JSON.stringify(body)]);
                request.method = "POST";
                const response = { setHeader() {}, end() {} };
                assert.equal(await plugin.handleConsoleApiRoute(
                    plugin.config, request, response, new URL(path, "http://localhost"), path
                ), true);
                assert.equal(response.statusCode, 200);
            }));
            const saved = await loadPersistedProfile(stateStorePath);
            assert.equal(saved.dialogWindowSeconds, 60);
            assert.equal(saved.wakeWordPattern, "书房助手");
        } finally {
            discovery.resolve(device);
            await ready;
        }

        const saved = await loadPersistedProfile(stateStorePath);
        assert.equal(saved.dialogWindowSeconds, 60);
        assert.equal(saved.wakeWordPattern, "书房助手");
        assert.equal(saved.minaDeviceId, device.minaDeviceId);
        const reloaded = await plugin.loadConfig(true);
        assert.equal(reloaded.dialogWindowSeconds, 60);
        assert.equal(reloaded.wakeWordPattern, "书房助手");

        pluginConfig.dialogWindowSeconds = 35;
        assert.equal((await plugin.loadConfig(true)).dialogWindowSeconds, 35);
    } finally {
        await rm(dir, { recursive: true, force: true });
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
    await plugin.handleIncomingQuery("呼叫小龙虾");
    assert.equal(spoken.length, 1);
    assert.equal(plugin.shouldIgnoreSelfTriggeredQuery(spoken[0], Date.now()), true);
    assert.equal(plugin.shouldIgnoreSelfTriggeredQuery("小龙虾", Date.now()), false,
        "the assistant name inside an acknowledgement must not suppress a new bare wake");
    assert.equal(plugin.shouldIgnoreSelfTriggeredQuery(spoken[0], Date.now() + 9000), true,
        "long acknowledgements need echo suppression through their playback tail");
    assert.deepEqual(forwards, []);
    plugin.stopPolling();
});

test("ordinary speech keeps full echo suppression but does not swallow local wake or exit commands", () => {
    const { plugin } = fixture();
    const reply = "你好，我是小龙虾。想结束时请说退出对话。";
    plugin.rememberSelfTriggeredQuery(reply, "speak");
    plugin.armDialogWindow();
    const afterSpeech = Date.now() + 2_000;
    assert.equal(plugin.shouldIgnoreSelfTriggeredQuery("小龙虾", afterSpeech), false);
    assert.equal(plugin.shouldIgnoreSelfTriggeredQuery("退出对话", afterSpeech), false);
    assert.equal(plugin.shouldIgnoreSelfTriggeredQuery(reply, afterSpeech), true);
    assert.equal(plugin.shouldIgnoreSelfTriggeredQuery("我是小龙虾", afterSpeech), true);

    plugin.rememberSelfTriggeredQuery("呼叫小龙虾帮我查内存", "execute");
    assert.equal(plugin.shouldIgnoreSelfTriggeredQuery("呼叫小龙虾", afterSpeech), true);
});

test("console chat returns local wake and exit results and retains their history", async () => {
    const dir = await mkdtemp(join(tmpdir(), "xiaoai-console-wake-"));
    try {
        const { plugin, speech } = fixture();
        plugin.config.consoleStatePath = join(dir, "console.json");
        delete plugin.recordConsoleEvent;
        plugin.ensureReady = async () => {};
        plugin.resolveConsoleAuthorization = async () => ({
            authorized: true, expected: "test-token", fromHeader: "test-token",
        });
        const directives = [];
        const waits = [];
        plugin.executeDirective = async text => { directives.push(text); return true; };
        plugin.waitForConversationResult = async query => { waits.push(query); return null; };
        const route = "/api/chat/send";
        const send = async text => {
            const request = Readable.from([JSON.stringify({ text })]);
            request.method = "POST";
            const response = { setHeader() {}, end(body) { this.body = JSON.parse(body); } };
            assert.equal(await plugin.handleConsoleApiRoute(
                plugin.config, request, response, new URL(route, "http://localhost"), route
            ), true);
            return response;
        };

        const confirmation = await send("呼叫小龙虾");
        assert.equal(confirmation.statusCode, 200);
        assert.equal(confirmation.body.conversation.route, "wake-confirmation");
        assert.deepEqual(confirmation.body.conversation.answers, [speech[0]]);
        assert.equal(confirmation.body.conversation.query, "呼叫小龙虾");
        const feed = await plugin.getConsoleConversationFeed();
        assert.equal(feed.find(item => item.id === confirmation.body.conversation.id).query, "呼叫小龙虾");
        assert.deepEqual(feed.find(item => item.source === "wake-confirmation").answers, [speech[0]]);
        const stored = await loadPersistedConsoleState(plugin.config.consoleStatePath);
        assert.equal(stored.events.find(event => event.kind === "wake.confirmed").conversationId,
            confirmation.body.conversation.id);

        const exit = await send("退出对话");
        assert.equal(exit.statusCode, 200);
        assert.equal(exit.body.conversation.route, "exit");
        assert.equal(plugin.isDialogWindowActive(), false);
        plugin.playText = async () => false;
        const failure = await send("呼叫小龙虾");
        assert.equal(failure.statusCode, 500);
        assert.match(failure.body.error, /本地唤醒确认播报失败/);
        assert.deepEqual(directives, []);
        assert.deepEqual(waits, []);

        const task = "呼叫小龙虾帮我查内存";
        assert.equal((await send(task)).statusCode, 200);
        assert.deepEqual(directives, [task]);
        assert.deepEqual(waits, [task]);
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});

test("polling forwards same-batch questions in time order", async () => {
    const { plugin, forwards } = fixture();
    const now = Date.now();
    const old = {
        requestId: "old", time: now - 180_000, query: "昨天的天气",
        answers: [{ tts: { text: "小米回复" } }],
    };
    const first = { requestId: "first", time: now - 2200, query: "帮我查内存", answers: [] };
    const second = { requestId: "second", time: now - 300, query: "再查磁盘", answers: [] };
    plugin.ensureReady = async () => {};
    plugin.shouldUseHedgedConversationFetch = () => false;
    plugin.minaClient = { fetchConversation: async () => ({ data: { records: [second, first, old] } }) };
    plugin.armDialogWindow();

    await plugin.pollConversationOnce();
    assert.deepEqual(forwards.map(item => item.text), [first.query, second.query]);
    await plugin.pollConversationOnce();
    assert.equal(forwards.length, 2);
});

test("polling consumes unprocessed timestamp ties once within the batch", async () => {
    const { plugin } = fixture();
    const time = Date.now();
    const wake = { requestId: "wake", time: time - 1850, query: "呼叫小龙虾", answers: [] };
    const question = {
        requestId: "question", time, query: "帮我查内存", answers: [{ tts: { text: "小米回复" } }],
    };
    const another = { ...question, requestId: "another", query: "现在几点" };
    let records = [wake];
    const received = [];
    plugin.ensureReady = async () => {};
    plugin.shouldUseHedgedConversationFetch = () => false;
    plugin.noteConversationFetchLatency = () => {};
    plugin.shouldIgnoreSelfTriggeredQuery = () => false;
    plugin.minaClient = { fetchConversation: async () => ({ data: { records } }) };
    plugin.handleIncomingQuery = async query => { received.push(query); };

    await plugin.pollConversationOnce();
    records = [question, another, wake];
    await plugin.pollConversationOnce();
    assert.deepEqual(received, [wake.query, question.query, another.query]);
    await plugin.pollConversationOnce();
    assert.deepEqual(received, [wake.query, question.query, another.query]);
});

test("console countdown follows server time, estimated playback tail, expiry and stale connection", () => {
    // The browser clock differs from the server by a full day.
    const receivedAt = 86400000;
    const data = { state: "speaking", serverTime: 1000, opensAt: 3000, expiresAt: 6000, timing: "estimated" };
    assert.equal(formatVoiceTakeover(data, receivedAt, receivedAt).label, "播报已提交 · 已接管");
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
        { id: "1", query: "呼叫小龙虾", answers: ["我还在学习中"], source: "xiaomi", route: "wake-confirmation" },
        { id: "2", answers: ["小龙虾在呢"], source: "wake-confirmation" },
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
        const withoutRequestId = { time: Date.now(), query: "呼叫小龙虾" };
        assert.equal(plugin.normalizeConversationRecord(withoutRequestId, 0).id,
            plugin.normalizeConversationRecord(withoutRequestId, 15).id,
            "route correlation must not depend on a record's index in history");
        const path = join(dir, "console.json");
        const time = new Date().toISOString();
        await savePersistedConsoleState(path, { events: [
            { id: "route", time, kind: "conversation.route", title: "route", level: "info", conversationId: "cloud-1", route: "wake-confirmation" },
            { id: "ack", time, kind: "wake.confirmed", title: "ack", detail: "小龙虾在呢", level: "success" },
            { id: "transition", time, kind: "conversation.transition", title: "transition", detail: "稍等", level: "success" },
            { id: "agent", time, kind: "tool.reply", title: "agent", detail: "查询完成", level: "success", agentId: "voice-test" },
        ] });
        plugin.loadConsoleState = () => loadPersistedConsoleState(path);
        plugin.minaClient = {};
        plugin.fetchConversationHistory = async () => [{ id: "cloud-1", time, query: "呼叫小龙虾", answers: ["我还在学习中"], source: "xiaomi" }];
        const feed = await plugin.getConsoleConversationFeed();
        assert.equal(feed.find(item => item.id === "cloud-1").route, "wake-confirmation");
        assert.equal(feed.find(item => item.source === "openclaw").agentId, "voice-test");
        assert.ok(feed.some(item => item.source === "wake-confirmation"));
        assert.ok(feed.some(item => item.source === "transition"));
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});
