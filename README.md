<p align="center">
  <img src="assets/ui/favicon.svg" alt="小爱音箱插件标志" width="176" height="176">
</p>

<p align="center">将小爱音箱接入 OpenClaw</p>

<p align="center">
  <img src="https://img.shields.io/badge/OpenClaw-%E6%8F%92%E4%BB%B6-1f6feb?style=flat-square" alt="OpenClaw 插件">
  <img src="https://img.shields.io/badge/Node.js-22.22.3%2B%20%7C%2024.15%2B%20%7C%2025.9%2B-339933?style=flat-square&logo=node.js&logoColor=white" alt="Node.js 22.22.3+ | 24.15+ | 25.9+">
  <img src="https://img.shields.io/badge/TypeScript-7.x-3178c6?style=flat-square&logo=typescript&logoColor=white" alt="TypeScript 7">
</p>

## 功能概览

插件运行在 OpenClaw 网关中。小爱音箱识别语音后，插件从小米云轮询会话记录，按工作模式决定是否将问题交给 OpenClaw。OpenClaw 也可以主动调用音箱工具。

<img width="100%" alt="小爱音箱插件控制台示意图" src="https://github.com/user-attachments/assets/384ef82d-aec7-4cab-9184-66b0299bec2b" />

- 语音拦截、转发与连续对话
- 文字播报、远程唤醒和本地指令执行
- 音量、唤醒词、工作模式和上下文记忆控制
- 网页登录、设备切换、校准、对话和事件记录
- 播放音频链接和本地音频文件（测试功能）

## 架构

```mermaid
flowchart TB
    browser["浏览器控制台"]
    speaker["小爱音箱"]

    subgraph gateway["OpenClaw 网关"]
        direction TB
        plugin["小爱插件<br/>网页、语音路由与音箱工具"]
        agent["语音智能体"]
        store[("本地状态<br/>配置、登录与事件")]
        plugin <-->|"语音任务与回复"| agent
        plugin --- store
    end

    subgraph cloud["小米云"]
        direction TB
        mina["MiNA<br/>设备发现、会话与媒体"]
        miot["MIoT 设备控制<br/>传统接口或 OAuth"]
    end

    browser -->|"登录、配置与对话"| gateway
    gateway <-->|"会话轮询与设备控制"| cloud
    cloud <-->|"语音与媒体"| speaker
    speaker -.->|"拉取中转音频"| gateway
```

网关注册插件工具和网页路由后，插件在后台校验小米登录状态、发现设备并初始化会话轮询。看到日志 `XiaoAI Cloud 已就绪` 后，便可测试音箱语音接管。

安装脚本默认配置专属 `xiaoai` 智能体。插件把接管的任务转交给当前配置的智能体，文字回复通过音箱原生播报，音频由音箱访问原地址或通过插件中转。

## 可选的本地唤醒确认

这项功能在唤醒模式（`wake`）下生效。默认唤醒词和确认语中的助手名称均为「小龙虾」。在 `plugins.entries.openclaw-plugin-xiaoai-cloud.config` 中加入下列字段，可先呼叫助手，听到本地确认后再提问。配置了 `wakeConfirmation` 对象时，`enabled` 默认为 `true`。以下示例将窗口设为 35 秒，默认时长为 30 秒。

```json
{
  "wakeWordPattern": "小龙虾",
  "dialogWindowSeconds": 35,
  "wakeConfirmation": {
    "enabled": true,
    "assistantName": "小龙虾",
    "prefixes": ["呼叫", "叫一下", "召唤", "呼唤"],
    "allowBareWakeWord": true,
    "replyTemplate": "{assistantName}在呢，接下来{dialogWindowSeconds}秒可以直接和我对话。",
    "exitPhrases": ["结束对话", "退出对话", "退下吧"],
    "exitReply": "好的，有事再叫我。"
  }
}
```

```mermaid
flowchart TB
    query["读取新语音记录"] --> route{"唤醒模式下判断语音路由"}
    route -->|"匹配本地确认口令"| confirm["直接播报确认语"]
    route -->|"匹配唤醒词或窗口内追问"| agent["交给语音智能体回复"]
    route -->|"窗口内匹配退出口令"| exitWindow["关闭窗口并播报退出语"]
    route -->|"其余语音"| native["小爱原生处理"]
    confirm --> window["预计播完后开始倒计时"]
    agent --> window
```

