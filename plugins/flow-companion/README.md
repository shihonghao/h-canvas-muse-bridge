# Flow 伴侣插件

infinite-canvas 的画布插件，把图片节点和 Google Flow 网页之间的手工搬运省掉：复制提示词去 Flow、把下载的图贴回原节点、按依赖顺序排的出图清单，外加一种只有图和标题的「纯图片」节点。用法细节见 [GUIDE.md](GUIDE.md)。

## 它是手动伴侣，不是自动化

生成那一下始终由你在 Flow 网页里点。插件不自动操作 Google Flow，不调用 Flow 的任何接口（内部接口也不碰），不接触你的 Google 登录态，不配置、不保存任何 API Key。它做的只有三件事：把提示词或参考图复制到剪贴板、用 `window.open` 打开 Flow 首页、把你选的文件写进画布节点。下载仍是手动一步。

## 安装

把这个目录整个放到画布数据目录的 `plugins/flow-companion/` 下。默认数据目录就是：

```
%USERPROFILE%\.infinite-canvas\workspace\plugins\flow-companion\
```

里面要有 `client.js`、`plugin.json`、`GUIDE.md`（这份 README 可有可无）。然后在画布设置里重载插件并启用它。

前置条件：浏览器已登录 Google 账号且 Flow 能正常打开；剪贴板复制需要画布页面处于焦点，复制参考图还需要浏览器允许写入剪贴板图片。

注意：纯图节点依赖本插件渲染，停用插件后数据还在，但节点看不见，重新启用就回来。
