//! Extend the WebView into the caption while retaining DWM's real controls.
//! The child HWND is clipped around caption buttons and the top resize edge.
use std::ptr::null_mut;
use windows_sys::Win32::{
    Foundation::{GetLastError, SetLastError, HWND, LPARAM, LRESULT, POINT, RECT, WPARAM},
    Graphics::{
        Dwm::{DwmDefWindowProc, DwmExtendFrameIntoClientArea},
        Gdi::{
            BeginPaint, CombineRgn, CreateRectRgn, DeleteObject, EndPaint, FillRect,
            GetStockObject, InvalidateRect, ScreenToClient, SetWindowRgn, BLACK_BRUSH, HDC,
            PAINTSTRUCT, RGN_DIFF,
        },
    },
    UI::{
        Controls::MARGINS,
        HiDpi::{AdjustWindowRectExForDpi, GetDpiForWindow, GetSystemMetricsForDpi},
        Shell::{DefSubclassProc, GetWindowSubclass, RemoveWindowSubclass, SetWindowSubclass},
        WindowsAndMessaging::*,
    },
};

const SUBCLASS: usize = 0x54534652;
// Logical (96-DPI) dimensions; desktop CSS reserves the same upper-right area.
const BUTTON_WIDTH: f64 = 144.0;
const CAPTION_HEIGHT: f64 = 40.0;

struct FrameState {
    // Tao and window-state initially size a standard decorated client. Remove
    // that now-redundant caption inset once, or persisted height grows each run.
    needs_size_correction: bool,
}

unsafe fn correct_initial_size(hwnd: HWND, state: *mut FrameState) {
    if !(*state).needs_size_correction || IsZoomed(hwnd) != 0 || IsIconic(hwnd) != 0 {
        return;
    }
    let mut standard = RECT::default();
    let mut outer = RECT::default();
    if AdjustWindowRectExForDpi(
        &mut standard,
        GetWindowLongW(hwnd, GWL_STYLE) as u32,
        0,
        GetWindowLongW(hwnd, GWL_EXSTYLE) as u32,
        GetDpiForWindow(hwnd).max(96),
    ) == 0
        || GetWindowRect(hwnd, &mut outer) == 0
    {
        return;
    }
    // Do not retain a mutable reference across SetWindowPos: it reenters our
    // procedure synchronously and reads the same state during WM_SIZE.
    (*state).needs_size_correction = false;
    SetWindowPos(
        hwnd,
        null_mut(),
        0,
        0,
        outer.right - outer.left,
        (outer.bottom - outer.top + standard.top).max(1),
        SWP_NOACTIVATE | SWP_NOMOVE | SWP_NOZORDER,
    );
}

unsafe fn pixels(hwnd: HWND, logical: f64) -> i32 {
    (logical * GetDpiForWindow(hwnd).max(96) as f64 / 96.0).ceil() as i32
}

unsafe fn webview(hwnd: HWND) -> HWND {
    FindWindowExW(
        hwnd,
        null_mut(),
        windows_sys::w!("WRY_WEBVIEW"),
        std::ptr::null(),
    )
}

unsafe fn paint_caption(hwnd: HWND, dc: HDC) {
    let mut rect = RECT::default();
    if GetClientRect(hwnd, &mut rect) != 0 {
        rect.bottom = pixels(hwnd, CAPTION_HEIGHT).min(rect.bottom);
        // GDI black initializes transparent pixels for DWM's native caption.
        // Do not clear the content area when the parent receives WM_ERASEBKGND.
        FillRect(dc, &rect, GetStockObject(BLACK_BRUSH));
    }
}

