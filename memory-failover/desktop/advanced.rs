//! The managed server uses a private, random port. Never expose its credentials
//! to WebView2, command-line arguments, the browser profile or the clipboard.
use super::*;
use std::{
    collections::BTreeMap,
    io::{BufRead, BufReader, Read, Write},
    process::Stdio,
    sync::mpsc::{SyncSender, sync_channel},
    time::Duration,
};
use wry::{
    RequestAsyncResponder,
    http::{Request, Response, Uri},
};

const START: &str = "afterpage://localhost/web";
const LIMIT: usize = 16 * 1024 * 1024;
type Pending = (Request<Vec<u8>>, RequestAsyncResponder);

fn local(uri: &Uri) -> bool {
    matches!(
        (uri.scheme_str(), uri.authority().map(|s| s.as_str())),
        (Some("afterpage"), Some("localhost"))
            | (Some("http"), Some("afterpage.localhost"))
            | (Some("https"), Some("afterpage.localhost"))
    )
}

fn error_page() -> Response<Vec<u8>> {
    Response::builder().status(503).header("Content-Type","text/html; charset=utf-8")
        .header("Cache-Control","no-store")
        .body(r#"<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>高级管理</title>
        <body style="font:16px 'Microsoft YaHei UI',sans-serif;color:#332c48;background:#f8f7fc;margin:9%">
        <h2>ai-memory 控制台暂时不可用</h2><p>请在续页中查看主库的启动状态，待服务上线后重试。</p>
        <a href="/web" style="color:#6752c7">重新连接</a></body></html>"#.as_bytes().to_owned()).unwrap()
}

#[derive(Deserialize)]
struct Reply {
    id: u64,
    status: u16,
    headers: BTreeMap<String, String>,
    body: String,
}

fn exchange(
    id: u64,
    request: Request<Vec<u8>>,
    writer: &mut impl Write,
    reader: &mut impl BufRead,
) -> Result<Response<Vec<u8>>> {
    let uri = request.uri();
    ensure!(local(uri) && request.body().len() <= LIMIT, "拒绝跨站请求");
    let mut headers = BTreeMap::new();
    for key in [
        "accept",
        "content-type",
        "origin",
        "referer",
        "if-none-match",
        "accept-language",
        "x-requested-with",
        "hx-request",
        "hx-target",
        "hx-current-url",
    ] {
        if let Some(value) = request.headers().get(key) {
            headers.insert(key, value.to_str()?);
        }
    }
    let path = uri.path_and_query().context("无效路径")?.as_str();
    let req = json!({"id":id,"method":request.method().as_str(),"path":path,"headers":headers,
        "body":STANDARD.encode(request.body())});
    serde_json::to_writer(&mut *writer, &req)?;
    writer.write_all(b"\n")?;
    writer.flush()?;
    let mut line = Vec::new();
    reader
        .take((LIMIT as u64) * 2)
        .read_until(b'\n', &mut line)?;
    let reply: Reply = serde_json::from_slice(&line)?;
    ensure!(
        reply.id == id && (200..=599).contains(&reply.status),
        "无效响应"
    );
    if reply.status >= 400 && path == "/web" {
        return Ok(error_page());
    }
    let mut response=Response::builder().status(reply.status)
        .header("Cache-Control","no-store").header("Referrer-Policy","no-referrer")
        .header("X-Content-Type-Options","nosniff")
        .header("Content-Security-Policy","default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'; frame-src 'none'; frame-ancestors 'none'; form-action 'self'; base-uri 'self'; object-src 'none'");
    for (name, value) in reply.headers {
        match name.to_ascii_lowercase().as_str() {
            "content-type" | "content-language" | "content-disposition" | "vary" => {
                response = response.header(name, value)
            }
            "location"
                if value.starts_with('/') && !value.starts_with("//") && !value.contains('\\') =>
            {
                response = response.header("Location", value)
            }
            _ => {}
        }
    }
    let bytes = STANDARD.decode(reply.body)?;
    ensure!(bytes.len() <= LIMIT, "响应过大");
    Ok(response.body(bytes)?)
}
fn worker() -> Result<SyncSender<Pending>> {
    let mut child = engine::command("console")?
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()?;
    let mut output = child.stdin.take().context("无法连接主库")?;
    let mut input = BufReader::new(child.stdout.take().context("无法读取主库")?);
    let (tx, rx) = sync_channel::<Pending>(64);
    thread::spawn(move || {
        for (idx, (req, responder)) in rx.into_iter().enumerate() {
            let result = exchange(idx as u64 + 1, req, &mut output, &mut input);
            responder.respond(result.unwrap_or_else(|_| error_page()));
        }
        drop(output);
        let _ = child.wait();
    });
    Ok(tx)
}

pub(super) fn open(check: bool) -> Result<()> {
    ensure!(
        engine::installed(),
        "本机已有独立桥接，请在原生托盘中打开高级管理"
    );
    let proxy = worker()?;
    let events = EventLoopBuilder::<UiEvent>::with_user_event().build();
    let window = WindowBuilder::new()
        .with_visible(false)
        .with_focusable(!check)
        .with_focused(!check)
        .with_title("ai-memory 控制台 · 高级管理")
        .with_inner_size(LogicalSize::new(1250., 790.))
        .with_min_inner_size(LogicalSize::new(850., 610.))
        .with_window_icon(Some(Icon::from_resource(1, None)?))
        .build(&events)?;
    if !check {
        instance::mark(window.hwnd() as HWND, true)?
    }
    let mut context = wry::WebContext::new(Some(local_root()?.join("cache/Advanced")));
    let web = WebViewBuilder::new_with_web_context(&mut context)
        .with_incognito(true)
        .with_focused(false)
        .with_devtools(false)
        .with_asynchronous_custom_protocol("afterpage".into(), move |_, req, res| {
            if let Err(err) = proxy.try_send((req, res)) {
                use std::sync::mpsc::TrySendError::*;
                let (Full((_, res)) | Disconnected((_, res))) = err;
                res.respond(error_page());
            }
        })
        .with_navigation_handler(|url| {
            url == "about:blank" || url.parse::<Uri>().is_ok_and(|uri| local(&uri))
        })
        .with_new_window_req_handler(|_, _| NewWindowResponse::Deny)
        .with_download_started_handler(|_, _| false)
        .with_url(START)
        .build(&window)?;
    if check {
        ensure!(!window.is_visible(), "诊断窗口未隐藏");
        let tick = events.create_proxy();
        thread::spawn(move || {
            for _ in 0..65 {
                thread::sleep(Duration::from_millis(500));
                if tick.send_event(UiEvent::Inspect).is_err() {
                    return;
                }
            }
            let _ = tick.send_event(UiEvent::Timeout);
        });
    } else {
        window.set_visible(true);
    }
    let proxy = events.create_proxy();
    events.run(move |event, _, flow| {
        *flow = ControlFlow::Wait;
        match event {
            Event::WindowEvent {
                event: WindowEvent::CloseRequested,
                ..
            } => *flow = ControlFlow::Exit,
            Event::UserEvent(UiEvent::Inspect) if check => {
                let send = proxy.clone();
                let _ = web.evaluate_script_with_callback(
                    r#"(() => ({
                  native: !!document.querySelector('#app-navigation,.app-brand'),
                  main: !!document.querySelector('#main-content,.project-card'),
                  styled: document.styleSheets.length>0,
                  loaded: document.readyState==='complete',
                  root: location.pathname==='/web',
                  error: document.title==='高级管理'
                }))()"#,
                    move |s| {
                        let _ = send.send_event(UiEvent::Measured(s));
                    },
                );
            }
            Event::UserEvent(UiEvent::Measured(report)) => {
                let v: Value = serde_json::from_str(&report).unwrap_or_default();
                if v["loaded"] == true && (v["native"] == true || v["error"] == true) {
                    println!("{}", v);
                    *flow = ControlFlow::ExitWithCode(
                        if v["native"] == true
                            && v["main"] == true
                            && v["styled"] == true
                            && v["root"] == true
                        {
                            0
                        } else {
                            4
                        },
                    );
                }
            }
            Event::UserEvent(UiEvent::Timeout) => *flow = ControlFlow::ExitWithCode(3),
            _ => {}
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn private_console_origin_only() {
        for url in [
            START,
            "http://afterpage.localhost/web/health",
            "https://afterpage.localhost/web/docs",
        ] {
            assert!(local(&url.parse().unwrap()));
        }
        for url in [
            "http://afterpage.localhost:9534/web",
            "http://afterpage.localhost.other/web",
            "afterpage://foreign/web",
            "http://127.0.0.1/web",
            "http://x@afterpage.localhost/web",
        ] {
            assert!(!local(&url.parse().unwrap()));
        }
    }
}
