// AlgoBoard 主程式：全域快捷鍵、螢幕擷取、系統匣、視窗層級、檔案讀寫。
// 畫圖都在前端（src/board.js）完成，這裡盡量保持精簡。
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tauri::ipc::{InvokeBody, Request, Response};
use tauri::menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::TrayIconBuilder;
use tauri::{
    AppHandle, Emitter, Manager, Monitor, RunEvent, WebviewUrl, WebviewWindow, WebviewWindowBuilder,
    WindowEvent, Wry,
};
use tauri_plugin_autostart::{MacosLauncher, ManagerExt as _};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut, ShortcutState};

const SHORTCUTS: [(&str, &str); 3] = [
    ("capture", "CommandOrControl+Shift+1"),
    ("record", "CommandOrControl+Shift+2"),
    ("blank", "CommandOrControl+Shift+0"),
];

#[derive(Default, Clone, Deserialize)]
struct UiState {
    recording: bool,
    steps: u32,
    dirty: bool,
}

struct TrayItems {
    status: MenuItem<Wry>,
    record: MenuItem<Wry>,
    autostart: CheckMenuItem<Wry>,
}

#[derive(Default)]
struct AppState {
    shot: Mutex<Option<Vec<u8>>>,        // 最近一次擷取的 PNG，前端取走後就釋放
    busy: AtomicBool,                    // 避免快捷鍵連按造成重複擷取
    ui: Mutex<UiState>,
    shortcut_ok: Mutex<Vec<(String, String, bool)>>,
    tray: Mutex<Option<TrayItems>>,
    overlay_ready: AtomicBool,
    perm_asked: AtomicBool,              // 這次執行中是否已經要求過螢幕錄製權限
    pending_open: Mutex<Option<String>>, // 畫板還沒載入完成時收到的開檔要求
}

#[derive(Clone, Serialize)]
struct StartPayload {
    mode: String,
    w: f64,
    h: f64,
    shot: bool,
    path: Option<String>,
}

fn overlay(app: &AppHandle) -> WebviewWindow {
    app.get_webview_window("overlay").expect("overlay window")
}

fn home_visible(app: &AppHandle) -> bool {
    app.get_webview_window("home")
        .map(|h| h.is_visible().unwrap_or(false))
        .unwrap_or(false)
}

fn hide_home(app: &AppHandle) -> bool {
    let was = home_visible(app);
    if was {
        if let Some(h) = app.get_webview_window("home") {
            let _ = h.hide();
        }
    }
    was
}

// ---------- 視窗層級 ----------
// macOS：用 screen-saver 層級才能蓋過選單列與全螢幕 App；
// 跳出存檔視窗時先降回一般層級，否則對話框會被蓋住。
fn set_top(w: &WebviewWindow, top: bool) {
    #[cfg(target_os = "macos")]
    {
        let w2 = w.clone();
        let _ = w.run_on_main_thread(move || {
            if let Ok(ptr) = w2.ns_window() {
                use objc2::msg_send;
                use objc2::runtime::AnyObject;
                unsafe {
                    let obj: &AnyObject = &*(ptr as *mut AnyObject);
                    let level: isize = if top { 1000 } else { 0 };
                    let _: () = msg_send![obj, setLevel: level];
                    // canJoinAllSpaces | fullScreenAuxiliary
                    let behavior: usize = (1 << 0) | (1 << 8);
                    let _: () = msg_send![obj, setCollectionBehavior: behavior];
                }
            }
        });
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = w.set_always_on_top(top);
    }
}

fn target_monitor(app: &AppHandle, ov: &WebviewWindow) -> Option<Monitor> {
    if ov.is_visible().unwrap_or(false) {
        if let Ok(Some(m)) = ov.current_monitor() {
            return Some(m);
        }
    }
    if let Ok(p) = app.cursor_position() {
        if let Ok(Some(m)) = app.monitor_from_point(p.x, p.y) {
            return Some(m);
        }
    }
    app.primary_monitor().ok().flatten()
}

fn place_overlay(ov: &WebviewWindow, m: &Monitor) {
    // 先調大小再定位置：macOS 的座標從左下角算，若先定位置再放大，
    // 視窗會往上長出螢幕外，第一次只看得到下半部。
    let _ = ov.set_size(*m.size());
    let _ = ov.set_position(*m.position());
}

fn logical_size(m: &Monitor) -> (f64, f64) {
    let s = m.size().to_logical::<f64>(m.scale_factor());
    (s.width, s.height)
}

