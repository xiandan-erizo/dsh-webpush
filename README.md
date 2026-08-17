# @deepseek-ai/dsh-webpush

English | [中文](#中文)

> One Web Push server for iOS, Android, macOS, and Windows. No APNs SDK, no FCM, no platform fork — just the standard.

`dsh-webpush` 是 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 的 Web Push 通知桥插件。它监听 DSH 的 agent / session 生命周期事件，通过**标准 Web Push + VAPID** 把任务完成、失败、等待确认等状态推送到用户设备。

Web Push 本身就是跨浏览器标准（Push API、Notifications API、Service Worker）。Apple 自 iOS 16.4 起的 Home Screen Web App 也基于这套标准实现。所以后端**不需要关心设备是 iPhone 还是 Android**——它只看到一个标准的 `PushSubscription`。

## 中文

### 工作原理

```
DSH lifecycle event
   │  agent/status → idle   (completed)
   │  agent/error            (failed)
   │  approval/request       (waiting-for-user)
   ▼
dsh-webpush (纯副作用监听器)
   ▼
PushSubscription  (endpoint + p256dh + auth)
   ▼
标准 Web Push + VAPID
   ▼
┌──────────┬──────────┬──────────┬──────────┐
│  iOS     │ Android  │  macOS   │ Windows  │
│  PWA     │ Chrome   │ Safari   │ Chrome   │
└──────────┴──────────┴──────────┴──────────┘
```

服务端发的是同一段代码、同一个 `sendNotification`：

```ts
await sendNotification(subscription, JSON.stringify({
  title: 'DSH 任务完成',
  body: '会话已执行完毕',
  url: `/`, // return to the DSH conversation page
}), { TTL, urgency })
```

### 项目边界

```
dsh-webpush
  ✓ iOS · Android · macOS · Windows
  ✓ completed · failed · waiting-for-user
  ✓ 标准 Web Push · PWA · VAPID
  ✗ APNs 原生接入
  ✗ Firebase / FCM SDK
  ✗ 钉钉 / 飞书
  ✗ 原生 App
```

不接 APNs，也不接 Firebase。Android Web Push 的 endpoint 背后可能由浏览器走 Google 基础设施，iOS 背后走 Apple Push Service——但那是浏览器负责的；本插件只实现标准 Web Push。

### iOS 的唯一特殊点

真正需要做平台兼容处理的只有**前端授权流程**：

| 平台 | 使用方式 |
| --- | --- |
| Android Chrome | 网页 / PWA 都可订阅，推荐 PWA |
| iOS | **必须先「添加到主屏幕」，再从 Home Screen Web App 里授权 Web Push** |
| macOS | Safari / Chrome 都可 |
| Windows | Chrome / Edge 都可 |

从 iOS 16.4 起，Home Screen Web App 支持标准 Web Push，但普通 Safari 页面不能直接用。插件自带的前端已经处理了这层分支：

```ts
if (!supportsWebPush()) showUnsupported()
else if (isIOS() && !isStandalonePWA()) showAddToHomeScreenGuide()
else showEnablePushButton()
```

### 安装

```sh
npm install @deepseek-ai/dsh-webpush
# 或
pnpm add @deepseek-ai/dsh-webpush
```

peerDependencies：`@deepseek-ai/cordis`、`@deepseek-ai/dsh-agent`、`@deepseek-ai/dsh-host-webserver`（必需），`@deepseek-ai/dsh-user-approval`（可选——装了才会推送 `waiting-for-user`，不装则该监听器永不触发）。

### 组合（Composition）

`dsh-webpush` 是一个 Cordis 函数插件（`name` + `inject` + `apply`）。它在 `ctx.webServer` 上注册路由，在 `ctx.agents` 发出的生命周期事件上挂监听器。完整示例见 [`examples/webpush.cordis.yml`](./examples/webpush.cordis.yml)：

```yaml
- id: webpush
  name: '@deepseek-ai/dsh-webpush'
  config:
    vapidSubject: mailto:you@example.com
    vapidKeyPath: .data/vapid.json
    subscriptionPath: .data/webpush-subscriptions.json
    basePath: /webpush
    appPath: /
    reasons: [completed, failed, waiting-for-user]
    ttlSeconds: 86400
    urgency: high
```

加载后，插件会向主 DSH 对话页注入一次性“开启任务通知”弹窗；用户不需要离开对话页。通知点击后回到 `appPath`（默认 `/`）的 DSH 页面。`/webpush/` 仍可作为独立订阅页使用。

### HTTP 路由

插件在 `basePath`（默认 `/webpush`）下注册四条路由：

| 方法 | 路径 | 作用 |
| --- | --- | --- |
| GET | `/webpush/` | PWA 订阅页面 + Service Worker + manifest + icon |
| GET | `/webpush/api/vapid-public-key` | 返回 `{ publicKey }`，浏览器用它 `subscribe` |
| POST | `/webpush/api/subscribe` | 提交 `{ subscription, label? }`，持久化并返回 `{ id }` |
| POST | `/webpush/api/unsubscribe` | 提交 `{ id }`，移除订阅 |

### 事件 → 通知映射

| DSH 事件 | 模式 | 触发通知 | 说明 |
| --- | --- | --- | --- |
| `agent/status` → `idle` | `emit` | `completed` | 仅在 `running → idle` 转换时触发；启动即 `idle` 不算完成 |
| `agent/error` | `emit` | `failed` | 步骤 / turn 出错 |
| `approval/request` | `waterfall` | `waiting-for-user` | 需要用户决策；插件是旁观者，**必调 `next()` 交还决策权**，不改变审批结果 |

`approval/request` 是瀑布式（waterfall）事件。webpush 只在分发前顺手发个通知，**绝不**替用户做决定、绝不 short-circuit。策略为 `never` 时根本不会 dispatch 该事件，因此不会误报。

### 配置项

| 字段 | 默认值 | 说明 |
| --- | --- | --- |
| `vapidSubject` | `mailto:admin@example.com` | VAPID subject（`mailto:` 或 `https:` URL） |
| `vapidKeyPath` | `.data/vapid.json` | VAPID 密钥对文件；不存在则生成并持久化（`0600`） |
| `subscriptionPath` | `.data/webpush-subscriptions.json` | 订阅持久化文件 |
| `basePath` | `/webpush` | PWA + API 的挂载路径前缀 |
| `appPath` | `/` | 点击系统通知后回到的 DSH 页面路径 |
| `reasons` | `[completed, failed, waiting-for-user]` | 哪些事件触发推送 |
| `ttlSeconds` | `86400` | Web Push TTL（秒） |
| `urgency` | `high` | 紧急度提示：`very-low` / `low` / `normal` / `high` |

**没有硬编码的调参常量**——所有随部署变化的值都是经过 schema 校验的 `config` 字段，可在 `cordis.yml` 里覆盖。

### 存储与失效

V1 用版本化的 JSON 文件持久化订阅（`version: 1`）。未来可换成 SQLite / Redis provider——存储 seam（`load` / `save` / `add` / `remove`）很窄。

推送服务返回 `404` / `410` 表示订阅已失效（用户撤销或过期），dispatcher 会**自动清理**该订阅，不让失效设备污染后续每次发送。所有发送失败都只记日志、不抛出——推送是副作用，绝不能因为推送服务挂了拖垮 agent loop。

### 生成 VAPID 密钥

首次加载时插件自动生成并持久化密钥对。如需手动生成：

```sh
npx web-push generate-vapid-keys
```

把 `publicKey` / `privateKey` 写进 `vapidKeyPath` 指向的 JSON。**切勿提交该文件**（已在 `.gitignore`）。

### 开发

```sh
pnpm install --legacy-peer-deps   # dsh rc 版本 peer 较紧，本地开发用 legacy-peer-deps
pnpm run typecheck                # tsc 声明检查
pnpm run build                    # tsdown 出 lib/index.js，tsc 出 lib/types/*.d.ts
pnpm test                         # vitest 单元测试
```

测试覆盖存储持久化、VAPID 生命周期、schema 默认值、`apply` 的监听器与路由注册——但不覆盖端到端 loader 加载（那是组合应用层 keyless smoke 的职责）。

### 为什么不 fork 整个 deepseek-harness

`@deepseek-ai/cordis`、`cordis-plugin-loader`、`dsh-agent`、`dsh-host-webserver` 等核心包都已发布到 npm 公共仓库。本插件以 peerDependency 声明依赖，做成**独立 npm 包**——小而干净，可在任意 dsh composition 里通过 `cordis.yml` 加载，无需 fork 整个 monorepo。

### License

MIT
