use crate::{
    paths::read_settings,
    supervisor::{self, Control},
    Desktop, Status,
};
use base64::{engine::general_purpose::STANDARD, Engine};
use minisign_verify::{PublicKey, Signature};
use serde::{Deserialize, Serialize};
use std::{
    fs,
    io::{self, Write},
    path::{Path, PathBuf},
    sync::{atomic::Ordering, mpsc, Arc, Mutex},
    thread,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use tauri::AppHandle;
use tauri_plugin_dialog::{
    DialogExt, MessageDialogButtons, MessageDialogKind, MessageDialogResult,
};
use tauri_plugin_notification::{NotificationExt, PermissionState};
use tauri_plugin_updater::{Update, UpdaterExt};

const DAY: u64 = 24 * 60 * 60;
const STARTUP_PREPARATION: Duration = Duration::from_secs(60);
static APPLY_LOCK: Mutex<()> = Mutex::new(());

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum CheckMode {
    Automatic,
    Manual,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum ApplyWhen {
    Now,
    Quit,
    Startup,
}

#[derive(Default, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct DesktopState {
    pub update_prompt: Option<UpdatePrompt>,
    pub herdr_version: Option<String>,
    pub pending_update: Option<PendingUpdate>,
    pub update_downloading: Option<UpdateDownloading>,
    #[serde(flatten)]
    other: serde_json::Map<String, serde_json::Value>,
}

#[derive(Debug, Deserialize, Serialize, PartialEq)]
pub struct UpdatePrompt {
    pub version: String,
    pub at: u64,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PendingUpdate {
    pub version: String,
    pub file: String,
    pub signature: String,
    pub notes: String,
    pub downloaded_at: u64,
    #[serde(default)]
    pub notified: bool,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct UpdateDownloading {
    pub version: String,
    pub started_at: u64,
}

pub fn read_state(data: &Path) -> DesktopState {
    fs::read(data.join("desktop-state.json"))
        .ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .unwrap_or_default()
}

pub fn write_state(data: &Path, state: &DesktopState) -> io::Result<()> {
    fs::create_dir_all(data)?;
    let temporary = data.join(format!("desktop-state.{}.tmp", std::process::id()));
    let result = (|| {
        fs::write(&temporary, serde_json::to_vec_pretty(state)?)?;
        fs::rename(&temporary, data.join("desktop-state.json"))
    })();
    if result.is_err() {
        let _ = fs::remove_file(temporary);
    }
    result
}

fn change_state(desktop: &Desktop, change: impl FnOnce(&mut DesktopState)) -> bool {
    let _lock = desktop.desktop_state_lock.lock().unwrap();
    let mut state = read_state(&desktop.paths.data);
    change(&mut state);
    if let Err(error) = write_state(&desktop.paths.data, &state) {
        desktop
            .log
            .write("desktop.log", &format!("desktop state: {error}"));
        return false;
    }
    true
}

fn unix_seconds() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

pub fn startup_delay(autostart: bool, test_override: bool) -> Duration {
    Duration::from_secs(if test_override {
        0
    } else if autostart {
        600
    } else {
        180
    })
}

pub fn automatic_due(
    enabled: bool,
    healthy_for: Option<Duration>,
    since_check: Option<Duration>,
    autostart: bool,
    test_override: bool,
) -> bool {
    enabled
        && healthy_for.is_some_and(|elapsed| elapsed >= startup_delay(autostart, test_override))
        && since_check.is_none_or(|elapsed| elapsed >= Duration::from_secs(DAY))
}

#[cfg(test)]
pub fn should_prompt(
    mode: CheckMode,
    version: &str,
    last: Option<&UpdatePrompt>,
    now: u64,
) -> bool {
    mode == CheckMode::Manual
        || last.is_none_or(|last| last.version != version || now.saturating_sub(last.at) >= DAY)
}

fn safe_filename(name: &str) -> bool {
    !name.is_empty()
        && name != "."
        && name != ".."
        && name
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"._-".contains(&c))
}

fn download_filename(url: &str) -> String {
    url.split('?')
        .next()
        .unwrap_or("")
        .rsplit('/')
        .next()
        .filter(|name| safe_filename(name))
        .unwrap_or("update.bin")
        .to_string()
}

fn relative_pending_path(pending: &PendingUpdate) -> Option<PathBuf> {
    semver::Version::parse(&pending.version).ok()?;
    let prefix = format!("updates/{}/", pending.version);
    let name = pending.file.strip_prefix(&prefix)?;
    safe_filename(name).then(|| PathBuf::from("updates").join(&pending.version).join(name))
}

fn safe_directory(data: &Path, version: &str, create: bool) -> io::Result<PathBuf> {
    semver::Version::parse(version).map_err(io::Error::other)?;
    let mut path = data.to_path_buf();
    for component in ["updates", version] {
        path.push(component);
        if create {
            match fs::create_dir(&path) {
                Ok(()) => (),
                Err(error) if error.kind() == io::ErrorKind::AlreadyExists => (),
                Err(error) => return Err(error),
            }
        }
        let metadata = fs::symlink_metadata(&path)?;
        if metadata.file_type().is_symlink() || !metadata.is_dir() {
            return Err(io::Error::other(
                "update directory is not a regular directory",
            ));
        }
    }
    if !fs::canonicalize(&path)?.starts_with(fs::canonicalize(data)?.join("updates")) {
        return Err(io::Error::other("update directory escaped data/updates"));
    }
    Ok(path)
}

fn pending_path(data: &Path, pending: &PendingUpdate) -> Option<PathBuf> {
    let relative = relative_pending_path(pending)?;
    safe_directory(data, &pending.version, false).ok()?;
    let file = data.join(relative);
    let metadata = fs::symlink_metadata(&file).ok()?;
    (metadata.is_file() && !metadata.file_type().is_symlink()).then_some(file)
}

pub fn ready_pending(data: &Path) -> Option<PendingUpdate> {
    read_state(data)
        .pending_update
        .filter(|pending| pending_path(data, pending).is_some())
}

pub fn downloading(data: &Path) -> Option<UpdateDownloading> {
    read_state(data).update_downloading.filter(|download| {
        let now = unix_seconds();
        download.started_at <= now && now - download.started_at < 1800
    })
}

fn discard_pending(data: &Path, pending: &PendingUpdate) -> io::Result<()> {
    let mut state = read_state(data);
    if state.pending_update.as_ref() != Some(pending) {
        return Ok(());
    }
    state.pending_update = None;
    write_state(data, &state)?;
    if relative_pending_path(pending).is_some() {
        if let Ok(directory) = safe_directory(data, &pending.version, false) {
            fs::remove_dir_all(directory)?;
        }
        let _ = fs::remove_dir(data.join("updates"));
    }
    Ok(())
}

fn discard_obsolete(data: &Path, current: &str) -> io::Result<bool> {
    let Some(pending) = read_state(data).pending_update else {
        return Ok(false);
    };
    let newer = semver::Version::parse(&pending.version)
        .ok()
        .zip(semver::Version::parse(current).ok())
        .is_some_and(|(pending, current)| pending > current);
    if !newer {
        discard_pending(data, &pending)?;
    }
    Ok(!newer)
}

fn verify_signature(bytes: &[u8], signature: &str, pubkey: &str) -> Result<(), String> {
    let decode = |text: &str| -> Result<String, String> {
        String::from_utf8(
            STANDARD
                .decode(text.trim())
                .map_err(|error| error.to_string())?,
        )
        .map_err(|error| error.to_string())
    };
    let key = PublicKey::decode(&decode(pubkey)?).map_err(|error| error.to_string())?;
    let signature = Signature::decode(&decode(signature)?).map_err(|error| error.to_string())?;
    key.verify(bytes, &signature, true)
        .map_err(|error| error.to_string())
}

fn verified_pending(data: &Path, pending: &PendingUpdate, pubkey: &str) -> Result<Vec<u8>, String> {
    let result = (|| {
        let file = pending_path(data, pending).ok_or("invalid or missing pending update file")?;
        let bytes = fs::read(file).map_err(|error| error.to_string())?;
        verify_signature(&bytes, &pending.signature, pubkey)?;
        Ok(bytes)
    })();
    if result.is_err() {
        discard_pending(data, pending).map_err(|error| error.to_string())?;
    }
    result
}

fn clear_pending(desktop: &Desktop, pending: &PendingUpdate) {
    let _lock = desktop.desktop_state_lock.lock().unwrap();
    if let Err(error) = discard_pending(&desktop.paths.data, pending) {
        desktop
            .log
            .write("desktop.log", &format!("discard pending update: {error}"));
    }
}

fn claim_notification(state: &mut DesktopState, version: &str) -> bool {
    let Some(pending) = state
        .pending_update
        .as_mut()
        .filter(|pending| pending.version == version && !pending.notified)
    else {
        return false;
    };
    pending.notified = true;
    true
}

fn refresh(app: &AppHandle, desktop: &Desktop) {
    if let Err(error) = crate::refresh_menu(app, desktop) {
        desktop.log.write("desktop.log", &format!("menu: {error}"));
    }
}

fn notify_ready(app: &AppHandle, desktop: &Desktop, version: &str) {
    let mut notify = false;
    if !change_state(desktop, |state| {
        notify = claim_notification(state, version);
    }) || !notify
    {
        return;
    }
    if std::env::var_os("STEWARD_DESKTOP_UPDATE").is_some() {
        return;
    }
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
    let lang = desktop.view.lock().unwrap().lang;
    if app
        .notification()
        .builder()
        .title(lang.text("name"))
        .body(
            lang.text("update_ready_notify")
                .replace("{version}", version),
        )
        .show()
        .is_err()
    {
        desktop.log.write("desktop.log", "notification show failed");
    }
}

struct CheckGuard(Arc<Desktop>);
impl Drop for CheckGuard {
    fn drop(&mut self) {
        self.0.update_active.store(false, Ordering::SeqCst);
    }
}

fn message(app: &AppHandle, desktop: &Desktop, key: &str, version: Option<&str>, error: bool) {
    let lang = desktop.view.lock().unwrap().lang;
    app.dialog()
        .message(lang.text(key).replace("{version}", version.unwrap_or("")))
        .title(lang.text("name"))
        .kind(if error {
            MessageDialogKind::Error
        } else {
            MessageDialogKind::Info
        })
        .buttons(MessageDialogButtons::OkCustom(lang.text("ok").into()))
        .show(|_| {});
}

pub fn request_check(app: &AppHandle, desktop: &Arc<Desktop>, mode: CheckMode) -> bool {
    if desktop.stopping.load(Ordering::SeqCst) {
        return false;
    }
    if desktop.update_active.swap(true, Ordering::SeqCst) {
        if mode == CheckMode::Manual {
            message(app, desktop, "update_busy", None, false);
        }
        return false;
    }
    let app = app.clone();
    let desktop = desktop.clone();
    thread::spawn(move || {
        let guard = CheckGuard(desktop.clone());
        check(&app, &desktop, mode, guard);
    });
    true
}

fn check_failed(app: &AppHandle, desktop: &Desktop, mode: CheckMode, detail: &str) {
    desktop
        .log
        .write("desktop.log", &format!("update check failed: {detail}"));
    if mode == CheckMode::Manual {
        message(app, desktop, "update_check_error", None, true);
    }
}

fn check(app: &AppHandle, desktop: &Arc<Desktop>, mode: CheckMode, guard: CheckGuard) {
    if mode == CheckMode::Automatic
        && read_settings(&desktop.paths.data)["desktop"]["autoUpdate"].as_bool() == Some(false)
    {
        return;
    }
    if mode == CheckMode::Manual && ready_pending(&desktop.paths.data).is_some() {
        prompt_ready(app, desktop, guard, true);
        return;
    }
    let updater = match app
        .updater_builder()
        .timeout(Duration::from_secs(120))
        .build()
    {
        Ok(updater) => updater,
        Err(tauri_plugin_updater::Error::EmptyEndpoints) => {
            if mode == CheckMode::Manual {
                message(app, desktop, "update_development", None, false);
            }
            return;
        }
        Err(error) => {
            check_failed(app, desktop, mode, &error.to_string());
            return;
        }
    };
    desktop.log.write("desktop.log", "checking for App updates");
    match tauri::async_runtime::block_on(updater.check()) {
        Err(error) => check_failed(app, desktop, mode, &error.to_string()),
        Ok(None) => {
            desktop.log.write("desktop.log", "App is up to date");
            if mode == CheckMode::Manual {
                message(
                    app,
                    desktop,
                    "update_current",
                    Some(&app.package_info().version.to_string()),
                    false,
                );
            }
        }
        Ok(Some(mut update)) => {
            if desktop.stopping.load(Ordering::SeqCst) {
                return;
            }
            let policy = std::env::var("STEWARD_DESKTOP_UPDATE").ok();
            if policy.as_deref() == Some("decline") {
                desktop.log.write("desktop.log", "App update declined");
                return;
            }
            update.timeout = Some(Duration::from_secs(300));
            let existing = ready_pending(&desktop.paths.data).filter(|pending| {
                semver::Version::parse(&pending.version)
                    .ok()
                    .zip(semver::Version::parse(&update.version).ok())
                    .is_some_and(|(pending, offered)| pending >= offered)
            });
            if existing.is_none() && mode == CheckMode::Manual && policy.is_none() {
                message(
                    app,
                    desktop,
                    "update_download_started",
                    Some(&update.version),
                    false,
                );
            }
            let pending = match existing
                .map(Ok)
                .unwrap_or_else(|| stage_update(app, desktop, &update))
            {
                Ok(pending) => pending,
                Err(error) => {
                    desktop.log.write(
                        "desktop.log",
                        &format!("App update download failed: {error}"),
                    );
                    if mode == CheckMode::Manual && policy.is_none() {
                        message(app, desktop, "update_install_error", None, true);
                    }
                    return;
                }
            };
            refresh(app, desktop);
            notify_ready(app, desktop, &pending.version);
            if policy.as_deref() == Some("accept") {
                apply_report(app, desktop, ApplyWhen::Now, false);
            }
        }
    }
}

fn stage_update(
    app: &AppHandle,
    desktop: &Arc<Desktop>,
    update: &Update,
) -> Result<PendingUpdate, String> {
    if let Some(old) = read_state(&desktop.paths.data).pending_update {
        clear_pending(desktop, &old);
    }
    semver::Version::parse(&update.version).map_err(|error| error.to_string())?;
    if !change_state(desktop, |state| {
        state.update_downloading = Some(UpdateDownloading {
            version: update.version.clone(),
            started_at: unix_seconds(),
        })
    }) {
        return Err("cannot save download state".into());
    }
    refresh(app, desktop);
    let result = (|| {
        desktop.log.write(
            "desktop.log",
            "downloading App update (services remain running)",
        );
        let bytes = tauri::async_runtime::block_on(update.download(|_, _| {}, || {}))
            .map_err(|error| format!("download/verify: {error}"))?;
        if desktop.stopping.load(Ordering::SeqCst) {
            return Err("App is shutting down".into());
        }
        let directory = safe_directory(&desktop.paths.data, &update.version, true)
            .map_err(|error| error.to_string())?;
        let filename = download_filename(update.download_url.as_str());
        let temporary = directory.join(format!("{filename}.{}.tmp", std::process::id()));
        let saved = (|| -> io::Result<()> {
            let mut file = fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&temporary)?;
            file.write_all(&bytes)?;
            file.sync_all()?;
            fs::rename(&temporary, directory.join(&filename))
        })();
        if saved.is_err() {
            let _ = fs::remove_file(&temporary);
        }
        saved.map_err(|error| error.to_string())?;
        let pending = PendingUpdate {
            version: update.version.clone(),
            file: format!("updates/{}/{filename}", update.version),
            signature: update.signature.clone(),
            notes: update
                .body
                .as_deref()
                .unwrap_or("")
                .chars()
                .take(4000)
                .collect(),
            downloaded_at: unix_seconds(),
            notified: false,
        };
        if !change_state(desktop, |state| {
            state.pending_update = Some(pending.clone());
            state.update_downloading = None;
        }) {
            let _ = fs::remove_dir_all(directory);
            return Err("cannot save pending update".into());
        }
        desktop.log.write(
            "desktop.log",
            "App update downloaded and signature verified",
        );
        Ok(pending)
    })();
    change_state(desktop, |state| state.update_downloading = None);
    refresh(app, desktop);
    result
}

fn prompt_ready(app: &AppHandle, desktop: &Arc<Desktop>, guard: CheckGuard, ask_ready: bool) {
    let Some(pending) = ready_pending(&desktop.paths.data) else {
        return;
    };
    let windows_herdr = cfg!(windows) && supervisor::herdr_in_app(&desktop.paths);
    if (!ask_ready && !windows_herdr)
        || std::env::var("STEWARD_DESKTOP_UPDATE").ok().as_deref() == Some("accept")
    {
        let _guard = guard;
        apply_report(app, desktop, ApplyWhen::Now, true);
        return;
    }
    let lang = desktop.view.lock().unwrap().lang;
    let text = lang
        .text(if windows_herdr {
            "update_windows_herdr"
        } else {
            "update_ready_prompt"
        })
        .replace("{new}", &pending.version)
        .replace("{version}", &pending.version);
    let yes = lang.text("update_restart").to_string();
    let app_handle = app.clone();
    let desktop = desktop.clone();
    app.dialog()
        .message(text)
        .title(lang.text("name"))
        .kind(MessageDialogKind::Warning)
        .buttons(MessageDialogButtons::OkCancelCustom(
            yes.clone(),
            lang.text("update_later").into(),
        ))
        .show_with_result(move |result| {
            if matches!(result, MessageDialogResult::Yes | MessageDialogResult::Ok)
                || result == MessageDialogResult::Custom(yes)
            {
                thread::spawn(move || {
                    let _guard = guard;
                    apply_report(&app_handle, &desktop, ApplyWhen::Now, true);
                });
            }
        });
}

pub fn request_apply(app: &AppHandle, desktop: &Arc<Desktop>) -> bool {
    if ready_pending(&desktop.paths.data).is_none() {
        return request_check(app, desktop, CheckMode::Manual);
    }
    if desktop.stopping.load(Ordering::SeqCst) || desktop.update_active.swap(true, Ordering::SeqCst)
    {
        return false;
    }
    let app = app.clone();
    let desktop = desktop.clone();
    thread::spawn(move || {
        let guard = CheckGuard(desktop.clone());
        prompt_ready(&app, &desktop, guard, false);
    });
    true
}

trait UpdateSteps {
    type Bytes;
    fn download(&mut self) -> Result<Self::Bytes, String>;
    fn stop(&mut self) -> Result<(), String>;
    fn install(&mut self, bytes: Self::Bytes) -> Result<(), String>;
    fn restart(&mut self) -> Result<(), String>;
    fn resume_services(&mut self);
}

fn run_update(steps: &mut impl UpdateSteps) -> Result<(), String> {
    run_steps(steps, true)
}

fn run_steps(steps: &mut impl UpdateSteps, restart: bool) -> Result<(), String> {
    let bytes = steps.download()?;
    let result = steps
        .stop()
        .and_then(|()| steps.install(bytes))
        .and_then(|()| if restart { steps.restart() } else { Ok(()) });
    if result.is_err() {
        steps.resume_services();
    }
    result
}

fn stop_for_install(desktop: &Desktop, stopped: &Mutex<bool>) -> Result<(), String> {
    let mut stopped = stopped.lock().unwrap();
    if *stopped {
        return Ok(());
    }
    if desktop.stopping.load(Ordering::SeqCst) {
        return Err("App is shutting down".into());
    }
    let (tx, rx) = mpsc::channel();
    desktop
        .control
        .send(Control::StopForUpdate(tx))
        .map_err(|error| error.to_string())?;
    rx.recv_timeout(Duration::from_secs(10))
        .map_err(|error| format!("waiting for services to stop: {error}"))?;
    #[cfg(windows)]
    if supervisor::herdr_in_app(&desktop.paths) {
        supervisor::stop_herdr(desktop);
    }
    *stopped = true;
    Ok(())
}

#[cfg(any(target_os = "macos", test))]
const RELAUNCH_SCRIPT: &str = r#"pid="$1"
shift
attempts=0
while kill -0 "$pid" 2>/dev/null; do
    if [ "$attempts" -ge 150 ]; then exit 1; fi
    sleep 0.2
    attempts=$((attempts + 1))
done
exec "$@""#;

#[cfg(any(target_os = "macos", test))]
fn relaunch_args(
    pid: u32,
    executable: &Path,
    args: &[std::ffi::OsString],
) -> Vec<std::ffi::OsString> {
    let mut result = vec![
        "-c".into(),
        RELAUNCH_SCRIPT.into(),
        "steward-relaunch".into(),
        pid.to_string().into(),
        executable.as_os_str().to_owned(),
    ];
    result.extend_from_slice(args);
    result
}

#[cfg(target_os = "macos")]
fn relaunch(app: &AppHandle, desktop: &Arc<Desktop>) -> Result<(), String> {
    use std::os::unix::process::CommandExt;
    use std::process::{Command, Stdio};
    let executable = std::env::current_exe().map_err(|error| error.to_string())?;
    let args = std::env::args_os().skip(1).collect::<Vec<_>>();
    Command::new("/bin/sh")
        .args(relaunch_args(std::process::id(), &executable, &args))
        .process_group(0)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|error| format!("start relaunch helper: {error}"))?;
    crate::request_quit(app, desktop, false);
    Ok(())
}