// ---------- 螢幕擷取 ----------
#[cfg(target_os = "macos")]
#[link(name = "CoreGraphics", kind = "framework")]
extern "C" {
    fn CGPreflightScreenCaptureAccess() -> bool;
    fn CGRequestScreenCaptureAccess() -> bool;
}

fn has_permission(app: &AppHandle) -> bool {
    #[cfg(target_os = "macos")]
    unsafe {
        if CGPreflightScreenCaptureAccess() {
            return true;
        }
        const SETTINGS: &str = "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture";
        let open_settings = || {
            let _ = std::process::Command::new("open").arg(SETTINGS).spawn();
        };
        let st = app.state::<AppState>();
        if !st.perm_asked.swap(true, Ordering::SeqCst) {
            // 這次執行第一次遇到：請系統把 AlgoBoard 加進清單，並引導使用者去勾選
            CGRequestScreenCaptureAccess();
            app.dialog()
                .message(
                    "AlgoBoard 需要「螢幕錄製」權限才能擷取畫面。\n\n\
                     1. 按「開啟系統設定」，在「螢幕與系統錄音」打開 AlgoBoard\n\
                     2. 回來再按一次快速鍵，選「重新啟動 AlgoBoard」\n\n\
                     還沒開權限之前，可以先用「空白白板」。",
                )
                .title("需要螢幕錄製權限")
                .kind(MessageDialogKind::Info)
                .buttons(MessageDialogButtons::OkCancelCustom("開啟系統設定".into(), "稍後".into()))
                .show(move |ok| if ok { open_settings() });
        } else {
            // 已經要求過：macOS 要重新啟動 App 才會套用新權限
            let dirty = st.ui.lock().unwrap().dirty;
            let mut msg = String::from(
                "如果你已經在「系統設定 → 隱私權與安全性 → 螢幕與系統錄音」打開 AlgoBoard，\
                 需要重新啟動 AlgoBoard 才會生效。\n\n\
                 如果清單裡的 AlgoBoard 已經打開卻還是不行，請先把它關掉再打開一次。",
            );
            if dirty {
                msg.push_str("\n\n注意：目前有還沒儲存的標註，重新啟動後會不見。");
            }
            let a = app.clone();
            app.dialog()
                .message(msg)
                .title("重新啟動以套用權限")
                .kind(MessageDialogKind::Info)
                .buttons(MessageDialogButtons::OkCancelCustom("重新啟動 AlgoBoard".into(), "開啟系統設定".into()))
                .show(move |ok| if ok { relaunch(&a) } else { open_settings() });
        }
        return false;
    }
    #[allow(unreachable_code)]
    {
        let _ = app;
        true
    }
}

/// 重新啟動：交給系統在一秒後重新打開 App（避開單一實例鎖還沒釋放的問題）
#[cfg(target_os = "macos")]
fn relaunch(app: &AppHandle) {
    let bundle = std::env::current_exe()
        .ok()
        .and_then(|p| p.ancestors().nth(3).map(|b| b.to_path_buf())) // .../AlgoBoard.app
        .filter(|b| b.extension().map(|e| e == "app").unwrap_or(false));
    match bundle {
        Some(b) => {
            let _ = std::process::Command::new("sh")
                .arg("-c")
                .arg("sleep 1; open \"$0\"")
                .arg(b)
                .spawn();
            app.exit(0);
        }
        None => app.restart(),
    }
}

/// 擷取指定位置的螢幕，回傳 PNG（快速壓縮、去掉 alpha 讓資料小 25%）。
fn grab_png(px: f64, py: f64, sf: f64) -> Result<Vec<u8>, String> {
    use xcap::image::codecs::png::{CompressionType, FilterType, PngEncoder};
    use xcap::image::{ExtendedColorType, ImageEncoder};

    let mons = xcap::Monitor::all().map_err(|e| e.to_string())?;
    let m = mons
        .into_iter()
        .min_by_key(|m| {
            let x = m.x().unwrap_or(0) as f64;
            let y = m.y().unwrap_or(0) as f64;
            // macOS 回傳邏輯座標、Windows 回傳實體座標，兩種都比對
            let d = ((x - px).abs() + (y - py).abs()).min((x * sf - px).abs() + (y * sf - py).abs());
            (d * 10.0) as i64
        })
        .ok_or("找不到螢幕")?;
    let img = m.capture_image().map_err(|e| e.to_string())?;
    let (w, h) = (img.width(), img.height());
    let mut rgb = Vec::with_capacity((w * h * 3) as usize);
    for p in img.as_raw().chunks_exact(4) {
        rgb.extend_from_slice(&p[..3]);
    }
    drop(img);
    let mut out = Vec::with_capacity(rgb.len() / 4);
    PngEncoder::new_with_quality(&mut out, CompressionType::Fast, FilterType::Sub)
        .write_image(&rgb, w, h, ExtendedColorType::Rgb8)
        .map_err(|e| e.to_string())?;
    Ok(out)
}

