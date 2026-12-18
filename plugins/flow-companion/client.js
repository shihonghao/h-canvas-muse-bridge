// Flow 伴侣:把画布图片节点的提示词送到 Google Flow 手边,
// 再把 Flow 下载的图贴回原节点。生成那一下由用户在 Flow 网页里点,
// 本插件不调用 Flow 接口、不接触登录态。
const React = globalThis.InfiniteCanvasRuntime.React;

const FLOW_URL = "https://flow.google.com/";
const PURE_IMAGE_TYPE = "flow-companion:image";

function isImageLike(node) {
    return node.type === "image" || node.type === PURE_IMAGE_TYPE;
}

function promptOf(node) {
    const metadata = node.metadata || {};
    return metadata.prompt || metadata.composerContent || "";
}

function hasImage(node) {
    const metadata = node.metadata || {};
    return Boolean(metadata.content || metadata.storageKey);
}

async function copyText(text) {
    await navigator.clipboard.writeText(text);
}

function openFlow() {
    window.open(FLOW_URL, "_blank", "noopener");
}

// 节点工具「去 Flow」:复制提示词并打开 Flow。
// 上游参考图的名字拼在提示词前面一行注释里,方便在 Flow 里对号选图;
// 注释以 # 开头,粘贴后删掉那一行即可。
async function goFlow(ctx) {
    const upstream = ctx.getUpstream().filter(isImageLike);
    const lines = [];
    if (upstream.length > 0) {
        const names = upstream.map((node) => {
            return node.title + (hasImage(node) ? "" : "(未出图)");
        });
        lines.push("# 参考图:" + names.join("、") + "(粘贴后删掉本行)");
    }
    lines.push(promptOf(ctx.node));
    await copyText(lines.join("\n"));
    openFlow();
}

// 把文件写进图片节点:走宿主图片存储,字段与内置生成结果一致,
// 下游节点立刻能拿它当参考。节点尺寸不动,保留画布布局。
async function attachImage(images, signal, transact, node, file) {
    const stored = await images.store(file, signal);
    const slot = {
        id: "flow-" + Date.now().toString(36),
        status: "success",
        content: stored.url || "",
        storageKey: stored.storageKey,
        naturalWidth: stored.width,
        naturalHeight: stored.height,
        bytes: stored.bytes,
        mimeType: stored.mimeType,
    };
    const existing = (node.metadata && node.metadata.images) || [];
    await transact([
        {
            type: "update_node",
            id: node.id,
            metadata: {
                images: [...existing, slot],
                primaryImageId: slot.id,
                content: slot.content,
                storageKey: slot.storageKey,
                naturalWidth: slot.naturalWidth,
                naturalHeight: slot.naturalHeight,
                bytes: slot.bytes,
                mimeType: slot.mimeType,
                status: "success",
                errorDetails: undefined,
                count: existing.length + 1,
            },
        },
    ]);
}

function pickImageFile() {
    return new Promise((resolve) => {
        const input = document.createElement("input");
        input.type = "file";
        input.accept = "image/*";
        input.onchange = () => resolve(input.files && input.files[0]);
        input.oncancel = () => resolve(null);
        input.click();
    });
}

async function pasteBack(ctx) {
    const file = await pickImageFile();
    if (!file) return;
    await attachImage(ctx.images, ctx.scope.signal, ctx.transact, ctx.node, file);
}

// 尺寸照宿主内置图片节点:fitNodeSize 把原图等比塞进长边上限,
// 已有节点换图时上限取当前节点长边,中心不动(image-transactions.ts 的做法)。
function fitNodeSize(width, height, maxWidth, maxHeight) {
    const w = Math.max(1, width);
    const h = Math.max(1, height);
    const scale = Math.min(1, maxWidth / w, maxHeight / h);
    return { width: w * scale, height: h * scale };
}

// 纯图节点上传/替换:走宿主图片存储,节点只记引用,不留生成槽位。
// 标题不动(内置上传会改成文件名,纯图节点保留造型名)。
async function attachPureImage(images, signal, transact, node, file) {
    const stored = await images.store(file, signal);
    const edge = Math.max(node.width, node.height);
    const size = fitNodeSize(stored.width, stored.height, edge, edge);
    await transact([
        {
            type: "update_node",
            id: node.id,
            patch: {
                width: size.width,
                height: size.height,
                position: {
                    x: node.position.x + (node.width - size.width) / 2,
                    y: node.position.y + (node.height - size.height) / 2,
                },
            },
            metadata: {
                content: stored.url || "",
                storageKey: stored.storageKey,
                naturalWidth: stored.width,
                naturalHeight: stored.height,
                bytes: stored.bytes,
                mimeType: stored.mimeType,
                status: "success",
            },
        },
    ]);
}

