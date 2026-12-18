# 可选 patch：让桥/MCP 能创建和转换插件节点

`plugin-node-types.patch` 基于上游 [basketikun/infinite-canvas](https://github.com/basketikun/infinite-canvas)（MIT）commit `ccb4d38`，只改一个文件：`packages/shared/src/canvas/tools/schemas.ts`。不打这个 patch 桥也能用，只是远程调用创建不了插件类型的节点（比如 Flow 伴侣的纯图片节点），也没法把已有节点转成插件类型，那两步只能在页面里手动做；读、移动、分组、连线不看类型，不受影响。

## 改了什么

1. `nodeTypeSchema` 从五值枚举改成「内置五种 + 插件类型」。插件类型的正则直接沿用插件系统自己的 `extensionIdSchema`，就是 `<插件 id>:<名称>`，比如 `flow-companion:image`。乱写的名字、大写、空格、多冒号还是会被拒。
2. `update_node` 的 patch 加了 `type` 字段，同样校验。patch 仍是 strict 模式，其他陌生字段照样打回。
3. 工具描述里补了一句，让智能体知道 type 能填插件类型。

## 为什么只改这一层就够

- 文档层（`canvas/ops/apply.ts`）本来就把节点 type 当普通字符串，`update_node` 的 patch 甚至早就收 type，只是工具入口没放行。
- 页面侧 `prepareCanvasAgentOps` 建节点时会调 `getNodeSpec(type)`，它对插件类型走节点注册表，默认尺寸、标题、metadata 都从插件定义里拿；类型没注册（插件没启用）时有兜底规格，不会炸，只是渲染成占位。
- `run_generation` 对没有内置面板的插件节点会报 INVALID_ARGUMENTS，不会误触发生成。连线、分组、移动本来就不看类型。
- 桥接代理不校验节点类型，不用改。

## 怎么应用

在 PowerShell 里跑，路径换成你自己的：

```powershell
cd <画布仓库路径>
git apply --check <本仓库路径>\extras\plugin-node-types.patch
if ($?) { git apply <本仓库路径>\extras\plugin-node-types.patch; git diff --stat }
```

然后重启画布服务（`stop-canvas.ps1` 再 `start-canvas.ps1`），浏览器里刷新画布页面。服务端和页面各有一份校验，只重启一半还是会被另一半拒。

## 以后拉上游更新

改动只有三行，冲突概率低。建议把这个改动提交到本地分支（比如 `local/plugin-node-types`），拉更新时 rebase 过去；或者就留着这个 patch 文件，更新完重新 `git apply`。如果上游哪天自己放行了插件类型，patch 会 apply 失败，那时直接扔掉就行。

这个 patch 改的是上游源码，那个文件仍归上游的 MIT 许可管；本仓库其余部分是独立写的，见顶层 [LICENSE](../LICENSE)。