fn start_capture(app: AppHandle, mode: &'static str) {
    tauri::async_runtime::spawn(async move {
        let st = app.state::<AppState>();
        if st.busy.swap(true, Ordering::SeqCst) {
            return;
        }
        let res = do_capture(&app, mode).await;
        st.busy.store(false, Ordering::SeqCst);
        if let Err(e) = res {
            app.dialog()
                .message(format!("無法擷取螢幕畫面：{e}"))
                .title("擷取失敗")
                .kind(MessageDialogKind::Error)
                .show(|_| {});
        }
    });
}

async fn do_capture(app: &AppHandle, mode: &str) -> Result<(), String> {
    let ov = overlay(app);
    let visible = ov.is_visible().unwrap_or(false);
    let recording = app.state::<AppState>().ui.lock().unwrap().recording;

    // 非紀錄模式下，畫板開著時再按一次「擷取」＝關閉畫板
    if mode == "capture" && visible && !recording {
        let _ = app.emit_to("overlay", "request-close", ());
        return Ok(());
    }
    if !has_permission(app) {
        return Ok(());
    }
    let mon = target_monitor(app, &ov).ok_or("找不到螢幕")?;
    let pos = mon.position();
    let (px, py, sf) = (pos.x as f64, pos.y as f64, mon.scale_factor());

    // 先把自己的視窗藏起來，等系統畫完再截圖
    if visible {
        let _ = ov.hide();
    }
    let home_was = hide_home(app);
    let wait = if visible || home_was {
        if cfg!(target_os = "macos") { 250 } else { 180 }
    } else {
        0
    };

    let res = tauri::async_runtime::spawn_blocking(move || {
        if wait > 0 {
            std::thread::sleep(Duration::from_millis(wait));
        }
        grab_png(px, py, sf)
    })
    .await
    .map_err(|e| e.to_string())?;

    match res {
        Ok(png) => {
            *app.state::<AppState>().shot.lock().unwrap() = Some(png);
            place_overlay(&ov, &mon);
            let (w, h) = logical_size(&mon);
            let _ = app.emit_to(
                "overlay",
                "start",
                StartPayload { mode: mode.into(), w, h, shot: true, path: None },
            );
            Ok(())
        }
        Err(e) => {
            if visible {
                let _ = ov.show();
            }
            Err(e)
        }
    }
}

fn start_blank(app: &AppHandle) {
    let ov = overlay(app);
    hide_home(app);
    let Some(mon) = target_monitor(app, &ov) else { return };
    if !ov.is_visible().unwrap_or(false) {
        place_overlay(&ov, &mon);
    }
    let (w, h) = logical_size(&mon);
    let _ = app.emit_to("overlay", "start", StartPayload { mode: "blank".into(), w, h, shot: false, path: None });
}

fn open_path(app: &AppHandle, path: String) {
    let st = app.state::<AppState>();
    if !st.overlay_ready.load(Ordering::SeqCst) {
        *st.pending_open.lock().unwrap() = Some(path);
        return;
    }
    let ov = overlay(app);
    hide_home(app);
    if let Some(mon) = target_monitor(app, &ov) {
        if !ov.is_visible().unwrap_or(false) {
            place_overlay(&ov, &mon);
        }
        let (w, h) = logical_size(&mon);
        let _ = app.emit_to("overlay", "start", StartPayload { mode: "load".into(), w, h, shot: false, path: Some(path) });
    }
}

fn pick_and_open(app: &AppHandle) {
    let a = app.clone();
    app.dialog()
        .file()
        .set_title("開啟 AlgoBoard 專案")
        .add_filter("AlgoBoard 專案", &["algoboard"])
        .pick_file(move |p| {
            if let Some(Ok(pb)) = p.map(|p| p.into_path()) {
                open_path(&a, pb.to_string_lossy().into_owned());
            }
        });
}

fn file_arg(args: &[String]) -> Option<String> {
    args.iter()
        .skip(1)
        .find(|a| a.to_lowercase().ends_with(".algoboard") && Path::new(a).exists())
        .cloned()
}

