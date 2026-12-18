# 连接桥

白名单代理加调用 CLI，让远程 agent 或脚本经 Tailscale 安全地操作本地的无限画布。安全模型和整体安装在[仓库顶层 README](../README.md) 里，这份讲操作细节：文件分工、手动启动、CLI 参数和隧道规则。

## 文件

| 文件 | 跑在哪 | 干什么 |
|---|---|---|
| `start-canvas.ps1` | Windows | 一条命令同时起画布和代理；`-Stop` 停两边 |
| `stop-canvas.ps1` | Windows | `start-canvas.ps1 -Stop` 的壳 |
| `proxy.mjs` | Windows | 白名单代理，零依赖，Node 22+ |
| `canvas.mjs` | 调用方 | 调用 CLI，零依赖，Node 22+ |
| `shared.mjs` | 两边都要 | 内置工具名 + 危险判定，两边共用同一份策略 |
| `test/` | 任意 | mock 画布服务 + mock 隧道 + 集成测试，`node test/run-tests.mjs` |
| `config.example.json` | 参考 | 代理配置文件模板，只有占位符 |

运行时会在脚本旁边生成 `canvas-bridge.json`（真 token 在里面）和 `proxy.out.log` / `proxy.err.log`，`.gitignore` 已经把它们挡了，别手动往仓库里加。

## token

两边共用一个随机 token。用一键脚本的话它第一次运行就自动生成了，写进脚本旁边的 `canvas-bridge.json`，全程不打印。你不用自己生成，也别把那个文件发在聊天里或放进任何仓库；调用方需要 token 时，自己打开文件取，存到调用方的密钥存储或环境变量里。

手动起的时候才需要自己生成：

```powershell
$b = New-Object byte[] 32
$rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
$rng.GetBytes($b); $rng.Dispose()
[Convert]::ToBase64String($b)
```

怀疑泄露就轮换：停掉代理，删掉 `canvas-bridge.json` 里的 `token` 字段（或整个文件，那样下次要重新带 `-CanvasDir`），重新启动会生成新的，调用方那边同步换掉。桥里没有别的凭据。

## Windows 上启动

### 一条命令（推荐）

第一次带上画布仓库路径，之后脚本会记住：

```powershell
cd <本仓库路径>\bridge
powershell -ExecutionPolicy Bypass -File .\start-canvas.ps1 -CanvasDir <画布仓库路径>
.\start-canvas.ps1   # 以后就这一条
```

脚本的数据目录优先级是 `-DataDir` 参数 > 配置里记的 > 画布默认目录 `%USERPROFILE%\.infinite-canvas\workspace`（和上游 `apps/cli/src/cli.ts` 的 `--data-dir` 默认值一致），并把展开后的路径记进配置、显式传给画布，所以用的目录永远看得见。几个可调参数：`-CanvasDir`、`-DataDir`、`-ProxyPort`（默认 17372）、`-ConfigPath`（默认脚本旁边的 `canvas-bridge.json`）。

行为上有几件事值得知道：画布跑在前台，代理在后台；Ctrl+C 或画布退出时，脚本把这次起的代理一起收掉，不留孤儿进程。已经在跑的东西不会重复起——两边都在就直接说明退出，只跑了一边就只补另一边，而且不会顺手杀掉不是这次起的代理。端口被别的程序占了它会报错，不抢。`.\stop-canvas.ps1` 按端口找进程，但核对过进程名是 node、命令行也像画布或代理才杀；对不上就跳过并说明，确定要杀加 `-Force`。

想双击启动，就在脚本目录里跑这段，它会在桌面建个快捷方式：

```powershell
$s = (New-Object -ComObject WScript.Shell).CreateShortcut("$env:USERPROFILE\Desktop\无限画布.lnk")
$s.TargetPath = 'powershell.exe'
$s.Arguments = "-ExecutionPolicy Bypass -NoExit -File `"$PWD\start-canvas.ps1`""
$s.WorkingDirectory = $PWD
$s.Save()
```

脚本带 UTF-8 BOM 是故意的，Windows PowerShell 5.1 没 BOM 会把中文读花，改的时候别把 BOM 弄丢；它写出的 JSON 配置则无 BOM，因为 Node 的 `JSON.parse` 读到 BOM 会报错。

### 手动两终端（备选）

脚本出问题、或者你想分别看两边日志的时候用这个。先起画布：

```powershell
cd <画布仓库路径>
pnpm dev --open
```

再开一个终端起代理。照 `config.example.json` 写一份 `canvas-bridge.json`，`token` 填你生成的，`bind` 填这台机器的 Tailscale IP（`tailscale ip -4` 能看）：

```powershell
$env:CANVAS_BRIDGE_CONFIG = "<本仓库路径>\bridge\canvas-bridge.json"
node proxy.mjs
```

也可以完全不用配置文件，环境变量优先级更高：`CANVAS_BRIDGE_TOKEN`、`CANVAS_BRIDGE_BIND`、`CANVAS_BRIDGE_PORT`、`CANVAS_UPSTREAM`（默认 `http://127.0.0.1:17371`，只许回环）、`CANVAS_BRIDGE_ALLOW_PLUGIN_TOOLS=1`、`CANVAS_BRIDGE_MAX_BODY_MB`（默认 12）、`CANVAS_BRIDGE_TIMEOUT_MS`（默认 40000）。代理默认拒绝绑 `0.0.0.0`，这是故意的。第一次跑 Windows 防火墙可能问要不要允许 Node 监听，选只允许专用网络。起来的成功信号是终端打印 listening 那行 JSON。

