//! Keep a window draggable after a quick click on its title bar on Windows.
//!
//! # Why this exists
//!
//! codeg draws its own title bars, so moving a window starts in the page: a
//! press on a `data-tauri-drag-region` makes tauri call tao's
//! `Window::drag_window`, which marks the window as being dragged and posts it
//! the `WM_NCLBUTTONDOWN` that a press on a native title bar would have sent.
//! Since 0.37.3 tao ignores the call while that mark is set, and it takes the
//! mark off only on `WM_EXITSIZEMOVE`, which the system sends when its move or
//! resize loop ends.
//!
//! That loop does not always start. The press takes a moment to get from the
//! page to the window, and if the button is up again by then — a click, or the
//! first click of a double click — the system has nothing to move and sends no
//! `WM_EXITSIZEMOVE`. The mark stays on, and tao ignores every later drag until
//! the user happens to resize the window by its edge.
//!
//! It is a workaround for tao, not a codeg feature: the bug is
//! <https://github.com/tauri-apps/tao/issues/1470>, and the whole module should
//! go once the tao we build against has a fix like
//! <https://github.com/tauri-apps/tao/pull/1472>. The second test below fails
//! when it does.

use windows_sys::Win32::Foundation::{HWND, LPARAM, LRESULT, WPARAM};
use windows_sys::Win32::UI::Shell::{DefSubclassProc, RemoveWindowSubclass, SetWindowSubclass};
use windows_sys::Win32::UI::WindowsAndMessaging::{
    SendMessageW, WM_EXITSIZEMOVE, WM_NCDESTROY, WM_NCLBUTTONDOWN,
};

/// Subclass id of the hook below. A subclass is named by (procedure, id) and
/// the procedure is this file's alone, so the number only has to stay put.
const DRAG_HOOK_ID: usize = 0xD7A6;

/// A Tauri plugin that hooks every window of the app as it is created. The
/// workspace is not the only one with a title bar of its own: computer use's
/// strip is dragged the same way and cannot even be resized to recover.
#[cfg(feature = "tauri-runtime")]
pub(crate) fn plugin<R: tauri::Runtime>() -> tauri::plugin::TauriPlugin<R> {
    tauri::plugin::Builder::new("codeg-window-drag")
        // Called on the main thread, which owns the window.
        .on_window_ready(|window| {
            let hooked = window.hwnd().is_ok_and(|hwnd| install(hwnd.0));
            if !hooked {
                tracing::warn!(
                    "[window] {}: no drag hook; a quick click on its title bar will keep it \
                     from being dragged until it is resized",
                    window.label()
                );
            }
        })
        .build()
}

/// Hook one window, and say whether the system took the hook. Only the thread
/// that owns the window can do this.
fn install(hwnd: HWND) -> bool {
    // SAFETY: the procedure is `'static` and carries no data. The system
    // checks the handle and refuses one that is not this thread's window.
    unsafe { SetWindowSubclass(hwnd, Some(drag_hook_proc), DRAG_HOOK_ID, 0) != 0 }
}

/// Send the window a `WM_EXITSIZEMOVE` after every press on its frame.
///
/// The system runs its whole move or resize loop while it handles
/// `WM_NCLBUTTONDOWN`. Once that returns, the drag is over or never began, and
/// tao may take its mark off either way. After a drag that did run, tao has
/// already had the system's own `WM_EXITSIZEMOVE` and this one does nothing.
///
/// Any part of the frame counts, not just `HTCAPTION`: tao's
/// `Window::drag_resize_window` sets the same mark and posts an edge instead.
unsafe extern "system" fn drag_hook_proc(
    hwnd: HWND,
    msg: u32,
    wparam: WPARAM,
    lparam: LPARAM,
    _id: usize,
    _data: usize,
) -> LRESULT {
    if msg == WM_NCDESTROY {
        RemoveWindowSubclass(hwnd, Some(drag_hook_proc), DRAG_HOOK_ID);
    }
    let result = DefSubclassProc(hwnd, msg, wparam, lparam);
    if msg == WM_NCLBUTTONDOWN {
        SendMessageW(hwnd, WM_EXITSIZEMOVE, 0, 0);
    }
    result
}

/// Real windows, never shown, of the very tao the app ships. No mouse button is
/// down while these run, so each drag they ask for reaches the window the way
/// one does whose button came up too early.
#[cfg(test)]
mod tests {
    use tauri_runtime_wry::tao::event_loop::EventLoopBuilder;
    use tauri_runtime_wry::tao::platform::windows::{
        EventLoopBuilderExtWindows, WindowBuilderExtWindows, WindowExtWindows,
    };
    use tauri_runtime_wry::tao::window::{Window, WindowBuilder};
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        DispatchMessageW, PeekMessageW, MSG, PM_REMOVE,
    };

    use super::*;

    fn with_window(test: impl FnOnce(&Window)) {
        // Tests run off the main thread, in a process shared with every other
        // test: leave its DPI awareness and the thread's COM alone.
        let event_loop = EventLoopBuilder::new()
            .with_any_thread(true)
            .with_dpi_aware(false)
            .build();
        let window = WindowBuilder::new()
            .with_decorations(false)
            .with_visible(false)
            .with_drag_and_drop(false)
            .build(&event_loop)
            .expect("tao creates a window");
        test(&window);
    }

    /// Ask tao for a drag and have the window handle the press tao posts for
    /// it. `false` when tao posted none, which is how it ignores a drag.
    fn drag(window: &Window) -> bool {
        window.drag_window().expect("tao drags windows on Windows");
        // SAFETY: `MSG` is plain data, and this thread owns the window.
        unsafe {
            let mut press: MSG = std::mem::zeroed();
            let posted = PeekMessageW(
                &mut press,
                window.hwnd() as HWND,
                WM_NCLBUTTONDOWN,
                WM_NCLBUTTONDOWN,
                PM_REMOVE,
            ) != 0;
            if posted {
                DispatchMessageW(&press);
            }
            posted
        }
    }

    #[test]
    fn a_window_still_drags_after_a_quick_click() {
        with_window(|window| {
            assert!(install(window.hwnd() as HWND));
            for attempt in 1..=3 {
                assert!(drag(window), "tao ignored drag {attempt}");
            }
        });
    }

    /// The bug itself, on a window without the hook.
    #[test]
    fn without_the_hook_a_quick_click_ends_dragging() {
        with_window(|window| {
            assert!(drag(window));
            assert!(
                !drag(window),
                "tao recovers by itself now: delete `window_drag`, its line in `lib.rs` and \
                 the dev-dependency on `tauri-runtime-wry`"
            );
        });
    }
}
