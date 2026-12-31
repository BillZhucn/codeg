//! Hand a window's keyboard focus to its page only once Windows has finished
//! activating the window.
//!
//! # Why this exists
//!
//! When a window is activated, Windows gives the keyboard to the window itself,
//! and somebody has to pass it on to the page. wry 0.57 does that from inside `WM_SETFOCUS`
//! (`parent_subclass_proc` in `wry/src/webview2/mod.rs`), which is while the
//! activation is still going on. WebView2 then points the text services
//! framework (TSF) at the page's text input too early: the framework's own
//! handling of the activation runs a few milliseconds later and points it at an
//! empty document instead. The caret still blinks in the input box, but an
//! input method has nothing to compose into — its candidates open at the
//! top-left corner of the screen and the page never sees a composition
//! (issue #1582). It takes going straight from one window to another of the same
//! WebView2 browser process, which all of codeg's own windows share: from
//! settings back to the workspace, say.
//!
//! Passing the focus on after the activation puts the two in the right order.
//! See <https://github.com/tauri-apps/wry/issues/1908> for the analysis and
//! <https://github.com/tauri-apps/wry/pull/1924> for the same change proposed
//! to wry. Revisit the handoff when upgrading wry. The click and resize
//! handling below also covers cases outside that patch.
//!
//! # How
//!
//! A window subclass of ours, installed after wry's and therefore called before
//! it, keeps `WM_SETFOCUS` from going any further and posts the window a
//! message instead. When that one is dispatched the activation is over, and the
//! focus moves to the page — if the window still has it. By then a click may
//! have put it in the page already, or in a browser tab, and it stays there.
//!
//! That does not help after WebView2's own find bar (Ctrl+F, Ctrl+G, F3). It is
//! a window of its own, and closed with Esc it is hidden but keeps the
//! keyboard. When the user then goes back to our window, straight away or by
//! way of another app, the candidates open at the corner again; giving the page
//! the focus later still, or moving it inside the page, made no difference
//! (issue #1613). So the find bar does not open in codeg's own windows: the
//! page alone gets those keys. A conversation has a search of its own on
//! Ctrl+F. This part does not depend on wry and stays when the rest goes.
//!
//! One thing gets later: while a native title bar is held down Windows
//! dispatches no posted messages, so the page has the keyboard when the button
//! is released rather than when it is pressed. codeg draws its own title bars,
//! inside the page.

use tauri::WebviewWindow;

/// Take over passing the keyboard focus on to `window`'s page.
///
/// Idempotent, since `commands::windows::post_window_setup` also runs on a
/// window that is only being brought back to the front. A no-op away from
/// Windows.
pub(crate) fn defer(window: &WebviewWindow) {
    #[cfg(target_os = "windows")]
    {
        let label = window.label().to_string();
        let hwnd = match window.hwnd() {
            Ok(hwnd) => hwnd.0 as isize,
            Err(err) => {
                tracing::warn!("[window] {label}: no handle to defer its focus with: {err}");
                return;
            }
        };
        let asked = window.with_webview(move |platform| {
            let hwnd = windows::Win32::Foundation::HWND(hwnd as _);
            // SAFETY: `with_webview` runs this on the UI thread, which owns
            // both the window and its controller, while the webview is alive.
            if !unsafe { hook::install(hwnd, platform.controller()) } {
                tracing::warn!(
                    "[window] {label}: focus not deferred; an input method may lose the caret \
                     after switching windows"
                );
            }
        });
        if let Err(err) = asked {
            tracing::warn!(
                "[window] {}: cannot reach its webview to defer its focus: {err}",
                window.label()
            );
        }
    }
    #[cfg(not(target_os = "windows"))]
    let _ = window;
}

// Keep the transition rules independent of Win32 so the desktop Linux
// test run exercises them too (the Windows desktop job only builds tests).
#[cfg(any(target_os = "windows", test))]
mod policy {
    use std::cell::Cell;

    // Only the most recent focus transition may act. Losing the keyboard to
    // the page needs a Tao bookkeeping notification, never another MoveFocus.
    #[derive(Clone, Copy, Debug, PartialEq, Eq)]
    pub(super) enum Request {
        Forward,
        SyncTao,
    }

    #[derive(Default, Clone, Copy)]
    enum Click {
        #[default]
        Idle,
        Activating,
        Focused(usize),
    }

    #[derive(Default)]
    pub(super) struct FocusQueue {
        click: Cell<Click>,
        serial: Cell<usize>,
        pending: Cell<Option<Request>>,
    }

