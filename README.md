# h-canvas-muse-bridge

H-Canvas 远程连接桥与 Flow 伴侣。

让另一台机器上的远程 agent 或脚本，安全地操作你本地运行的 [H-Canvas](https://github.com/shihonghao/h-canvas)（兼容上游 [basketikun/infinite-canvas](https://github.com/basketikun/infinite-canvas)）无限画布；再配一个画布插件，把图片节点和 Google Flow 网页之间的手工搬运省掉。

画布服务本身没有鉴权，只绑本机，它的接口里有装插件跑代码、任意地址网络代理、存储全量删改、用已存密钥调模型这些东西。所以这个仓库的核心不是「把端口透传出去」，恰恰相反：它在画布前面加一层只放行四个端点的白名单代理，其余一切都出不了本机。

仓库里有三块，互相独立，单独用哪块都行：

- `bridge/` — 白名单代理（Windows 侧）+ 调用 CLI（调用方侧）+ 一条命令起停的 PowerShell 脚本。
- `plugins/flow-companion/` — 画布插件「Flow 伴侣」：纯图片节点、复制提示词去 Flow、把下载的图贴回原节点、出图清单。
- `extras/` — 可选的上游 patch，让桥/MCP 能创建和转换插件类型的节点。

## 架构

```
浏览器画布页面 ──WebSocket──┐
                            ├─ 127.0.0.1:17371  infinite-canvas serve（没鉴权，只绑本机）
Windows 上的 proxy.mjs ─────┘   ▲ 只转发 4 个端点，Host 改写成本机，不透传 Origin/token
        ▲ Tailscale 私网，Bearer token
（可选）运行时的 CONNECT 隧道代理  ▲ 调用方路由不可达时才需要，隧道里还是普通 HTTP
        ▲
调用方上的 canvas.mjs ──────────┘   危险调用先在本地拦，--allow-dangerous 才发
```

有个前提别忘：**工具在浏览器页面里执行**，服务端只是转发。画布页面没开着，调用会报 `CANVAS_DISCONNECTED`，health 里 `hasCanvas` 是 `false`。

### 调用方怎么够到代理

两种走法 CLI 都支持：

- 调用方本身在 tailnet 里、路由可达（比如另一台装了 Tailscale 的机器）：直连就行。环境里如果设了 `HTTPS_PROXY`，记得 `CANVAS_BRIDGE_PROXY=off` 强制直连，免得被下面的自动规则带偏。
- 调用方跑在够不着 tailnet 普通路由的沙箱或远程 agent 运行时里：经运行时提供的 HTTP CONNECT 隧道代理出去。这类运行时常见的一种约定，是把 Tailscale 隧道放在 `HTTPS_PROXY` 同一主机的 3130 端口，所以目标是 tailnet 地址（`100.64.0.0/10`、tailnet IPv6、`*.ts.net`）且 `HTTPS_PROXY` 存在时，CLI 默认按这个约定自动走隧道。你的运行时不是这个约定时，用 `CANVAS_BRIDGE_PROXY` 显式指定代理地址，或者设 `off` 关掉。回环和其余地址永远直连，本机测试不会被隧道劫走。

隧道里跑普通 HTTP 就够了，不需要给代理上 HTTPS、证书或 MagicDNS，链路本身已经被 Tailscale 加密。token 只出现在内层请求的 Bearer 头里，CONNECT 行和代理头里都没有，测试验过。想确认一次请求到底走了哪条路，加 `CANVAS_BRIDGE_DEBUG=1`，它会往 stderr 打一行（不含 token）。

一个小建议：地址选定一个就别换。短名、MagicDNS 名、IPv4、IPv6 在有些隧道代理那边算四个不同地址，每个地址的第一次请求可能都要单独批准，换着用只会反复卡批准。

## 安全模型

这块是整个桥存在的理由，值得写清楚。

- **画布服务没鉴权，绝不能裸奔。** 不要把 17371 绑到 `0.0.0.0`、做端口转发，或者用 Tailscale Serve/Funnel 直接透传它——那样等于把装插件、网络代理、存储删改和模型密钥一起交出去。画布保持只绑回环，对外露出的只有这个白名单代理。
- **白名单只有四个端点。** 代理只放行 `GET /health`、`GET /config`、`POST /api/tools`、`POST /api/tools/list`，精确到方法加路径；其余一切路径、方法、带查询串的请求全 404，根本不到上游。上游地址也只许回环，这个代理不做通用转发。
- **Bearer token 鉴权。** 两边共用一个至少 24 字符的随机 token，比较用 `timingSafeEqual`。token 不透传给上游，日志不记 token 和请求体。
- **只绑 Tailscale IP 或回环。** 代理默认拒绝绑 `0.0.0.0` / `::` / `*`，这是故意的；确要全接口得显式设 `CANVAS_BRIDGE_ALLOW_ALL_INTERFACES=1`，但真没什么场景需要这么干。一键脚本每次启动都会把 `bind` 刷新成本机当前的 Tailscale IPv4。
- **危险操作双层默认拦截。** 删节点、删连线（尤其 `all:true`）、`run_generation`、`autoRun:true`、`assets_add` 的 http(s) `imageUrl`、一切插件/未知工具，都算危险调用。CLI 先在本地拦下并说明原因，加 `--allow-dangerous` 才发；代理那边没有确认头（`x-canvas-allow-dangerous: 1`）同样 403，所以绕过 CLI 直接发请求也过不去。两边共用 `shared.mjs` 里的同一份判定，不会一层改了一层没改。
- **插件工具默认不放行。** 工具名按内置清单放行，非内置的一律 403。真要开，代理设 `CANVAS_BRIDGE_ALLOW_PLUGIN_TOOLS=1`，但它们仍算危险调用，每次都要显式确认。
- **token 怀疑泄露就轮换。** 停掉代理，删掉 `canvas-bridge.json` 里的 `token` 字段（或整个文件，那样下次要重新带 `-CanvasDir`），重新启动脚本会生成新的，再把调用方那边的同步换掉。桥里没有别的凭据，换这一个就够了。

另外两个习惯值得保持：请求体默认上限 12MB、超时 40 秒（可调，见 `proxy.mjs` 头部注释）；如果你的生成不走画布内置渠道，就先别给画布配模型 API Key，这样 `run_generation` 就算被放行也没渠道可花。

## 桥的安装

前置：Windows 上克隆好的 [shihonghao/h-canvas](https://github.com/shihonghao/h-canvas)（或上游 basketikun/infinite-canvas）、Node 22+、pnpm、连上的 Tailscale；调用方只要 Node 22+。

### Windows 侧（画布在的那台机器）

把本仓库克隆或拷到 Windows 上，`bridge/` 里的 `start-canvas.ps1`、`stop-canvas.ps1`、`proxy.mjs`、`shared.mjs` 要放在一起。第一次跑带上画布仓库路径，之后脚本会记住：

```powershell
git clone https://github.com/shihonghao/h-canvas-muse-bridge.git
cd h-canvas-muse-bridge\bridge
powershell -ExecutionPolicy Bypass -File .\start-canvas.ps1 -CanvasDir <画布仓库路径>
```

脚本会同时起画布和代理。第一次它自动生成随机 token（密码学随机，不是 `Get-Random`），写进脚本旁边的 `canvas-bridge.json`，全程不打印；数据目录默认用画布自己的 `%USERPROFILE%\.infinite-canvas\workspace`，想换地方带 `-DataDir <路径>` 跑一次就行。以后就一条：

```powershell
.\start-canvas.ps1
```

数据目录和 token 都读上次保存的，Tailscale IP 每次刷新。画布跑在这个窗口的前台，代理在后台（日志 `proxy.out.log` / `proxy.err.log`，里面没有 token）。按 Ctrl+C 或画布自己退出，脚本会把这次起的代理一起收掉；已经在跑的东西不会重复起，也不会被顺手杀掉；端口被别的程序占了它会报错，不抢。停的时候跑 `.\stop-canvas.ps1`，它按端口找进程，但核对过进程名和命令行对得上才杀。

第一次可能撞上两道门。一是执行策略，PowerShell 默认不让跑本地脚本，用上面的 `-ExecutionPolicy Bypass` 跑一次就行，不用改系统设置。二是防火墙，代理第一次监听时 Windows 可能问要不要允许 Node，选只允许专用网络。

`canvas-bridge.json` 里有真 token，别进任何仓库（本仓库的 `.gitignore` 已经挡了它和日志）。调用方需要 token 时，自己打开这个文件取，存到调用方的密钥存储或环境变量里，别贴进聊天、代码或仓库。

不想用脚本、想分别看两边日志的话，手动两终端的走法在 [`bridge/README.md`](bridge/README.md) 里，配置模板是 [`bridge/config.example.json`](bridge/config.example.json)（只有占位符）。

### 调用侧（远程 agent / 脚本在的那边）

把 `bridge/canvas.mjs` 和 `bridge/shared.mjs` 放在同一目录，设两个环境变量就能调：

```bash
export CANVAS_BRIDGE_URL=http://100.x.x.x:17372   # 换成画布那台机器的 Tailscale IP
export CANVAS_BRIDGE_TOKEN=<canvas-bridge.json 里的 token>

node canvas.mjs health
node canvas.mjs tools
node canvas.mjs call canvas_get_state --input '{"includeConnections":true}'
node canvas.mjs call canvas_create_text_nodes --input-file nodes.json --project-id <id>
```

联调建议小步来：先 `health`（`hasCanvas: true` 一下验了链路、token、白名单和页面在线四件事），再 `canvas_get_state` 对一遍响应形状，最后才建一个文本节点试写。危险调用默认拦下，确认要跑才加 `--allow-dangerous`。

## Flow 伴侣插件

画布插件，把图片节点和 Google Flow 网页之间的手工搬运省掉。选中图片节点，「去 Flow」把提示词复制到剪贴板并打开 Flow（有上游参考图时会多一行 `# 参考图:...` 注释，粘贴后删掉那行），「贴回」把你在 Flow 下载的图直接放回原节点，下游立刻能拿它当参考；底栏还有按依赖顺序排好的出图清单。另外它加了一种「纯图片」节点：只有图和标题、没有生成面板，给定稿的参考图用，已出图的内置图片节点也能原地转过去，连线和分组都保留。

边界说清楚：**它是手动伴侣，不是自动化。** 生成那一下始终由你在 Flow 网页里点，插件不自动操作 Google Flow，不调用 Flow 的任何接口（内部接口也不碰），不接触你的 Google 登录态，不配置、不保存任何 API Key。它做的只有复制、打开网页、把你选的文件写进节点。

安装：把 `plugins/flow-companion/` 整个目录放到画布数据目录的 `plugins/flow-companion/` 下（默认数据目录就是 `%USERPROFILE%\.infinite-canvas\workspace\plugins\flow-companion\`，里面要有 `client.js`、`plugin.json`、`GUIDE.md`），然后在画布设置里重载插件并启用它。用法细节见 [`plugins/flow-companion/GUIDE.md`](plugins/flow-companion/GUIDE.md)。注意纯图节点依赖本插件渲染，停用插件后数据还在，但节点看不见，重新启用就回来。

## 可选 patch：让桥能创建和转换插件节点

上游的工具入口把节点类型锁死在内置五种上，所以不打 patch 时，远程调用能读、移动、分组、连线插件节点（这些操作不看类型），但创建不了纯图片节点，也没法把已有节点转成插件类型，只能在页面里手动做。

`extras/plugin-node-types.patch` 只改上游一个文件三行：节点类型放行「内置五种 + `<插件 id>:<名称>`」，`update_node` 的 patch 加 `type` 字段，工具描述补一句。文档层本来就把类型当普通字符串，页面会从节点注册表补默认尺寸和 metadata，所以只改这一层就够。基于上游 commit `ccb4d38`，应用前先 `git apply --check`；如果上游哪天自己放行了插件类型，patch 会 apply 失败，那时直接扔掉就行。细节和命令在 [`extras/README.md`](extras/README.md)。

## 与上游的关系

本仓库不是 fork，也不包含上游代码。桥和插件都是独立写的，只依赖上游公开的行为面：本地服务的工具端点（内置工具名清单取自上游 commit `ccb4d38` 的 `packages/shared/src/canvas/tools/schemas.ts`）和浏览器插件运行时。`extras/` 里的 patch 是唯一碰上游源码的东西，它改的那一个文件仍归上游的 MIT 许可管。

上游 basketikun/infinite-canvas 是 MIT 许可，开发还很活跃，存储格式官方明说可能直接改。画布当工作台用就好，正式素材落你自己的项目目录，别把画布当唯一仓库；拉上游更新后，工具名或插件运行时要是变了，`bridge/shared.mjs` 和插件可能要跟着对一遍。

## 测试

```bash
node bridge/test/run-tests.mjs
```

真跑的集成测试，不碰你的画布和 tailnet：mock 服务模仿画布的 Host 白名单、同源检查、白名单端点和全部危险端点，mock 隧道只懂 CONNECT，代理和 CLI 都是真子进程。覆盖无/错 token 401、危险路径全 404 且没到上游、Host 改写、Origin 和 token 不透传、插件工具与危险调用的双层拦截、请求体超限、默认拒绝 `0.0.0.0`、日志不含 token，以及隧道路由的自动选择、显式覆盖和 `off`。测试里的 token 和 `100.x` 地址全是编造的测试值，mock 隧道在本机就把连接截住了。

一个注意点：mock 隧道要听本机 3130 端口（自动模式验的就是端口真被换成 3130），那个端口被占着时测试起不来，先腾出来再跑。PowerShell 脚本没法在这套测试里跑，第一次在真 Windows 上用请盯着输出。

## H-Canvas 集合

本仓库属于 `h-canvas-suite` 三仓集合：

| 仓库 | 角色 | 说明 |
| --- | --- | --- |
| [shihonghao/h-canvas](https://github.com/shihonghao/h-canvas) | 画布本体 | 开源 AI 创作无限画布工作台（Web / CLI / Desktop） |
| [shihonghao/h-canvas-comfyui](https://github.com/shihonghao/h-canvas-comfyui) | ComfyUI 渠道独立插件 | 零宿主改动接入原生 ComfyUI API 工作流 |
| [shihonghao/h-canvas-muse-bridge](https://github.com/shihonghao/h-canvas-muse-bridge) | 远端白名单代理与 Flow 伴侣（本仓库） | 面向远程 Agent 的白名单安全代理与 Google Flow 手动伴侣插件 |

## 许可

MIT，见 [LICENSE](LICENSE)。