## 调用侧怎么调

```bash
export CANVAS_BRIDGE_URL=http://100.x.x.x:17372   # 画布那台机器的 Tailscale IP
export CANVAS_BRIDGE_TOKEN=<同一个 token>

node canvas.mjs health
node canvas.mjs config
node canvas.mjs tools
node canvas.mjs call canvas_get_state --input '{"includeConnections":true}'
node canvas.mjs call canvas_create_text_nodes --input-file nodes.json --project-id <id>
```

`tools` 会列出内置工具和页面上报的插件工具，并标注插件工具默认被代理拦截。`call` 支持 `--input` / `--input-file`、`--project-id`、`--client-id`。

危险调用默认拦下并说明原因（退出码 3，请求根本没发出去），确认要跑才加 `--allow-dangerous`。被拦的包括：`delete_node`、`delete_connections`（尤其 `all:true`）、`run_generation`、`autoRun:true`、`assets_add` 的 http(s) `imageUrl`、一切插件/未知工具。拦截做了两层，CLI 本地先拦，代理那边没有确认头也 403。

### 直连还是隧道

规则就三条：

- `CANVAS_BRIDGE_PROXY` 没设时是自动模式：目标是 tailnet 地址（`100.64.0.0/10`、tailnet IPv6、`*.ts.net`）且 `HTTPS_PROXY` 存在，就按远程 agent 运行时的常见约定，把 `HTTPS_PROXY` 的端口换成 3130 走 CONNECT 隧道。调用方本身在 tailnet 里、路由可达的话，你不需要这条——环境里没设 `HTTPS_PROXY` 时本来就是直连，设了就用 `CANVAS_BRIDGE_PROXY=off` 强制直连。
- 回环和其余地址永远直连，本机测试不会被隧道劫走。
- `CANVAS_BRIDGE_PROXY` 填 URL（或裸 `host:port`）就强制用那个代理，填 `off` 就不用代理。想确认一次请求到底走了哪条路，加 `CANVAS_BRIDGE_DEBUG=1`。

隧道里跑普通 HTTP 就够了，不需要 HTTPS、证书或 MagicDNS，链路本身已经被 Tailscale 加密。token 只出现在内层请求的 Bearer 头里，CONNECT 行和代理头里都没有，测试验过。有些隧道代理会要求新地址的第一次请求经用户批准，批准挂着的时候等它，别重试、也别换地址重来——短名、MagicDNS 名、IPv4、IPv6 在它那边算四个不同地址。

## 联调顺序

按这个顺序来，每步都有明确的成功信号，卡住就停在那步查，别往下堆。

1. **网络通**：调用方和画布那台机器在同一个 tailnet 里（或调用方的运行时隧道已经批准了这台机器）。选定一个地址之后全程用它。
2. **起画布**：Windows 上跑一键脚本，浏览器页面保持开着。页面关了工具就没人执行，这步的成功信号就是画布界面能正常用。
3. **第一次 health**：调用侧设好 `CANVAS_BRIDGE_URL` 和 token，跑 `node canvas.mjs health`。成功信号是 `hasCanvas: true`，这一下同时验了链路、token、白名单代理和页面在线四件事。`hasCanvas: false` 就是页面没开着，回去看第 2 步。
4. **验响应形状**：`node canvas.mjs call canvas_get_state --input '{}'`，拿 `projectId` 和节点结构，跟你预期的形状对一遍。形状对不上就先改调用方的解析，别急着铺节点。
5. **小步试写**：形状确认后再建一个文本节点看它真出现在画布上，成了才算整条链路通。

## 测试

```bash
node test/run-tests.mjs
```

mock 服务模仿 17371 的 Host 白名单、同源检查、白名单端点和全部危险端点，mock 隧道只懂 CONNECT 并真的听在本机 3130 上（那个端口被占时测试起不来），代理和 CLI 都是真子进程。代理和直连 CLI 占一多半：无/错 token 401、14 条危险路径全 404 且没到上游、Host 改写、Origin 和 token 不透传、插件工具 403、删连线/`run_generation`/`autoRun` 无确认头 403、确认头放行、请求体超限 413、CLI 的 health/tools/读状态/本地拦截/`--allow-dangerous`、默认拒绝 `0.0.0.0`、日志不含 token。隧道占其余：`HTTPS_PROXY` 故意写错端口，tailnet IP 仍能 health，证明端口真被换成了 3130；CONNECT 目标正确且头里没有 token、Authorization 或 Cookie；经隧道的 tools、call（内层 chunked 响应）、危险放行和插件拦截；`.ts.net` 自动走隧道、回环不被劫走、`CANVAS_BRIDGE_PROXY` 显式指定和 `off` 都对；隧道 403 时报错说清批准的事。

测试里的 token 和 `100.x` 地址全是编造的，mock 隧道在本机拦截，不碰任何真网络。没测的：真画布服务的响应形状（联调第 4 步验）、真 Tailscale 链路、PowerShell 脚本（这套测试跑不了它，第一次在真 Windows 上跑请盯着输出）、大图 dataURL 的实际大小（上限可调 `CANVAS_BRIDGE_MAX_BODY_MB`）。