    impl FocusQueue {
        pub(super) fn begin_click(&self) {
            self.click.set(Click::Activating);
        }

        // WM_SETFOCUS can be synchronous inside WM_ACTIVATE. Don't even
        // enqueue the handoff until the click activation has unwound.
        pub(super) fn hold_for_click(&self, previous: usize) -> bool {
            if matches!(self.click.get(), Click::Idle) {
                return false;
            }
            self.pending.set(None);
            self.click.set(Click::Focused(previous));
            true
        }

        pub(super) fn finish_click(&self) -> Option<usize> {
            match self.click.take() {
                Click::Focused(previous) => Some(previous),
                _ => None,
            }
        }

        pub(super) fn next(&self, request: Request) -> usize {
            let serial = self.serial.get().wrapping_add(1);
            self.serial.set(serial);
            self.pending.set(Some(request));
            serial
        }

        pub(super) fn cancel(&self) {
            self.pending.set(None);
            self.click.set(Click::Idle);
        }

        pub(super) fn has_pending(&self) -> bool {
            self.pending.get().is_some() || !matches!(self.click.get(), Click::Idle)
        }

        pub(super) fn take(
            &self,
            serial: usize,
            foreground: bool,
            owns_keyboard: bool,
        ) -> Option<Request> {
            if serial != self.serial.get() {
                return None;
            }
            let request = self.pending.take()?;
            if !foreground {
                return None;
            }
            Some(if owns_keyboard { request } else { Request::SyncTao })
        }
    }

    pub(super) fn resized(before: (i32, i32), after: Option<(i32, i32)>) -> bool {
        matches!(after, Some(new) if before != new && new.0 > 0 && new.1 > 0)
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        fn rapid_switch_discards_old_callbacks_without_consuming_the_new_one() {
            let queue = FocusQueue::default();
            let first = queue.next(Request::Forward);
            let lost = queue.next(Request::SyncTao);
            let last = queue.next(Request::Forward);
            assert_eq!(queue.take(first, true, true), None);
            assert_eq!(queue.take(lost, true, true), None);
            assert_eq!(queue.take(last, true, true), Some(Request::Forward));
            assert_eq!(queue.take(last, true, true), None);
        }

        #[test]
        fn child_focus_and_bookkeeping_do_not_request_another_handoff() {
            let queue = FocusQueue::default();
            queue.begin_click();
            assert!(queue.hold_for_click(5));
            queue.cancel(); // The child took focus during activation.
            assert_eq!(queue.finish_click(), None);
            let fallback = queue.next(Request::Forward);
            assert_eq!(queue.take(fallback, true, false), Some(Request::SyncTao));
            let lost = queue.next(Request::SyncTao);
            assert_eq!(queue.take(lost, true, true), Some(Request::SyncTao));
            let cancelled = queue.next(Request::Forward);
            assert!(queue.has_pending());
            queue.cancel();
            assert!(!queue.has_pending());
            assert_eq!(queue.take(cancelled, true, true), None);
            let inactive = queue.next(Request::Forward);
            assert_eq!(queue.take(inactive, false, true), None);
        }

        #[test]
        fn keyboard_activation_uses_the_usual_queue_and_non_focusing_click_gets_one_fallback() {
            let queue = FocusQueue::default();
            assert!(!queue.hold_for_click(1));
            queue.begin_click();
            assert!(queue.hold_for_click(2));
            assert!(queue.has_pending());
            assert_eq!(queue.finish_click(), Some(2));
            assert_eq!(queue.finish_click(), None);
            assert!(!queue.hold_for_click(3));
        }

        #[test]
        fn only_an_actual_resize_needs_a_geometry_refresh() {
            let size = (800, 600);
            assert!(!resized(size, Some(size)));
            assert!(!resized(size, Some((0, 0))));
            assert!(!resized(size, None));
            assert!(resized(size, Some((799, 600))));
        }
    }
}

#[cfg(target_os = "windows")]
mod hook {
    use super::policy::{resized, FocusQueue, Request};
    use std::cell::Cell;
    use std::sync::LazyLock;