// ---------- 主視窗（需要時才建立，關掉就釋放） ----------
/// 第一次啟動回傳 true，並留下記號檔
fn first_run(app: &AppHandle) -> bool {
    let Ok(dir) = app.path().app_data_dir() else { return true };
    let mark = dir.join("welcomed");
    if mark.exists() {
        return false;
    }
    let _ = std::fs::create_dir_all(&dir);
    let _ = std::fs::write(&mark, b"1");
    true
}

fn show_home(app: &AppHandle) {
    if let Some(w) = app.get_webview_window("home") {
        let _ = w.show();
        let _ = w.unminimize();
        let _ = w.set_focus();
        return;
    }
    let _ = WebviewWindowBuilder::new(app, "home", WebviewUrl::App("home.html".into()))
        .title("AlgoBoard")
        .inner_size(440.0, 620.0)
        .resizable(false)
        .maximizable(false)
        .center()
        .focused(true)
        .build();
}

// ---------- 系統匣 ----------
fn build_tray(app: &AppHandle) -> tauri::Result<()> {
    let auto_on = app.autolaunch().is_enabled().unwrap_or(false);
    let status = MenuItem::with_id(app, "status", "AlgoBoard 待命中", false, None::<&str>)?;
    let capture = MenuItem::with_id(app, "capture", "擷取當下畫面", true, Some(SHORTCUTS[0].1))?;
    let record = MenuItem::with_id(app, "record", "開始步驟紀錄", true, Some(SHORTCUTS[1].1))?;
    let blank = MenuItem::with_id(app, "blank", "空白白板", true, Some(SHORTCUTS[2].1))?;
    let open = MenuItem::with_id(app, "open", "開啟專案…", true, None::<&str>)?;
    let home = MenuItem::with_id(app, "home", "使用說明與設定…", true, None::<&str>)?;
    let autostart = CheckMenuItem::with_id(app, "autostart", "開機時自動啟動", true, auto_on, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "結束 AlgoBoard", true, None::<&str>)?;
    let menu = Menu::with_items(
        app,
        &[
            &status,
            &PredefinedMenuItem::separator(app)?,
            &capture,
            &record,
            &blank,
            &PredefinedMenuItem::separator(app)?,
            &open,
            &home,
            &PredefinedMenuItem::separator(app)?,
            &autostart,
            &quit,
        ],
    )?;

    let mut b = TrayIconBuilder::with_id("main")
        .menu(&menu)
        .tooltip("AlgoBoard")
        .show_menu_on_left_click(true) // 左鍵、右鍵都直接跳出選單
        .on_menu_event(|app, e| menu_action(app, e.id().as_ref()));

    #[cfg(target_os = "macos")]
    {
        b = b
            .icon(tauri::image::Image::from_bytes(include_bytes!("../icons/tray-template.png"))?)
            .icon_as_template(true);
    }
    #[cfg(not(target_os = "macos"))]
    {
        if let Some(i) = app.default_window_icon() {
            b = b.icon(i.clone());
        }
    }
    b.build(app)?;
    *app.state::<AppState>().tray.lock().unwrap() = Some(TrayItems { status, record, autostart });
    Ok(())
}

fn menu_action(app: &AppHandle, id: &str) {
    match id {
        "capture" => start_capture(app.clone(), "capture"),
        "record" => start_capture(app.clone(), "record"),
        "blank" => start_blank(app),
        "open" => pick_and_open(app),
        "home" => show_home(app),
        "autostart" => {
            let al = app.autolaunch();
            let on = !al.is_enabled().unwrap_or(false);
            let _ = if on { al.enable() } else { al.disable() };
            if let Some(t) = app.state::<AppState>().tray.lock().unwrap().as_ref() {
                let _ = t.autostart.set_checked(al.is_enabled().unwrap_or(on));
            }
        }
        "quit" | "app-quit" => request_quit(app),
        _ => {}
    }
}

fn update_tray(app: &AppHandle) {
    let ui = app.state::<AppState>().ui.lock().unwrap().clone();
    if let Some(t) = app.state::<AppState>().tray.lock().unwrap().as_ref() {
        let status = if ui.recording {
            format!("● 步驟紀錄中（{} 步）", ui.steps)
        } else if ui.dirty {
            "有未儲存的標註".to_string()
        } else {
            "AlgoBoard 待命中".to_string()
        };
        let _ = t.status.set_text(status);
        let _ = t.record.set_text(if ui.recording { "擷取下一步" } else { "開始步驟紀錄" });
    }
    if let Some(tray) = app.tray_by_id("main") {
        #[cfg(target_os = "macos")]
        let _ = tray.set_title(if ui.recording { Some("REC") } else { None });
        let _ = tray.set_tooltip(Some(if ui.recording { "AlgoBoard：步驟紀錄中" } else { "AlgoBoard" }));
    }
}

