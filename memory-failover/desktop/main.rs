#![cfg_attr(not(test), windows_subsystem = "windows")]
use anyhow::{Context, Result, bail, ensure};
use base64::{Engine, engine::general_purpose::STANDARD};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    env,
    os::windows::process::CommandExt,
    path::PathBuf,
    process::Command,
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicUsize, Ordering},
    },
    thread,
};
use tao::{
    dpi::{LogicalSize, PhysicalSize},
    event::{Event, WindowEvent},
    event_loop::{ControlFlow, EventLoopBuilder},
    platform::windows::{IconExtWindows, WindowBuilderExtWindows, WindowExtWindows},
    window::{Icon, Window, WindowBuilder},
};
use windows_sys::{
    Win32::{
        Foundation::HWND,
        Graphics::Gdi::{DEFAULT_GUI_FONT, GetStockObject, UpdateWindow},
        System::SystemServices::{SS_CENTER, SS_CENTERIMAGE},
        UI::WindowsAndMessaging::{
            CreateWindowExW, DestroyWindow, HWND_TOP, SWP_NOACTIVATE, SendMessageW, SetWindowPos,
            SetWindowTextW, WM_SETFONT, WS_CHILD, WS_CLIPSIBLINGS, WS_VISIBLE,
        },
    },
    core::w,
};
use wry::{NewWindowResponse, WebViewBuilder, WebViewBuilderExtWindows};
mod advanced;
mod engine;
mod hbank;
mod instance;
mod local;
mod managed_tray;
mod monitor;
mod records;
mod tray;
mod vault;

#[derive(Debug, Deserialize)]
pub struct Project {
    pub root: String,
    pub port: u16,
    pub bank: String,
    pub dir: PathBuf,
    pub clients: Vec<String>,
    pub workspace: String,
    pub project: String,
    #[serde(default)]
    pub state: String,
}
#[derive(Debug, Serialize)]
pub struct Record {
    pub id: String,
    pub session: String,
    pub at: i64,
    pub client: String,
    pub role: String,
    pub text: String,
    pub source: String,
}
#[derive(Deserialize, Default)]
#[serde(default, deny_unknown_fields)]
struct Request {
    seq: u32,
    action: String,
    bank: String,
    root: String,
    id: String,
    query: String,
    text: String,
    offset: usize,
    source: String,
    confirm: bool,
}
fn home() -> Result<PathBuf> {
    Ok(PathBuf::from(
        env::var_os("USERPROFILE").context("无法定位用户目录")?,
    ))
}
pub fn base() -> Result<PathBuf> {
    Ok(home()?.join(".memory-failover"))
}

fn local_root() -> Result<PathBuf> {
    let parent = PathBuf::from(env::var_os("LOCALAPPDATA").context("无法定位本地应用目录")?);
    ensure!(parent.is_absolute(), "本地应用目录无效");
    Ok(parent.join("Afterpage"))
}

// Check for the existing user-managed bridge without executing external tools.
fn bridge_mode() -> &'static str {
    let (Ok(dir), Ok(user)) = (base(), home()) else {
        return "missing";
    };
    let required = ["projects.json", "memory.cjs", "windows.cjs", "handoff.cjs"];
    if !required.iter().any(|file| dir.join(file).exists()) {
        return "missing";
    }
    if required.iter().all(|file| dir.join(file).is_file())
        && user.join(".local/bin/node.exe").is_file()
    {
        "ready"
    } else {
        "incomplete"
    }
}

fn bridge(bank: &str) -> Result<Value> {
    let node = home()?.join(".local/bin/node.exe");
    let out = Command::new(node)
        .current_dir(base()?)
        .args([
            "--no-warnings",
            "--input-type=commonjs",
            "-e",
            include_str!("access.cjs"),
            "--",
            bank,
        ])
        .env_remove("NODE_OPTIONS")
        .env_remove("NODE_PATH")
        .env_remove("AI_MEMORY_DATA_DIR")
        .env_remove("AI_MEMORY_CONFIG")
        .env_remove("AI_MEMORY_SERVER_URL")
        .creation_flags(0x08000000)
        .output()
        .context("无法启动本机 Node.js")?;
    ensure!(
        out.status.success(),
        "无法核对本机项目，请刷新项目列表或检查桥接安装"
    );
    serde_json::from_slice(&out.stdout).context("无法读取项目登记信息")
}

