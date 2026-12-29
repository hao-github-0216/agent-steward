use crate::{
    apply_autostart,
    i18n::Lang,
    mark_done, open_browser,
    paths::{
        parse_ttyd_pid, process_executable, quiet_command, read_settings, same_executable,
        signal_process, Paths,
    },
    refresh_menu, set_status, show_error, takeover, updater, Desktop, Status,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    collections::{HashSet, VecDeque},
    env,
    ffi::OsStr,
    fs::{self, OpenOptions},
    io::{self, BufRead, BufReader, Read, Write},
    net::{Ipv4Addr, SocketAddr, TcpStream},
    path::PathBuf,
    process::{Child, Command, Stdio},
    sync::{
        atomic::Ordering,
        mpsc::{self, Receiver, Sender},
        Arc, Mutex,
    },
    thread,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use tauri::AppHandle;
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
use tauri_plugin_notification::{NotificationExt, PermissionState};

const LOG_LIMIT: u64 = 5 * 1024 * 1024;
const BACKOFF: [u64; 5] = [1, 2, 5, 10, 30];

#[derive(Clone)]
pub struct Logger {
    directory: PathBuf,
    lock: Arc<Mutex<()>>,
}
impl Logger {
    pub fn new(directory: PathBuf) -> Self {
        Self {
            directory,
            lock: Arc::new(Mutex::new(())),
        }
    }
    pub fn write(&self, filename: &str, message: &str) {
        let _guard = self.lock.lock().unwrap();
        let result = (|| -> io::Result<()> {
            fs::create_dir_all(&self.directory)?;
            let path = self.directory.join(filename);
            let timestamp = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_secs();
            let line = format!("[{timestamp}] {message}\n");
            if fs::metadata(&path).is_ok_and(|meta| meta.len() + line.len() as u64 > LOG_LIMIT) {
                let previous = self.directory.join(format!("{filename}.1"));
                match fs::remove_file(&previous) {
                    Ok(()) => (),
                    Err(error) if error.kind() == io::ErrorKind::NotFound => (),
                    Err(error) => return Err(error),
                }
                fs::rename(&path, previous)?;
            }
            OpenOptions::new()
                .create(true)
                .append(true)
                .open(path)?
                .write_all(line.as_bytes())
        })();
        if let Err(error) = result {
            eprintln!("desktop log: {error}");
        }
    }
}

#[derive(Debug, Deserialize, Serialize, PartialEq)]
#[serde(tag = "cmd", rename_all = "lowercase")]
pub enum DesktopSignal {
    Notify {
        title: String,
        body: String,
        #[serde(default)]
        project: Option<String>,
    },
    Update {
        #[serde(default)]
        apply: bool,
    },
    Autostart {
        on: Option<bool>,
    },
    Lang {
        lang: Option<String>,
    },
    Setup {
        ok: bool,
        #[serde(default)]
        notes: Vec<String>,
    },
}
pub fn parse_signal(line: &str) -> Option<DesktopSignal> {
    serde_json::from_str(line.strip_prefix("@@desktop ")?).ok()
}

pub enum Control {
    Quit,
    Restart,
    StopForUpdate(Sender<()>),
    ResumeAfterUpdate(Sender<()>),
    Autostart(bool),
    Signal(DesktopSignal),
    OutputClosed,
}

#[derive(Default)]
pub struct RestartPolicy {
    failures: VecDeque<Duration>,
    attempts: usize,
}
impl RestartPolicy {
    pub fn failed(&mut self, now: Duration) -> Option<Duration> {
        while self
            .failures
            .front()
            .is_some_and(|at| now.saturating_sub(*at) > Duration::from_secs(120))
        {
            self.failures.pop_front();
        }
        self.failures.push_back(now);
        let delay = Duration::from_secs(BACKOFF[self.attempts.min(BACKOFF.len() - 1)]);
        self.attempts += 1;
        (self.failures.len() < 5).then_some(delay)
    }
}

fn capture(
    reader: impl Read + Send + 'static,
    filename: &'static str,
    log: Logger,
    sender: Sender<Control>,
) {
    thread::spawn(move || {
        for line in BufReader::new(reader).lines() {
            match line {
                Ok(line) if line.starts_with("@@desktop ") => {
                    if let Some(signal) = parse_signal(&line) {
                        let _ = sender.send(Control::Signal(signal));
                    } else {
                        log.write("desktop.log", &format!("invalid desktop message: {line}"));
                    }
                }
                Ok(line) => log.write(filename, &line),
                Err(error) => {
                    log.write("desktop.log", &format!("read {filename}: {error}"));
                    break;
                }
            }
        }
        let _ = sender.send(Control::OutputClosed);
    });
}

struct Service {
    script: &'static str,
    stdout_log: &'static str,
    stderr_log: &'static str,
    child: Option<Child>,
    started: Instant,
    next_start: Instant,
    policy: RestartPolicy,
    stopped: bool,
}
impl Service {
    fn new(script: &'static str, stdout_log: &'static str, stderr_log: &'static str) -> Self {
        Self {
            script,
            stdout_log,
            stderr_log,
            child: None,
            started: Instant::now(),
            next_start: Instant::now(),
            policy: RestartPolicy::default(),
            stopped: false,
        }
    }
    fn failed(&mut self, desktop: &Desktop, epoch: Instant) {
        match self.policy.failed(epoch.elapsed()) {
            Some(delay) => {
                self.next_start = Instant::now() + delay;
                desktop.log.write(
                    "desktop.log",
                    &format!("{}: restart in {}s", self.script, delay.as_secs()),
                );
            }
            None => {
                self.stopped = true;
                desktop.log.write(
                    "desktop.log",
                    &format!(
                        "{}: 5 failures within 120s; automatic restarts stopped",
                        self.script
                    ),
                );
            }
        }
    }
    fn launch(&mut self, desktop: &Desktop, epoch: Instant) {
        if self.child.is_some() || self.stopped || Instant::now() < self.next_start {
            return;
        }
        let result = desktop
            .paths
            .node_command(self.script, &desktop.token)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn();
        match result {
            Ok(mut child) => {
                desktop.log.write(
                    "desktop.log",
                    &format!("started {} pid={}", self.script, child.id()),
                );
                capture(
                    child.stdout.take().unwrap(),
                    self.stdout_log,
                    desktop.log.clone(),
                    desktop.control.clone(),
                );
                capture(
                    child.stderr.take().unwrap(),
                    self.stderr_log,
                    desktop.log.clone(),
                    desktop.control.clone(),
                );
                self.started = Instant::now();
                self.child = Some(child);
            }
            Err(error) => {
                desktop
                    .log
                    .write("desktop.log", &format!("start {}: {error}", self.script));
                self.failed(desktop, epoch);
            }
        }
    }
    fn poll(&mut self, desktop: &Desktop, epoch: Instant) {
        let Some(child) = self.child.as_mut() else {
            return;
        };
        match child.try_wait() {
            Ok(None) => {
                if self.started.elapsed() > Duration::from_secs(120) {
                    self.policy = RestartPolicy::default();
                }
            }
            result => {
                desktop.log.write(
                    "desktop.log",
                    &format!("{} exited: {result:?}", self.script),
                );
                if result.is_err() {
                    let _ = child.kill();
                    let _ = child.wait();
                }
                self.child = None;
                if self.script == "terminal-runner.ts" {
                    cleanup_ttyd(&desktop.paths, &desktop.log, true);
                }
                self.failed(desktop, epoch);
            }
        }
    }
    fn reset(&mut self) {
        self.policy = RestartPolicy::default();
        self.stopped = false;
        self.next_start = Instant::now();
    }
}

fn stop_services(services: &mut [Service], desktop: &Desktop) {
    for service in services.iter_mut() {
        if let Some(child) = service.child.as_mut() {
            drop(child.stdin.take());
        }
    }
    let deadline = Instant::now() + Duration::from_secs(3);
    loop {
        let mut running = false;
        for service in services.iter_mut() {
            if let Some(child) = service.child.as_mut() {
                match child.try_wait() {
                    Ok(Some(_)) => service.child = None,
                    _ => running = true,
                }
            }
        }
        if !running || Instant::now() >= deadline {
            break;
        }
        thread::sleep(Duration::from_millis(25));
    }
    for service in services.iter_mut() {
        if let Some(mut child) = service.child.take() {
            desktop.log.write(
                "desktop.log",
                &format!("forcing {} pid={} to stop", service.script, child.id()),
            );
            let _ = child.kill();
            let _ = child.wait();
        }
    }
    if services
        .iter()
        .any(|service| service.script == "terminal-runner.ts")
    {
        cleanup_ttyd(&desktop.paths, &desktop.log, true);
    }
}

pub fn cleanup_ttyd(paths: &Paths, log: &Logger, force: bool) {
    let file = paths.data.join("run/ttyd.pid");
    let Some(record) = fs::read_to_string(&file)
        .ok()
        .and_then(|text| parse_ttyd_pid(&text))
    else {
        return;
    };
    if !same_executable(&record.exe, &paths.ttyd) {
        log.write(
            "desktop.log",
            "ttyd.pid belongs to another executable; left untouched",
        );
        return;
    }
    let matching =
        || process_executable(record.pid).is_some_and(|exe| same_executable(&exe, &paths.ttyd));
    if !matching() {
        log.write(
            "desktop.log",
            "ttyd.pid is stale or its process executable does not match; left untouched",
        );
        return;
    }
    log.write(
        "desktop.log",
        &format!("stopping leftover bundled ttyd pid={}", record.pid),
    );
    if let Err(error) = signal_process(record.pid, force) {
        log.write("desktop.log", &format!("stop ttyd: {error}"));
        return;
    }
    if !force {
        let deadline = Instant::now() + Duration::from_millis(500);
        while matching() && Instant::now() < deadline {
            thread::sleep(Duration::from_millis(20));
        }
        if matching() {
            let _ = signal_process(record.pid, true);
        }
    }
    let _ = fs::remove_file(file);
}

pub struct HttpReply {
    pub status: u16,
    pub json: Value,
}
pub fn request(
    port: u16,
    method: &str,
    path: &str,
    token: Option<&str>,
    body: Option<&str>,
) -> io::Result<HttpReply> {
    request_before(port, method, path, token, body, None)
}

pub fn request_with_timeout(
    port: u16,
    method: &str,
    path: &str,
    token: Option<&str>,
    body: Option<&str>,
    timeout: Duration,
) -> io::Result<HttpReply> {
    request_before(
        port,
        method,
        path,
        token,
        body,
        Some(Instant::now() + timeout),
    )
}

fn request_timeout(deadline: Option<Instant>, limit: Duration) -> io::Result<Duration> {
    let timeout = deadline
        .map(|deadline| {
            deadline
                .saturating_duration_since(Instant::now())
                .min(limit)
        })
        .unwrap_or(limit);
    if timeout.is_zero() {
        Err(io::Error::new(
            io::ErrorKind::TimedOut,
            "HTTP request timed out",
        ))
    } else {
        Ok(timeout)
    }
}

fn request_before(
    port: u16,
    method: &str,
    path: &str,
    token: Option<&str>,
    body: Option<&str>,
    deadline: Option<Instant>,
) -> io::Result<HttpReply> {
    let address = SocketAddr::from((Ipv4Addr::LOCALHOST, port));
    // 連線失敗(沒有程式在聽)和連上後回應不對分開回報:連線失敗一律標成 NotConnected。
    // Windows 連到沒人聽的本機連接埠時會先重試約 2 秒才回「拒絕」,0.5 秒內看到的是逾時。
    let mut socket = TcpStream::connect_timeout(
        &address,
        request_timeout(deadline, Duration::from_millis(500))?,
    )
    .map_err(|error| io::Error::new(io::ErrorKind::NotConnected, error))?;
    socket.set_write_timeout(Some(request_timeout(deadline, Duration::from_secs(1))?))?;
    let body = body.unwrap_or("");
    let mut headers = format!("{method} {path} HTTP/1.0\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: {}\r\n", body.len());
    if let Some(token) = token {
        headers.push_str(&format!("x-steward-desktop: {token}\r\n"));
    }
    socket.write_all(format!("{headers}\r\n{body}").as_bytes())?;
    let mut socket = socket.take(256 * 1024);
    let mut bytes = Vec::new();
    let mut buffer = [0_u8; 4096];
    loop {
        socket
            .get_ref()
            .set_read_timeout(Some(request_timeout(deadline, Duration::from_secs(1))?))?;
        let count = socket.read(&mut buffer)?;
        if count == 0 {
            break;
        }
        bytes.extend_from_slice(&buffer[..count]);
    }
    let response = String::from_utf8(bytes)
        .map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error))?;
    let (headers, body) = response
        .split_once("\r\n\r\n")
        .ok_or_else(|| io::Error::other("not an HTTP response"))?;
    let status = headers
        .split_whitespace()
        .nth(1)
        .and_then(|text| text.parse().ok())
        .ok_or_else(|| io::Error::other("invalid HTTP status"))?;
    Ok(HttpReply {
        status,
        json: serde_json::from_str(body).unwrap_or(Value::Null),
    })
}

