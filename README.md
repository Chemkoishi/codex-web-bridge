# Codex Web Bridge

从网页 ChatGPT 监督一个已经打开的 Windows Codex 会话。网页通过私有 MCP 队列派单，本机代理将任务送进 Codex 原生队列，再把目标会话中完成的新回复写入回执。同一任务可以返工，每版各有独立回执。

```text
ChatGPT 网页 ←→ HTTPS MCP / OAuth ←→ Cloudflare Worker + D1
                                           ↑  出站 HTTPS
                                     Windows 本机代理
                                           ↓  codex queue
                                    已有 Codex 桌面会话
```

每个部署绑定一个设备、一个本机线程和一组允许的模型。Codex 沿用目标会话的模型、工作目录和权限。本机代理只读检查 Codex 的 SQLite 索引和会话 JSONL，通过原生 CLI 入队。D1 保存任务、修订、回执及最近一次心跳，OAuth 的授权状态保存在 KV。

## 准备本机绑定

需要 Windows、Node.js 24.12 或更新版本，以及支持 `codex queue --thread … --message …` 的 Codex 构建。`queue` 和本机会话记录格式随 Codex 构建变化。当前适配器使用 `state_5.sqlite`、`threads.model` 和包含完成事件的 `sessions` JSONL。

1. 在 Codex 桌面端打开目标项目和用于执行的会话，选定模型。进入此仓库目录执行以下命令。`discover` 按项目路径列出最近的本地线程 ID、模型 ID。

   ```powershell
   npm ci
   codex queue --help
   npm run agent -- discover --project "C:/work/my-project"
   npm run agent -- sid
   (Get-Command codex.exe).Source
   ```

2. 将 `agent.example.json` 复制为 `agent.json`。录入本机的 `threadId`、`allowedModels`、`windowsUserSid`、`projectRoot`、`codexHome` 和 `codexExecutable`。`codexHome` 一般是本用户的 `.codex` 目录，已有自定义 Codex 状态目录时填实际路径。选择专用的 `stateDirectory`，将 `enableDispatch` 保持为 `false`。`origin` 和 `deviceId` 将与下一节的 Worker 配置一致。

   ```powershell
   npm run agent -- inspect
   npm run agent -- handshake --send
   npm run agent -- handshake
   ```

   等桌面端消费握手消息后，重复运行最后一条命令，直到返回 `PASS_QUEUE_ROUND_TRIP`。验收依据是入队前记录位置之后、同一线程新完成的助手回复中出现本次随机 ACK。状态目录会保留握手，用同一条 `handshake` 命令复查。若需在人工核对原生队列和当前会话后发送一次新握手，使用 `handshake --send --renew`。

## 部署私有 MCP 队列

