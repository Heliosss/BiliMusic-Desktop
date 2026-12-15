use tauri_plugin_store::StoreExt;

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
#[cfg_attr(all(test, desktop), derive(specta::Type))]
pub enum WindowCloseBehavior {
    Ask,
    Tray,
    Exit,
}

fn close_behavior(mac: bool, windows: bool, stored: Option<bool>) -> WindowCloseBehavior {
    match stored {
        _ if mac => WindowCloseBehavior::Tray,
        Some(true) => WindowCloseBehavior::Tray,
        None if windows => WindowCloseBehavior::Ask,
        _ => WindowCloseBehavior::Exit,
    }
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub fn window_close_behavior(
    app: tauri::AppHandle,
    behavior: Option<WindowCloseBehavior>,
) -> Result<WindowCloseBehavior, String> {
    let store = app.store("settings.json").map_err(|e| e.to_string())?;
    // A missing key is distinct from a user explicitly choosing to quit.
    if let Some(value) = behavior {
        match value {
            WindowCloseBehavior::Ask => {
                store.delete("closeToTray");
            }
            _ => store.set(
                "closeToTray",
                serde_json::json!(value == WindowCloseBehavior::Tray),
            ),
        }
        store.save().map_err(|e| e.to_string())?;
    }
    Ok(close_behavior(
        cfg!(target_os = "macos"),
        cfg!(target_os = "windows"),
        store.get("closeToTray").and_then(|v| v.as_bool()),
    ))
}

#[cfg(target_os = "windows")]
fn prompt_close(window: &tauri::Window) -> Option<(WindowCloseBehavior, bool)> {
    use windows::{
        Win32::{
            Foundation::HWND,
            UI::Controls::{
                TASKDIALOG_BUTTON, TASKDIALOGCONFIG, TDCBF_CANCEL_BUTTON,
                TDF_ALLOW_DIALOG_CANCELLATION, TDF_POSITION_RELATIVE_TO_WINDOW, TaskDialogIndirect,
            },
        },
        core::{BOOL, w},
    };
    let buttons = [
        TASKDIALOG_BUTTON {
            nButtonID: 101,
            pszButtonText: w!("最小化到托盘"),
        },
        TASKDIALOG_BUTTON {
            nButtonID: 102,
            pszButtonText: w!("退出应用"),
        },
    ];
    let dialog = TASKDIALOGCONFIG {
        cbSize: std::mem::size_of::<TASKDIALOGCONFIG>() as u32,
        hwndParent: HWND(window.hwnd().ok()?.0),
        dwFlags: TDF_ALLOW_DIALOG_CANCELLATION | TDF_POSITION_RELATIVE_TO_WINDOW,
        dwCommonButtons: TDCBF_CANCEL_BUTTON,
        pszWindowTitle: w!("BiliMusic"),
        pszMainInstruction: w!("关闭 BiliMusic 窗口"),
        pszContent: w!("最小化到托盘后，音乐将继续播放。"),
        pszVerificationText: w!("记住我的选择，下次不再询问"),
        cButtons: buttons.len() as u32,
        pButtons: buttons.as_ptr(),
        nDefaultButton: 101,
        ..Default::default()
    };
    let mut button = 0;
    let mut remember = BOOL::default();
    // SAFETY: TaskDialogIndirect is synchronous. The button array and all
    // strings remain valid until the modal window closes.
    if let Err(error) =
        unsafe { TaskDialogIndirect(&dialog, Some(&mut button), None, Some(&mut remember)) }
    {
        eprintln!("Failed to display close dialog: {error}");
        return None;
    }
    match button {
        101 => Some((WindowCloseBehavior::Tray, remember.as_bool())),
        102 => Some((WindowCloseBehavior::Exit, remember.as_bool())),
        _ => None,
    }
}

#[cfg(desktop)]
pub fn close_main(window: &tauri::Window) {
    use tauri::Manager;
    use tauri_plugin_window_state::{AppHandleExt, StateFlags};
    let app = window.app_handle();
    let action = window_close_behavior(app.clone(), None).unwrap_or_else(|_| {
        close_behavior(cfg!(target_os = "macos"), cfg!(target_os = "windows"), None)
    });
    #[cfg(target_os = "windows")]
    let action = if action == WindowCloseBehavior::Ask {
        use std::sync::Mutex;
        use tauri::Emitter;
        static PROMPT: Mutex<()> = Mutex::new(());
        let Ok(_guard) = PROMPT.try_lock() else {
            return;
        };
        let Some((choice, remember)) = prompt_close(window) else {
            return;
        };
        if remember {
            match window_close_behavior(app.clone(), Some(choice)) {
                Ok(value) => {
                    let _ = window.emit_to("main", "window-close-changed", value);
                }
                Err(error) => eprintln!("Failed to save close preference: {error}"),
            }
        }
        choice
    } else {
        action
    };
    let _ = app.save_window_state(StateFlags::SIZE | StateFlags::POSITION | StateFlags::MAXIMIZED);
    if action == WindowCloseBehavior::Tray {
        let _ = window.hide();
    } else {
        app.exit(0);
    }
}

#[cfg(target_os = "macos")]
pub fn set_corner_radius(window: &tauri::WebviewWindow, radius: Option<f64>) -> tauri::Result<()> {
    use objc2::{
        class, msg_send,
        runtime::{AnyObject, Bool},
    };
    window.set_background_color(radius.map(|_| tauri::window::Color(0, 0, 0, 0)))?;
    window.with_webview(move |webview| unsafe {
        let native = webview.ns_window() as *mut AnyObject;
        let rounded = radius.is_some();
        let color: *mut AnyObject = if rounded {
            msg_send![class!(NSColor), clearColor]
        } else {
            msg_send![class!(NSColor), windowBackgroundColor]
        };
        let _: () = msg_send![native, setOpaque: Bool::new(!rounded)];
        let _: () = msg_send![native, setBackgroundColor: color];
        let view: *mut AnyObject = msg_send![native, contentView];
        let _: () = msg_send![view, setWantsLayer: Bool::YES];
        let layer: *mut AnyObject = msg_send![view, layer];
        if !layer.is_null() {
            let _: () = msg_send![layer, setCornerRadius: radius.unwrap_or_default()];
            let _: () = msg_send![layer, setMasksToBounds: Bool::new(rounded)];
        }
        let _: () = msg_send![native, invalidateShadow];
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn windows_only_asks_when_no_preference_is_saved() {
        assert_eq!(close_behavior(false, true, None), WindowCloseBehavior::Ask);
        assert_eq!(
            close_behavior(false, true, Some(false)),
            WindowCloseBehavior::Exit
        );
        assert_eq!(
            close_behavior(false, true, Some(true)),
            WindowCloseBehavior::Tray
        );
    }
    #[test]
    fn other_desktops_keep_their_close_behavior() {
        assert_eq!(close_behavior(true, false, None), WindowCloseBehavior::Tray);
        assert_eq!(
            close_behavior(true, false, Some(false)),
            WindowCloseBehavior::Tray
        );
        assert_eq!(
            close_behavior(false, false, None),
            WindowCloseBehavior::Exit
        );
        assert_eq!(
            close_behavior(false, false, Some(true)),
            WindowCloseBehavior::Tray
        );
    }
}