#[derive(Debug, PartialEq)]
enum Health {
    Absent,
    Desktop,
    Occupied,
}
fn health(port: u16) -> Health {
    match request(port, "GET", "/api/health", None, None) {
        Ok(reply)
            if reply.status == 200
                && reply.json["ok"] == true
                && reply.json["mode"] == "desktop" =>
        {
            Health::Desktop
        }
        Ok(_) => Health::Occupied,
        Err(error) if error.kind() == io::ErrorKind::NotConnected => Health::Absent,
        Err(_) => Health::Occupied,
    }
}
fn port_open(port: u16) -> bool {
    TcpStream::connect_timeout(
        &SocketAddr::from((Ipv4Addr::LOCALHOST, port)),
        Duration::from_millis(300),
    )
    .is_ok()
}

#[derive(Debug, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
struct PortSelection {
    port: u16,
    terminal_port: u16,
    changed: bool,
    conflict: Option<u16>,
}

fn parse_ports_output(output: &[u8]) -> io::Result<PortSelection> {
    let selection: PortSelection = serde_json::from_slice(output)
        .map_err(|_| io::Error::new(io::ErrorKind::InvalidData, "invalid ports.ts output"))?;
    if selection.port == 0
        || selection.terminal_port == 0
        || selection.conflict == Some(0)
        || (selection.changed && selection.conflict.is_some())
    {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "invalid ports.ts selection",
        ));
    }
    Ok(selection)
}

