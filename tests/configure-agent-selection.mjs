import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const configureScript = join(
  repositoryRoot,
  "scripts",
  "configure-openclaw-install.mjs",
);
const pluginId = "openclaw-plugin-xiaoai-cloud";
const fixtureRoots = [];

function writeJson(filePath, value) {
  writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function makeFixture(name) {
  const root = mkdtempSync(join(tmpdir(), `xiaoai-agent-${name}-`));
  fixtureRoots.push(root);
  const packageDir = join(root, "openclaw-pkg");
  const configFile = join(root, "openclaw.json");
  const agentsFile = join(root, "agents.json");
  const traceFile = join(root, "openclaw.trace");
  const addFile = join(root, "agents-add.txt");
  const openclawBin = join(root, "openclaw");
  mkdirSync(packageDir, { recursive: true });
  writeJson(join(packageDir, "package.json"), { name: "openclaw" });
  writeFileSync(
    openclawBin,
    `#!/bin/sh
set -u
printf '%s\\n' "$*" >> "$XIAOAI_TRACE_FILE"
case "$1:$2" in
  config:file)
    printf '%s\\n' "$XIAOAI_CONFIG_FILE"
    ;;
  agents:list)
    cat "$XIAOAI_AGENTS_FILE"
    ;;
  agents:add)
    printf '%s\\n' "$*" > "$XIAOAI_ADD_FILE"
    ;;
esac
exit 0
`,
    "utf8",
  );
  chmodSync(openclawBin, 0o755);
  return { root, packageDir, configFile, agentsFile, traceFile, addFile, openclawBin };
}

function invokeConfigure(fixture, extraArgs, config, agents) {
  writeJson(fixture.configFile, config);
  writeJson(fixture.agentsFile, agents);
  return spawnSync(
    process.execPath,
    [
      configureScript,
      "--openclaw-bin",
      fixture.openclawBin,
      "--openclaw-package-dir",
      fixture.packageDir,
      "--log-file",
      join(fixture.root, "configure.log"),
      ...extraArgs,
    ],
    {
      encoding: "utf8",
      env: {
        ...process.env,
        XIAOAI_CONFIG_FILE: fixture.configFile,
        XIAOAI_AGENTS_FILE: fixture.agentsFile,
        XIAOAI_TRACE_FILE: fixture.traceFile,
        XIAOAI_ADD_FILE: fixture.addFile,
      },
    },
  );
}

function runConfigure(fixture, extraArgs, config, agents) {
  const result = invokeConfigure(fixture, extraArgs, config, agents);
  assert.equal(
    result.status,
    0,
    `configure failed\nstdout=${result.stdout}\nstderr=${result.stderr}`,
  );
  const summary = JSON.parse(result.stdout);
  const written = JSON.parse(readFileSync(fixture.configFile, "utf8"));
  const trace = readFileSync(fixture.traceFile, "utf8");
  return { summary, written, trace, fixture };
}

function baseConfig(agentList, mainWorkspace, openclawAgent = "xiaoai") {
  return {
    agents: {
      defaults: {
        workspace: mainWorkspace,
        model: "openai/gpt-test",
      },
      list: agentList,
    },
    plugins: {
      allow: [pluginId],
      entries: {
        [pluginId]: {
          enabled: true,
          config: {
            openclawAgent,
            openclawChannel: "telegram",
          },
        },
      },
    },
  };
}

try {
  // 用例 1：未传 --agent 时沿用默认 xiaoai 并保持既有 minimal 校正行为
  const omitFixture = makeFixture("omit");
  const omitMainWorkspace = join(omitFixture.root, "xiaoai-main-workspace");
  const omitCustomWorkspace = join(omitFixture.root, "xiaoai-custom-workspace");
  const omitMainAgent = {
    id: "main",
    default: true,
    workspace: omitMainWorkspace,
    model: "openai/gpt-test",
  };
  const existingXiaoai = {
    id: "xiaoai",
    default: false,
    workspace: omitCustomWorkspace,
    model: "openai/gpt-test",
    tools: {
      profile: "coding",
      allow: ["xiaoai_speak", "custom_tool"],
    },
  };
  const omitted = runConfigure(
    omitFixture,
    [],
    baseConfig([omitMainAgent, existingXiaoai], omitMainWorkspace),
    [omitMainAgent, existingXiaoai],
  );
  const omittedAgents = omitted.written.agents.list;
  const omittedXiaoai = omittedAgents.find((agent) => agent.id === "xiaoai");
  const omittedMain = omittedAgents.find((agent) => agent.id === "main");
  assert.equal(omitted.summary.agentId, "xiaoai");
  assert.equal(omitted.summary.createdAgent, false);
  assert.equal(omittedXiaoai.default, false);
  assert.equal(omittedMain.default, true);
  assert.equal(omittedAgents.filter((agent) => agent.default === true).length, 1);
  assert.equal(omittedXiaoai.workspace, omitCustomWorkspace);
  assert.equal(omitted.summary.workspace, omitCustomWorkspace);
  assert.equal(omittedXiaoai.tools.profile, "minimal");
  assert.equal(omitted.trace.includes("agents add"), false);

  // 用例 2：显式 --agent 复用已有 agent，不改写配置与 workspace 文件
  const reuseFixture = makeFixture("reuse");
  const reuseMainWorkspace = join(reuseFixture.root, "xiaoai-main-workspace");
  const speakerWorkspace = join(reuseFixture.root, "keep-speaker-workspace");
  mkdirSync(speakerWorkspace, { recursive: true });
  const customAgentsMd = "# Custom speaker AGENTS\nkeep me untouched\n";
  const customSoulMd = "# Custom speaker SOUL\nkeep me untouched\n";
  writeFileSync(join(speakerWorkspace, "AGENTS.md"), customAgentsMd, "utf8");
  writeFileSync(join(speakerWorkspace, "SOUL.md"), customSoulMd, "utf8");
  const reusable = {
    id: "speaker",
    default: true,
    workspace: speakerWorkspace,
    model: "openai/keep-model",
    tools: {
      profile: "full",
      allow: ["custom_tool"],
    },
  };
  const reused = runConfigure(
    reuseFixture,
    ["--agent", "speaker"],
    baseConfig([reusable], reuseMainWorkspace),
    [reusable],
  );
  const reusedAgents = reused.written.agents.list;
  const reusedSpeaker = reusedAgents.find((agent) => agent.id === "speaker");
  assert.equal(reused.summary.agentId, "speaker");
  assert.equal(reused.summary.createdAgent, false);
  assert.equal(reused.summary.workspace, speakerWorkspace);
  assert.equal(reusedSpeaker.workspace, speakerWorkspace);
  assert.equal(reusedSpeaker.model, "openai/keep-model");
  assert.equal(reusedSpeaker.default, true);
  assert.equal(reusedSpeaker.tools.profile, "full");
  assert.deepEqual(reusedSpeaker.tools.allow, ["custom_tool"]);
  assert.equal(reusedAgents.some((agent) => agent.id === "main"), false);
  assert.equal(reused.written.plugins.entries[pluginId].config.openclawAgent, "speaker");
  assert.equal(reused.trace.includes("agents add"), false);
  assert.equal(readFileSync(join(speakerWorkspace, "AGENTS.md"), "utf8"), customAgentsMd);
  assert.equal(readFileSync(join(speakerWorkspace, "SOUL.md"), "utf8"), customSoulMd);

  // 用例 3：复用自定义 agent 后再次无参重装/升级，仍保留其配置与 workspace 文件
  writeFileSync(reuseFixture.traceFile, "", "utf8");
  const upgraded = runConfigure(reuseFixture, [], reused.written, [reusable]);
  const upgradedAgents = upgraded.written.agents.list;
  const upgradedSpeaker = upgradedAgents.find((agent) => agent.id === "speaker");
  assert.equal(upgraded.summary.agentId, "speaker");
  assert.equal(upgraded.summary.createdAgent, false);
  assert.equal(upgraded.summary.workspace, speakerWorkspace);
  assert.equal(upgradedSpeaker.workspace, speakerWorkspace);
  assert.equal(upgradedSpeaker.model, "openai/keep-model");
  assert.equal(upgradedSpeaker.default, true);
  assert.equal(upgradedSpeaker.tools.profile, "full");
  assert.deepEqual(upgradedSpeaker.tools.allow, ["custom_tool"]);
  assert.equal(upgradedAgents.some((agent) => agent.id === "main"), false);
  assert.equal(upgraded.written.plugins.entries[pluginId].config.openclawAgent, "speaker");
  assert.equal(upgraded.trace.includes("agents add"), false);
  assert.equal(readFileSync(join(speakerWorkspace, "AGENTS.md"), "utf8"), customAgentsMd);
  assert.equal(readFileSync(join(speakerWorkspace, "SOUL.md"), "utf8"), customSoulMd);

  // 用例 4：agents.list 未显式记录 default 时，保留 OpenClaw CLI 返回的 default 标记
  const listedDefaultFixture = makeFixture("listed-default");
  const listedDefaultMainWorkspace = join(listedDefaultFixture.root, "xiaoai-main-workspace");
  const listedSpeakerWorkspace = join(listedDefaultFixture.root, "listed-speaker-workspace");
  const listedSpeaker = {
    id: "speaker",
    default: true,
    workspace: listedSpeakerWorkspace,
    model: "openai/keep-model",
    tools: {
      profile: "full",
      allow: ["custom_tool"],
    },
  };
  const listedDefaultConfig = baseConfig([], listedDefaultMainWorkspace);
  const listedDefaultResult = runConfigure(
    listedDefaultFixture,
    ["--agent", "speaker"],
    listedDefaultConfig,
    [listedSpeaker],
  );
  const listedDefaultAgents = listedDefaultResult.written.agents.list;
  const listedDefaultSpeaker = listedDefaultAgents.find((agent) => agent.id === "speaker");
  assert.equal(listedDefaultSpeaker.default, true);
  assert.equal(listedDefaultSpeaker.workspace, listedSpeakerWorkspace);
  assert.equal(listedDefaultAgents.some((agent) => agent.id === "main"), false);

  // 用例 5：显式 --agent 不存在时新建专属轻量 agent，并覆盖已有自定义 openclawAgent
  const createFixture = makeFixture("create");
  const createMainWorkspace = join(createFixture.root, "xiaoai-main-workspace");
  const createMainAgent = {
    id: "main",
    default: true,
    workspace: createMainWorkspace,
    model: "openai/gpt-test",
  };
  const created = runConfigure(
    createFixture,
    ["--agent", "newagent"],
    baseConfig([createMainAgent], createMainWorkspace, "speaker"),
    [createMainAgent],
  );
  const createdAgents = created.written.agents.list;
  const createdAgent = createdAgents.find((agent) => agent.id === "newagent");
  const createdMain = createdAgents.find((agent) => agent.id === "main");
  assert.equal(created.summary.agentId, "newagent");
  assert.equal(created.summary.createdAgent, true);
  assert.equal(created.summary.workspace, createdAgent.workspace);
  assert.equal(createdAgent.workspace.endsWith("xiaoai-main-workspace-newagent"), true);
  assert.equal(createdAgent.default, false);
  assert.equal(createdMain.default, true);
  assert.equal(createdAgents.filter((agent) => agent.default === true).length, 1);
  assert.equal(createdAgent.tools.profile, "minimal");
  assert.equal(created.written.plugins.entries[pluginId].config.openclawAgent, "newagent");
  assert.equal(created.trace.includes("agents add newagent"), true);

  // 用例 6：拒绝 main、MAIN 和非法 agent id，且不改动配置文件
  for (const invalidAgentId of ["main", "MAIN", "../bad", "   "]) {
    const invalidFixture = makeFixture("invalid");
    const invalidMainWorkspace = join(invalidFixture.root, "xiaoai-main-workspace");
    const invalidMainAgent = {
      id: "main",
      default: true,
      workspace: invalidMainWorkspace,
      model: "openai/gpt-test",
    };
    const initialConfig = baseConfig([invalidMainAgent], invalidMainWorkspace);
    const result = invokeConfigure(
      invalidFixture,
      ["--agent", invalidAgentId],
      initialConfig,
      [invalidMainAgent],
    );
    assert.notEqual(result.status, 0, `expected failure for --agent ${JSON.stringify(invalidAgentId)}`);
    assert.ok(
      result.stderr.trim().length > 0,
      `expected error message in stderr for --agent ${JSON.stringify(invalidAgentId)}`,
    );
    assert.deepEqual(JSON.parse(readFileSync(invalidFixture.configFile, "utf8")), initialConfig);
  }

  console.log("Configure agent selection passed.");
} finally {
  for (const root of fixtureRoots) {
    rmSync(root, { recursive: true, force: true });
  }
}