struct PreparedUpdate {
    update: Update,
    pending: PendingUpdate,
    bytes: Vec<u8>,
}

fn prepare_pending(
    app: &AppHandle,
    desktop: &Arc<Desktop>,
    when: ApplyWhen,
    deadline: Option<Instant>,
) -> Result<Option<PreparedUpdate>, String> {
    {
        let _lock = desktop.desktop_state_lock.lock().unwrap();
        if discard_obsolete(&desktop.paths.data, &app.package_info().version.to_string())
            .map_err(|error| error.to_string())?
        {
            return Ok(None);
        }
    }
    let Some(pending) = read_state(&desktop.paths.data).pending_update else {
        return Ok(None);
    };
    let pubkey = app
        .config()
        .plugins
        .0
        .get("updater")
        .and_then(|config| config.get("pubkey"))
        .and_then(|value| value.as_str())
        .ok_or("updater public key is missing")?;
    let bytes = {
        let _lock = desktop.desktop_state_lock.lock().unwrap();
        verified_pending(&desktop.paths.data, &pending, pubkey).map_err(|error| {
            desktop.log.write(
                "desktop.log",
                &format!("App update signature verification failed: {error}"),
            );
            error
        })?
    };
    let remaining = match deadline {
        Some(deadline) => deadline
            .checked_duration_since(Instant::now())
            .ok_or("startup update preparation timed out")?,
        None => Duration::from_secs(120),
    };
    let builder = app.updater_builder().timeout(remaining);
    #[cfg(windows)]
    let builder = {
        let app = app.clone();
        let desktop = desktop.clone();
        let pending = pending.clone();
        builder.on_before_exit(move || {
            clear_pending(&desktop, &pending);
            app.cleanup_before_exit();
        })
    };
    let updater = builder.build().map_err(|error| error.to_string())?;
    let update =
        tauri::async_runtime::block_on(updater.check()).map_err(|error| error.to_string())?;
    let Some(update) = update.filter(|update| update.version == pending.version) else {
        desktop
            .log
            .write("desktop.log", "pending App update expired");
        clear_pending(desktop, &pending);
        return Ok(None);
    };
    update.verify(&bytes).map_err(|error| {
        clear_pending(desktop, &pending);
        format!("pending update no longer matches the release: {error}")
    })?;
    if deadline.is_some_and(|deadline| Instant::now() >= deadline) {
        return Err("startup update preparation timed out".into());
    }
    if desktop.stopping.load(Ordering::SeqCst) && when != ApplyWhen::Quit {
        return Err("App is shutting down".into());
    }
    Ok(Some(PreparedUpdate {
        update: update.restart_after_install(when != ApplyWhen::Quit),
        pending,
        bytes,
    }))
}

