# pi-provider-qoder

> **⚠️ 仅供学习研究使用（For learning and research purposes only）**
>
> 本项目仅用于学习、研究和个人技术探索，不保证稳定性与正确性，请勿用于生产环境或任何商业用途。使用本项目接入第三方 API 时，请遵守相关服务条款与法律法规，风险自负。
>
> This project is for **learning and research purposes only**. It is not guaranteed to be stable or correct. Do not use it in production or for any commercial purpose. When connecting to third-party APIs, please comply with the relevant terms of service and applicable laws. Use at your own risk.

A [pi](https://shittycodingagent.ai/) extension that connects pi to the **Qoder AI API** as a pure model provider. It exposes Qoder Global and Qoder China models through the standard pi provider surface, so pi keeps its own agent loop and tools while the underlying model is served by Qoder.

> Based on [simonsmh/pi-provider-qoder](https://github.com/simonsmh/pi-provider-qoder) and the [minglu6 fork](https://github.com/minglu6/pi-provider-qoder) (auth/identity fixes + enterprise VPC support), with **actual reasoning-effort and context-window forwarding** implemented on top.

## Features

- **Two provider entries**
  - `qoder` — Global / international Qoder.
  - `qoder-cn` — Qoder China, forced to CN endpoints and independent of `QODER_REGION`.
- **Interactive login** — Global Qoder supports browser device-code flow or Personal Access Token (PAT); Qoder CN uses a PAT login entry.
- **PAT → job-token exchange** — a Qoder PAT (`pt-...`) is exchanged for a short-lived job token (`jt-...`), mirroring the official `qodercli` flow. The stored PAT is re-exchanged transparently when the token expires.
- **Matches qodercli's transport** — talks to the same COSY gateway (`agent_chat_generation`) that qodercli elects as its inference endpoint, with the full COSY signature headers (RSA/AES-CBC/MD5) and the `Encode=1` body obfuscation that gateway expects. One protocol, no transport switch.
- **Dynamic model catalog** — model limits, effort config and options are fetched from `/algo/api/v2/model/list` and cached locally; static fallbacks ship for both editions.
- **Reasoning / thinking support** — thinking is extracted live from the API `reasoning_content` channel and from HTML-like `thinking` tags inline in the content stream.
- **Reasoning effort (推理强度)** — pi's thinking level maps to Qoder's `reasoning_effort` wire parameter (`none`/`low`/`medium`/`high`/`xhigh`/`max`), so `/thinking`-style controls actually take effect. Models with an explicit effort surface (e.g. DeepSeek V4 `high`/`max`) expose those levels via `thinking` metadata.
- **Context window (上下文大小)** — honors your Qoder CLI preference from `~/.qoder/settings.json` (`model.contextWindow` / `model.preferences.<model>.contextWindow`) and sends it as the `context_window` wire parameter.
- **Secure auth** — PAT is exchanged for a short-lived job token and only the job-refresh token (`jrt-...`) is persisted; the plaintext PAT is never written into the credential `refresh` field. Identity is resolved from auth.json (matching the current token) → in-memory cache → `/userinfo`, never a placeholder userID.
- **Tool support** — pi's tools are forwarded to Qoder in OpenAI function format, so pi's `read`/`write`/`bash`/`subagent` etc. keep working.

## Quick start

```bash
npm install
npm run build
```

Then load the built extension from pi:

```bash
pi -e ./dist/index.js
```

Or install it into `~/.pi/agent/extensions/` for auto-discovery.

### Login

Global / international edition:

```
/login qoder
```

China edition:

```
/login qoder-cn
```

### Personal Access Token (PAT)

A Qoder PAT (`pt-...`) cannot authenticate API calls directly — the provider exchanges it for a short-lived job token automatically.

Global Qoder:

- Run `/login qoder` and choose **Use API Key (PAT)**, then paste the token.
- Or set `QODER_PERSONAL_ACCESS_TOKEN` (or `QODER_PAT`) before starting pi.
- `QODER_API_KEY` is also accepted and triggers the same automatic startup login.

Qoder China:

- Run `/login qoder-cn`, then paste the CN PAT.
- Or set `QODERCN_PERSONAL_ACCESS_TOKEN` (or `QODERCN_PAT`) before starting pi.
- `QODERCN_API_KEY` is also accepted and triggers the same automatic startup login.

### Region environment variables

```bash
export QODER_REGION=cn       # or QODER_BACKEND=cn / QODER_MODE=cn
```

Setting a CN PAT without a global PAT also auto-selects CN mode for the `qoder` entry, but the recommended explicit China entry is `/login qoder-cn` / `--provider qoder-cn`.

### Transport

The provider talks to the same endpoints qodercli uses and elects among the same
inference gateway pool:

- Inference endpoints: `api.qoder.sh` (region 2) and `api3.qoder.sh` (region 3)
- Chat: `POST {endpoint}/algo/api/v2/service/pro/sse/agent_chat_generation`
- Region routing: `X-Qoder-Region` set per gateway (`2` for api.qoder.sh, `3` for api3.qoder.sh)
- Auth: COSY envelope signature (RSA + AES + MD5)
- Body: `Encode=1` obfuscated JSON
- Response: `{statusCodeValue, body}` envelopes
- Tool calls: DSML/XML text in the content channel

### Endpoint election and failover

qodercli probes its gateway candidates (`GET /algo/api/v1/ping`), elects the
fastest healthy host and re-elects every 5 minutes. The hosts flap
independently, so a pinned host hits TLS resets while qodercli stays healthy on
another member of the pool. This provider mirrors that behavior for global
requests (chat and `/model/list`):

- probes both candidates, prefers the fastest healthy one, and caches the
  election for 5 minutes
- on a connection failure (`fetch failed`, `ECONNRESET`, connect timeout, …) or
  gateway 502/503/504 it immediately retries the same request on the next
  candidate
- a host that fails (or stalls a stream) is put into a 5-minute cooldown and
  moves to the end of the failover order while the other host is elected first

Qoder CN keeps its single gateway (or VPC override).

Thinking level maps to the wire `reasoning_effort` parameter.

### Queue auto-retry

When the model gateway reports that a model is queued (error code `10605`), the provider waits the server-suggested duration and automatically re-issues the same request instead of failing the turn. A short notice is shown in the reply while retrying; if the queue never clears, the friendly queue error is surfaced.

```bash
export QODER_QUEUE_RETRY_MAX=3   # max automatic retries after a queue response (default 3; 0 disables)
```

### Quota guard

When the account runs out of credits, the upstream answers the chat endpoint with HTTP 200 but never streams anything — the turn would hang with no output. The provider checks the quota endpoint before each request (cached for 60s) and fails fast with a friendly "额度已用完" message. As a fallback, a stream that delivers nothing for the first-payload window (120s) or goes silent mid-stream for the idle window (300s, matching qodercli) is aborted and reported:

```bash
export QODER_FIRST_PAYLOAD_TIMEOUT_MS=120000  # wait for the first stream byte (default 120000; 0 disables)
export QODER_IDLE_TIMEOUT_MS=300000           # abort a stream silent for N ms after data flowed (default 300000; 0 disables)
```

### Network safety

All Qoder control requests and chat connection setup have an abortable timeout. A chat stream also has an optional total lifetime limit (disabled by default, matching qodercli). Malformed SSE, premature EOF, and invalid tool arguments are reported as errors so pi can apply its bounded retry policy instead of treating a partial reply as successful:

```bash
export QODER_HTTP_TIMEOUT_MS=60000    # control requests and chat connection (default 60000; 0 disables)
export QODER_STREAM_TIMEOUT_MS=0      # total open chat stream lifetime (default 0 = disabled; >0 enables)
```

## Endpoints

Global:

- PAT exchange: `https://api.qoder.sh/api/v1/jobToken/exchange`
- User info: `https://api.qoder.sh/api/v1/userinfo`
- Usage: `https://api.qoder.sh/api/v2/quota/usage`
- Model list gateway: `https://api.qoder.sh/algo/api/v2/model/list?Encode=1`
- Chat: `https://api.qoder.sh/algo/api/v2/service/pro/sse/agent_chat_generation`
- Device token refresh: `https://api.qoder.sh/api/v1/deviceToken/refresh`

China:

- PAT exchange: `https://openapi.qoder.com.cn/api/v1/jobToken/exchange`
- User info: `https://openapi.qoder.com.cn/api/v1/userinfo`
- Usage: `https://openapi.qoder.com.cn/api/v2/quota/usage`
- Model / chat gateway: `https://gateway.qoder.com.cn/algo/api/v2/...`

## Models

### Global `qoder`

Exposes the backing model keys returned by Qoder, including:

- **Tier models**: `auto`, `ultimate`, `performance`, `efficient`, `lite`
- **Frontier models**: `qmodel` (Qwen3.7 Plus), `cmodel` (Cantus), `qmodel_preview` (Qwen3.8 Max Preview), `qmodel_latest` (Qwen3.7 Max), `dmodel` (DeepSeek V4 Pro), `dfmodel` (DeepSeek V4 Flash), `gm51model` (GLM 5.2), `kmodel` (Kimi K2.7 Code), `kmodel_latest` (Kimi K3), `mmodel` (MiniMax M3)

### China `qoder-cn`

Exposes friendly model IDs and maps them back to Qoder CN's internal keys at request time (e.g. `qwen3.7-max` → `qmodel_latest`, `deepseek-v4-pro` → `dmodel`).

## Usage

Once logged in, select any Qoder model in pi:

```
/model qwen3.7-plus
```

Or start directly:

```bash
pi --provider qoder-cn --model qwen3.7-plus
pi --provider qoder --model auto
```

## Architecture

```text
src/
├── index.ts            # Extension registration (qoder + qoder-cn)
├── cosy.ts             # COSY signature, machine ID, region/endpoints, CN model aliases
├── prepare.ts          # Shared prelude: identity, quota, model key, messages, tools
├── login.ts            # OAuth device flow + PAT login sequence
├── pat.ts              # PAT → job-token exchange + identity resolution
├── models.ts           # Model definitions and dynamic config cache
├── oauth.ts            # PAT / OAuth callback orchestrator
├── stream.ts           # COSY streaming handler
├── transform.ts        # Message conversions (OpenAI schema mapping)
├── thinking-parser.ts  # Fallback thinking tag parser
├── qoder-encoding.ts   # WAF bypass body encoder (legacy transport)
└── usage.ts            # Quota/usage fetch
```

## Development

```bash
npm run check    # TypeScript type check
npm run lint     # Biome lint
npm test         # Vitest tests
npm run build    # esbuild bundle to dist/index.js
```

## License

MIT