使用自己的 Cloudflare 账户。每个绑定使用独立的 Worker、D1 和 KV。复制 `wrangler.example.jsonc` 为 `wrangler.jsonc`，创建资源后写入数据库和 KV ID。`PUBLIC_ORIGIN` 填最终访问的 HTTPS origin，例如实际的 workers.dev 地址，省略尾部斜线。将 `THREAD_ID`、`DEVICE_ID` 和 `ALLOWED_MODELS` 与本机配置对齐。`ALLOWED_MODELS` 是 JSON 数组的字符串表示。 [Cloudflare Wrangler 文档](https://developers.cloudflare.com/workers/wrangler/commands/)

```powershell
npx wrangler login
npx wrangler d1 create codex-web-bridge
npx wrangler kv namespace create OAUTH_KV
# 将上面的资源 ID、HTTPS origin 和绑定写入 wrangler.jsonc 后继续
npx wrangler d1 migrations apply DB --remote
npx wrangler deploy
npx wrangler secret put OWNER_KEY
npx wrangler secret put AGENT_KEY
```

使用两条不同的随机密钥。每条为 32 字节，编码成 43 字符 base64url。可以在自己的终端运行下面的命令两次，分别粘贴到 Wrangler 的密钥输入框。部署配置、密钥、任务正文、回执和本机状态应存放在自己的运行实例中。

```powershell
node --input-type=module -e "import { randomBytes } from 'node:crypto'; console.log(randomBytes(32).toString('base64url'))"
```

## 连上代理和网页 ChatGPT

1. 在目标 Windows 账户的终端运行 `npm run agent -- import-key`，在隐藏输入框里输入 `AGENT_KEY`。代理使用 Windows 当前用户的 DPAPI 保存密钥。
2. 握手通过后，将本机配置的 `enableDispatch` 改为 `true`，运行 `npm run agent -- run`。代理每 5 秒尝试心跳和领取。最近心跳在 45 秒以内时，服务将设备视为在线。
3. 在网页 ChatGPT 添加自定义 MCP 插件。Server URL 为部署的 `https://…/mcp`，认证选 OAuth，客户端方式使用 CIMD，若界面要求 scope 则填 `bridge`。在 Worker 的 OAuth 授权页输入 `OWNER_KEY`。使用具备添加自定义插件权限的账号或工作区。 [添加自定义 MCP 服务](https://developers.openai.com/api/docs/guides/custom-mcp-server) · [ChatGPT OAuth 认证](https://developers.openai.com/plugins/build/auth)
4. 在选择该插件的网页会话调用 `bridge_status({})`。确认 `thread_id` 正确，并同时出现 `device_online: true`、`native_handshake_verified: true` 和 `ready_to_attempt_enqueue: true`。

## 用两轮只读任务验收

先创建测试任务，`thread_id` 取自 `bridge_status`。以下示例中的 UUID 需要替换。

```json
{
  "thread_id": "00000000-0000-4000-8000-000000000001",
  "task_id": "bridge-smoke-01",
  "request_id": "bridge-smoke-01-r1",
  "instructions": "只读核对当前项目根目录。回复 BRIDGE-SMOKE-R1 及该路径，并按桥接提示附回执标记。",
  "acceptance": "目标线程的新回复含第一轮标记和正确路径，项目工作树无新增改动。"
}
```

1. 调用 `bridge_dispatch` 后记录 `job_id`，用 `bridge_receipt({"task_id":"bridge-smoke-01"})` 查询。收到 `MODEL_REPORTED_RESULT` 后，在桌面线程核对 `turn_id`、标记、真实路径和项目状态。
2. 用 `bridge_request_revision` 提交同一个 `task_id`、新 `request_id`、`thread_id`、`feedback` 和 `acceptance`。要求只读复核并回复 `BRIDGE-SMOKE-R2` 与首轮标记。
3. 再次查回执，确认第 1、2 版共用 `thread_id`，各自有独立的 `job_id` 和 `turn_id`。将每轮结果和验收判断记入监督会话。

## 回执和恢复

| 状态 | 含义 |
| --- | --- |
| `QUEUED` | Worker 持久化了任务，等待本机领取 |
| `CLAIMED` | 代理持有该任务的领取令牌 |
| `CODEX_QUEUED` | 原生 CLI 确认接受了消息 |
| `MODEL_REPORTED_RESULT` | 目标线程的新完成回复匹配随机标记，可以开始独立验收 |
| `UNCERTAIN` | 投递或回执尚待对账，当前绑定仍被占用 |
| `FAILED` | 代理确认尚未入队即失败，或所有者根据证据关闭了不确定任务 |

同一次提交重试沿用 `request_id` 和原参数。正式返工使用同一个 `task_id` 和新 `request_id`。一个绑定同一时间可有一个在途任务。领取后超过 90 秒未确认入队、或确认入队后超过 2 小时仍无结果时，服务标记为 `UNCERTAIN`。代理会保留原请求并继续检查匹配的迟到回执。

遇到 `UNCERTAIN`，按 `job_id` 和 `request_id` 核对本机状态、原生队列和原生会话。如果已经确认任务不会继续执行，又确实没有可用回执，`bridge_reconcile` 可提交 `job_id` 和实查 `evidence`，把该任务记为 `FAILED`，随后用返工工具推进。

`native_queue_id` 在 CLI 可识别地输出队列标识时填充。`turn_id` 来自同一份会话历史中新完成的回合。OAuth 和设备请求分别有各自的凭据，遇到 401 或 403 时按报错路径排查。

更换机器时，先处理旧绑定的在途任务。若目标机有相同的真实原生线程和项目，在新机导入设备密钥并重新握手，通过后只运行一个代理。若要绑定新的线程，使用独立部署和状态目录。

有周期性监督需求时，可把[监督提示词](docs/supervisor-prompt.md)放进网页监督会话；如果该工作区支持带插件的自动化，在实际计划运行中验证它也能读取状态和回执。

## 开发与验证

```sh
npm ci
npm test
npm run build
```

集成测试在本地 Worker、D1 和 KV 上覆盖 OAuth 登录流程、MCP 派单、两轮回执、进程恢复和重复提交，原生队列段使用模拟 Codex 会话日志。部署上线时按上面的两轮验收核对真实的 ChatGPT 插件和 Codex 会话。
