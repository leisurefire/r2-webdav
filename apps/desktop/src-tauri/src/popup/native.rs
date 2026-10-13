//! Popup-only zero-inset frame. CSS owns the rounded surface and its shadow.
//! Tao's undecorated-shadow path otherwise retains caption/edge styles and adds
//! hidden frame offsets to set_inner_size, inflating measured popup dimensions.
use std::ptr::null_mut;
use windows_sys::Win32::{
    Foundation::{GetLastError, SetLastError, HWND, LPARAM, LRESULT, RECT, WPARAM},
    Graphics::{
        Dwm::{DwmSetWindowAttribute, DWMWA_BORDER_COLOR},
        Gdi::{
            BeginPaint, EndPaint, FillRect, GetStockObject, RedrawWindow, BLACK_BRUSH, HDC,
            PAINTSTRUCT, RDW_ALLCHILDREN, RDW_FRAME, RDW_INVALIDATE,
        },
    },
    UI::{
        Shell::{DefSubclassProc, GetWindowSubclass, RemoveWindowSubclass, SetWindowSubclass},
        WindowsAndMessaging::*,
    },
};

const SUBCLASS: usize = 0x54535050;

fn popup_style(style: u32) -> u32 {
    (style & !(WS_CAPTION | WS_THICKFRAME | WS_MINIMIZEBOX | WS_MAXIMIZEBOX)) | WS_POPUP
}

fn popup_ex_style(style: u32) -> u32 {
    style & !(WS_EX_WINDOWEDGE | WS_EX_CLIENTEDGE | WS_EX_STATICEDGE | WS_EX_DLGMODALFRAME)
}

unsafe fn clear_parent(hwnd: HWND, dc: HDC) {
    let mut rect = RECT::default();
    if GetClientRect(hwnd, &mut rect) != 0 {
        // Initialize transparent parent backing, including the CSS shadow gutter.
        FillRect(dc, &rect, GetStockObject(BLACK_BRUSH));
    }
}

unsafe extern "system" fn procedure(
    hwnd: HWND,
    message: u32,
    wp: WPARAM,
    lp: LPARAM,
    _: usize,
    _: usize,
) -> LRESULT {
    match message {
        WM_NCCALCSIZE => return 0,
        WM_NCPAINT => return 0,
        WM_NCACTIVATE => return 1,
        WM_NCHITTEST => return HTCLIENT as LRESULT,
        WM_STYLECHANGING if lp != 0 => {
            let styles = &mut *(lp as *mut STYLESTRUCT);
            match wp as i32 {
                GWL_STYLE => styles.styleNew = popup_style(styles.styleNew),
                GWL_EXSTYLE => styles.styleNew = popup_ex_style(styles.styleNew),
                _ => {}
            }
        }
        WM_ERASEBKGND | WM_PRINTCLIENT => {
            clear_parent(hwnd, wp as HDC);
            return 1;
        }
        WM_PAINT => {
            let mut paint = PAINTSTRUCT::default();
            let dc = BeginPaint(hwnd, &mut paint);
            clear_parent(hwnd, dc);
            EndPaint(hwnd, &paint);
        }
        WM_NCDESTROY => {
            RemoveWindowSubclass(hwnd, Some(procedure), SUBCLASS);
        }
        _ => {}
    }
    DefSubclassProc(hwnd, message, wp, lp)
}