fn project(bank: &str) -> Result<Project> {
    ensure!(
        bank.len() == 35
            && bank.starts_with("mf-")
            && bank[3..].bytes().all(|b| b.is_ascii_hexdigit()),
        "请先选择已登记项目"
    );
    let p: Project = serde_json::from_value(bridge(bank)?).context("项目登记信息不完整")?;
    ensure!(
        p.bank == bank && p.port == 19077 && p.dir.parent() == Some(base()?.join("data").as_path()),
        "项目路径需要重新核对"
    );
    Ok(p)
}
fn primary(p: &Project, r: &Request, n: usize, session: bool) -> Result<Vec<Record>> {
    ensure!(p.state == "healthy", "ai-memory 当前不可读取");
    if session {
        ensure!(r.id.len() <= 64 && !r.id.is_empty(), "会话编号无效");
        records::session(p, &r.id, r.offset, n).context("无法核对该会话的项目或归属")
    } else {
        records::fetch(p, &r.query, r.offset, n).context("主库暂时未能核对项目归属或读取记录")
    }
}
const PAGE: usize = 28;
fn dispatch(r: &Request) -> Result<Value> {
    match r.action.as_str() {
        "mode" => return Ok(json!({"bridge":bridge_mode(),"managed":engine::installed()})),
        "engine-status" | "engine-read" | "engine-rescan" | "engine-pause" | "engine-resume" => {
            return engine::dispatch(r);
        }
        "local-list" | "local-save" | "local-delete" => return local::dispatch(r),
        "projects" => return bridge(""),
        "tray-status" => {
            let mut value = tray::status()?;
            value["spool"] = json!(monitor::spool().ok());
            value["at"] = json!(chrono::Local::now().timestamp_millis());
            return Ok(value);
        }
        "tray-command" => {
            if r.id == "drain" {
                ensure!(r.confirm, "请先确认回灌");
                let p = project(&r.bank)?;
                ensure!(
                    !r.root.is_empty() && r.root == p.root && p.state == "healthy",
                    "需要先核对当前项目和主库状态"
                );
                ensure!(monitor::spool()? > 0, "主库已无积压，请刷新");
            }
            return tray::command(&r.id, r.confirm);
        }
        "list" | "create" | "verify" | "restore" => {
            ensure!(
                !matches!(r.action.as_str(), "create" | "restore") || r.confirm,
                "请先确认此操作"
            );
            return vault::run(&base()?, &r.action, &r.id);
        }
        "overview" | "records" | "session" => (),
        _ => bail!("不支持的操作"),
    }
    ensure!(
        r.query.chars().count() <= 160 && r.offset <= 2_000_000,
        "请缩短关键词或缩小搜索范围"
    );
    let p = project(&r.bank)?;
    ensure!(
        !r.root.is_empty() && p.root == r.root,
        "项目登记已变化，请刷新并重新选择项目"
    );
    if r.action == "overview" {
        let mut result = monitor::inspect(&p).context("项目日志暂时不可读取")?;
        result["primary"] = json!(p.state);
        result["hindsight"] = json!(hbank::health(&p));
        result["clients"] = json!(p.clients);
        result["at"] = json!(chrono::Local::now().timestamp_millis());
        return Ok(result);
    }
    ensure!(
        matches!(p.state.as_str(), "healthy" | "down") && !p.clients.is_empty(),
        "项目权限、目录或采集策略未通过核对，已暂停两库读取"
    );
    let session = r.action == "session";
    let mut out = if session {
        primary(&p, r, PAGE + 1, true)?
    } else {
        match r.source.as_str() {
            "primary" => primary(&p, r, PAGE + 1, false)?,
            "hindsight" => hbank::fetch(&p, &r.query, r.offset, PAGE + 1)?,
            _ => bail!("请选择记忆来源"),
        }
    };
    let more = out.len() > PAGE;
    out.truncate(PAGE);
    Ok(json!({"items":out,"more":more,"offset":r.offset+out.len(),"clients":p.clients}))
}