fn ports_command(
    paths: &Paths,
    token: &str,
    external_port: Option<&OsStr>,
    external_terminal_port: Option<&OsStr>,
) -> Option<Command> {
    if external_port.is_some() || external_terminal_port.is_some() {
        return None;
    }
    let mut command = paths.node_command("ports.ts", token);
    command
        .env_remove("STEWARD_PORT")
        .env_remove("STEWARD_TERMINAL_PORT");
    Some(command)
}

fn run_ports_command(mut command: Command, timeout: Duration) -> io::Result<PortSelection> {
    let deadline = Instant::now() + timeout;
    let mut child = command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()?;
    let stdout = child.stdout.take().unwrap();
    let (tx, rx) = mpsc::channel();
    thread::spawn(move || {
        let mut output = Vec::new();
        let result = stdout
            .take(64 * 1024)
            .read_to_end(&mut output)
            .map(|_| output);
        let _ = tx.send(result);
    });
    let result = (|| loop {
        if let Some(status) = child.try_wait()? {
            if !status.success() {
                return Err(io::Error::other("ports.ts exited unsuccessfully"));
            }
            let output = rx
                .recv_timeout(deadline.saturating_duration_since(Instant::now()))
                .map_err(|_| {
                    io::Error::new(io::ErrorKind::TimedOut, "ports.ts output timed out")
                })??;
            return parse_ports_output(&output);
        }
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return Err(io::Error::new(
                io::ErrorKind::TimedOut,
                "ports.ts exceeded its timeout",
            ));
        }
        thread::sleep(remaining.min(Duration::from_millis(20)));
    })();
    if result.is_err() {
        let _ = child.kill();
    }
    let _ = child.wait();
    result
}