async function uploadPureImage(ctx) {
    const file = await pickImageFile();
    if (!file) return;
    await attachPureImage(ctx.images, ctx.scope.signal, ctx.transact, ctx.node, file);
}

// 把已出图的内置图片节点原地转为纯图片:只改 type 并清掉生成参数,
// 节点 id、位置、尺寸、分组和连线全保留,下游参考不断。
// 宿主文档事务的 update_node patch 允许改 type(ops/apply.ts),
// 但桥接的 canvas_apply_ops 类型枚举里没有插件类型,所以这步只能在插件里做。
async function convertToPure(ctx) {
    await ctx.transact([
        {
            type: "update_node",
            id: ctx.node.id,
            patch: { type: PURE_IMAGE_TYPE },
            metadata: {
                prompt: undefined,
                composerContent: undefined,
                model: undefined,
                size: undefined,
                quality: undefined,
                count: undefined,
                generationType: undefined,
                images: undefined,
                primaryImageId: undefined,
                errorDetails: undefined,
                status: "success",
            },
        },
    ]);
}

// 复制上游参考图到剪贴板(转 PNG),在 Flow 里直接粘贴。
async function copyReferenceImage(ctx, upstreamNode) {
    const metadata = upstreamNode.metadata || {};
    const blob = await ctx.images.read(
        metadata.storageKey,
        metadata.content,
        ctx.scope.signal,
    );
    const bitmap = await createImageBitmap(blob);
    const canvas = document.createElement("canvas");
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    canvas.getContext("2d").drawImage(bitmap, 0, 0);
    const png = await new Promise((resolve) => canvas.toBlob(resolve, "image/png"));
    await navigator.clipboard.write([new ClipboardItem({ "image/png": png })]);
}

// 线条图标,笔画和尺寸对齐宿主的 lucide(24 画布、2px 描边、圆头)。
function icon(paths, size) {
    return React.createElement(
        "svg",
        {
            width: size || 14,
            height: size || 14,
            viewBox: "0 0 24 24",
            fill: "none",
            stroke: "currentColor",
            strokeWidth: 2,
            strokeLinecap: "round",
            strokeLinejoin: "round",
            "aria-hidden": true,
        },
        ...paths.map((path, index) => {
            return typeof path === "string"
                ? React.createElement("path", { key: index, d: path })
                : React.createElement(path[0], { key: index, ...path[1] });
        }),
    );
}

const ICONS = {
    copy: [
        ["rect", { x: 8, y: 8, width: 14, height: 14, rx: 2 }],
        "M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2",
    ],
    image: [
        ["rect", { x: 3, y: 3, width: 18, height: 18, rx: 2 }],
        ["circle", { cx: 9, cy: 9, r: 2 }],
        "m21 15-3.086-3.086a2 2 0 0 0-2.828 0L6 21",
    ],
    external: [
        "M15 3h6v6",
        "M10 14 21 3",
        "M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6",
    ],
    import: [
        "M12 3v12",
        "m8 11 4 4 4-4",
        "M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2",
    ],
    check: ["M20 6 9 17l-5-5"],
    replace: [
        "M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8",
        "M21 3v5h-5",
        "M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16",
        "M8 16H3v5",
    ],
};