fn request_quit(app: &AppHandle) {
    if !app.state::<AppState>().ui.lock().unwrap().dirty {
        app.exit(0);
        return;
    }
    let a = app.clone();
    app.dialog()
        .message("還有沒儲存的標註，結束後就會不見。")
        .title("要結束 AlgoBoard 嗎？")
        .kind(MessageDialogKind::Warning)
        .buttons(MessageDialogButtons::OkCancelCustom("仍要結束".into(), "取消".into()))
        .show(move |ok| {
            if ok {
                a.exit(0);
            }
        });
}

// ---------- 給前端呼叫的指令 ----------
#[tauri::command]
fn take_shot(state: tauri::State<AppState>) -> Response {
    Response::new(state.shot.lock().unwrap().take().unwrap_or_default())
}

#[tauri::command]
fn show_overlay(app: AppHandle) {
    let ov = overlay(&app);
    set_top(&ov, true);
    let _ = ov.show();
    let _ = ov.set_focus();
}

#[tauri::command]
fn hide_overlay(app: AppHandle) {
    let _ = overlay(&app).hide();
    #[cfg(target_os = "macos")]
    if !home_visible(&app) {
        let _ = app.hide(); // 把焦點還給原本的 App
    }
}

#[tauri::command]
fn set_overlay_top(app: AppHandle, top: bool) {
    set_top(&overlay(&app), top);
}

#[tauri::command]
fn capture_step(app: AppHandle) {
    start_capture(app, "step");
}

#[tauri::command]
fn overlay_ready(app: AppHandle) {
    let st = app.state::<AppState>();
    st.overlay_ready.store(true, Ordering::SeqCst);
    let pending = st.pending_open.lock().unwrap().take();
    if let Some(p) = pending {
        open_path(&app, p);
    }
}

#[tauri::command]
fn set_ui_state(app: AppHandle, s: UiState) {
    *app.state::<AppState>().ui.lock().unwrap() = s;
    update_tray(&app);
}