fn resolve_account_ports(desktop: &Desktop) -> Option<u16> {
    let external_port = env::var_os("STEWARD_PORT");
    let external_terminal_port = env::var_os("STEWARD_TERMINAL_PORT");
    let command = ports_command(
        &desktop.paths,
        &desktop.token,
        external_port.as_deref(),
        external_terminal_port.as_deref(),
    )?;
    if !(port_open(desktop.paths.port())
        || cfg!(windows) && port_open(desktop.paths.terminal_port()))
    {
        return None;
    }
    match run_ports_command(command, Duration::from_secs(15)) {
        Ok(selection) => {
            if let Some(port) = selection.conflict {
                return Some(port);
            }
            // 自動換埠或使用者改過設定檔,都改用設定檔裡的埠
            if selection.port != desktop.paths.port()
                || selection.terminal_port != desktop.paths.terminal_port()
            {
                desktop
                    .paths
                    .update_ports(selection.port, selection.terminal_port);
                desktop.log.write(
                    "desktop.log",
                    &format!(
                        "ports changed to {} / {}",
                        selection.port, selection.terminal_port
                    ),
                );
            }
        }
        Err(error) => desktop.log.write(
            "desktop.log",
            &format!("ports.ts: {error}; keeping current ports"),
        ),
    }
    None
}

fn preflight_conflict(paths: &Paths) -> Option<u16> {
    occupied_port(paths, health(paths.port()))
}

fn occupied_port(paths: &Paths, main_health: Health) -> Option<u16> {
    if main_health != Health::Absent {
        Some(paths.port())
    } else if cfg!(windows) && port_open(paths.terminal_port()) {
        Some(paths.terminal_port())
    } else {
        None
    }
}

fn run_setup(desktop: &Desktop) -> bool {
    let result = desktop
        .paths
        .node_command("desktop-setup.ts", &desktop.token)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn();
    let mut child = match result {
        Ok(child) => child,
        Err(error) => {
            desktop
                .log
                .write("desktop.log", &format!("desktop-setup: {error}"));
            return false;
        }
    };
    let (tx, rx) = mpsc::channel();
    capture(
        child.stdout.take().unwrap(),
        "desktop.log",
        desktop.log.clone(),
        tx.clone(),
    );
    capture(
        child.stderr.take().unwrap(),
        "desktop.log",
        desktop.log.clone(),
        tx,
    );
    let deadline = Instant::now() + Duration::from_secs(60);
    let mut last_setup = None;
    let mut exited = None;
    let mut closed = 0;
    let mut drain_until = deadline;
    loop {
        while let Ok(message) = rx.try_recv() {
            match message {
                Control::Signal(signal @ DesktopSignal::Setup { .. }) => last_setup = Some(signal),
                Control::OutputClosed => closed += 1,
                _ => (),
            }
        }
        if exited.is_none() {
            match child.try_wait() {
                Ok(Some(status)) => {
                    exited = Some(status.success());
                    drain_until = Instant::now() + Duration::from_millis(250);
                }
                Ok(None) => (),
                Err(error) => {
                    desktop
                        .log
                        .write("desktop.log", &format!("desktop-setup wait: {error}"));
                    break;
                }
            }
        }
        if exited.is_some() && (closed == 2 || Instant::now() >= drain_until) {
            break;
        }
        if desktop.stopping.load(Ordering::SeqCst) || Instant::now() >= deadline {
            break;
        }
        thread::sleep(Duration::from_millis(20));
    }
    if exited.is_none() {
        let _ = child.kill();
        let _ = child.wait();
        desktop
            .log
            .write("desktop.log", "desktop-setup cancelled or exceeded 60s");
    }
    if let Some(ref signal) = last_setup {
        desktop.log.write(
            "desktop.log",
            &format!("@@desktop {}", serde_json::to_string(signal).unwrap()),
        );
    } else {
        desktop.log.write(
            "desktop.log",
            "desktop-setup did not return a setup message",
        );
    }
    exited == Some(true) && matches!(last_setup, Some(DesktopSignal::Setup { ok: true, .. }))
}

fn handle_signal(app: &AppHandle, desktop: &Arc<Desktop>, signal: DesktopSignal) {
    if matches!(&signal, DesktopSignal::Notify { .. }) {
        desktop.log.write("desktop.log", "desktop message: notify");
    } else {
        desktop
            .log
            .write("desktop.log", &format!("desktop message: {signal:?}"));
    }
    match signal {
        DesktopSignal::Notify {
            title,
            body,
            project,
        } => {
            if desktop.notification_denied.load(Ordering::SeqCst) {
                return;
            }
            let permission = app.notification().permission_state().and_then(|state| {
                if matches!(
                    state,
                    PermissionState::Prompt | PermissionState::PromptWithRationale
                ) {
                    app.notification().request_permission()
                } else {
                    Ok(state)
                }
            });
            if !matches!(permission, Ok(PermissionState::Granted)) {
                desktop.notification_denied.store(true, Ordering::SeqCst);
                desktop
                    .log
                    .write("desktop.log", "notification permission denied");
                return;
            }
            if app
                .notification()
                .builder()
                .title(&title)
                .body(&body)
                .show()
                .is_err()
            {
                desktop.log.write("desktop.log", "notification show failed");
            }
            if let Some(project) = project {
                desktop.view.lock().unwrap().last_project = Some(project);
                if let Err(error) = refresh_menu(app, desktop) {
                    desktop.log.write("desktop.log", &format!("menu: {error}"));
                }
            }
        }
        DesktopSignal::Update { apply } => {
            if apply {
                updater::request_apply(app, desktop);
            } else {
                updater::request_check(app, desktop, updater::CheckMode::Manual);
            }
        }
        DesktopSignal::Autostart { on } => {
            let on = on
                .or_else(|| read_settings(&desktop.paths.data)["desktop"]["autostart"].as_bool())
                .unwrap_or(true);
            apply_autostart(app, desktop, on);
        }
        DesktopSignal::Lang { lang } => {
            let settings = lang
                .map(|lang| serde_json::json!({"ui":{"lang":lang}}))
                .unwrap_or_else(|| read_settings(&desktop.paths.data));
            desktop.view.lock().unwrap().lang =
                Lang::detect(&settings, sys_locale::get_locale().as_deref());
            if let Err(error) = refresh_menu(app, desktop) {
                desktop.log.write("desktop.log", &format!("menu: {error}"));
            }
        }
        DesktopSignal::Setup { ok, .. } => {
            desktop.view.lock().unwrap().setup_failed = !ok;
            if let Err(error) = refresh_menu(app, desktop) {
                desktop.log.write("desktop.log", &format!("menu: {error}"));
            }
        }
    }
}