// 清单面板:全部图片节点按上游依赖排序,
// 可出图的空节点在前,等上游的标灰,已出图的在最后。
// 宿主把面板装进 380px 的右侧 Sheet,标题、关闭按钮和 p-6 内边距都由宿主提供,
// 这里只排内容本身,样式走宿主的语义变量和画布侧栏列表的同一套尺度。
function ChecklistPanel({ ctx, canvas }) {
    const [, setTick] = React.useState(0);
    const [message, setMessage] = React.useState(null);

    React.useEffect(() => {
        return canvas.subscribe(() => setTick((tick) => tick + 1));
    }, []);

    const all = canvas.getNodes().filter(isImageLike);
    // 纯图节点是定稿素材:有图才进「已出图」,空的不进待出图清单;
    // 但依赖判断照样算它,下游挂着空纯图节点会正确显示在等谁。
    const nodes = all.filter((node) => node.type === "image" || hasImage(node));
    const connections = canvas.getConnections();
    const byId = new Map(all.map((node) => [node.id, node]));
    const upstreamOf = (node) => {
        return connections
            .filter((connection) => connection.toNodeId === node.id)
            .map((connection) => byId.get(connection.fromNodeId))
            .filter(Boolean);
    };

    const depth = (node, seen) => {
        const upstream = upstreamOf(node).filter((item) => !seen.has(item.id));
        if (upstream.length === 0) return 0;
        const next = new Set(seen);
        next.add(node.id);
        return 1 + Math.max(...upstream.map((item) => depth(item, next)));
    };

    const rank = (node) => {
        if (hasImage(node)) return 2;
        const waiting = upstreamOf(node).some((item) => !hasImage(item));
        return waiting ? 1 : 0;
    };

    const sorted = [...nodes].sort((a, b) => {
        return rank(a) - rank(b) || depth(a, new Set()) - depth(b, new Set());
    });
    const groups = [
        { rank: 0, title: "可出图", items: sorted.filter((node) => rank(node) === 0) },
        { rank: 1, title: "等上游", items: sorted.filter((node) => rank(node) === 1) },
        { rank: 2, title: "已出图", items: sorted.filter((node) => rank(node) === 2) },
    ].filter((group) => group.items.length > 0);

    const run = async (label, action) => {
        try {
            await action();
            setMessage({ ok: true, text: label + " 完成" });
        } catch (error) {
            setMessage({
                ok: false,
                text: label + " 失败:" + (error && error.message ? error.message : error),
            });
        }
    };

    const rowFor = (node) => {
        const upstream = upstreamOf(node);
        const waitingNames = upstream
            .filter((item) => !hasImage(item))
            .map((item) => item.title);
        const done = hasImage(node);
        const pure = node.type === PURE_IMAGE_TYPE;
        const status = pure
            ? "定稿 · 纯图片"
            : done
            ? upstream.length > 0
                ? "参考 " + upstream.map((item) => item.title).join("、")
                : "无上游参考"
            : waitingNames.length > 0
              ? "等 " + waitingNames.join("、")
              : upstream.length > 0
                ? "参考 " + upstream.map((item) => item.title).join("、")
                : "无上游参考";

        const button = (label, iconPaths, action) => {
            return React.createElement(
                "button",
                {
                    key: label,
                    type: "button",
                    className: "fc-action",
                    onClick: () => run(node.title + " " + label, action),
                },
                icon(iconPaths),
                label,
            );
        };

        return React.createElement(
            "div",
            {
                key: node.id,
                className: "fc-row" + (waitingNames.length > 0 && !done ? " fc-row-waiting" : ""),
            },
            React.createElement(
                "div",
                { className: "fc-row-main" },
                React.createElement("span", { className: "fc-thumb" }, icon(done ? ICONS.check : ICONS.image, 20)),
                React.createElement(
                    "span",
                    { className: "fc-row-text" },
                    React.createElement("span", { className: "fc-row-title", title: node.title }, node.title),
                    React.createElement("span", { className: "fc-row-sub", title: status }, status),
                ),
                React.createElement("span", {
                    className: "fc-dot" + (done ? " fc-dot-done" : waitingNames.length > 0 ? " fc-dot-waiting" : ""),
                }),
            ),
            pure
                ? React.createElement(
                      "div",
                      { className: "fc-row-actions" },
                      button("复制图片", ICONS.image, async () => {
                          await copyReferenceImage(
                              { images: ctx.images, scope: { signal: ctx.signal } },
                              node,
                          );
                      }),
                      button("替换", ICONS.replace, async () => {
                          const file = await pickImageFile();
                          if (!file) return;
                          await attachPureImage(ctx.images, ctx.signal, canvas.transact, node, file);
                      }),
                  )
                : React.createElement(
                "div",
                { className: "fc-row-actions" },
                button("复制词", ICONS.copy, async () => {
                    const names = upstream.map((item) => item.title);
                    const head = names.length > 0
                        ? "# 参考图:" + names.join("、") + "(粘贴后删掉本行)\n"
                        : "";
                    await copyText(head + promptOf(node));
                }),
                upstream.some((item) => hasImage(item))
                    ? button("复制参考图", ICONS.image, async () => {
                          const source = upstream.find((item) => hasImage(item));
                          await copyReferenceImage(
                              { images: ctx.images, scope: { signal: ctx.signal } },
                              source,
                          );
                      })
                    : null,
                button("打开 Flow", ICONS.external, async () => openFlow()),
                button("贴回", ICONS.import, async () => {
                    const file = await pickImageFile();
                    if (!file) return;
                    await attachImage(ctx.images, ctx.signal, canvas.transact, node, file);
                }),
            ),
        );
    };

    return React.createElement(
        "div",
        { className: "fc-panel" },
        React.createElement(
            "p",
            { className: "fc-hint" },
            "照顺序从上往下:复制词,在 Flow 粘贴生成,下载后点贴回选图。",
        ),
        message
            ? React.createElement(
                  "div",
                  { className: "fc-message" + (message.ok ? "" : " fc-message-error"), role: "status" },
                  message.text,
              )
            : null,
        nodes.length === 0
            ? React.createElement("div", { className: "fc-empty" }, "画布暂无图片节点")
            : groups.map((group) => {
                  return React.createElement(
                      "section",
                      { key: group.rank, className: "fc-group" },
                      React.createElement(
                          "div",
                          { className: "fc-group-head" },
                          React.createElement("span", null, group.title),
                          React.createElement("span", { className: "fc-group-count" }, group.items.length),
                      ),
                      React.createElement("div", { className: "fc-list" }, ...group.items.map(rowFor)),
                  );
              }),
    );
}