unsafe fn refresh(hwnd: HWND) {
    let top = pixels(hwnd, CAPTION_HEIGHT);
    DwmExtendFrameIntoClientArea(
        hwnd,
        &MARGINS {
            cyTopHeight: top,
            ..Default::default()
        },
    );
    let child = webview(hwnd);
    let mut rect = RECT::default();
    if child.is_null() || GetClientRect(child, &mut rect) == 0 {
        return;
    }
    let edge = if IsZoomed(hwnd) == 0 && GetWindowLongW(hwnd, GWL_STYLE) as u32 & WS_THICKFRAME != 0
    {
        pixels(hwnd, 4.0)
    } else {
        0
    };
    let region = CreateRectRgn(0, edge, rect.right, rect.bottom);
    let buttons = CreateRectRgn(
        (rect.right - pixels(hwnd, BUTTON_WIDTH)).max(0),
        0,
        rect.right,
        top,
    );
    if !region.is_null() && !buttons.is_null() && CombineRgn(region, region, buttons, RGN_DIFF) != 0
    {
        // SetWindowRgn transfers ownership only on success.
        if SetWindowRgn(child, region, 1) == 0 {
            DeleteObject(region);
        }
    } else if !region.is_null() {
        DeleteObject(region);
    }
    if !buttons.is_null() {
        DeleteObject(buttons);
    }
    rect.bottom = top.min(rect.bottom);
    InvalidateRect(hwnd, &rect, 1);
}

unsafe fn caption_hit(hwnd: HWND, point: POINT) -> Option<LRESULT> {
    // Accessibility geometry also works while DWM is refreshing or hidden.
    let mut info = TITLEBARINFOEX {
        cbSize: std::mem::size_of::<TITLEBARINFOEX>() as u32,
        ..Default::default()
    };
    SendMessageW(
        hwnd,
        WM_GETTITLEBARINFOEX,
        0,
        (&mut info as *mut TITLEBARINFOEX) as LPARAM,
    );
    for (index, hit) in [(2, HTMINBUTTON), (3, HTMAXBUTTON), (5, HTCLOSE)] {
        let rect = info.rgrect[index];
        if point.x >= rect.left
            && point.x < rect.right
            && point.y >= rect.top
            && point.y < rect.bottom
        {
            return Some(hit as LRESULT);
        }
    }
    None
}

unsafe extern "system" fn procedure(
    hwnd: HWND,
    message: u32,
    wp: WPARAM,
    lp: LPARAM,
    _: usize,
    data: usize,
) -> LRESULT {
    if message == WM_ERASEBKGND || message == WM_PRINTCLIENT {
        paint_caption(hwnd, wp as HDC);
        return 1;
    }
    if message == WM_PAINT {
        let mut paint = PAINTSTRUCT::default();
        let dc = BeginPaint(hwnd, &mut paint);
        paint_caption(hwnd, dc);
        EndPaint(hwnd, &paint);
        return DefSubclassProc(hwnd, message, wp, lp);
    }
    if message == WM_NCCALCSIZE && wp != 0 {
        let params = &mut *(lp as *mut NCCALCSIZE_PARAMS);
        let top = params.rgrc[0].top;
        // Preserve Windows' side/bottom frame and maximized work-area insets.
        DefSubclassProc(hwnd, message, wp, lp);
        let dpi = GetDpiForWindow(hwnd).max(96);
        params.rgrc[0].top = top
            + if IsZoomed(hwnd) != 0 {
                GetSystemMetricsForDpi(SM_CYFRAME, dpi)
                    + GetSystemMetricsForDpi(SM_CXPADDEDBORDER, dpi)
            } else {
                0
            };
        return 0;
    }
    // DWM handles minimize/maximize/close and Snap, including clearing hover.
    let mut result = 0;
    if DwmDefWindowProc(hwnd, message, wp, lp, &mut result) != 0 {
        return result;
    }
    if message == WM_NCHITTEST {
        let mut point = POINT {
            x: lp as i16 as i32,
            y: (lp >> 16) as i16 as i32,
        };
        if let Some(hit) = caption_hit(hwnd, point) {
            return hit;
        }
        ScreenToClient(hwnd, &mut point);
        if IsZoomed(hwnd) == 0
            && GetWindowLongW(hwnd, GWL_STYLE) as u32 & WS_THICKFRAME != 0
            && point.y >= 0
            && point.y < pixels(hwnd, 4.0)
        {
            let mut bounds = RECT::default();
            GetClientRect(hwnd, &mut bounds);
            if point.x < pixels(hwnd, 8.0) {
                return HTTOPLEFT as LRESULT;
            }
            if point.x >= bounds.right - pixels(hwnd, 8.0) {
                return HTTOPRIGHT as LRESULT;
            }
            return HTTOP as LRESULT;
        }
    }
    if message == WM_NCDESTROY {
        RemoveWindowSubclass(hwnd, Some(procedure), SUBCLASS);
        if data != 0 {
            drop(Box::from_raw(data as *mut FrameState));
        }
        return DefSubclassProc(hwnd, message, wp, lp);
    }
    let result = DefSubclassProc(hwnd, message, wp, lp);
    if message == WM_SIZE && data != 0 {
        correct_initial_size(hwnd, data as *mut FrameState);
    }
    if matches!(
        message,
        WM_SIZE
            | WM_DPICHANGED
            | WM_DWMCOMPOSITIONCHANGED
            | WM_THEMECHANGED
            | WM_SHOWWINDOW
            | WM_ACTIVATE
    ) {
        refresh(hwnd);
    }
    result
}