struct AppUpdate {
    app: AppHandle,
    desktop: Arc<Desktop>,
    prepared: PreparedUpdate,
    when: ApplyWhen,
    stopped: Arc<Mutex<bool>>,
}
impl UpdateSteps for AppUpdate {
    type Bytes = Vec<u8>;
    fn download(&mut self) -> Result<Vec<u8>, String> {
        Ok(std::mem::take(&mut self.prepared.bytes))
    }
    fn stop(&mut self) -> Result<(), String> {
        if self.when == ApplyWhen::Now {
            return stop_for_install(&self.desktop, &self.stopped);
        }
        #[cfg(windows)]
        if supervisor::herdr_in_app(&self.desktop.paths) {
            supervisor::stop_herdr(&self.desktop);
        }
        if self.when == ApplyWhen::Startup {
            crate::mark_done(&self.desktop);
        }
        Ok(())
    }
    fn install(&mut self, bytes: Vec<u8>) -> Result<(), String> {
        if self.when == ApplyWhen::Now && self.desktop.stopping.load(Ordering::SeqCst) {
            return Err("App is shutting down".into());
        }
        self.desktop
            .log
            .write("desktop.log", "installing verified App update");
        let started = Instant::now();
        self.prepared
            .update
            .install(bytes)
            .map_err(|error| format!("install: {error}"))?;
        self.desktop.log.write(
            "desktop.log",
            &format!(
                "App update install completed ({:?}, {} ms); clearing pending update",
                self.when,
                started.elapsed().as_millis()
            ),
        );
        clear_pending(&self.desktop, &self.prepared.pending);
        Ok(())
    }
    fn restart(&mut self) -> Result<(), String> {
        self.desktop
            .log
            .write("desktop.log", "App update installed; restarting App");
        #[cfg(target_os = "macos")]
        {
            relaunch(&self.app, &self.desktop)
        }
        #[cfg(not(any(target_os = "macos", windows)))]
        self.app.restart();
        #[cfg(windows)]
        Ok(())
    }
    fn resume_services(&mut self) {
        if self.when == ApplyWhen::Startup {
            *self.desktop.done.0.lock().unwrap() = false;
            return;
        }
        if self.when == ApplyWhen::Quit {
            return;
        }
        let (tx, rx) = mpsc::channel();
        if self
            .desktop
            .control
            .send(Control::ResumeAfterUpdate(tx))
            .is_ok()
        {
            match rx.recv_timeout(Duration::from_secs(10)) {
                Ok(()) => *self.stopped.lock().unwrap() = false,
                Err(error) => self
                    .desktop
                    .log
                    .write("desktop.log", &format!("resume after update: {error}")),
            }
        }
    }
}