// 纯图片节点:只有图和标题,标题由宿主节点外壳渲染,这里只画内容。
// 空态照内置空图片节点(icon 块 + 10px 字距标签),多一个上传按钮;
// 有图后整块就是图,object-contain,指针不吃事件,拖动节点照常。
function PureImageContent({ ctx }) {
    const metadata = ctx.node.metadata || {};
    const storageKey = metadata.storageKey;
    const url = metadata.content;
    const [source, setSource] = React.useState(null);
    const [failed, setFailed] = React.useState(false);

    React.useEffect(() => {
        setSource(null);
        setFailed(false);
        if (!storageKey && !url) return undefined;
        const controller = new AbortController();
        const signal = AbortSignal.any([ctx.scope.signal, controller.signal]);
        let objectUrl = null;
        (async () => {
            // 先用宿主预览缓存,缺失再读原图(全景插件同一套路)。
            let blob = storageKey ? await ctx.images.preview(storageKey, signal) : null;
            if (!blob) blob = await ctx.images.read(storageKey, url, signal);
            if (signal.aborted || !blob) return;
            objectUrl = URL.createObjectURL(blob);
            setSource(objectUrl);
        })().catch((error) => {
            if (!signal.aborted) {
                console.error("[flow-companion] image preview", error);
                setFailed(true);
            }
        });
        return () => {
            controller.abort();
            if (objectUrl) URL.revokeObjectURL(objectUrl);
        };
    }, [storageKey, url]);

    const theme = ctx.theme;
    if (!storageKey && !url) {
        return React.createElement(
            "div",
            { className: "fc-pure-empty", style: { color: theme.node.placeholder } },
            React.createElement(
                "div",
                { className: "fc-pure-icon", style: { background: theme.toolbar.activeBg } },
                icon(ICONS.image, 24),
            ),
            React.createElement("span", { className: "fc-pure-label" }, "纯图片节点"),
            React.createElement(
                "button",
                {
                    type: "button",
                    className: "fc-pure-upload",
                    style: {
                        background: theme.toolbar.panel,
                        borderColor: theme.toolbar.border,
                        color: theme.node.text,
                    },
                    onMouseDown: (event) => event.stopPropagation(),
                    onClick: (event) => {
                        event.stopPropagation();
                        uploadPureImage(ctx).catch((error) => {
                            if (!ctx.scope.signal.aborted) {
                                console.error("[flow-companion] upload", error);
                                setFailed(true);
                            }
                        });
                    },
                },
                icon(ICONS.import),
                "上传图片",
            ),
            failed
                ? React.createElement("span", { className: "fc-pure-error", role: "alert" }, "图片未能保存,请重新选择")
                : null,
        );
    }
    if (failed) {
        return React.createElement(
            "div",
            { className: "fc-pure-empty", style: { color: theme.node.placeholder }, role: "alert" },
            icon(ICONS.image, 24),
            React.createElement("span", { className: "fc-pure-label" }, "图片读取失败,双击换一张"),
        );
    }
    return React.createElement(
        "div",
        { className: "fc-pure-frame" },
        source
            ? React.createElement("img", {
                  src: source,
                  alt: ctx.node.title,
                  draggable: false,
                  onDragStart: (event) => event.preventDefault(),
                  className: "fc-pure-img",
              })
            : React.createElement(
                  "div",
                  { className: "fc-pure-empty", style: { color: theme.node.placeholder } },
                  icon(ICONS.image, 24),
              ),
    );
}