fn ensure_parent(path: &str) -> Result<(), String> {
    if let Some(dir) = Path::new(path).parent() {
        std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
async fn write_text(path: String, text: String) -> Result<(), String> {
    ensure_parent(&path)?;
    std::fs::write(&path, text).map_err(|e| e.to_string())
}

#[tauri::command]
async fn read_text(path: String) -> Result<String, String> {
    std::fs::read_to_string(&path).map_err(|e| e.to_string())
}

fn percent_decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' && i + 2 < b.len() {
            if let Ok(v) = u8::from_str_radix(std::str::from_utf8(&b[i + 1..i + 3]).unwrap_or(""), 16) {
                out.push(v);
                i += 3;
                continue;
            }
        }
        out.push(b[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// 寫入二進位檔（PNG），路徑放在 header，內容直接走原始位元組，不經過 JSON/base64。
#[tauri::command]
async fn write_binary(request: Request<'_>) -> Result<(), String> {
    let path = request
        .headers()
        .get("x-path")
        .and_then(|v| v.to_str().ok())
        .map(percent_decode)
        .ok_or("缺少檔案路徑")?;
    let InvokeBody::Raw(bytes) = request.body() else {
        return Err("資料格式錯誤".into());
    };
    ensure_parent(&path)?;
    std::fs::write(&path, bytes).map_err(|e| e.to_string())
}

#[tauri::command]
fn home_info(app: AppHandle) -> serde_json::Value {
    let list: Vec<_> = app
        .state::<AppState>()
        .shortcut_ok
        .lock()
        .unwrap()
        .iter()
        .map(|(id, accel, ok)| serde_json::json!({ "id": id, "accel": accel, "ok": ok }))
        .collect();
    serde_json::json!({
        "shortcuts": list,
        "autostart": app.autolaunch().is_enabled().unwrap_or(false),
        "version": app.package_info().version.to_string(),
    })
}

#[tauri::command]
fn set_autostart(app: AppHandle, enabled: bool) -> Result<(), String> {
    let al = app.autolaunch();
    if enabled { al.enable() } else { al.disable() }.map_err(|e| e.to_string())?;
    if let Some(t) = app.state::<AppState>().tray.lock().unwrap().as_ref() {
        let _ = t.autostart.set_checked(enabled);
    }
    Ok(())
}

#[tauri::command]
fn home_action(app: AppHandle, action: String) {
    match action.as_str() {
        "capture" => start_capture(app, "capture"),
        "record" => start_capture(app, "record"),
        "blank" => start_blank(&app),
        "open" => pick_and_open(&app),
        _ => {}
    }
}

fn main() {
    let shortcut_plugin = tauri_plugin_global_shortcut::Builder::new()
        .with_handler(|app, sc, ev| {
            if ev.state() != ShortcutState::Pressed {
                return;
            }
            for (id, accel) in SHORTCUTS {
                if accel.parse::<Shortcut>().map(|s| s.id() == sc.id()).unwrap_or(false) {
                    match id {
                        "blank" => start_blank(app),
                        "record" => start_capture(app.clone(), "record"),
                        _ => start_capture(app.clone(), "capture"),
                    }
                }
            }
        })
        .build();

    let app = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, argv, _cwd| {
            match file_arg(&argv) {
                Some(p) => open_path(app, p),
                None => show_home(app),
            }
        }))
        .plugin(tauri_plugin_dialog::init())
        .plugin(shortcut_plugin)
        .plugin(tauri_plugin_autostart::init(MacosLauncher::LaunchAgent, Some(vec!["--hidden"])))
        .manage(AppState::default())
        .invoke_handler(tauri::generate_handler![
            take_shot,
            show_overlay,
            hide_overlay,
            set_overlay_top,
            capture_step,
            overlay_ready,
            set_ui_state,
            write_text,
            read_text,
            write_binary,
            home_info,
            set_autostart,
            home_action
        ])
        .on_window_event(|w, e| {
            if w.label() == "overlay" {
                if let WindowEvent::CloseRequested { api, .. } = e {
                    api.prevent_close();
                    let _ = w.emit_to("overlay", "request-close", ());
                }
            }
        })
        .setup(|app| {
            let handle = app.handle().clone();

            #[cfg(target_os = "macos")]
            {
                // 只出現在選單列，不佔 Dock；保留編輯選單讓 ⌘C/⌘V 在文字框可用
                app.set_activation_policy(tauri::ActivationPolicy::Accessory);
                use tauri::menu::Submenu;
                let quit = MenuItem::with_id(app, "app-quit", "結束 AlgoBoard", true, Some("CmdOrCtrl+Q"))?;
                let menu = Menu::with_items(
                    app,
                    &[
                        &Submenu::with_items(app, "AlgoBoard", true, &[&quit])?,
                        &Submenu::with_items(
                            app,
                            "編輯",
                            true,
                            &[
                                &PredefinedMenuItem::cut(app, None)?,
                                &PredefinedMenuItem::copy(app, None)?,
                                &PredefinedMenuItem::paste(app, None)?,
                                &PredefinedMenuItem::select_all(app, None)?,
                            ],
                        )?,
                    ],
                )?;
                app.set_menu(menu)?;
                app.on_menu_event(|app, e| {
                    if e.id().as_ref() == "app-quit" {
                        request_quit(app);
                    }
                });
            }

            build_tray(&handle)?;

            let mut status = Vec::new();
            for (id, accel) in SHORTCUTS {
                let ok = app.global_shortcut().register(accel).is_ok();
                status.push((id.to_string(), accel.to_string(), ok));
            }
            *app.state::<AppState>().shortcut_ok.lock().unwrap() = status;

            let args: Vec<String> = std::env::args().collect();
            if let Some(p) = file_arg(&args) {
                open_path(&handle, p);
            } else if !args.iter().any(|a| a == "--hidden") && first_run(&handle) {
                // 只有第一次啟動顯示使用說明；之後只在選單列／系統匣放圖示
                show_home(&handle);
            }
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building AlgoBoard");

    app.run(|app, ev| match ev {
        // 關掉所有視窗時不要結束，留在系統匣待命
        RunEvent::ExitRequested { api, code, .. } => {
            if code.is_none() {
                api.prevent_exit();
            }
        }
        #[cfg(target_os = "macos")]
        RunEvent::Opened { urls } => {
            for u in urls {
                if let Ok(p) = u.to_file_path() {
                    open_path(app, p.to_string_lossy().into_owned());
                }
            }
        }
        #[cfg(target_os = "macos")]
        RunEvent::Reopen { .. } => show_home(app),
        _ => {}
    });
}