fn occupied(
    app: &AppHandle,
    desktop: &Desktop,
    services: &mut [Service],
    port: u16,
    shown: &mut HashSet<u16>,
    other_account: bool,
) {
    stop_services(services, desktop);
    set_status(
        app,
        desktop,
        if other_account {
            Status::OccupiedByOtherAccount(port)
        } else {
            Status::Occupied(port)
        },
    );
    if shown.insert(port) {
        let lang = desktop.view.lock().unwrap().lang;
        app.dialog()
            .message(lang.port(
                if other_account {
                    "occupied_other_detail"
                } else {
                    "occupied_detail"
                },
                port,
            ))
            .title(lang.text("name"))
            .kind(MessageDialogKind::Warning)
            .buttons(MessageDialogButtons::OkCustom(lang.text("ok").into()))
            .show(|_| {});
    }
}

fn herdr_executables() -> Vec<PathBuf> {
    #[cfg(windows)]
    {
        let output = quiet_command("powershell.exe")
            .args(["-NoProfile", "-NonInteractive", "-Command", "ConvertTo-Json -Compress -InputObject @(Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath } | ForEach-Object { $_.ExecutablePath })"])
            .output();
        output
            .ok()
            .filter(|output| output.status.success())
            .and_then(|output| serde_json::from_slice::<Vec<PathBuf>>(&output.stdout).ok())
            .unwrap_or_default()
    }
    #[cfg(not(windows))]
    {
        let Ok(output) = quiet_command("ps").args(["-axo", "pid="]).output() else {
            return Vec::new();
        };
        String::from_utf8_lossy(&output.stdout)
            .split_whitespace()
            .filter_map(|pid| pid.parse().ok())
            .filter_map(process_executable)
            .collect()
    }
}

pub fn herdr_in_app(paths: &Paths) -> bool {
    herdr_executables()
        .iter()
        .any(|exe| same_executable(exe, &paths.herdr))
}

pub fn herdr_running(desktop: &Desktop) -> bool {
    let output = desktop
        .paths
        .command(&desktop.paths.herdr, &desktop.token)
        .args(["status", "server", "--json"])
        .output();
    if let Some(running) = output
        .ok()
        .filter(|output| output.status.success())
        .and_then(|output| serde_json::from_slice::<Value>(&output.stdout).ok())
        .and_then(|status| status["running"].as_bool())
    {
        return running;
    }
    herdr_executables().iter().any(|exe| {
        exe.file_name()
            .and_then(|name| name.to_str())
            .is_some_and(|name| {
                name.eq_ignore_ascii_case("herdr") || name.eq_ignore_ascii_case("herdr.exe")
            })
    })
}

pub fn stop_herdr(desktop: &Desktop) {
    let result = desktop
        .paths
        .command(&desktop.paths.herdr, &desktop.token)
        .args(["server", "stop"])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn();
    if let Ok(mut child) = result {
        let deadline = Instant::now() + Duration::from_secs(3);
        while matches!(child.try_wait(), Ok(None)) && Instant::now() < deadline {
            thread::sleep(Duration::from_millis(25));
        }
        if matches!(child.try_wait(), Ok(None)) {
            let _ = child.kill();
        }
        let result = child.wait();
        desktop
            .log
            .write("desktop.log", &format!("herdr server stop: {result:?}"));
    } else {
        desktop
            .log
            .write("desktop.log", "could not run herdr server stop");
    }
}