- 「呼叫小龙虾」「叫一下小龙虾」完整匹配后直接本地确认，无需调用大模型。前缀单独匹配，兼容以 `^` 开头的自定义唤醒规则。
- 单说「小龙虾」时，`allowBareWakeWord` 为 `true` 会走本地确认，为 `false` 会沿用智能体路径。省略 `wakeConfirmation` 或将 `enabled` 设为 `false` 时，匹配唤醒词的提问直接交给智能体。
- 「小龙虾帮我查内存」和「呼叫小龙虾帮我查内存」会保留具体任务，交给当前配置的智能体。
- 每轮成功提交播报后刷新窗口。原生文字播报按文本长度估算结束时间，音频优先使用时长和播放进度，缺少时长的外部音频从提交时起算。窗口内可省略助手名字，仍需说「小爱同学」让音箱收音。
- 重新呼叫可再次确认并刷新窗口。窗口内完整说出「退出对话」等退出口令时，插件本地回应并关闭窗口。

`assistantName` 用于确认语中的名称，识别由 `wakeWordPattern` 决定。将 `prefixes` 或 `exitPhrases` 设为空数组可关闭相应口令。

控制台显示接管状态、估算倒计时和消息来源。「实际播放状态未知」是小米原生回复的历史标签。会话记录有回复内容，逐条播放结果无法从该记录确定。

## 快速开始

<details>
<summary><strong>通过 OpenClaw 安装（推荐）</strong></summary>

如果你希望让 OpenClaw 自己完成安装，可以把下面这段话直接发给它。

```text
请帮我安装 `openclaw-plugin-xiaoai-cloud` 插件。

请使用下面这个仓库的发布包或源码。

https://github.com/lllyin/Xiaoai-Claw-Addon

请在运行 OpenClaw 网关的宿主机或容器里完成安装。

安装时按以下步骤处理。

- 查看仓库发布页，下载并解压要安装的版本。如果没有对应发布包，使用该版本的源码及其中的安装脚本。
- Linux 和 macOS 使用 `install.sh`，Windows 使用 `install.cmd`。
- 如果通过 ClawHub 或 npm 使用 `openclaw plugins install ...` 安装，再运行插件目录里的 `scripts/configure-openclaw-install.mjs` 完成智能体配置，然后重启网关。
- 如果 OpenClaw 的安全扫描提示存在可能有风险的代码写法，请先核对仓库来源与内容。确认来源后，可以使用 `--dangerously-force-unsafe-install` 继续。

安装报错时，请先排查和处理以下常见问题。

- Node.js 版本不符合要求
- `openclaw` 命令不可用
- `openclaw` 已安装但不在 `PATH` 中，必要时修复命令入口或指定 `--openclaw-bin`
- 依赖未安装完整
- 权限不足
- Python `requests` 缺失
- 网关重启失败

安装完成后请继续检查以下事项。

- 插件已经安装并启用
- 专属 `xiaoai` 智能体已创建，现有默认智能体和渠道入口继续工作
- 插件通知渠道与目标已正确推断。若无法唯一推断，请提示我在控制台或通过对话手动设置
- 若缺少可用的小米登录状态，请发给我临时登录入口。若控制台已可用，调用 `xiaoai_console_open` 并发给我控制台链接
- 发出链接后，等待我完成登录和设备选择
- 我回复「配置好了」后，调用 `xiaoai_run_calibration` 并设置 `mode=all`，完成音频时序和对话拦截校准。校准期间音箱可能出声，请提醒我暂停与音箱对话。校准无需先设置静音。若设备还没就绪，请提示我选好设备后再校准

如果排查后仍无法安装，请提供以下信息。

- 明确告诉我卡在哪一步
- 说明需要我手动处理什么
- 把关键错误日志整理给我，方便我反馈给插件作者
```

</details>

<details>
<summary><strong>从发布包手动安装</strong></summary>