// 样式对齐宿主画布侧栏列表(side-panel/nodes.tsx)与外观弹层:
// 语义变量来自 globals.css,列表行 rounded-lg + hover 轻底色,
// 操作按钮扁平无底色,分组标题 11px 半透明,深浅主题靠 .dark 切换。
const CSS = `
.fc-panel { color: var(--popover-foreground); font-size: 14px; }
.fc-hint { margin: 0 0 4px; font-size: 12px; line-height: 1.57143; color: var(--muted-foreground); }
.fc-message { margin-top: 10px; padding: 6px 8px; border-radius: 8px; font-size: 12px; line-height: 1.5; background: var(--muted); color: var(--popover-foreground); overflow-wrap: anywhere; }
.fc-message-error { color: var(--destructive); background: color-mix(in srgb, var(--destructive) 10%, transparent); }
.fc-empty { padding-top: 64px; text-align: center; font-size: 14px; opacity: 0.4; }
.fc-group { margin-top: 14px; }
.fc-group-head { display: flex; align-items: center; gap: 8px; padding: 0 4px 6px; font-size: 11px; font-weight: 500; opacity: 0.5; }
.fc-group-count { opacity: 0.7; }
.fc-list { display: flex; flex-direction: column; gap: 2px; }
.fc-row { border-radius: 8px; padding: 4px 4px 6px; transition: background 0.15s ease; }
.fc-row:hover { background: rgb(0 0 0 / 5%); }
.dark .fc-row:hover { background: rgb(255 255 255 / 5%); }
.fc-row-waiting .fc-row-main { opacity: 0.45; }
.fc-row-main { display: flex; align-items: center; gap: 12px; padding: 4px 4px 2px; min-width: 0; }
.fc-thumb { display: grid; place-items: center; width: 40px; height: 40px; flex-shrink: 0; border-radius: 6px; opacity: 0.6; }
.fc-row-text { min-width: 0; flex: 1; display: flex; flex-direction: column; gap: 2px; }
.fc-row-title { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 14px; font-weight: 500; line-height: 1.375; }
.fc-row-sub { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 12px; line-height: 1.375; opacity: 0.5; }
.fc-dot { width: 6px; height: 6px; flex-shrink: 0; border-radius: 999px; background: var(--ring); }
.fc-dot-done { background: var(--workbench-message-success); }
.fc-dot-waiting { background: transparent; box-shadow: inset 0 0 0 1px var(--ring); }
.fc-row-actions { display: flex; flex-wrap: wrap; gap: 2px; padding: 2px 4px 0 56px; }
.fc-action { display: inline-flex; align-items: center; gap: 4px; white-space: nowrap; border: 0; background: transparent; color: inherit; font: inherit; font-size: 12px; font-weight: 500; line-height: 1.5; padding: 4px 6px; border-radius: 6px; opacity: 0.7; cursor: pointer; transition: background 0.15s ease, opacity 0.15s ease; }
.fc-action:hover { background: rgb(0 0 0 / 5%); opacity: 1; }
.dark .fc-action:hover { background: rgb(255 255 255 / 10%); }
.fc-action:focus-visible { outline: 2px solid var(--ring); outline-offset: 1px; opacity: 1; }
.fc-action svg { flex-shrink: 0; }
.fc-pure-empty { display: flex; height: 100%; width: 100%; flex-direction: column; align-items: center; justify-content: center; gap: 12px; }
.fc-pure-icon { display: flex; width: 56px; height: 56px; align-items: center; justify-content: center; border-radius: 16px; }
.fc-pure-icon svg { opacity: 0.3; }
.fc-pure-label { font-size: 10px; letter-spacing: 0.18em; opacity: 0.5; }
.fc-pure-upload { display: inline-flex; height: 32px; align-items: center; gap: 6px; border: 1px solid; border-radius: 999px; padding: 0 12px; font: inherit; font-size: 12px; font-weight: 500; cursor: pointer; transition: transform 0.15s ease; }
.fc-pure-upload:hover { transform: scale(1.02); }
.fc-pure-error { font-size: 12px; color: var(--destructive); }
.fc-pure-frame { height: 100%; width: 100%; overflow: hidden; border-radius: 24px; }
.fc-pure-img { pointer-events: none; display: block; height: 100%; width: 100%; user-select: none; object-fit: contain; }
`;