pub fn apply_pending(
    app: &AppHandle,
    desktop: &Arc<Desktop>,
    when: ApplyWhen,
) -> Result<bool, String> {
    let _apply_lock = APPLY_LOCK.lock().unwrap();
    let startup_deadline =
        (when == ApplyWhen::Startup).then(|| Instant::now() + STARTUP_PREPARATION);
    let prepared = if let Some(deadline) = startup_deadline {
        let app = app.clone();
        let desktop = desktop.clone();
        let (tx, rx) = mpsc::channel();
        // 60 秒只限制讀檔、驗簽章與網路檢查；準備逾時的工作不會安裝。
        thread::spawn(move || {
            let _ = tx.send(prepare_pending(&app, &desktop, when, Some(deadline)));
        });
        rx.recv_timeout(STARTUP_PREPARATION)
            .map_err(|_| "startup update preparation timed out".to_string())??
    } else {
        prepare_pending(app, desktop, when, None)?
    };
    let Some(prepared) = prepared else {
        return Ok(false);
    };
    if startup_deadline.is_some_and(|deadline| Instant::now() >= deadline) {
        return Err("startup update preparation timed out".into());
    }
    let mut steps = AppUpdate {
        app: app.clone(),
        desktop: desktop.clone(),
        prepared,
        when,
        stopped: Arc::new(Mutex::new(false)),
    };
    // 安裝開始後不設逾時，等安裝完成或失敗後才重開或恢復服務。
    if when == ApplyWhen::Quit {
        run_steps(&mut steps, false)?;
    } else {
        run_update(&mut steps)?;
    }
    refresh(app, desktop);
    Ok(true)
}