fn answer(seq: u32, v: Result<Value>) -> String {
    let data = match v {
        Ok(value) => json!({"seq":seq,"ok":true,"data":value}),
        Err(e) => json!({"seq":seq,"ok":false,"error":e.to_string()}),
    };
    format!("window.deliver({data})")
}
fn page() -> String {
    include_str!("index.html")
        .replace(
            "<!--__AFTERPAGE_ICON__-->",
            include_str!("afterpage-app.svg"),
        )
        .replace("/*__STYLE__*/", include_str!("style.css"))
        .replace("/*__APP__*/", include_str!("app.js"))
}

fn page_navigation(html: &str) -> impl Fn(String) -> bool + 'static {
    // WebView2 reports this exact data URI to NavigationStarting for
    // NavigateToString, even though the loaded document's URL is about:blank.
    let source = format!(
        "data:text/html;charset=utf-8;base64,{}",
        STANDARD.encode(html)
    );
    move |url| url == source || url == "about:blank"
}

enum UiEvent {
    PageStarted,
    PageReady,
    Reply(String),
    Inspect,
    Measured(String),
    Timeout,
}

// Wry creates its child HWND before loading the WebView2 runtime. Keep a
// native control visible through that cold start and the first HTML layout.
struct Startup(HWND);

impl Startup {
    fn show(window: &Window) -> Result<Self> {
        let size = window.inner_size();
        // SAFETY: this STATIC belongs to our window and stays on its UI thread.
        // Its text is copied by Windows. The system owns the stock font.
        unsafe {
            let hwnd = CreateWindowExW(
                0,
                w!("STATIC"),
                w!("正在启动续页，请稍候…"),
                WS_CHILD | WS_VISIBLE | WS_CLIPSIBLINGS | SS_CENTER | SS_CENTERIMAGE,
                0,
                0,
                size.width as i32,
                size.height as i32,
                window.hwnd() as HWND,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                std::ptr::null(),
            );
            ensure!(!hwnd.is_null(), "无法显示启动提示");
            SendMessageW(
                hwnd,
                WM_SETFONT,
                GetStockObject(DEFAULT_GUI_FONT) as usize,
                1,
            );
            window.set_visible(true);
            UpdateWindow(hwnd);
            Ok(Self(hwnd))
        }
    }

    fn cover(&self, window: &Window) {
        let size = window.inner_size();
        // SAFETY: position only this child above its sibling, without activation.
        unsafe {
            SetWindowPos(
                self.0,
                HWND_TOP,
                0,
                0,
                size.width as i32,
                size.height as i32,
                SWP_NOACTIVATE,
            );
        }
    }
}

// The first project request can arrive before anything is painted. A second
// animation frame gives the renderer a paint opportunity, even if Node is slow.
const AFTER_LAYOUT: &str = r#"requestAnimationFrame(() => requestAnimationFrame(() => {
  const page = document.getElementById('page');
  if (page?.offsetWidth && page.offsetHeight && typeof window.deliver === 'function')
    window.ipc.postMessage('md-layout-ready');
}))"#;

// No user data is captured. Probe the actual webview after its normal startup
// requests, using hit testing as well as DOM counts to reject a blank overlay.
const MEASURE: &str = r#"(() => {
  const shown = el => {
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && el.contains(
      document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
  };
  const count = selector => Array.from(document.querySelectorAll(selector)).filter(shown).length;
  const named = (selector, text) => {
    const el = document.querySelector(selector);
    return !!el && shown(el) && el.textContent === text;
  };
  const logo = document.querySelector('.brand svg');
  const palette = getComputedStyle(document.documentElement);
  const ink = logo?.querySelector('#ap-ink stop:nth-child(2)');
  return {width:innerWidth,height:innerHeight,
    title:document.title === '续页 · Afterpage',
    iris:palette.getPropertyValue('--brand').trim().toLowerCase() === '#6752c7' &&
      palette.getPropertyValue('--pale').trim().toLowerCase() === '#efebfc' &&
      ink?.getAttribute('stop-color')?.toLowerCase() === '#6752c7',
    brand:named('.brand strong','续页') && named('.brand small','Afterpage'),
    logo:!!logo && shown(logo) && logo.clientWidth === 39 && logo.clientHeight === 39 &&
      !!logo.querySelector('path') && logo.getBBox().width > 0,
    managed:count('#engine-open') === 1 && count('#engine-panel') === 1,
    online:!!document.querySelector('#engine-panel') && document.querySelector('#engine-panel').textContent.includes('双库运行中'),
    local:!!document.querySelector('#local-view[data-ready="true"]') &&
      count('#local-add') === 1 && count('#local-search') === 1,
    navigation:count('#nav button[data-nav]'),cards:count('.cards .card'),
    days:document.querySelectorAll('.chart .chartcol').length,
    overview:!!document.querySelector('#nav [data-nav="home"][aria-current="page"]'),
    service:!!document.querySelector('#nav [data-nav="service"]'),
    script:typeof window.deliver === 'function'};
})()"#;