下载并解压对应版本的发布包。[项目发布页](https://github.com/lllyin/Xiaoai-Claw-Addon/releases)

**Linux 和 macOS**

```bash
chmod +x install.sh
./install.sh
```

**Windows**

```bat
install.cmd
```

在运行 OpenClaw 网关的主机或容器上执行安装脚本。单独下载脚本时，可以把脚本与发布压缩包放在同一目录，脚本会自动解压安装。

</details>


<details>
<summary><strong>安装脚本附加参数</strong></summary>

- 用 `--profile <name>` 选择 OpenClaw 运行配置。
- 用 `--state-dir <dir>` 指定 OpenClaw 状态目录（`OPENCLAW_STATE_DIR`）。
- 用 `--openclaw-bin <path>` 指定 `openclaw` 命令路径。
- 用 `--skip-npm-install` 跳过 npm 依赖安装。

</details>


<details>
<summary><strong>从源码安装</strong></summary>

在仓库根目录执行安装脚本。

**Linux 和 macOS**

```bash
chmod +x installers/install.sh
./installers/install.sh
```

**Windows**

```bat
installers\install.cmd
```

</details>

<details>
<summary><strong>从源码更新已有安装</strong></summary>

在服务器上进入部署所用的仓库和分支。以下命令适用于支持 `--force` 和 `--accept-capabilities` 的 OpenClaw 版本。

```bash
git pull --ff-only &&
npm ci &&
npm run build &&
openclaw gateway stop &&
openclaw plugins install --force --accept-capabilities "$PWD" &&
openclaw gateway restart
```

网关启动后等待日志出现 `XiaoAI Cloud 已就绪`，再测试语音和播报。

</details>

<details>
<summary><strong>卸载</strong></summary>

### 通过 OpenClaw 卸载

如果你希望让 OpenClaw 自己完成卸载，可以直接把下面这段话发给它。

```text
请帮我卸载 `openclaw-plugin-xiaoai-cloud` 插件。

请使用下面这个仓库的卸载脚本。

https://github.com/lllyin/Xiaoai-Claw-Addon

请在运行 OpenClaw 网关的宿主机或容器里完成卸载。

卸载前请先向我确认是否保留以下两项。

- 专属 `xiaoai` 智能体
- 该智能体的对话记录

优先使用本仓库或发布包里的卸载脚本。Linux 和 macOS 使用 `uninstall.sh`，Windows 使用 `uninstall.cmd`。如果选择删除智能体并保留对话记录，请确认卸载脚本将记录备份到 OpenClaw 状态目录下的 `plugin-backups/`。

卸载完成后请继续检查以下事项。

- 插件已经从 OpenClaw 中移除，或者至少已不再处于启用状态
- OpenClaw 网关可用
- 如果选择保留 `xiaoai` 智能体，请提醒我，重新安装插件后才能恢复调用 `xiaoai_*` 工具

卸载报错时，请先排查和处理以下常见问题。

- `openclaw` 命令不可用
- `openclaw` 已安装但不在 `PATH` 中，必要时修复命令入口或指定 `--openclaw-bin`
- 权限不足
- 插件目录残留
- 配置残留未清理
- 网关重启或恢复失败

如果排查后仍无法卸载，请提供以下信息。

- 明确告诉我卡在哪一步
- 说明需要我手动处理什么
- 把关键错误日志整理给我，方便我反馈给插件作者
```


**Linux 和 macOS**

```bash
chmod +x uninstall.sh
./uninstall.sh
```

**Windows**

```bat
uninstall.cmd
```

在源码目录里操作时，卸载脚本位于 `installers/`，把上面命令里的 `uninstall.sh` 换成 `installers/uninstall.sh`，`uninstall.cmd` 换成 `installers\uninstall.cmd` 即可。

卸载脚本会询问是否保留专属 `xiaoai` 智能体及其对话记录。如果选择删除智能体并保留对话记录，脚本会把记录备份到 OpenClaw 状态目录下的 `plugin-backups/`。

也可以直接用参数跳过交互。

**保留 `xiaoai` 智能体和对话记录**

```bash
./uninstall.sh --keep-agent --keep-history
```

**删除 `xiaoai` 智能体并备份对话记录**

```bash
./uninstall.sh --remove-agent --keep-history
```

**删除 `xiaoai` 智能体和对话记录**

```bash
./uninstall.sh --remove-agent --remove-history
```

</details>

<details>
<summary><strong>安装脚本的工作</strong></summary>

1. 准备依赖和插件构建产物
2. 安装到 OpenClaw
3. 创建或复用专属 `xiaoai` 智能体，并写入 `openclawAgent`
4. 保留当前默认智能体及已有渠道入口
5. 在可以唯一识别时推断通知渠道与目标
6. 合并并验证插件和工具的允许列表
7. 准备本地和全局 Node.js 模块搜索路径，供辅助脚本查找运行时依赖
8. 检查插件、输出排障入口并确保网关启动

</details>

### 环境要求

- OpenClaw `2026.3.24-beta.2` 或更新版本，以及可执行的 `openclaw` 命令
- Node.js `>=22.22.3 <23`、`>=24.15.0 <25` 或 `>=25.9.0`。从源码构建时可使用 `.nvmrc` 指定的 `24.22.1`
- 使用账号密码登录时，建议安装 Python 3 和 `requests`

支持 `registerHttpRoute` 的 OpenClaw 通过网关路由提供登录和控制台入口，默认路径为 `/api/xiaoai-cloud`。旧版宿主使用独立登录入口时，默认只监听 `127.0.0.1`。远程访问独立入口时，通过 HTTPS 反向代理访问 `authPort`。

<details>
<summary><strong>命令行登录调试</strong></summary>

网页二次验证难以复现时，可以在终端分步登录、发送验证码和提交验证码。

**发起登录**

```bash
npm run login:cli -- login --account '<小米账号>' --password '<小米密码>' --send-code
```

进入二次验证后，命令会输出官方验证页面地址、验证状态文件路径和可继续执行的命令。

**发送验证码**

```bash
npm run login:cli -- send-code --session-file '<verification.json>'
```

**提交短信或邮箱验证码**

```bash
npm run login:cli -- continue --session-file '<verification.json>' --password '<小米密码>' --ticket '<验证码>'
```

已在官方页面完成验证时，省略 `--ticket` 后再次执行继续登录的命令。

```bash
npm run login:cli -- continue --session-file '<verification.json>' --password '<小米密码>'
```

验证码已通过时，可以指定服务标识 `sid`，刷新该服务的令牌。

```bash
npm run login:cli -- refresh --session-file '<verification.json>' --sid micoapi
```

在 Windows 上，如果命令提示 `micoapi` 依赖 Python 的 `requests`，先安装该依赖。

```powershell
py -3 -m pip install requests
```

然后刷新 `micoapi` 的令牌。

```powershell
npm run login:cli -- refresh --session-file '<verification.json>' --sid micoapi
```

用环境变量提供账号和密码，可避免登录命令在终端历史中留下明文凭据。

**Linux 和 macOS**

```bash
export XIAOAI_ACCOUNT='<小米账号>'
export XIAOAI_PASSWORD='<小米密码>'
npm run login:cli -- login --send-code
```

**Windows PowerShell**

```powershell
$env:XIAOAI_ACCOUNT='<小米账号>'
$env:XIAOAI_PASSWORD='<小米密码>'
npm run login:cli -- login --send-code
```

</details>

## 首次使用

1. 安装完成后，让 OpenClaw 调用 `xiaoai_console_open` 打开小爱控制台。
2. 在控制台登录小米账号，并在概览页选择要接管的音箱。
3. 在控制页校准音频和拦截延迟，设置模式、音量、唤醒词、对话窗口、通知渠道和上下文记忆。按需启用非流式回复作为备用方案。
4. 网页和 OpenClaw 对话均可调整设置。通知渠道、模型、上下文记忆和工作区提示文件等高级配置可通过 `xiaoai_update_settings` 修改。

提示文件包括 `AGENTS.md`、`IDENTITY.md`、`TOOLS.md`、`HEARTBEAT.md`、`BOOT.md` 和 `MEMORY.md`。`AGENTS.md` 始终启用，其余文件按 OpenClaw 的工作区规则启用或禁用。修改提示文件需要为专属智能体配置显式的工作区路径，缺少路径时插件会报错。

## 用法示例

- 对音箱说「小爱同学，呼叫小龙虾帮我查内存」，听完回复后继续追问。
- 在 OpenClaw 中说「让小爱播报会议十分钟后开始」，也可通过定时任务安排播报。
- 在 OpenClaw 中发送音频链接，并说「让小爱播放这段音频」。

## 工作模式

| 模式 | 语音处理 |
| --- | --- |
| 唤醒（`wake`） | 匹配唤醒词时接管，或在对话窗口内继续接管。 |
| 代理（`proxy`） | 接管音箱识别出的用户语音。 |
| 静默（`silent`） | 小爱原生处理语音，保留主动播报和设备控制。 |

<details>
<summary><strong>常用工具</strong></summary>

- `xiaoai_console_open`
- `xiaoai_speak`
- `xiaoai_play_audio` 的 `url` 参数支持 `http` 或 `https` 链接，也支持 OpenClaw 所在主机上的本地绝对路径（含 `file://`）。
- `xiaoai_tts_bridge`
- `xiaoai_execute`
- `xiaoai_set_volume`
- `xiaoai_set_playback_mute`
- `xiaoai_get_volume`
- `xiaoai_wake_up`
- `xiaoai_set_mode`
- `xiaoai_set_wake_word`
- `xiaoai_set_dialog_window`
- `xiaoai_update_settings`
- `xiaoai_run_calibration`
- `xiaoai_new_session`
- `xiaoai_get_status`

### 工具调用方式

1. 用 `xiaoai_speak` 播报普通文字回复。
2. 播放音频链接或本地文件时，显式调用 `xiaoai_play_audio`。最终回复中的 `mediaUrl` 和 `mediaUrls` 也有兼容处理。
3. 明确要求使用 OpenClaw 合成语音并以音频播放时，调用 `xiaoai_tts_bridge`。
4. `xiaoai_speak` 的文本参数包含音频地址或本地音频路径时，插件先尝试播放音频，失败后改为文字播报。

</details>

<details>
<summary><strong>排障</strong></summary>

**查看插件状态**

```bash
openclaw plugins inspect openclaw-plugin-xiaoai-cloud --json
```

**查看网关日志**

```bash
openclaw logs --limit 260 --plain | tail -n 260
```

重点查看控制台的「事件」页和 `xiaomi-network.log`。会话高频轮询的 `mi_request_start` 和 `mi_request_end` 采用采样记录，错误会完整保留。

**收集排障信息**

1. `xiaoai_get_status` 会返回插件状态、登录入口、当前设备、调试日志路径和 OpenClaw 路由
2. 安装脚本结束时会打印 `plugins inspect`、`openclaw logs`、`xiaomi-network.log` 和 `openclaw.json` 的位置
3. 反馈问题时，附上安装或卸载日志末尾、`plugins inspect` 结果和 `xiaomi-network.log` 中同一时间段的事件。

**与其他小爱桥接方案并用**

1. 确认语音来源。本插件通过小米云 MiNA 接口读取会话。本地桥接方案通常经由音箱或网关上的桥接服务把语音转给 OpenClaw。
2. 对同一台音箱，排障时先保留一条接管链路，以免重复转发或触发回声抑制。

**音频没有播出**

1. 确认输入是可直接访问的 `http` 或 `https` 音频链接，或 OpenClaw 所在主机上的本地绝对路径（含 `file://`）。
2. 查看控制台的播放来源，确认是音箱播放还是浏览器兜底。同一音频源反复失败时，插件会暂时跳过音箱重试。
3. 检查 `audioPublicBaseUrl` 是否为音箱可访问的地址。本地部署通常使用局域网地址。
4. `xiaoai_tts_bridge` 找不到可用的音频入口时会改为文字播报。此时先检查音箱能否访问网关的音频中转地址。
5. 同一轮同时出现 `audio_relay_hit` 和 `audio_playback_started`，且 `pending` 为 `false` 时，说明音箱已拉取音频且插件已确认起播。
6. 只有 `audio_relay_hit` 时，优先检查设备起播和播放状态回读。可以将同一音频重放两次，确认故障能否稳定复现。

**音频已播出，命令迟迟返回**

1. 在 `xiaomi-network.log` 的 `audio_playback_started` 事件中查看 `playbackAcceptedAtMs` 和 `playbackObservedAtMs`。
2. 两者之差 `playbackObservedAtMs - playbackAcceptedAtMs` 是小米云接收请求到插件确认起播的耗时。
3. 若这段耗时较短但总耗时仍长，先检查音频预检、转码和中转地址注册。若这段耗时较长，先检查设备状态回读和起播确认。
4. 复现后及时收集日志，`xiaomi-network.log` 会自动裁剪旧事件。

插件会缩短无需打断播放时的初始状态读取，用快速探测确认起播，并异步读取中转音频的时长。

**执行指令循环**

1. 用 `xiaoai_execute` 发送设备控制口令，用 `xiaoai_speak` 播报给用户听的内容。
2. 查看「事件」页是否有忽略主动执行指令回灌的记录。

</details>

## 已记录的测试环境

- 阿里云轻量应用服务器（Debian，2 核 2 GB）
- 小爱音箱 Play 增强版（L05C）
- OpenClaw `2026.4.1`

## MIoT 授权控制（实验性，支持 Linux 和 macOS）

传统 `xiaomiio` 接口不可用时，可以让插件通过 OAuth 复用已单独授权的 `mi-home-cli` 配置来控制音箱。MiNA 继续负责读取会话历史和快速打断媒体播放。

`mi-home-cli` 由第三方维护，使用范围以小米账号实际取得的授权为准。桥接依赖其内部 Python 接口，当前适配 `mi-home-cli==0.1.3`，要求 Python 3.11 或更新版本。插件按需启动 Python 子进程，无需另行运行常驻服务。

将以下字段合并到现有插件配置中。

```json
{
  "miotBackend": "oauth",
  "miotOAuth": {
    "pythonPath": "/opt/mi-home-cli/bin/python",
    "configDir": "/path/to/mi-home-cli/config",
    "profile": "default"
  }
}
```

- 插件默认使用传统后端（`legacy`）。启用 OAuth 后端或更换授权配置后，重启 OpenClaw 网关。
- 使用已在 `mi-home-cli` 中完成授权的配置，确保授权地区与 `serverCountry` 一致。先运行 `mi auth status --check`，并通过该命令行工具检查设备权限。
- OAuth 模式从 MiNA 发现音箱。目标仍由 `miDid`、`minaDeviceId` 和 `hardware` 确定，音箱需要有效的 MIoT 设备标识和硬件规格。保留已有的 MiNA 令牌存储，OAuth 令牌留在授权配置目录中。

同一授权配置的 OAuth 请求按顺序执行，受总超时限制，数据经标准输入传递。桥接在读取或刷新授权状态前，会取得 `<configDir>/profiles/<profile>/.xiaoai-oauth.lock` 上的 POSIX 文件锁。

网关运行期间，手动操作同一授权配置也需要使用同一把锁。下面是 Linux 示例，请替换路径和配置名。

```sh
flock -x /path/to/mi-home-cli/config/profiles/default/.xiaoai-oauth.lock \
  env MI_HOME_CONFIG_DIR=/path/to/mi-home-cli/config \
  /opt/mi-home-cli/bin/mi --profile default auth status --check
```

直接运行 `mi` 命令时，命令本身不会取得这把锁。使用中的锁文件应保留。已发出的动作即使超时，也可能已在设备上执行。桥接只返回超时，由调用方决定如何处理。底层客户端遇到 HTTP `401` 时可能刷新令牌并重发一次，刷新令牌的有效期由授权服务决定。

错误信息按授权、限流、超时等类别返回，令牌和请求正文留在内部。可运行 `npm run test:oauth` 执行模拟测试。正式使用前，在实际音箱上验证播报、音量读写、唤醒拦截和令牌刷新。授权失效时，通过 `mi-home-cli` 重新授权。

直接构造 `new MiIOClient(account, region)` 时会使用传统后端。测试 OAuth 后端时，传入第三个参数 `{ pythonPath, configDir, profile }`。现有独立的状态和登录脚本面向传统后端，可通过授权后的命令行工具和插件测试 OAuth 链路。