fn apply_report(app: &AppHandle, desktop: &Arc<Desktop>, when: ApplyWhen, show_error: bool) {
    if let Err(error) = apply_pending(app, desktop, when) {
        desktop
            .log
            .write("desktop.log", &format!("App update failed: {error}"));
        if show_error {
            message(app, desktop, "update_install_error", None, true);
        }
    }
}

pub fn check_herdr_version(app: &AppHandle, desktop: &Arc<Desktop>) {
    let result = desktop
        .paths
        .command(&desktop.paths.herdr, &desktop.token)
        .arg("--version")
        .output();
    let version = match result {
        Ok(output) if output.status.success() => {
            String::from_utf8_lossy(&output.stdout).trim().to_string()
        }
        result => {
            desktop
                .log
                .write("desktop.log", &format!("bundled herdr version: {result:?}"));
            return;
        }
    };
    if version.is_empty() {
        return;
    }
    let mut changed = false;
    change_state(desktop, |state| {
        changed = state
            .herdr_version
            .as_ref()
            .is_some_and(|previous| previous != &version);
        state.herdr_version = Some(version);
    });
    if !changed || !supervisor::herdr_running(desktop) {
        return;
    }
    let lang = desktop.view.lock().unwrap().lang;
    let desktop = desktop.clone();
    app.dialog()
        .message(lang.text("herdr_updated"))
        .title(lang.text("name"))
        .kind(MessageDialogKind::Warning)
        .buttons(MessageDialogButtons::OkCancelCustom(
            lang.text("herdr_restart").into(),
            lang.text("herdr_later").into(),
        ))
        .show(move |accepted| {
            if accepted {
                thread::spawn(move || supervisor::stop_herdr(&desktop));
            }
        });
}