fn rendered(m: &Value) -> bool {
    let dashboard = m["navigation"] == 6
        && m["cards"] == 3
        && m["days"] == 7
        && m["overview"] == true
        && m["service"] == true;
    (dashboard || m["local"] == true)
        && m["script"] == true
        && m["title"] == true
        && m["brand"] == true
        && m["logo"] == true
        && m["iris"] == true
}

fn app(check_ui: bool) -> Result<()> {
    const TITLE: &str = "续页 · Afterpage";
    let loop_ = EventLoopBuilder::<UiEvent>::with_user_event().build();
    let logo = Icon::from_resource(1, None)?;
    let taskbar = Icon::from_resource(1, Some(PhysicalSize::new(64, 64)))?;
    let window = WindowBuilder::new()
        .with_visible(false)
        .with_focusable(!check_ui)
        .with_focused(!check_ui)
        .with_title(if check_ui {
            TITLE.to_owned()
        } else {
            format!("{TITLE}（正在启动…）")
        })
        .with_inner_size(LogicalSize::new(1200., 795.))
        .with_min_inner_size(LogicalSize::new(850., 610.))
        .with_window_icon(Some(logo))
        .with_taskbar_icon(Some(taskbar))
        .build(&loop_)?;
    if !check_ui {
        instance::mark(window.hwnd() as HWND, false)?;
    }
    let mut startup = if check_ui {
        None
    } else {
        Some(Startup::show(&window)?)
    };
    let proxy = loop_.create_proxy();
    let ready = std::sync::Once::new();
    let jobs = Arc::new(AtomicUsize::new(0));
    let lock = Arc::new(AtomicBool::new(false));
    let locked = lock.clone();
    let html = page();
    let mut context = wry::WebContext::new(Some(local_root()?.join("cache/MemoryDesk")));
    let web = WebViewBuilder::new_with_web_context(&mut context)
        // The hidden self-test keeps its normal webview inside an invisible parent.
        .with_visible(check_ui)
        .with_focused(false)
        .with_incognito(true)
        .with_devtools(false)
        .with_browser_accelerator_keys(false)
        .with_background_color((247, 247, 251, 255))
        .with_navigation_handler(page_navigation(&html))
        .with_new_window_req_handler(|_, _| NewWindowResponse::Deny)
        .with_download_started_handler(|_, _| false)
        .with_ipc_handler(move |message| {
            if !check_ui && message.body() == "md-layout-ready" {
                let _ = proxy.send_event(UiEvent::PageReady);
                return;
            }
            if message.body().len() > 112 * 1024 {
                return;
            }
            let Ok(r) = serde_json::from_str::<Request>(message.body()) else {
                return;
            };
            if message.body().len() > 4096 && r.action != "local-save" {
                return;
            }
            if check_ui
                && !matches!(
                    r.action.as_str(),
                    "mode" | "projects" | "overview" | "local-list" | "engine-status"
                )
            {
                return;
            }
            // The first request means the embedded UI has started, even if the
            // project list is slow or unavailable. Keep title changes on the UI thread.
            if !check_ui {
                ready.call_once(|| {
                    let _ = proxy.send_event(UiEvent::PageStarted);
                });
            }
            let seq = r.seq;
            let busy = || {
                let _ = proxy.send_event(UiEvent::Reply(answer(
                    seq,
                    Err(anyhow::anyhow!("后台仍有任务，请稍后重试")),
                )));
            };
            if jobs.load(Ordering::SeqCst) >= 6 {
                busy();
                return;
            }
            let heavy = matches!(
                r.action.as_str(),
                "create" | "verify" | "restore" | "tray-command" | "local-save" | "local-delete"
            );
            if heavy && lock.swap(true, Ordering::SeqCst) {
                busy();
                return;
            }
            let active = jobs.clone();
            active.fetch_add(1, Ordering::SeqCst);
            let sender = proxy.clone();
            let guard = lock.clone();
            thread::spawn(move || {
                let result = std::panic::catch_unwind(|| dispatch(&r))
                    .unwrap_or_else(|_| Err(anyhow::anyhow!("该操作未完成，请刷新后重试")));
                if heavy {
                    guard.store(false, Ordering::SeqCst)
                }
                active.fetch_sub(1, Ordering::SeqCst);
                let _ = sender.send_event(UiEvent::Reply(answer(seq, result)));
            });
        })
        .with_html(html)
        .build(&window)?;
    let inspect = loop_.create_proxy();
    let mut metrics = Value::Null;
    if let Some(label) = &startup {
        web.set_visible(true)?;
        label.cover(&window);
        let timer = inspect.clone();
        thread::spawn(move || {
            thread::sleep(std::time::Duration::from_secs(30));
            let _ = timer.send_event(UiEvent::Timeout);
        });
    } else {
        ensure!(!window.is_visible(), "自检窗口未隐藏");
        let timer = inspect.clone();
        thread::spawn(move || {
            for _ in 0..60 {
                thread::sleep(std::time::Duration::from_millis(500));
                if timer.send_event(UiEvent::Inspect).is_err() {
                    return;
                }
            }
            let _ = timer.send_event(UiEvent::Timeout);
        });
    }
    loop_.run(move |event, _, flow| {
        *flow = ControlFlow::Wait;
        match event {
            Event::WindowEvent {
                event: WindowEvent::CloseRequested,
                ..
            } => {
                if locked.load(Ordering::SeqCst) {
                    let _ = web.evaluate_script("window.keepOpen()");
                } else {
                    *flow = ControlFlow::Exit;
                }
            }
            Event::WindowEvent { event: WindowEvent::Resized(_), .. } => {
                if let Some(label) = &startup {
                    label.cover(&window);
                }
            }
            Event::UserEvent(UiEvent::PageStarted) => {
                let _ = web.evaluate_script(AFTER_LAYOUT);
            }
            Event::UserEvent(UiEvent::PageReady) => {
                if let Some(label) = startup.take() {
                    // SAFETY: take() removes the only reference to the child.
                    unsafe { DestroyWindow(label.0); }
                    window.set_title(TITLE);
                    if window.is_focused() {
                        let _ = web.focus();
                    }
                }
            }
            Event::UserEvent(UiEvent::Reply(script)) => {
                let _ = web.evaluate_script(&script);
            }
            Event::UserEvent(UiEvent::Inspect) => {
                let p = inspect.clone();
                let _ = web.evaluate_script_with_callback(MEASURE, move |report| {
                    let _ = p.send_event(UiEvent::Measured(report));
                });
            }
            Event::UserEvent(UiEvent::Measured(report)) => {
                metrics = serde_json::from_str(&report).unwrap_or(Value::Null);
                if rendered(&metrics) && window.title() == TITLE && !window.is_visible() {
                    println!("{}",json!({"version":env!("CARGO_PKG_VERSION"),"rendered":true,"metrics":metrics}));
                    *flow = ControlFlow::Exit;
                }
            }
            Event::UserEvent(UiEvent::Timeout) if !check_ui => {
                if let Some(label) = &startup {
                    window.set_title(&format!("{TITLE}（加载较慢）"));
                    // SAFETY: on the UI thread, the child is still attached.
                    unsafe {
                        SetWindowTextW(label.0, w!("界面加载超时。请稍候，或关闭窗口后重新打开。"));
                    }
                }
            }
            Event::UserEvent(UiEvent::Timeout) => {
                println!("{}",json!({"version":env!("CARGO_PKG_VERSION"),"rendered":false,"metrics":metrics}));
                *flow = ControlFlow::ExitWithCode(3);
            }
            _ => (),
        }
    })
}
// Non-interactive package check. Use the same requests as the two landing
// pages, with no webview, account data, memory text or mutating commands.
fn package_check() -> Result<Value> {
    let mode = bridge_mode();
    if mode != "ready" {
        let result = dispatch(&Request {
            action: "local-list".into(),
            ..Default::default()
        })?;
        let count = result["projects"]
            .as_array()
            .context("无法读取本地项目")?
            .len();
        return Ok(
            json!({"version":env!("CARGO_PKG_VERSION"),"mode":"local","bridge":mode,"projects":count}),
        );
    }
    let data = dispatch(&Request {
        action: "projects".into(),
        ..Default::default()
    })?;
    let rows = data.as_array().context("项目列表不可用")?;
    let first = rows.first().context("没有可检查的已登记项目")?;
    let info = dispatch(&Request {
        action: "overview".into(),
        bank: first["bank"].as_str().context("登记无效")?.into(),
        root: first["root"].as_str().context("目录无效")?.into(),
        ..Default::default()
    })?;
    let backups = dispatch(&Request {
        action: "list".into(),
        ..Default::default()
    })?;
    ensure!(
        info["days"].as_array().is_some_and(|v| v.len() == 7),
        "统计信息不完整"
    );
    Ok(
        json!({"version":env!("CARGO_PKG_VERSION"),"projects":rows.len(),"primary":info["primary"],"hindsight":info["hindsight"],
        "backups":backups["items"].as_array().context("快照列表无效")?.len()}),
    )
}

