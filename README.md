> **TL;DR** — 一个 dsh-go（手机 App）插件：把本机 CodeBuddy CLI 包装成本地 OpenAI 兼容接口，
> 让 App 的「设置 › 模型 › 添加渠道」能直接用上 CodeBuddy 的 CLI 模型（文本 + 工具调用）。
> 每个使用者用自己的 CodeBuddy 账号登录，插件不附带任何账号或额度。

# CodeBuddy Bridge for dsh-go

在 dsh-go 里点开插件面板，就能安装/检查 CodeBuddy CLI、登录、复制 Base URL。
桥进程由引擎插件守护：引擎重启后自动拉起，不用手动开终端。

- 适用：Android 上的 **dsh-go** App（本机引擎）
- 用过：[dsh-DKN-Workbench](https://github.com/1924225725-collab/dsh-DKN-Workbench) 的 CodeBuddy 适配思路
- 不依赖 Windows / Electron，全部是 Linux + Node

## 能做什么

| 能力 | 说明 |
| --- | --- |
| 文本对话 | 4–8 秒首字（依赖模型和网络） |
| 工具调用 | 把工具定义放进信封，模型用 `{"text","toolCalls"}` 回复，桥翻译成 OpenAI `tool_calls` |
| 多轮历史 | 完整 system + 历史 + 工具结果都会带上 |
| 图片 | 对话里的图片随请求送给 CLI（model 需支持视觉） |
| 流式 | 按 OpenAI SSE 返回（整段生成完再分块，不是逐 token） |
| 页面 | 会话详情「插件」页 / 全部功能里的面板（不占输入框上方） |

## 环境要求

- dsh-go App（本机引擎）
- Node.js 20+（App 自带）
- 一个 **你自己** 的 CodeBuddy 账号（国内版或国际版），CLI 需要能登录
- 网络能访问 CodeBuddy 官方服务

插件不附带 CodeBuddy CLI、不代办注册，也不收集账号。

## 安装

```sh
git clone https://github.com/<你的用户名>/dsh-go-codebuddy-bridge.git
cd dsh-go-codebuddy-bridge
sh install.sh
```

`install.sh` 会把 `plugin/` 复制到 `${DSH_HOME:-~/.dsh}/dsh-go/plugins/dsh-go-codebuddy-bridge`，
再执行 `dsh plugin --profile web add <那个目录>`。也可以手动做这两步。

装好后在对话详情页「插件」页签或「全部功能」里打开 **CodeBuddy 桥** 面板；输入框上方不会出现状态条。

## 使用

1. 打开面板：对话详情页「插件」页签，或「全部功能」里搜 **CodeBuddy 桥**
2. 点 **安装 CLI**（没装时）——等价于 `npm i -g --prefix ~/.codebuddy-cli @tencent-ai/codebuddy-code@latest`
3. 点 **登录**：插件会临时起一个 `codebuddy --serve`，拿到官方登录链接并复制到剪贴板；
   去浏览器粘贴打开、完成登录，回到面板等状态变成「已登录」（临时服务在登录完成后自动关）
4. 点 **获取模型**：从 CLI 的账号目录导入可用模型（跳过企业专用、图片/视频模型），
   桥的模型列表随之更新；**恢复默认** 回到 4 个
5. 点 **复制地址**，得到 `http://127.0.0.1:8899/v1`
6. App 里 `设置 › 模型 › 添加渠道`：
   - 兼容协议：**OpenAI**
   - Base URL：上面复制的地址
   - API Key：随便填，例如 `cb-local`（本机桥不校验）
   - 点**获取模型**，勾选要用的，保存
7. 对话顶栏切到该模型即可

> 国内版/国际版在面板底部切换。切换会重启桥。

## 常见问题

**为什么默认只有 4 个模型？**
默认列表是 `default`（CLI 默认模型）、`deepseek-v4.1-flash`、`glm-5.3`、`kimi-k3`；
点面板的 **获取模型** 会按你账号的目录导入（这台机器上是 27 个），**恢复默认** 可以回到 4 个。

注意：面板更新的是「桥对外提供的模型」；DSH 渠道里保存的那份列表是另一处，需要在渠道详情点「获取模型」（App 里添加的渠道）或重启引擎后才同步。
可用模型取决于你的账号：免费账号可能提示 `not allowed for user type`，付费/企业账号能用的更多。
要改列表：编辑 `~/.dsh/dsh-go/codebuddy-bridge/config.json` 的 `models`，然后点面板的「重启桥」。

**报 `No API key for provider`**
渠道配置里必须有一个可解析的 Key。用 App 的「添加渠道」正常填一个（如 `cb-local`）即可；
如果你是手写 `cordis.patch.yml`，还需要同时给一个 `apiKeyEnv` 并在凭据库里放同名 key。

**引擎重启后要手动开吗？**
不用。插件的守护逻辑每 15 秒检查一次 `/health`，引擎每次启动都会重新拉起桥。

**端口 8899 被占用**
改 `~/.dsh/dsh-go/codebuddy-bridge/config.json` 里的 `port`，重启桥后再改渠道的 Base URL。

**登录链接复制了但浏览器打不开**
国内版链接会跳到 `codebuddy.cn`，国际版是 `codebuddy.ai`。确认手机能访问对应站点；
也可以在有终端的地方跑 `codebuddy` 后输入 `/login`。

## 原理

```
App(模型请求) → http://127.0.0.1:8899/v1/chat/completions
      → 插件守护的 bridge.mjs
      → 组装 JSON 信封（system + 历史 + 工具定义）
      → codebuddy --print --output-format json --tools ""（一次请求一个进程）
      → 解析 {"text","toolCalls"} → 翻译回 OpenAI 格式（含 SSE / tool_calls）
```

桥只监听 `127.0.0.1`，不对外暴露；CLI 的内置工具被关掉（`--tools ""`），
它只负责“当模型”，不会自己改手机上的文件。

## 限制

- 不是逐 token 流式：CLI 跑完才有内容，界面会等 2–10 秒再出现整段
- 图片：支持（模型要支持图片，且渠道里该模型输入类型声明为「文本和图片」）；一次最多 6 张，单张 ≤ 8 MB
- 每轮都会起一次 CLI 进程，首字延迟比原生 API 高
- 免费账号的 model / 额度限制以 CodeBuddy 官方为准
- 用的是你自己的 CodeBuddy CLI 额度，插件不提供任何额度

## 安全与隐私

- 桥只绑定 `127.0.0.1`，不监听局域网
- 登录用的临时 `codebuddy --serve` 只在点「登录」时启动，登录完成或 6 分钟后自动关闭
- 插件不读取、不转发你的账号凭据；CLI 的登录态保存在 `~/.codebuddy`，与插件无关
- 对话内容会经本机 CLI 发给你自己的 CodeBuddy 账号

## 卸载

```sh
dsh plugin --profile web remove dsh-go-codebuddy-bridge
rm -rf ~/.dsh/dsh-go/plugins/dsh-go-codebuddy-bridge
```

渠道可以继续留着（桥没了会连不上），也可以一起删。

## English quickstart

Install: `sh install.sh`. In the app open **Plugins → CodeBuddy Bridge**:
**Install CLI** → **Log in** (opens the official login link) → **Copy URL** →
`Settings › Models › Add channel`: OpenAI, paste the URL, any API key.
Switch **China / International** at the bottom of the panel.

## 声明

非腾讯/CodeBuddy 官方项目。使用前请阅读 CodeBuddy 的服务条款与账号使用限制；
因账号、额度、模型权限或网络产生的问题与本项目无关。

MIT License.