pub fn start(app: AppHandle, desktop: Arc<Desktop>, autostart: bool) {
    thread::spawn(move || {
        let test_override = std::env::var_os("STEWARD_DESKTOP_UPDATE").is_some();
        let mut healthy_since = None;
        let mut last_check: Option<Instant> = None;
        while !desktop.stopping.load(Ordering::SeqCst) {
            if desktop.view.lock().unwrap().status == Status::Running {
                let since = healthy_since.get_or_insert_with(Instant::now);
                let enabled = read_settings(&desktop.paths.data)["desktop"]["autoUpdate"]
                    .as_bool()
                    .unwrap_or(true);
                if automatic_due(
                    enabled,
                    Some(since.elapsed()),
                    last_check.map(|at| at.elapsed()),
                    autostart,
                    test_override,
                ) && request_check(&app, &desktop, CheckMode::Automatic)
                {
                    last_check = Some(Instant::now());
                }
            }
            thread::sleep(Duration::from_secs(1));
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn startup_and_autostart_delays_and_test_override() {
        assert_eq!(startup_delay(false, false).as_secs(), 180);
        assert_eq!(startup_delay(true, false).as_secs(), 600);
        for autostart in [false, true] {
            assert_eq!(startup_delay(autostart, true), Duration::ZERO);
        }
        assert!(!automatic_due(true, None, None, false, true));
        assert!(!automatic_due(
            true,
            Some(Duration::from_secs(179)),
            None,
            false,
            false
        ));
        assert!(automatic_due(
            true,
            Some(Duration::from_secs(180)),
            None,
            false,
            false
        ));
        assert!(!automatic_due(
            true,
            Some(Duration::from_secs(599)),
            None,
            true,
            false
        ));
        assert!(automatic_due(
            true,
            Some(Duration::from_secs(600)),
            None,
            true,
            false
        ));
        assert!(automatic_due(true, Some(Duration::ZERO), None, true, true));
    }
    #[test]
    fn auto_update_setting_and_daily_interval() {
        assert!(!automatic_due(
            false,
            Some(Duration::from_secs(DAY * 2)),
            None,
            false,
            true
        ));
        assert!(!automatic_due(
            true,
            Some(Duration::from_secs(DAY * 2)),
            Some(Duration::from_secs(DAY - 1)),
            false,
            false
        ));
        assert!(automatic_due(
            true,
            Some(Duration::from_secs(DAY * 2)),
            Some(Duration::from_secs(DAY)),
            false,
            false
        ));
    }
    #[test]
    fn prompt_once_per_version_per_day_but_manual_is_unrestricted() {
        let last = UpdatePrompt {
            version: "0.0.2".into(),
            at: 100,
        };
        assert!(!should_prompt(
            CheckMode::Automatic,
            "0.0.2",
            Some(&last),
            100 + DAY - 1
        ));
        assert!(!should_prompt(
            CheckMode::Automatic,
            "0.0.2",
            Some(&last),
            99
        ));
        assert!(should_prompt(
            CheckMode::Automatic,
            "0.0.2",
            Some(&last),
            100 + DAY
        ));
        assert!(should_prompt(CheckMode::Manual, "0.0.2", Some(&last), 101));
        assert!(should_prompt(
            CheckMode::Automatic,
            "0.0.3",
            Some(&last),
            101
        ));
        assert!(should_prompt(CheckMode::Automatic, "0.0.2", None, 101));
    }
    #[test]
    fn state_round_trip_and_corruption() {
        let data = std::env::temp_dir().join(format!(
            "steward-state-{}-{}",
            std::process::id(),
            unix_seconds()
        ));
        fs::create_dir_all(&data).unwrap();
        assert_eq!(read_state(&data), DesktopState::default());
        fs::write(data.join("desktop-state.json"), b"broken json").unwrap();
        assert_eq!(read_state(&data), DesktopState::default());
        let state = DesktopState {
            update_prompt: Some(UpdatePrompt {
                version: "1.2.3".into(),
                at: 123,
            }),
            herdr_version: Some("herdr 0.9.5".into()),
            other: serde_json::Map::from_iter([("kept".into(), true.into())]),
            ..DesktopState::default()
        };
        write_state(&data, &state).unwrap();
        assert_eq!(read_state(&data), state);
        write_state(&data, &DesktopState::default()).unwrap();
        assert_eq!(read_state(&data), DesktopState::default());
        fs::remove_dir_all(data).unwrap();
    }
    #[test]
    fn relaunch_passes_executable_and_arguments_as_literal_positional_parameters() {
        use std::ffi::OsString;
        let executable = Path::new(
            "/tmp/Update App's folder/Agent Steward.app/Contents/MacOS/agent-steward-desktop",
        );
        let args = vec![
            OsString::from("--autostart"),
            OsString::from("space ; $(touch unwanted) ' "),
        ];
        let command = relaunch_args(4321, executable, &args);
        assert_eq!(command[0], "-c");
        assert_eq!(command[1], RELAUNCH_SCRIPT);
        assert_eq!(command[2], "steward-relaunch");
        assert_eq!(command[3], "4321");
        assert_eq!(command[4], executable.as_os_str());
        assert_eq!(&command[5..], &args);
        assert!(!RELAUNCH_SCRIPT.contains(executable.to_str().unwrap()));
        assert!(RELAUNCH_SCRIPT.contains("exec \"$@\""));
        assert!(RELAUNCH_SCRIPT.contains("kill -0 \"$pid\""));
        assert!(RELAUNCH_SCRIPT.contains("-ge 150"));
    }
    #[cfg(unix)]
    #[test]
    fn relaunch_shell_preserves_spaces_and_metacharacters() {
        use std::ffi::OsString;
        let args = [
            OsString::from("%s"),
            OsString::from("two words; $(echo not-executed) ' quote"),
        ];
        let output = std::process::Command::new("/bin/sh")
            .args(relaunch_args(
                i32::MAX as u32,
                Path::new("/usr/bin/printf"),
                &args,
            ))
            .output()
            .unwrap();
        assert!(output.status.success());
        assert_eq!(output.stdout, args[1].as_encoded_bytes());
    }

    struct TestData(PathBuf);
    impl TestData {
        fn new() -> Self {
            static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
            let path = std::env::temp_dir().join(format!(
                "steward-pending-{}-{}",
                std::process::id(),
                NEXT.fetch_add(1, Ordering::SeqCst)
            ));
            fs::create_dir_all(&path).unwrap();
            Self(path)
        }
    }
    impl Drop for TestData {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    // 這組公開金鑰與簽章只用來驗證測試資料 b"test"。
    fn test_signature() -> (String, String) {
        let public = "untrusted comment: minisign public key E7620F1842B4E81F\nRWQf6LRCGA9i53mlYecO4IzT51TGPpvWucNSCh1CBM0QTaLn73Y7GFO3";
        let signature = "untrusted comment: signature from minisign secret key\nRWQf6LRCGA9i59SLOFxz6NxvASXDJeRtuZykwQepbDEGt87ig1BNpWaVWuNrm73YiIiJbq71Wi+dP9eKL8OC351vwIasSSbXxwA=\ntrusted comment: timestamp:1555779966\tfile:test\nQtKMXWyYcwdpZAlPF7tE2ENJkRd1ujvKjlj1m9RtHTBnZPa5WKU5uWRs5GoP5M/VqE81QFuMKI5k/SfNQUaOAA==";
        (STANDARD.encode(public), STANDARD.encode(signature))
    }

    fn test_pending(data: &Path, version: &str) -> PendingUpdate {
        let directory = safe_directory(data, version, true).unwrap();
        fs::write(directory.join("update.tar.gz"), b"test").unwrap();
        let pending = PendingUpdate {
            version: version.into(),
            file: format!("updates/{version}/update.tar.gz"),
            signature: test_signature().1,
            notes: "更新內容\nRelease notes".into(),
            downloaded_at: 123,
            notified: false,
        };
        write_state(
            data,
            &DesktopState {
                pending_update: Some(pending.clone()),
                ..Default::default()
            },
        )
        .unwrap();
        pending
    }

    #[test]
    fn pending_state_round_trip_preserves_camel_case_and_legacy_fields() {
        let data = TestData::new();
        fs::write(data.0.join("desktop-state.json"), br#"{"updatePrompt":{"version":"0.4.1","at":123},"herdrVersion":"herdr 1","kept":true}"#).unwrap();
        let mut state = read_state(&data.0);
        assert_eq!(state.pending_update, None);
        assert_eq!(state.update_downloading, None);
        assert_eq!(state.herdr_version.as_deref(), Some("herdr 1"));
        assert_eq!(state.other["kept"], true);
        let pending = test_pending(&data.0, "0.4.2");
        state.pending_update = Some(pending);
        state.update_downloading = Some(UpdateDownloading {
            version: "0.4.3".into(),
            started_at: 124,
        });
        write_state(&data.0, &state).unwrap();
        assert_eq!(read_state(&data.0), state);
        let json: serde_json::Value =
            serde_json::from_slice(&fs::read(data.0.join("desktop-state.json")).unwrap()).unwrap();
        assert_eq!(json["pendingUpdate"]["file"], "updates/0.4.2/update.tar.gz");
        assert_eq!(json["pendingUpdate"]["downloadedAt"], 123);
        assert_eq!(json["updateDownloading"]["startedAt"], 124);
        assert_eq!(json["kept"], true);
    }

    #[test]
    fn download_names_are_restricted_and_pending_paths_cannot_escape_updates() {
        assert_eq!(
            download_filename("https://example.invalid/a/App_0.4.2.app.tar.gz?x=1"),
            "App_0.4.2.app.tar.gz"
        );
        for url in [
            "https://example.invalid/",
            "https://example.invalid/..",
            "https://example.invalid/.",
            "https://example.invalid/a%20b",
            "https://example.invalid/a\\b",
            "https://example.invalid/中文",
        ] {
            assert_eq!(download_filename(url), "update.bin", "{url}");
        }
        let data = TestData::new();
        let pending = test_pending(&data.0, "0.4.2");
        assert!(pending_path(&data.0, &pending).is_some());
        for file in [
            "../update.tar.gz",
            "/tmp/update.tar.gz",
            "updates/0.4.2/../update.tar.gz",
            "updates/0.4.2/..",
            "updates/0.4.3/update.tar.gz",
        ] {
            let altered = PendingUpdate {
                file: file.into(),
                ..pending.clone()
            };
            assert!(pending_path(&data.0, &altered).is_none(), "{file}");
        }
        let altered = PendingUpdate {
            version: "../../outside".into(),
            ..pending
        };
        assert!(relative_pending_path(&altered).is_none());
    }

    #[test]
    fn already_installed_pending_versions_are_removed_with_their_directories() {
        for version in ["0.4.1", "0.4.2", "0.4.2-beta.1"] {
            let data = TestData::new();
            test_pending(&data.0, version);
            assert!(discard_obsolete(&data.0, "0.4.2").unwrap());
            assert!(read_state(&data.0).pending_update.is_none());
            assert!(!data.0.join("updates").exists());
        }
        let data = TestData::new();
        let pending = test_pending(&data.0, "0.4.3");
        assert!(!discard_obsolete(&data.0, "0.4.2").unwrap());
        assert_eq!(ready_pending(&data.0), Some(pending));
    }

    #[test]
    fn cached_signature_is_verified_and_tampering_never_stops_or_installs() {
        struct CachedSteps<'a> {
            data: &'a Path,
            pending: PendingUpdate,
            key: String,
            calls: Vec<&'static str>,
        }
        impl UpdateSteps for CachedSteps<'_> {
            type Bytes = Vec<u8>;
            fn download(&mut self) -> Result<Vec<u8>, String> {
                self.calls.push("read/verify");
                verified_pending(self.data, &self.pending, &self.key)
            }
            fn stop(&mut self) -> Result<(), String> {
                self.calls.push("stop");
                Ok(())
            }
            fn install(&mut self, _: Vec<u8>) -> Result<(), String> {
                self.calls.push("install");
                Ok(())
            }
            fn restart(&mut self) -> Result<(), String> {
                self.calls.push("restart");
                Ok(())
            }
            fn resume_services(&mut self) {
                self.calls.push("resume");
            }
        }
        let data = TestData::new();
        let pending = test_pending(&data.0, "0.4.2");
        let key = test_signature().0;
        assert_eq!(verified_pending(&data.0, &pending, &key).unwrap(), b"test");
        let mut steps = CachedSteps {
            data: &data.0,
            pending: pending.clone(),
            key: key.clone(),
            calls: vec![],
        };
        assert!(run_update(&mut steps).is_ok());
        assert_eq!(steps.calls, ["read/verify", "stop", "install", "restart"]);
        fs::write(data.0.join(&pending.file), b"Test").unwrap();
        steps.calls.clear();
        assert!(run_update(&mut steps).is_err());
        assert_eq!(steps.calls, ["read/verify"]);
        assert!(read_state(&data.0).pending_update.is_none());
        assert!(!data.0.join("updates").exists());
        assert!(verify_signature(b"test", "not a signature", &key).is_err());
    }

    #[test]
    fn quitting_installs_without_restarting_and_failures_resume() {
        let mut steps = FakeSteps {
            calls: vec![],
            download_fails: false,
            install_fails: false,
        };
        assert!(run_steps(&mut steps, false).is_ok());
        assert_eq!(steps.calls, ["download", "stop", "install"]);
        steps.calls.clear();
        steps.install_fails = true;
        assert!(run_steps(&mut steps, false).is_err());
        assert_eq!(steps.calls, ["download", "stop", "install", "resume"]);
    }

    #[test]
    fn ready_notification_is_claimed_only_once_per_version_and_survives_restart() {
        let data = TestData::new();
        test_pending(&data.0, "0.4.2");
        let mut state = read_state(&data.0);
        assert!(!claim_notification(&mut state, "0.4.3"));
        assert!(claim_notification(&mut state, "0.4.2"));
        assert!(!claim_notification(&mut state, "0.4.2"));
        write_state(&data.0, &state).unwrap();
        assert!(!claim_notification(&mut read_state(&data.0), "0.4.2"));
        test_pending(&data.0, "0.4.3");
        assert!(claim_notification(&mut read_state(&data.0), "0.4.3"));
    }

    #[test]
    fn downloading_status_expires_and_ready_requires_a_file() {
        let data = TestData::new();
        for (started_at, visible) in [
            (unix_seconds(), true),
            (unix_seconds() - 1801, false),
            (unix_seconds() + 60, false),
        ] {
            write_state(
                &data.0,
                &DesktopState {
                    update_downloading: Some(UpdateDownloading {
                        version: "0.4.2".into(),
                        started_at,
                    }),
                    ..Default::default()
                },
            )
            .unwrap();
            assert_eq!(downloading(&data.0).is_some(), visible);
        }
        let pending = test_pending(&data.0, "0.4.2");
        assert!(ready_pending(&data.0).is_some());
        fs::remove_file(data.0.join(pending.file)).unwrap();
        assert!(ready_pending(&data.0).is_none());
    }

    struct FakeSteps {
        calls: Vec<&'static str>,
        download_fails: bool,
        install_fails: bool,
    }
    impl UpdateSteps for FakeSteps {
        type Bytes = ();
        fn download(&mut self) -> Result<(), String> {
            self.calls.push("download");
            if self.download_fails {
                Err("invalid signature".into())
            } else {
                Ok(())
            }
        }
        fn stop(&mut self) -> Result<(), String> {
            self.calls.push("stop");
            Ok(())
        }
        fn install(&mut self, _: ()) -> Result<(), String> {
            self.calls.push("install");
            if self.install_fails {
                Err("cannot install".into())
            } else {
                Ok(())
            }
        }
        fn restart(&mut self) -> Result<(), String> {
            self.calls.push("restart");
            Ok(())
        }
        fn resume_services(&mut self) {
            self.calls.push("resume");
        }
    }
    #[test]
    fn download_failure_never_stops_services() {
        let mut steps = FakeSteps {
            calls: vec![],
            download_fails: true,
            install_fails: false,
        };
        assert!(run_update(&mut steps).is_err());
        assert_eq!(steps.calls, ["download"]);
    }
    #[test]
    fn install_failure_resumes_services() {
        let mut steps = FakeSteps {
            calls: vec![],
            download_fails: false,
            install_fails: true,
        };
        assert!(run_update(&mut steps).is_err());
        assert_eq!(steps.calls, ["download", "stop", "install", "resume"]);
    }
    #[test]
    fn successful_update_follows_the_required_order() {
        let mut steps = FakeSteps {
            calls: vec![],
            download_fails: false,
            install_fails: false,
        };
        assert!(run_update(&mut steps).is_ok());
        assert_eq!(steps.calls, ["download", "stop", "install", "restart"]);
    }
}