    use webview2_com::AcceleratorKeyPressedEventHandler;
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        ICoreWebView2AcceleratorKeyPressedEventArgs2, ICoreWebView2Controller,
        COREWEBVIEW2_MOVE_FOCUS_REASON_PROGRAMMATIC,
    };
    use windows::core::{w, Interface};
    use windows::Win32::Foundation::{HWND, LPARAM, LRESULT, RECT, WPARAM};
    use windows::Win32::UI::Input::KeyboardAndMouse::{GetFocus, VIRTUAL_KEY, VK_F, VK_F3, VK_G};
    use windows::Win32::UI::Shell::{
        DefSubclassProc, GetWindowSubclass, RemoveWindowSubclass, SetWindowSubclass,
    };
    use windows::Win32::UI::WindowsAndMessaging::{
        CallWindowProcW, GetClassLongPtrW, GetClientRect, GetForegroundWindow, PostMessageW,
        RegisterWindowMessageW, GCLP_WNDPROC, WA_CLICKACTIVE, WA_INACTIVE, WM_ACTIVATE,
        WM_ENTERSIZEMOVE, WM_EXITSIZEMOVE, WM_KILLFOCUS, WM_NCDESTROY, WM_SETFOCUS, WNDPROC,
    };

    /// A subclass is named by (procedure, id) and the procedure is this file's
    /// alone, so the number only has to stay put.
    const HOOK_ID: usize = 0xF0C5;

    /// Posted by the hook to its own window. Registered, so that it can collide
    /// with nobody else's; 0 if Windows would not register it.
    static PASS_FOCUS_ON: LazyLock<u32> =
        LazyLock::new(|| unsafe { RegisterWindowMessageW(w!("Codeg::PassFocusOn")) });

    struct Hook {
        controller: ICoreWebView2Controller,
        focus: FocusQueue,
        before_drag: Cell<Option<(i32, i32)>>,
    }

    impl Hook {
        unsafe fn post(&self, hwnd: HWND, request: Request, previous: WPARAM) -> bool {
            let serial = self.focus.next(request);
            tracing::trace!(serial, ?request, "WebView2 queued focus");
            if PostMessageW(
                Some(hwnd),
                *PASS_FOCUS_ON,
                WPARAM(serial),
                LPARAM(previous.0 as isize),
            )
            .is_ok()
            {
                return true;
            }
            self.focus.cancel();
            false
        }
    }

    unsafe fn client_size(hwnd: HWND) -> Option<(i32, i32)> {
        let mut rect = RECT::default();
        GetClientRect(hwnd, &mut rect).ok()?;
        Some((rect.right, rect.bottom))
    }

    // WebView2 and the default procedure can pump messages, including
    // WM_NCDESTROY. Check the subclass before touching its state again.
    unsafe fn installed(hwnd: HWND, held: usize) -> bool {
        let mut current = 0;
        GetWindowSubclass(hwnd, Some(hook_proc), HOOK_ID, Some(&mut current)).as_bool()
            && current == held
    }

    unsafe fn handoff(hwnd: HWND, held: usize, request: Request, previous: WPARAM) -> LRESULT {
        let ptr = held as *const Hook;
        if request == Request::Forward && GetFocus() == hwnd {
            let controller = (*ptr).controller.clone();
            let result = controller.MoveFocus(COREWEBVIEW2_MOVE_FOCUS_REASON_PROGRAMMATIC);
            tracing::trace!(ok = result.is_ok(), "WebView2 focus handoff");
            // WM_KILLFOCUS normally scheduled a sync during MoveFocus.
            // Do not report the old focus again over a newer transition.
            if !installed(hwnd, held)
                || (*ptr).focus.has_pending()
                || GetForegroundWindow() != hwnd
            {
                return LRESULT(0);
            }
        }
        // Notify Tao without re-entering wry's synchronous MoveFocus.
        let tao: WNDPROC = std::mem::transmute(GetClassLongPtrW(hwnd, GCLP_WNDPROC));
        CallWindowProcW(tao, hwnd, WM_SETFOCUS, previous, LPARAM(0))
    }

    /// Whether the hook is in place, this call's or an earlier one's.
    ///
    /// # Safety
    ///
    /// On the thread that owns `hwnd`, whose webview `controller` is.
    pub(super) unsafe fn install(hwnd: HWND, controller: ICoreWebView2Controller) -> bool {
        if GetWindowSubclass(hwnd, Some(hook_proc), HOOK_ID, None).as_bool() {
            return true;
        }
        if *PASS_FOCUS_ON == 0 {
            return false;
        }
        if let Err(err) = keep_find_bar_shut(&controller) {
            tracing::warn!("[window] WebView2's find bar stays available: {err}");
        }
        // Held by the window from here on, and let go of when it is destroyed.
        let held = Box::into_raw(Box::new(Hook {
            controller,
            focus: FocusQueue::default(),
            before_drag: Cell::new(None),
        }));
        if SetWindowSubclass(hwnd, Some(hook_proc), HOOK_ID, held as usize).as_bool() {
            return true;
        }
        drop(Box::from_raw(held));
        false
    }

    /// Leave the keys that open WebView2's find bar to the page. The event comes
    /// for combinations with Ctrl or Alt and for function keys, not for typing.
    unsafe fn keep_find_bar_shut(
        controller: &ICoreWebView2Controller,
    ) -> windows::core::Result<()> {
        let mut token = 0;
        controller.add_AcceleratorKeyPressed(
            &AcceleratorKeyPressedEventHandler::create(Box::new(|_, args| {
                let Some(args) = args else { return Ok(()) };
                let mut key = 0;
                args.VirtualKey(&mut key)?;
                if matches!(VIRTUAL_KEY(key as u16), VK_F | VK_G | VK_F3) {
                    args.cast::<ICoreWebView2AcceleratorKeyPressedEventArgs2>()?
                        .SetIsBrowserAcceleratorKeyEnabled(false)?;
                }
                Ok(())
            })),
            &mut token,
        )
    }

    unsafe extern "system" fn hook_proc(
        hwnd: HWND,
        msg: u32,
        wparam: WPARAM,
        lparam: LPARAM,
        _id: usize,
        held: usize,
    ) -> LRESULT {
        // The window owns the Hook until WM_NCDESTROY. Never hold a borrow
        // across a call into another window procedure or WebView2 (reentrant).
        let ptr = held as *const Hook;
        match msg {
            WM_ACTIVATE if wparam.0 as u16 as u32 == WA_CLICKACTIVE => {
                tracing::trace!("WebView2 click activation");
                (*ptr).focus.begin_click();
                let answer = DefSubclassProc(hwnd, msg, wparam, lparam);
                if !installed(hwnd, held) {
                    return answer;
                }
                if let Some(previous) = (*ptr).focus.finish_click() {
                    if GetForegroundWindow() == hwnd
                        && !(*ptr).post(hwnd, Request::Forward, WPARAM(previous))
                    {
                        // Queue exhausted, but activation has now returned.
                        let _ = handoff(hwnd, held, Request::Forward, WPARAM(previous));
                    }
                }
                return answer;
            }
            WM_ACTIVATE if wparam.0 as u16 as u32 == WA_INACTIVE => {
                (*ptr).focus.cancel();
                (*ptr).before_drag.set(None);
            }
            WM_SETFOCUS => {
                if (*ptr).focus.hold_for_click(wparam.0)
                    || (*ptr).post(hwnd, Request::Forward, wparam)
                {
                    return LRESULT(0);
                }
                // On queue exhaustion allow wry's synchronous fallback.
            }
            _ if msg == *PASS_FOCUS_ON => {
                let Some(request) = (*ptr).focus.take(
                    wparam.0,
                    GetForegroundWindow() == hwnd,
                    GetFocus() == hwnd,
                ) else {
                    return LRESULT(0);
                };
                return handoff(hwnd, held, request, WPARAM(lparam.0 as usize));
            }
            WM_KILLFOCUS => {
                (*ptr).focus.cancel();
                if GetForegroundWindow() == hwnd {
                    (*ptr).post(hwnd, Request::SyncTao, WPARAM(0));
                }
            }
            WM_ENTERSIZEMOVE => {
                (*ptr).before_drag.set(client_size(hwnd));
            }
            WM_EXITSIZEMOVE => {
                // window_drag also sends an end event after a simple click.
                // Consume a real size change once, ignoring pure moves.
                if let Some(before) = (*ptr).before_drag.take() {
                    if resized(before, client_size(hwnd)) && GetForegroundWindow() == hwnd {
                        let controller = (*ptr).controller.clone();
                        if GetFocus() == hwnd && !(*ptr).focus.has_pending() {
                            (*ptr).post(hwnd, Request::Forward, WPARAM(0));
                        }
                        let result = controller.NotifyParentWindowPositionChanged();
                        tracing::trace!(ok = result.is_ok(), "WebView2 resize notification");
                    }
                }
            }
            WM_NCDESTROY => {
                let _ = RemoveWindowSubclass(hwnd, Some(hook_proc), HOOK_ID);
                drop(Box::from_raw(held as *mut Hook));
            }
            _ => {}
        }
        DefSubclassProc(hwnd, msg, wparam, lparam)
    }
}