pub fn start(
    app: AppHandle,
    desktop: Arc<Desktop>,
    receiver: Receiver<Control>,
    mut open_on_health: bool,
) {
    thread::spawn(move || {
        desktop.log.write("desktop.log", "App starting");
        cleanup_ttyd(&desktop.paths, &desktop.log, false);
        let lang = desktop.view.lock().unwrap().lang;
        match takeover::take_over(&app, &desktop.paths, lang, &desktop.log) {
            Ok(true) => (),
            Ok(false) => {
                mark_done(&desktop);
                app.exit(0);
                return;
            }
            Err(error) => {
                show_error(&app, &desktop, &format!("takeover: {error}"));
                mark_done(&desktop);
                app.exit(1);
                return;
            }
        }
        let mut account_conflict = resolve_account_ports(&desktop);
        let setup_ok = run_setup(&desktop);
        desktop.view.lock().unwrap().setup_failed = !setup_ok;
        updater::check_herdr_version(&app, &desktop);
        let autostart = read_settings(&desktop.paths.data)["desktop"]["autostart"]
            .as_bool()
            .unwrap_or(true);
        if !desktop.stopping.load(Ordering::SeqCst) {
            apply_autostart(&app, &desktop, autostart);
        }
        let mut services = [
            Service::new("main.ts", "steward.log", "steward.err.log"),
            Service::new("terminal-runner.ts", "terminal.log", "terminal.err.log"),
        ];
        let epoch = Instant::now();
        let mut blocked = false;
        let mut update_paused = false;
        let mut preflight = true;
        let mut shown = HashSet::new();
        let mut next_health = Instant::now();
        let mut last_healthy = Instant::now();
        while !desktop.stopping.load(Ordering::SeqCst) {
            while let Ok(message) = receiver.try_recv() {
                match message {
                    Control::Quit => {
                        desktop.stopping.store(true, Ordering::SeqCst);
                    }
                    Control::StopForUpdate(done) => {
                        if !update_paused {
                            stop_services(&mut services, &desktop);
                            update_paused = true;
                            set_status(&app, &desktop, Status::Stopped);
                            desktop
                                .log
                                .write("desktop.log", "App services stopped for update");
                        }
                        let _ = done.send(());
                    }
                    Control::ResumeAfterUpdate(done) => {
                        if update_paused {
                            for service in &mut services {
                                service.reset();
                            }
                            update_paused = false;
                            blocked = false;
                            account_conflict = resolve_account_ports(&desktop);
                            preflight = true;
                            next_health = Instant::now();
                            last_healthy = Instant::now();
                            set_status(&app, &desktop, Status::Starting);
                            desktop
                                .log
                                .write("desktop.log", "App services resuming after failed update");
                        }
                        let _ = done.send(());
                    }
                    Control::Restart if update_paused => {
                        desktop.log.write(
                            "desktop.log",
                            "service restart ignored while installing update",
                        );
                    }
                    Control::Restart => {
                        stop_services(&mut services, &desktop);
                        for service in &mut services {
                            service.reset();
                        }
                        blocked = false;
                        account_conflict = resolve_account_ports(&desktop);
                        preflight = true;
                        next_health = Instant::now();
                        last_healthy = Instant::now();
                        set_status(&app, &desktop, Status::Starting);
                    }
                    Control::Autostart(on) => {
                        let before = desktop.view.lock().unwrap().autostart;
                        if apply_autostart(&app, &desktop, on) {
                            let body = serde_json::json!({"settings":{"desktop":{"autostart":on}}})
                                .to_string();
                            if !request(
                                desktop.paths.port(),
                                "PUT",
                                "/api/settings",
                                Some(&desktop.token),
                                Some(&body),
                            )
                            .is_ok_and(|reply| reply.status == 200)
                            {
                                apply_autostart(&app, &desktop, before);
                                show_error(
                                    &app,
                                    &desktop,
                                    "could not persist desktop.autostart with App token",
                                );
                            }
                        }
                    }
                    Control::Signal(signal) => handle_signal(&app, &desktop, signal),
                    Control::OutputClosed => (),
                }
            }
            if desktop.stopping.load(Ordering::SeqCst) {
                break;
            }
            if preflight && !update_paused {
                preflight = false;
                let other_account = account_conflict.is_some();
                let conflict = account_conflict
                    .take()
                    .or_else(|| preflight_conflict(&desktop.paths));
                if let Some(port) = conflict {
                    occupied(
                        &app,
                        &desktop,
                        &mut services,
                        port,
                        &mut shown,
                        other_account,
                    );
                    blocked = true;
                }
            }
            if !blocked && !update_paused {
                for service in &mut services {
                    service.poll(&desktop, epoch);
                    service.launch(&desktop, epoch);
                }
                if services.iter().any(|service| service.stopped) {
                    set_status(&app, &desktop, Status::Stopped);
                }
                if Instant::now() >= next_health {
                    next_health = Instant::now() + Duration::from_secs(5);
                    match health(desktop.paths.port()) {
                        Health::Desktop => {
                            last_healthy = Instant::now();
                            if services
                                .iter()
                                .all(|service| service.child.is_some() && !service.stopped)
                            {
                                set_status(&app, &desktop, Status::Running);
                                if open_on_health {
                                    open_on_health = false;
                                    open_browser(&app, &desktop, "");
                                }
                            }
                            if let Err(error) = refresh_menu(&app, &desktop) {
                                desktop.log.write("desktop.log", &format!("menu: {error}"));
                            }
                        }
                        Health::Occupied => {
                            occupied(
                                &app,
                                &desktop,
                                &mut services,
                                desktop.paths.port(),
                                &mut shown,
                                false,
                            );
                            blocked = true;
                        }
                        Health::Absent => {
                            if !services.iter().any(|service| service.stopped) {
                                set_status(&app, &desktop, Status::Starting);
                            }
                            if services[0].child.is_some()
                                && services[0].started.elapsed() >= Duration::from_secs(15)
                                && last_healthy.elapsed() >= Duration::from_secs(15)
                            {
                                desktop.log.write(
                                    "desktop.log",
                                    "main health check timed out; restarting main service",
                                );
                                stop_services(&mut services[..1], &desktop);
                                services[0].failed(&desktop, epoch);
                                last_healthy = Instant::now();
                            }
                        }
                    }
                }
            }
            thread::sleep(Duration::from_millis(100));
        }
        if desktop.stop_terminals.load(Ordering::SeqCst) {
            stop_herdr(&desktop);
        }
        stop_services(&mut services, &desktop);
        desktop.log.write("desktop.log", "App services stopped");
        mark_done(&desktop);
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpListener;

    fn serve_once(reply: &'static str) -> u16 {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        let port = listener.local_addr().unwrap().port();
        std::thread::spawn(move || {
            let (mut socket, _) = listener.accept().unwrap();
            let mut request = [0_u8; 1024];
            let _ = socket.read(&mut request);
            socket.write_all(reply.as_bytes()).unwrap();
        });
        port
    }
    #[test]
    fn ports_output_parses_unchanged_and_changed_selections() {
        for changed in [false, true] {
            let output = serde_json::json!({
                "port": 40001, "terminalPort": 40002, "changed": changed, "conflict": null
            })
            .to_string();
            assert_eq!(
                parse_ports_output(output.as_bytes()).unwrap(),
                PortSelection {
                    port: 40001,
                    terminal_port: 40002,
                    changed,
                    conflict: None,
                }
            );
        }
    }

    #[test]
    fn ports_output_preserves_another_accounts_conflict() {
        let output = br#"{"port":40001,"terminalPort":40002,"changed":false,"conflict":40001}"#;
        assert_eq!(
            parse_ports_output(output).unwrap(),
            PortSelection {
                port: 40001,
                terminal_port: 40002,
                changed: false,
                conflict: Some(40001),
            }
        );
    }

    #[test]
    fn ports_output_rejects_broken_incomplete_and_invalid_selections() {
        for output in [
            "",
            "not-json",
            "{}",
            r#"{"port":40001,"terminalPort":40002,"changed":"yes","conflict":null}"#,
            r#"{"port":0,"terminalPort":40002,"changed":false,"conflict":null}"#,
            r#"{"port":40001,"terminalPort":65536,"changed":false,"conflict":null}"#,
            r#"{"port":40001,"terminalPort":40002,"changed":false,"conflict":0}"#,
            r#"{"port":40001,"terminalPort":40002,"changed":true,"conflict":40001}"#,
            "log before JSON\n{\"port\":40001}",
            r#"{"port":40001,"terminalPort":40002,"changed":false,"conflict":null} {}"#,
        ] {
            assert!(parse_ports_output(output.as_bytes()).is_err());
        }
    }

    #[test]
    fn ports_command_is_not_created_when_either_external_variable_exists() {
        let paths = crate::paths::test_paths(40001, 40002);
        for value in [OsStr::new("40003"), OsStr::new(""), OsStr::new("invalid")] {
            assert!(ports_command(&paths, "", Some(value), None).is_none());
            assert!(ports_command(&paths, "", None, Some(value)).is_none());
            assert!(ports_command(&paths, "", Some(value), Some(value)).is_none());
        }
    }

    #[test]
    fn ports_command_removes_only_the_apps_port_overrides() {
        let paths = crate::paths::test_paths(40001, 40002);
        let command = ports_command(&paths, "", None, None).unwrap();
        assert_eq!(command.get_program(), paths.node.as_os_str());
        let args = command.get_args().collect::<Vec<_>>();
        assert_eq!(args[0], "--experimental-strip-types");
        assert_eq!(args[1], "--no-warnings");
        assert_eq!(args[2], paths.app.join("src").join("ports.ts").as_os_str());
        for key in ["STEWARD_PORT", "STEWARD_TERMINAL_PORT"] {
            assert_eq!(
                command.get_envs().find(|(name, _)| *name == key).unwrap().1,
                None
            );
        }
        assert_eq!(
            command
                .get_envs()
                .find(|(name, _)| *name == "STEWARD_DATA_DIR")
                .unwrap()
                .1,
            Some(paths.data.as_os_str())
        );
    }

    fn output_command(output: &str) -> Command {
        #[cfg(windows)]
        {
            // cmd 的 echo 會把跳脫用的反斜線一起印出來,所以原樣傳入
            use std::os::windows::process::CommandExt;
            let mut command = quiet_command("cmd.exe");
            command.raw_arg(format!("/D /C echo {output}"));
            command
        }
        #[cfg(not(windows))]
        {
            let mut command = quiet_command("sh");
            command.args(["-c", "printf '%s\\n' \"$1\"", "ports-fixture", output]);
            command
        }
    }

    #[test]
    fn ports_process_captures_and_parses_real_child_stdout() {
        let command =
            output_command(r#"{"port":40003,"terminalPort":40004,"changed":true,"conflict":null}"#);
        assert_eq!(
            run_ports_command(command, Duration::from_secs(5)).unwrap(),
            PortSelection {
                port: 40003,
                terminal_port: 40004,
                changed: true,
                conflict: None,
            }
        );
        assert!(run_ports_command(output_command("broken"), Duration::from_secs(5)).is_err());
    }

    #[test]
    fn ports_process_failure_keeps_the_current_selection() {
        let mut command = quiet_command(if cfg!(windows) { "cmd.exe" } else { "sh" });
        if cfg!(windows) {
            command.args(["/D", "/C", "exit /b 1"]);
        } else {
            command.args(["-c", "exit 1"]);
        }
        assert!(run_ports_command(command, Duration::from_secs(5)).is_err());
    }

    #[test]
    fn ports_process_timeout_stops_and_reaps_the_child() {
        let mut command = quiet_command(if cfg!(windows) {
            "powershell.exe"
        } else {
            "sh"
        });
        if cfg!(windows) {
            command.args([
                "-NoProfile",
                "-NonInteractive",
                "-Command",
                "Start-Sleep -Seconds 30",
            ]);
        } else {
            command.args(["-c", "exec sleep 30"]);
        }
        let started = Instant::now();
        let error = run_ports_command(command, Duration::from_millis(100)).unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::TimedOut);
        assert!(started.elapsed() < Duration::from_secs(2));
    }

    #[test]
    fn preflight_ignores_the_terminal_tcp_port_outside_windows() {
        let terminal = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        let main_port = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))
            .unwrap()
            .local_addr()
            .unwrap()
            .port();
        let terminal_port = terminal.local_addr().unwrap().port();
        let paths = crate::paths::test_paths(main_port, terminal_port);
        assert_eq!(
            occupied_port(&paths, Health::Absent),
            if cfg!(windows) {
                Some(terminal_port)
            } else {
                None
            }
        );
    }

    #[test]
    fn preflight_checks_the_main_port_with_a_real_http_request() {
        let port = serve_once("HTTP/1.0 200 OK\r\n\r\n{\"ok\":true,\"mode\":\"service\"}");
        let paths = crate::paths::test_paths(port, 40002);
        assert_eq!(preflight_conflict(&paths), Some(port));
    }

    #[test]
    fn health_is_absent_when_nothing_listens() {
        let port = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))
            .unwrap()
            .local_addr()
            .unwrap()
            .port();
        assert_eq!(health(port), Health::Absent);
    }
    #[test]
    fn health_recognizes_the_desktop_service() {
        let port = serve_once("HTTP/1.0 200 OK\r\n\r\n{\"ok\":true,\"mode\":\"desktop\"}");
        assert_eq!(health(port), Health::Desktop);
    }
    #[test]
    fn health_is_occupied_when_another_program_answers() {
        let port = serve_once("HTTP/1.0 200 OK\r\n\r\n{\"ok\":true,\"mode\":\"service\"}");
        assert_eq!(health(port), Health::Occupied);
    }
    #[test]
    fn restart_delays_are_capped_at_thirty_seconds() {
        let mut policy = RestartPolicy::default();
        let delays = (0..8)
            .map(|index| {
                policy
                    .failed(Duration::from_secs(index * 121))
                    .unwrap()
                    .as_secs()
            })
            .collect::<Vec<_>>();
        assert_eq!(delays, [1, 2, 5, 10, 30, 30, 30, 30]);
    }
    #[test]
    fn fifth_failure_within_two_minutes_opens_the_circuit() {
        let mut policy = RestartPolicy::default();
        for now in [0, 1, 3, 8] {
            assert!(policy.failed(Duration::from_secs(now)).is_some());
        }
        assert_eq!(policy.failed(Duration::from_secs(18)), None);
        let mut boundary = RestartPolicy::default();
        for now in [0, 30, 60, 90] {
            assert!(boundary.failed(Duration::from_secs(now)).is_some());
        }
        assert_eq!(boundary.failed(Duration::from_secs(120)), None);
        let mut expired = RestartPolicy::default();
        for now in [0, 1, 2, 3] {
            assert!(expired.failed(Duration::from_secs(now)).is_some());
        }
        assert!(expired.failed(Duration::from_secs(121)).is_some());
    }
    #[test]
    fn desktop_messages_require_the_prefix_and_valid_known_payloads() {
        assert_eq!(
            parse_signal(r#"@@desktop {"cmd":"update"}"#),
            Some(DesktopSignal::Update { apply: false })
        );
        assert_eq!(
            parse_signal(r#"@@desktop {"cmd":"update","apply":true}"#),
            Some(DesktopSignal::Update { apply: true })
        );
        assert_eq!(
            parse_signal(r#"@@desktop {"cmd":"autostart","on":false}"#),
            Some(DesktopSignal::Autostart { on: Some(false) })
        );
        assert_eq!(
            parse_signal(r#"@@desktop {"cmd":"lang","lang":"en"}"#),
            Some(DesktopSignal::Lang {
                lang: Some("en".into())
            })
        );
        assert_eq!(
            parse_signal(r#"@@desktop {"cmd":"setup","ok":true,"notes":["ready"]}"#),
            Some(DesktopSignal::Setup {
                ok: true,
                notes: vec!["ready".into()]
            })
        );
        assert_eq!(
            parse_signal(r#"@@desktop {"cmd":"notify","title":"t","body":"b","project":"p1"}"#),
            Some(DesktopSignal::Notify {
                title: "t".into(),
                body: "b".into(),
                project: Some("p1".into()),
            })
        );
        assert_eq!(
            parse_signal(r#"@@desktop {"cmd":"notify","title":"t","body":"b"}"#),
            Some(DesktopSignal::Notify {
                title: "t".into(),
                body: "b".into(),
                project: None,
            })
        );
        for line in [
            "normal log",
            "@@desktop not-json",
            r#"{"cmd":"lang","lang":"en"}"#,
            r#"@@desktop {"cmd":"unknown"}"#,
            r#"@@desktop {"cmd":"setup"}"#,
            r#"@@desktop {"cmd":"notify","body":"b"}"#,
            r#"@@desktop {"cmd":"notify","title":"t"}"#,
            r#"@@desktop {"cmd":"autostart","on":"yes"}"#,
        ] {
            assert!(parse_signal(line).is_none(), "{line}");
        }
    }
}
