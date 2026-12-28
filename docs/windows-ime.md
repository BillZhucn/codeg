# Windows 中文输入与焦点排查

先在测试窗口写一段无敏感信息的草稿，把插入点放在中间。使用日常输入法，记录输入法版本和 WebView2 版本。尝试这些动作时分开计数。

- 点进另一个 Codeg 工作区，再点回来。另测设置返回、Alt+Tab、任务栏、托盘和嵌入式浏览器返回。确认首键能输入，焦点没有被后台窗口、终端或搜索框抢走。
- 拖动窗口边框，松开后不动鼠标立刻输入拼音。另测单击标题栏、只移动窗口、最大化、还原和跨屏。移动鼠标可能掩盖故障。
- 切入新会话、粘贴图片和回复结束时继续组词。确认候选框跟随光标，选区和草稿保留，按回车选词不发送。

## 可选的页面观测

下面的片段只在手动运行的那个页面有效，应用不会加载它。可在测试窗口的开发者工具控制台运行，回到页面后再开始测试。记录只留在内存中，最多 64 条。不保存文本、具体按键、剪贴板、窗口标题、URL 或输入框标识。关闭开发者工具或切换窗口本身也可能改变复现结果。

```js
window.stopCodegImeProbe?.()
window.stopCodegImeProbe = (() => {
  const events = []
  const controller = new AbortController()
  const observe = (event) => {
    if (event.type === "keydown" && event.keyCode !== 229) return
    const element = document.activeElement
    if (events.length === 64) events.shift()
    events.push({
      ms: Math.round(performance.now()),
      type: event.type === "keydown" ? "ime-process" : event.type,
      foreground: document.hasFocus(),
      target: element?.isContentEditable ? "editor"
        : element?.matches("input,textarea") ? "field" : "other",
    })
  }
  for (const type of ["focusin", "focusout", "compositionstart", "compositionend", "keydown", "resize"]) {
    window.addEventListener(type, observe, { capture: true, signal: controller.signal })
  }
  return () => {
    controller.abort()
    delete window.stopCodegImeProbe
    return events
  }
})()
```

执行 `console.table(window.stopCodegImeProbe())` 停止监听并查看记录。直接刷新也会丢弃记录。输入法处理键只能提示组词可能开始。若白框出现且未收到 compositionstart，优先核对原生交焦；如果组词已经开始，重点查输入目标变化与编辑器选区。

## 原生侧

`src-tauri/src/webview_focus.rs` 在已有的 trace 日志级别标记点击激活、排队序号和类型、交焦与尺寸通知结果。默认级别下不记录。仅在独立测试实例需要这些信息时启用 `CODEG_LOG=codeg_lib::webview_focus=trace`，这部分会走现有文件日志。序号按窗口独立计数，请勿把多个窗口的同号记录当成同一个请求。

升级 wry 时核对宿主窗口的 WM_SETFOCUS 转发逻辑，避免延迟两次。Windows 桌面 CI 仅编译测试，纯焦点规则也在 Linux 桌面 CI 执行。它们无法验证系统候选窗的位置，验收仍需真实输入法。