fn main() {
    match env::args().nth(1).as_deref() {
        Some("--engine") => std::process::exit(if engine::host("serve").is_ok() { 0 } else { 1 }),
        Some("--engine-enable") => {
            std::process::exit(if engine::host("enable").is_ok() { 0 } else { 1 })
        }
        Some("--engine-remove") => {
            std::process::exit(if engine::host("remove").is_ok() { 0 } else { 1 })
        }
        Some("--check-advanced") => {
            if advanced::open(true).is_err() {
                std::process::exit(1);
            }
            return;
        }
        _ => {}
    }
    if env::args_os().nth(1).as_deref() == Some(std::ffi::OsStr::new("--check-tray")) {
        match dispatch(&Request {
            action: "tray-status".into(),
            ..Default::default()
        }) {
            Ok(info) => println!("{info}"),
            Err(e) => {
                eprintln!("{e}");
                std::process::exit(1)
            }
        }
        return;
    }
    if env::args_os().nth(1).as_deref() == Some(std::ffi::OsStr::new("--check")) {
        match package_check() {
            Ok(info) => {
                println!("{info}");
                if info["mode"] != "local"
                    && (info["primary"] != "healthy" || info["hindsight"] != true)
                {
                    std::process::exit(2)
                }
            }
            Err(e) => {
                eprintln!("{e}");
                std::process::exit(1)
            }
        }
        return;
    }
    let check_ui = env::args_os().nth(1).as_deref() == Some(std::ffi::OsStr::new("--check-ui"));
    let advanced = env::args_os().nth(1).as_deref() == Some(std::ffi::OsStr::new("--advanced"));
    let _guard = if !check_ui {
        match instance::claim(advanced) {
            Ok(Some(lock)) => Some(lock),
            Ok(None) => return,
            Err(_) => std::process::exit(1),
        }
    } else {
        None
    };
    if !advanced && !check_ui && engine::installed() {
        let _ = engine::launch();
    }
    let result = if advanced {
        advanced::open(false)
    } else {
        app(check_ui)
    };
    if result.is_err() {
        if check_ui {
            eprintln!("WebView2 隐藏首屏自检启动失败");
            std::process::exit(1);
        }
        use windows_sys::Win32::UI::WindowsAndMessaging::*;
        let text: Vec<_> = "无法打开续页。请检查 Microsoft Edge WebView2 运行时是否可用，以及当前用户能否写入缓存目录。\0"
            .encode_utf16()
            .collect();
        unsafe {
            MessageBoxW(
                std::ptr::null_mut(),
                text.as_ptr(),
                w!("续页 · Afterpage"),
                MB_ICONERROR,
            );
        }
        std::process::exit(1);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn exact_embedded_html_can_load_but_other_pages_cannot() {
        let html = page();
        let allow = page_navigation(&html);
        let encoded = format!(
            "data:text/html;charset=utf-8;base64,{}",
            STANDARD.encode(&html)
        );
        assert!(allow(encoded.clone()));
        assert!(allow("about:blank".into()));
        assert!(!allow(encoded + "#other"));
        assert!(!allow(format!(
            "data:text/html;charset=utf-8;base64,{}",
            STANDARD.encode(html + " ")
        )));
        for uri in [
            "data:text/html,<body></body>",
            "file:///index.html",
            "https://example.invalid/",
            "about:blank#other",
        ] {
            assert!(!allow(uri.into()));
        }
    }
    #[test]
    fn local_window_needs_ready_controls_and_brand() {
        let mut m =
            json!({"script":true,"title":true,"brand":true,"logo":true,"iris":true,"local":true});
        assert!(rendered(&m));
        m["local"] = json!(false);
        assert!(!rendered(&m));
    }
    #[test]
    fn blank_and_partial_views_do_not_pass_startup_check() {
        let mut metrics = json!({"navigation":6,"cards":3,"days":7,"script":true,
            "overview":true,"service":true,"title":true,"brand":true,"logo":true,"iris":true});
        assert!(rendered(&metrics));
        for field in ["title", "brand", "logo", "iris"] {
            metrics[field] = json!(false);
            assert!(!rendered(&metrics));
            metrics[field] = json!(true);
        }
        metrics["cards"] = json!(0);
        assert!(!rendered(&metrics));
        assert!(!rendered(&Value::Null));
    }
    #[test]
    fn restrict_actions() {
        for a in [
            "create", "restore", "stop", "hook", "clear", "install", "claim", "delete", "session",
        ] {
            assert!(
                dispatch(&Request {
                    action: a.into(),
                    ..Default::default()
                })
                .is_err()
            )
        }
        for bank in ["", "mf-/../api.key", "C:\\test"] {
            assert!(project(bank).is_err())
        }
    }
    #[test]
    #[ignore = "requires local verified desktop QA project and live services"]
    fn live_readonly() -> Result<()> {
        let bank = "mf-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa".to_string();
        let all = bridge("")?;
        let project_root = all
            .as_array()
            .context("invalid project list")?
            .iter()
            .find(|x| x["bank"] == bank)
            .and_then(|x| x["root"].as_str())
            .context("QA project not found")?
            .to_owned();
        ensure!(
            project_root.ends_with("mf-desktop-example"),
            "QA folder changed"
        );
        let mut r = Request {
            action: "overview".into(),
            bank,
            root: format!("{project_root}-wrong"),
            ..Default::default()
        };
        assert!(dispatch(&r).unwrap_err().to_string().contains("登记已变化"));
        r.root = project_root;
        let overview = dispatch(&r)?;
        ensure!(
            overview["primary"] == "healthy" && overview["hindsight"] == true,
            "stores unavailable"
        );
        assert!(overview["receipts"].as_u64().unwrap() >= 4);
        assert!(overview["days"].as_array().unwrap().len() == 7);
        r.action = "records".into();
        for source in ["hindsight", "primary"] {
            r.source = source.into();
            for q in ["AFTERPAGE-DEMO-01", "继续之前的工作"] {
                r.query = q.into();
                let v = dispatch(&r)?;
                let hits = v["items"].as_array().unwrap();
                ensure!(!hits.is_empty(), "no hits for {source}");
                assert!(
                    hits.iter()
                        .all(|x| x["source"] == source && x["text"].as_str().unwrap().contains(q))
                );
                if source == "primary" && q == "AFTERPAGE-DEMO-01" {
                    let id = hits
                        .iter()
                        .find(|x| x["client"] == "codex")
                        .context("no Codex record")?["session"]
                        .as_str()
                        .unwrap();
                    let items = dispatch(&Request {
                        action: "session".into(),
                        id: id.into(),
                        bank: r.bank.clone(),
                        root: r.root.clone(),
                        ..Default::default()
                    })?;
                    assert!(
                        items["items"]
                            .as_array()
                            .unwrap()
                            .iter()
                            .all(|x| x["session"] == id)
                    );
                    assert!(
                        items["items"]
                            .as_array()
                            .unwrap()
                            .iter()
                            .any(|x| x["text"].as_str().unwrap().contains("563"))
                    );
                }
            }
        }
        let snaps = dispatch(&Request {
            action: "list".into(),
            ..Default::default()
        })?;
        assert!(!snaps["items"].as_array().unwrap().is_empty());
        Ok(())
    }
}