export default {
    css: CSS,
    contributions: [
        {
            point: { id: "builtin:node-tools" },
            id: "flow-companion:go-flow",
            value: {
                resolve(ctx) {
                    if (ctx.node.type !== "image") return null;
                    return {
                        title: "复制提示词并打开 Google Flow",
                        label: "去 Flow",
                        icon: icon(ICONS.external),
                        run: () => goFlow(ctx),
                    };
                },
            },
        },
        {
            point: { id: "builtin:node-tools" },
            id: "flow-companion:paste-back",
            value: {
                resolve(ctx) {
                    if (ctx.node.type !== "image") return null;
                    return {
                        title: "把 Flow 下载的图贴回这个节点",
                        label: "贴回",
                        icon: icon(ICONS.import),
                        run: () => pasteBack(ctx),
                    };
                },
            },
        },
        {
            point: { id: "builtin:nodes" },
            id: PURE_IMAGE_TYPE,
            value: {
                type: PURE_IMAGE_TYPE,
                title: "纯图片",
                description: "定稿图,只展示和当参考",
                icon: icon(ICONS.image, 16),
                defaultSize: { width: 340, height: 240 },
                defaultMetadata: { content: "", status: "idle" },
                minimapColor: "#10b981",
                showInCreateMenu: true,
                hasSourceHandle: true,
                hidePanel: true,
                appearance: (node) =>
                    node.metadata && (node.metadata.storageKey || node.metadata.content)
                        ? { background: "transparent", border: "none", bottomGradient: false }
                        : { background: "fill", border: "normal", bottomGradient: true },
                keepAspectRatio: (node) => hasImage(node),
                onDoubleClick: (ctx) => {
                    uploadPureImage(ctx).catch((error) => {
                        if (!ctx.scope.signal.aborted) console.error("[flow-companion] upload", error);
                    });
                    return true;
                },
                Content: PureImageContent,
            },
        },
        {
            point: { id: "builtin:node-resources" },
            id: "flow-companion:image-resource",
            value: {
                resolve(node, slotId) {
                    if (slotId !== undefined || node.type !== PURE_IMAGE_TYPE || !hasImage(node)) return null;
                    return {
                        kind: "image",
                        storageKey: node.metadata.storageKey,
                        url: node.metadata.content || undefined,
                    };
                },
            },
        },
        {
            point: { id: "builtin:node-tools" },
            id: "flow-companion:replace-image",
            value: {
                resolve(ctx) {
                    if (ctx.node.type !== PURE_IMAGE_TYPE) return null;
                    const done = hasImage(ctx.node);
                    return {
                        title: done ? "替换这个节点的图片" : "给这个节点上传图片",
                        label: done ? "替换" : "上传",
                        icon: icon(done ? ICONS.replace : ICONS.import),
                        run: () => uploadPureImage(ctx),
                    };
                },
            },
        },
        {
            point: { id: "builtin:node-tools" },
            id: "flow-companion:copy-image",
            value: {
                resolve(ctx) {
                    if (ctx.node.type !== PURE_IMAGE_TYPE || !hasImage(ctx.node)) return null;
                    return {
                        title: "复制图片到剪贴板",
                        label: "复制图",
                        icon: icon(ICONS.copy),
                        run: () => copyReferenceImage(ctx, ctx.node),
                    };
                },
            },
        },
        {
            point: { id: "builtin:node-tools" },
            id: "flow-companion:convert-to-pure",
            value: {
                resolve(ctx) {
                    if (ctx.node.type !== "image" || !hasImage(ctx.node)) return null;
                    return {
                        title: "定稿后转为纯图片节点,去掉生成面板,连线保留",
                        label: "转为纯图片",
                        icon: icon(ICONS.check),
                        run: () => convertToPure(ctx),
                    };
                },
            },
        },
        {
            point: { id: "builtin:panels" },
            id: "flow-companion:checklist",
            value: {
                id: "flow-companion:checklist",
                title: "Flow 出图清单",
                Content: ChecklistPanel,
            },
        },
    ],
};