/// Owning UI thread only, after the WebView is constructed.
pub unsafe fn install(hwnd: HWND) -> Result<(), String> {
    let mut data = 0;
    if GetWindowSubclass(hwnd, Some(procedure), SUBCLASS, &mut data) != 0 {
        return Ok(());
    }
    if SetWindowSubclass(hwnd, Some(procedure), SUBCLASS, 0) == 0 {
        return Err(std::io::Error::last_os_error().to_string());
    }
    for (index, value) in [
        (
            GWL_STYLE,
            popup_style(GetWindowLongW(hwnd, GWL_STYLE) as u32),
        ),
        (
            GWL_EXSTYLE,
            popup_ex_style(GetWindowLongW(hwnd, GWL_EXSTYLE) as u32),
        ),
    ] {
        SetLastError(0);
        if SetWindowLongW(hwnd, index, value as i32) == 0 && GetLastError() != 0 {
            let error = std::io::Error::last_os_error().to_string();
            RemoveWindowSubclass(hwnd, Some(procedure), SUBCLASS);
            return Err(error);
        }
    }
    // Windows 11 may otherwise paint a second rectangular compositor border.
    // Older systems ignore this optional attribute; the zero-inset frame remains.
    let no_border = 0xfffffffeu32;
    DwmSetWindowAttribute(
        hwnd,
        DWMWA_BORDER_COLOR as u32,
        (&no_border as *const u32).cast(),
        std::mem::size_of_val(&no_border) as u32,
    );
    if SetWindowPos(
        hwnd,
        null_mut(),
        0,
        0,
        0,
        0,
        SWP_FRAMECHANGED | SWP_NOACTIVATE | SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER,
    ) == 0
    {
        return Err(std::io::Error::last_os_error().to_string());
    }
    Ok(())
}

/// The popup's outer rectangle is its client rectangle, with no hidden caption.
/// Moving first applies the destination monitor DPI before final physical sizing.
pub unsafe fn place(hwnd: HWND, x: i32, y: i32, width: i32, height: i32) -> Result<(), String> {
    if SetWindowPos(
        hwnd,
        null_mut(),
        x,
        y,
        0,
        0,
        SWP_NOACTIVATE | SWP_NOSIZE | SWP_NOZORDER,
    ) == 0
        || SetWindowPos(
            hwnd,
            null_mut(),
            x,
            y,
            width,
            height,
            SWP_NOACTIVATE | SWP_NOZORDER,
        ) == 0
    {
        return Err(std::io::Error::last_os_error().to_string());
    }
    Ok(())
}

pub unsafe fn refresh_owner(hwnd: HWND) {
    // Queue repaint after a transparent child is warmed; do not erase the
    // backdrop or activate the owner merely to refresh its composition.
    RedrawWindow(
        hwnd,
        std::ptr::null(),
        null_mut(),
        RDW_INVALIDATE | RDW_FRAME | RDW_ALLCHILDREN,
    );
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn measured_popup_bounds_stay_exact_after_style_reapplication() {
        unsafe {
            let original_style = WS_OVERLAPPEDWINDOW;
            let original_ex = WS_EX_WINDOWEDGE | WS_EX_CLIENTEDGE;
            let hwnd = CreateWindowExW(
                original_ex,
                windows_sys::w!("STATIC"),
                std::ptr::null(),
                original_style,
                0,
                0,
                320,
                240,
                null_mut(),
                null_mut(),
                null_mut(),
                std::ptr::null(),
            );
            assert!(!hwnd.is_null());
            struct HiddenWindow(HWND);
            impl Drop for HiddenWindow {
                fn drop(&mut self) {
                    unsafe {
                        DestroyWindow(self.0);
                    }
                }
            }
            let _window = HiddenWindow(hwnd);
            install(hwnd).unwrap();
            for (width, height) in [(232, 174), (412, 238), (348, 261), (824, 476)] {
                // Tao reapplies its style flags when showing/hiding windows.
                SetWindowLongW(hwnd, GWL_STYLE, original_style as i32);
                SetWindowLongW(hwnd, GWL_EXSTYLE, original_ex as i32);
                place(hwnd, 20, 34, width, height).unwrap();
                let mut client = RECT::default();
                let mut outer = RECT::default();
                assert_ne!(GetClientRect(hwnd, &mut client), 0);
                assert_ne!(GetWindowRect(hwnd, &mut outer), 0);
                assert_eq!((client.right, client.bottom), (width, height));
                assert_eq!(
                    (
                        outer.left,
                        outer.top,
                        outer.right - outer.left,
                        outer.bottom - outer.top
                    ),
                    (20, 34, width, height)
                );
                assert_eq!(
                    GetWindowLongW(hwnd, GWL_STYLE) as u32 & (WS_CAPTION | WS_THICKFRAME),
                    0
                );
                assert_eq!(
                    GetWindowLongW(hwnd, GWL_EXSTYLE) as u32
                        & (WS_EX_WINDOWEDGE | WS_EX_CLIENTEDGE),
                    0
                );
                assert_eq!(IsWindowVisible(hwnd), 0);
            }
        }
    }
}