/// Must run on the owning UI thread after the WebView is constructed.
pub unsafe fn install(hwnd: HWND) -> Result<(), String> {
    let mut existing = 0;
    if GetWindowSubclass(hwnd, Some(procedure), SUBCLASS, &mut existing) != 0 {
        return Ok(());
    }
    if webview(hwnd).is_null() {
        return Err("Native WebView host is unavailable".into());
    }
    // Preserve the taskbar/Alt-Tab icon while suppressing caption branding.
    let style = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
    SetLastError(0);
    if SetWindowLongPtrW(hwnd, GWL_EXSTYLE, style | WS_EX_DLGMODALFRAME as isize) == 0
        && GetLastError() != 0
    {
        return Err(std::io::Error::last_os_error().to_string());
    }
    let state = Box::into_raw(Box::new(FrameState {
        needs_size_correction: true,
    }));
    if SetWindowSubclass(hwnd, Some(procedure), SUBCLASS, state as usize) == 0 {
        drop(Box::from_raw(state));
        return Err(std::io::Error::last_os_error().to_string());
    }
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
        RemoveWindowSubclass(hwnd, Some(procedure), SUBCLASS);
        drop(Box::from_raw(state));
        return Err(std::io::Error::last_os_error().to_string());
    }
    correct_initial_size(hwnd, state);
    refresh(hwnd);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    // A real hidden Win32 window covers actual nonclient geometry and hit tests.
    #[test]
    fn client_reaches_top_and_keeps_resize_edges() {
        unsafe {
            let hwnd = CreateWindowExW(
                0,
                windows_sys::w!("STATIC"),
                std::ptr::null(),
                WS_OVERLAPPEDWINDOW,
                100,
                100,
                800,
                600,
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
            let mut initial = RECT::default();
            assert_ne!(GetClientRect(hwnd, &mut initial), 0);
            let state = Box::into_raw(Box::new(FrameState {
                needs_size_correction: true,
            }));
            assert_ne!(
                SetWindowSubclass(hwnd, Some(procedure), SUBCLASS, state as usize),
                0
            );
            assert_ne!(
                SetWindowPos(
                    hwnd,
                    null_mut(),
                    0,
                    0,
                    0,
                    0,
                    SWP_FRAMECHANGED | SWP_NOACTIVATE | SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER
                ),
                0
            );
            let mut outer = RECT::default();
            assert_ne!(GetWindowRect(hwnd, &mut outer), 0);
            let mut origin = POINT::default();
            assert_ne!(
                windows_sys::Win32::Graphics::Gdi::ClientToScreen(hwnd, &mut origin),
                0
            );
            assert_eq!(origin.y, outer.top);
            assert!(origin.x > outer.left, "Keep the native side resize frame");
            let mut current = RECT::default();
            assert_ne!(GetClientRect(hwnd, &mut current), 0);
            assert_eq!(
                (initial.right, initial.bottom),
                (current.right, current.bottom),
                "Persisted inner dimensions must not grow by one caption on every restore"
            );
            let point = ((origin.y + 1) as u16 as u32) << 16 | (origin.x + 100) as u16 as u32;
            assert_eq!(
                SendMessageW(hwnd, WM_NCHITTEST, 0, point as LPARAM),
                HTTOP as LRESULT
            );
            assert_eq!(IsWindowVisible(hwnd), 0);
        }
    }
}
