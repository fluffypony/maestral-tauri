use crate::{rpc, tray};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet, VecDeque};
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Write};
use std::path::{Component, Path, PathBuf};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter, Manager};
use tokio::sync::mpsc::{self, error::TrySendError};
use unicode_normalization::UnicodeNormalization;
use uuid::Uuid;

const PROTOCOL_VERSION: u8 = 2;
const ACTIVATION_ARGUMENT: &str = "--maestral-file-action";
const REQUEST_SUFFIX: &str = ".json";
const MAX_REQUEST_BYTES: u64 = 64 * 1024;
const MAX_SELECTED_PATHS: usize = 100;
const MAX_PENDING_ACTIONS: usize = 128;
const MAX_READY_ACTIONS: usize = 128;
const MAX_REGISTERED_ROOTS: usize = 16;
const MAX_REQUEST_LIFETIME_MS: u64 = 30_000;
const MAX_CLOCK_SKEW_MS: u64 = 5_000;
const MANIFEST_LIFETIME_MS: u64 = 120_000;
const MAX_ROOT_ID_BYTES: usize = 192;
#[cfg(all(target_os = "macos", feature = "macos-app-group"))]
const MACOS_APP_GROUP_ID: &str = env!("MAESTRAL_MACOS_APP_GROUP_ID");
#[cfg(all(target_os = "macos", not(feature = "macos-app-group")))]
const FILE_ACTION_ROOT_REGISTRATION_ENABLED: bool = false;
#[cfg(any(not(target_os = "macos"), feature = "macos-app-group"))]
const FILE_ACTION_ROOT_REGISTRATION_ENABLED: bool = true;

#[derive(Debug, Clone, Copy, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum FileAction {
    Share,
    CopyLink,
    ViewOnDropbox,
    StopSyncing,
    ChooseFolders,
}

impl FileAction {
    fn needs_window(self) -> bool {
        !matches!(self, Self::CopyLink | Self::ViewOnDropbox)
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct FileActionRequest {
    version: u8,
    id: Uuid,
    root_id: String,
    action: FileAction,
    paths: Vec<String>,
    created_at_ms: u64,
    expires_at_ms: u64,
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RootRegistration {
    root_id: String,
    provider: String,
    config_name: String,
    local_path: String,
    ignore_symlinks: bool,
}

#[derive(Debug, Clone)]
struct RegisteredRoot {
    public: RootRegistration,
    path: PathBuf,
    canonical_path: PathBuf,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FileActionItem {
    local_path: String,
    provider_path: String,
    is_directory: bool,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ReadyFileAction {
    #[serde(skip)]
    root_id: String,
    #[serde(skip)]
    expires_at_ms: u64,
    version: u8,
    request_id: Uuid,
    action: FileAction,
    provider: String,
    config_name: String,
    items: Vec<FileActionItem>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct RootManifest<'a> {
    version: u8,
    expires_at_ms: u64,
    request_directory: String,
    activation_argument: &'static str,
    actions: [FileAction; 5],
    roots: Vec<&'a RootRegistration>,
}

#[derive(Default)]
struct BrokerInner {
    roots: HashMap<String, RegisteredRoot>,
    pending: Vec<FileActionRequest>,
    ready: VecDeque<ReadyFileAction>,
    seen: HashMap<Uuid, u64>,
}

#[derive(Default)]
pub struct FileActionBroker {
    inner: Mutex<BrokerInner>,
}

pub struct FileActionActivationQueue {
    sender: mpsc::Sender<Uuid>,
    receiver: Mutex<Option<mpsc::Receiver<Uuid>>>,
}

impl Default for FileActionActivationQueue {
    fn default() -> Self {
        let (sender, receiver) = mpsc::channel(MAX_PENDING_ACTIONS);
        Self {
            sender,
            receiver: Mutex::new(Some(receiver)),
        }
    }
}

impl FileActionBroker {
    fn register_root<F>(
        &self,
        registration: RootRegistration,
        now_ms: u64,
        mailbox_path: F,
    ) -> Result<usize, String>
    where
        F: FnOnce() -> Result<PathBuf, String>,
    {
        let root = validate_root(registration).map_err(display_error)?;
        let mut inner = self.lock()?;
        let changed = inner
            .roots
            .get(&root.public.root_id)
            .is_some_and(|old| old.public != root.public);
        let root_id = root.public.root_id.clone();
        let mut roots = inner.roots.clone();
        roots.insert(root_id.clone(), root);
        if roots.len() > MAX_REGISTERED_ROOTS {
            return Err("Too many file action roots are registered".to_owned());
        }
        let mailbox = mailbox_path()?;
        ensure_mailbox(&mailbox).map_err(display_error)?;
        write_manifest(&mailbox, &roots, now_ms).map_err(display_error)?;
        inner.roots = roots;
        if changed {
            inner.ready.retain(|action| action.root_id != root_id);
        }
        prune_state(&mut inner, now_ms);
        let before = inner.ready.len();
        resolve_pending(&mut inner, now_ms);
        Ok(inner.ready.len() - before)
    }

    fn unregister_root<F>(&self, root_id: &str, now_ms: u64, mailbox_path: F) -> Result<(), String>
    where
        F: FnOnce() -> Result<PathBuf, String>,
    {
        validate_root_id(root_id).map_err(display_error)?;
        let mut inner = self.lock()?;
        if !inner.roots.contains_key(root_id) {
            inner.pending.retain(|request| request.root_id != root_id);
            inner.ready.retain(|action| action.root_id != root_id);
            prune_state(&mut inner, now_ms);
            return Ok(());
        }
        let mailbox = mailbox_path()?;
        validate_mailbox(&mailbox).map_err(display_error)?;
        let mut roots = inner.roots.clone();
        roots.remove(root_id);
        write_manifest(&mailbox, &roots, now_ms).map_err(display_error)?;
        inner.roots = roots;
        inner.pending.retain(|request| request.root_id != root_id);
        inner.ready.retain(|action| action.root_id != root_id);
        prune_state(&mut inner, now_ms);
        Ok(())
    }

    fn ingest(&self, mailbox: &Path, token: Uuid, now_ms: u64) -> Result<FileAction, String> {
        validate_mailbox(mailbox).map_err(display_error)?;
        let request = claim_request(mailbox, token).map_err(display_error)?;
        validate_request(&request, token, now_ms).map_err(display_error)?;

        let action = request.action;
        let mut inner = self.lock()?;
        prune_state(&mut inner, now_ms);
        if inner.seen.contains_key(&request.id) {
            return Err("The file action request was already used".to_owned());
        }
        let expires_at_ms = request.expires_at_ms;

        if let Some(root) = inner.roots.get(&request.root_id) {
            if inner.ready.len() >= MAX_READY_ACTIONS {
                return Err("Too many file actions are ready".to_owned());
            }
            let ready = resolve_request(&request, root).map_err(display_error)?;
            inner.ready.push_back(ready);
        } else {
            if inner.pending.len() >= MAX_PENDING_ACTIONS {
                return Err("Too many file actions are pending".to_owned());
            }
            inner.pending.push(request);
        }
        inner.seen.insert(token, expires_at_ms);

        Ok(action)
    }

    fn take(&self) -> Result<Vec<ReadyFileAction>, String> {
        let mut inner = self.lock()?;
        let now = now_ms()?;
        prune_state(&mut inner, now);
        resolve_pending(&mut inner, now);
        Ok(inner.ready.drain(..).collect())
    }

    fn lock(&self) -> Result<std::sync::MutexGuard<'_, BrokerInner>, String> {
        self.inner
            .lock()
            .map_err(|_| "The file action broker is not available".to_owned())
    }
}

#[tauri::command]
pub async fn register_file_action_root(
    app: AppHandle,
    registration: RootRegistration,
) -> Result<(), String> {
    if !FILE_ACTION_ROOT_REGISTRATION_ENABLED {
        return Ok(());
    }

    let task_app = app.clone();
    let queued = tauri::async_runtime::spawn_blocking(move || {
        task_app
            .state::<FileActionBroker>()
            .register_root(registration, now_ms()?, || mailbox_path(&task_app))
    })
    .await
    .map_err(|error| format!("The file action worker failed: {error}"))??;
    if queued > 0 {
        app.emit("file-action-ready", ())
            .map_err(|error| error.to_string())?;
    }
    Ok(())
}

#[tauri::command]
pub async fn unregister_file_action_root(app: AppHandle, root_id: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        app.state::<FileActionBroker>()
            .unregister_root(&root_id, now_ms()?, || mailbox_path(&app))
    })
    .await
    .map_err(|error| format!("The file action worker failed: {error}"))?
}

#[tauri::command]
pub async fn take_file_actions(app: AppHandle) -> Result<Vec<ReadyFileAction>, String> {
    tauri::async_runtime::spawn_blocking(move || app.state::<FileActionBroker>().take())
        .await
        .map_err(|error| format!("The file action worker failed: {error}"))?
}

#[tauri::command]
pub fn show_main_window(app: AppHandle) {
    let _ = show_main_window_on_main_thread(&app);
}

impl FileActionActivationQueue {
    fn start(&self, app: &AppHandle, startup_token: Option<Uuid>) -> Result<(), String> {
        let mut receiver = self
            .receiver
            .lock()
            .map_err(|_| "The file action queue is not available".to_owned())?
            .take()
            .ok_or_else(|| "The file action queue is already running".to_owned())?;

        let worker_app = app.clone();
        tauri::async_runtime::spawn(async move {
            if let Some(token) = startup_token
                && let Err(error) = process_activation(&worker_app, token).await
            {
                eprintln!("File action activation failed: {error}");
            }
            while let Some(token) = receiver.recv().await {
                if let Err(error) = process_activation(&worker_app, token).await {
                    eprintln!("File action activation failed: {error}");
                }
            }
        });
        Ok(())
    }

    fn enqueue(&self, token: Uuid) -> Result<(), String> {
        self.sender.try_send(token).map_err(|error| match error {
            TrySendError::Full(_) => "The file action queue is full".to_owned(),
            TrySendError::Closed(_) => "The file action queue is not available".to_owned(),
        })
    }
}

pub fn start_activation_worker(app: &AppHandle, args: &[String]) -> Result<(), String> {
    let startup_token = match activation_token(args) {
        Ok(None) => None,
        Ok(Some(token)) => {
            hide_main_window(app);
            Some(token)
        }
        Err(_) => {
            hide_main_window(app);
            None
        }
    };
    app.state::<FileActionActivationQueue>()
        .start(app, startup_token)
}

pub fn handle_second_instance(app: &AppHandle, args: &[String]) {
    match activation_token(args) {
        Ok(None) => {
            let _ = show_main_window_on_main_thread(app);
        }
        Ok(Some(token)) => {
            if app
                .state::<FileActionActivationQueue>()
                .enqueue(token)
                .is_err()
            {
                let _ = show_main_window_on_main_thread(app);
            }
        }
        Err(_) => {}
    }
}

async fn process_activation(app: &AppHandle, token: Uuid) -> Result<(), String> {
    let task_app = app.clone();
    let action = tauri::async_runtime::spawn_blocking(move || {
        let mailbox = mailbox_path(&task_app)?;
        task_app
            .state::<FileActionBroker>()
            .ingest(&mailbox, token, now_ms()?)
    })
    .await
    .map_err(|error| format!("The file action worker failed: {error}"))??;
    app.emit("file-action-ready", ())
        .map_err(|error| error.to_string())?;
    if action.needs_window() {
        show_main_window_on_main_thread(app)?;
    }
    Ok(())
}

fn show_main_window_on_main_thread(app: &AppHandle) -> Result<(), String> {
    let window_app = app.clone();
    app.run_on_main_thread(move || tray::show_main_window(&window_app))
        .map_err(|error| error.to_string())
}

fn hide_main_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.hide();
    }
}

fn activation_token(args: &[String]) -> Result<Option<Uuid>, &'static str> {
    let Some(index) = args
        .iter()
        .position(|argument| argument == ACTIVATION_ARGUMENT)
    else {
        return Ok(None);
    };
    if args
        .iter()
        .filter(|arg| *arg == ACTIVATION_ARGUMENT)
        .count()
        != 1
        || index + 2 != args.len()
        || index > 1
    {
        return Err("The file action activation arguments are invalid");
    }
    let raw = &args[index + 1];
    let token = Uuid::parse_str(raw).map_err(|_| "The file action token is invalid")?;
    if token.hyphenated().to_string() != *raw || token.get_version_num() != 4 {
        return Err("The file action token is not canonical");
    }
    Ok(Some(token))
}

fn mailbox_path(_app: &AppHandle) -> Result<PathBuf, String> {
    #[cfg(target_os = "macos")]
    {
        return macos_mailbox_path();
    }

    #[cfg(target_os = "linux")]
    {
        if let Some(runtime) = std::env::var_os("XDG_RUNTIME_DIR") {
            let runtime = PathBuf::from(runtime);
            validate_runtime_directory(&runtime).map_err(display_error)?;
            return Ok(runtime.join("maestral").join("file-actions"));
        }
        return _app
            .path()
            .app_local_data_dir()
            .map(|path| path.join("file-actions"))
            .map_err(|error| error.to_string());
    }

    #[cfg(windows)]
    {
        let local =
            std::env::var_os("LOCALAPPDATA").ok_or_else(|| "LOCALAPPDATA is not set".to_owned())?;
        return Ok(PathBuf::from(local)
            .join("Maestral Data")
            .join("FileActions"));
    }

    #[allow(unreachable_code)]
    _app.path()
        .app_local_data_dir()
        .map(|path| path.join("file-actions"))
        .map_err(|error| error.to_string())
}

#[cfg(all(target_os = "macos", feature = "macos-app-group"))]
fn macos_mailbox_path() -> Result<PathBuf, String> {
    use objc2_foundation::{NSFileManager, NSString};

    let identifier = NSString::from_str(MACOS_APP_GROUP_ID);
    let container = NSFileManager::defaultManager()
        .containerURLForSecurityApplicationGroupIdentifier(&identifier)
        .ok_or_else(|| "The macOS App Group container is unavailable".to_owned())?;
    let path = container
        .to_file_path()
        .ok_or_else(|| "The macOS App Group container URL is invalid".to_owned())?;
    Ok(path.join("FileActions"))
}

#[cfg(all(target_os = "macos", not(feature = "macos-app-group")))]
fn macos_mailbox_path() -> Result<PathBuf, String> {
    Err("File-manager actions require a signed macOS release".to_owned())
}

#[cfg(target_os = "linux")]
fn validate_runtime_directory(path: &Path) -> io::Result<()> {
    use std::os::unix::fs::MetadataExt;

    let metadata = fs::symlink_metadata(path)?;
    if is_link_like(&metadata) || !metadata.is_dir() || metadata.mode() & 0o077 != 0 {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "XDG_RUNTIME_DIR is not a private directory",
        ));
    }
    validate_owner(&metadata)
}

fn ensure_mailbox(mailbox: &Path) -> io::Result<()> {
    ensure_private_directory(mailbox)?;
    ensure_private_directory(&mailbox.join("requests"))?;
    ensure_private_directory(&mailbox.join("processing"))
}

fn validate_mailbox(mailbox: &Path) -> io::Result<()> {
    validate_private_directory(mailbox)?;
    validate_private_directory(&mailbox.join("requests"))?;
    validate_private_directory(&mailbox.join("processing"))
}

fn ensure_private_directory(path: &Path) -> io::Result<()> {
    fs::create_dir_all(path)?;
    let metadata = fs::symlink_metadata(path)?;
    if is_link_like(&metadata) || !metadata.is_dir() {
        return Err(invalid_data("The mailbox path is not a directory"));
    }
    validate_owner(&metadata)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(0o700))?;
    }

    #[cfg(windows)]
    {
        ensure_private_windows_directory(path)
    }

    #[cfg(not(windows))]
    {
        validate_private_directory(path)
    }
}

fn validate_private_directory(path: &Path) -> io::Result<()> {
    let metadata = fs::symlink_metadata(path)?;
    if is_link_like(&metadata) || !metadata.is_dir() {
        return Err(invalid_data("The mailbox path is not a directory"));
    }
    validate_owner_and_mode(&metadata, true)
}

fn validate_owner_and_mode(metadata: &fs::Metadata, directory: bool) -> io::Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        validate_owner(metadata)?;
        let expected = if directory { 0o700 } else { 0o600 };
        if metadata.mode() & 0o777 != expected {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "The mailbox item permissions are not private",
            ));
        }
        if !directory && metadata.nlink() != 1 {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "The mailbox request has more than one link",
            ));
        }
    }

    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        use windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT;
        if metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "The mailbox item is a reparse point",
            ));
        }
    }

    let _ = directory;
    Ok(())
}

fn is_link_like(metadata: &fs::Metadata) -> bool {
    if metadata.file_type().is_symlink() {
        return true;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        use windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT;
        metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
    }
    #[cfg(not(windows))]
    {
        false
    }
}

fn validate_owner(metadata: &fs::Metadata) -> io::Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if metadata.uid() != unsafe { libc::geteuid() } {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "The mailbox item has another owner",
            ));
        }
    }
    let _ = metadata;
    Ok(())
}

#[cfg(windows)]
struct WindowsSid {
    storage: Vec<usize>,
}

#[cfg(windows)]
impl WindowsSid {
    fn as_ptr(&self) -> windows_sys::Win32::Security::PSID {
        self.storage.as_ptr().cast_mut().cast()
    }
}

#[cfg(windows)]
struct WindowsLocalAllocation(*mut core::ffi::c_void);

#[cfg(windows)]
impl Drop for WindowsLocalAllocation {
    fn drop(&mut self) {
        use windows_sys::Win32::Foundation::LocalFree;

        if !self.0.is_null() {
            unsafe {
                LocalFree(self.0);
            }
        }
    }
}

#[cfg(windows)]
fn current_windows_user_sid() -> io::Result<WindowsSid> {
    use std::ptr::null_mut;
    use windows_sys::Win32::Foundation::{CloseHandle, HANDLE};
    use windows_sys::Win32::Security::{
        CopySid, GetLengthSid, GetTokenInformation, TOKEN_QUERY, TOKEN_USER, TokenUser,
    };
    use windows_sys::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};

    let mut token: HANDLE = null_mut();
    if unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) } == 0 {
        return Err(io::Error::last_os_error());
    }
    let result = (|| {
        let mut token_size = 0;
        unsafe {
            GetTokenInformation(token, TokenUser, null_mut(), 0, &mut token_size);
        }
        if token_size == 0 {
            return Err(io::Error::last_os_error());
        }
        let word_size = std::mem::size_of::<usize>();
        let mut token_storage = vec![0_usize; (token_size as usize).div_ceil(word_size)];
        if unsafe {
            GetTokenInformation(
                token,
                TokenUser,
                token_storage.as_mut_ptr().cast(),
                token_size,
                &mut token_size,
            )
        } == 0
        {
            return Err(io::Error::last_os_error());
        }
        let token_user = unsafe { &*(token_storage.as_ptr().cast::<TOKEN_USER>()) };
        let sid_size = unsafe { GetLengthSid(token_user.User.Sid) };
        if sid_size == 0 {
            return Err(io::Error::last_os_error());
        }
        let word_size = std::mem::size_of::<usize>();
        let mut storage = vec![0_usize; (sid_size as usize).div_ceil(word_size)];
        if unsafe { CopySid(sid_size, storage.as_mut_ptr().cast(), token_user.User.Sid) } == 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(WindowsSid { storage })
    })();
    unsafe {
        CloseHandle(token);
    }
    result
}

#[cfg(windows)]
fn ensure_private_windows_directory(path: &Path) -> io::Result<()> {
    use std::os::windows::fs::OpenOptionsExt;
    use windows_sys::Win32::Storage::FileSystem::{
        FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT, FILE_SHARE_DELETE,
        FILE_SHARE_READ, FILE_SHARE_WRITE, READ_CONTROL, WRITE_DAC,
    };

    let mut options = OpenOptions::new();
    options
        .access_mode(READ_CONTROL | WRITE_DAC)
        .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT);
    let directory = options.open(path)?;
    validate_windows_file_kind(&directory, true)?;
    let user = current_windows_user_sid()?;

    if validate_windows_security(&directory, &user, true).is_ok() {
        return Ok(());
    }
    validate_windows_owner(&directory, &user)?;
    set_private_windows_dacl(&directory, &user)?;
    validate_windows_security(&directory, &user, true)
}

#[cfg(windows)]
fn validate_windows_request(file: &File) -> io::Result<()> {
    validate_windows_file_kind(file, false)?;
    let user = current_windows_user_sid()?;
    validate_windows_security(file, &user, false)
}

#[cfg(windows)]
fn validate_windows_file_kind(file: &File, directory: bool) -> io::Result<()> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::{
        BY_HANDLE_FILE_INFORMATION, FILE_ATTRIBUTE_DIRECTORY, FILE_ATTRIBUTE_REPARSE_POINT,
        GetFileInformationByHandle,
    };

    let mut information = BY_HANDLE_FILE_INFORMATION::default();
    if unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut information) } == 0 {
        return Err(io::Error::last_os_error());
    }
    let attributes = information.dwFileAttributes;
    let is_directory = attributes & FILE_ATTRIBUTE_DIRECTORY != 0;
    if attributes & FILE_ATTRIBUTE_REPARSE_POINT != 0 || is_directory != directory {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "The mailbox item type is not valid",
        ));
    }
    if !directory && information.nNumberOfLinks != 1 {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "The mailbox request has more than one link",
        ));
    }
    Ok(())
}

#[cfg(windows)]
fn validate_windows_owner(file: &File, user: &WindowsSid) -> io::Result<()> {
    use std::os::windows::io::AsRawHandle;
    use std::ptr::null_mut;
    use windows_sys::Win32::Foundation::ERROR_SUCCESS;
    use windows_sys::Win32::Security::Authorization::{GetSecurityInfo, SE_FILE_OBJECT};
    use windows_sys::Win32::Security::{
        EqualSid, OWNER_SECURITY_INFORMATION, PSECURITY_DESCRIPTOR, PSID,
    };

    let mut owner: PSID = null_mut();
    let mut descriptor: PSECURITY_DESCRIPTOR = null_mut();
    let status = unsafe {
        GetSecurityInfo(
            file.as_raw_handle(),
            SE_FILE_OBJECT,
            OWNER_SECURITY_INFORMATION,
            &mut owner,
            null_mut(),
            null_mut(),
            null_mut(),
            &mut descriptor,
        )
    };
    if status != ERROR_SUCCESS {
        return Err(io::Error::from_raw_os_error(status as i32));
    }
    let _descriptor = WindowsLocalAllocation(descriptor);
    if owner.is_null() || unsafe { EqualSid(owner, user.as_ptr()) } == 0 {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "The mailbox item has another owner",
        ));
    }
    Ok(())
}

#[cfg(windows)]
fn validate_windows_security(
    file: &File,
    user: &WindowsSid,
    require_protected_dacl: bool,
) -> io::Result<()> {
    use std::os::windows::io::AsRawHandle;
    use std::ptr::{addr_of, null_mut};
    use windows_sys::Win32::Foundation::ERROR_SUCCESS;
    use windows_sys::Win32::Security::Authorization::{GetSecurityInfo, SE_FILE_OBJECT};
    use windows_sys::Win32::Security::{
        ACCESS_ALLOWED_ACE, ACE_HEADER, ACL, ACL_SIZE_INFORMATION, AclSizeInformation,
        DACL_SECURITY_INFORMATION, EqualSid, GetAce, GetAclInformation,
        GetSecurityDescriptorControl, OWNER_SECURITY_INFORMATION, PSECURITY_DESCRIPTOR, PSID,
        SE_DACL_PROTECTED,
    };
    use windows_sys::Win32::System::SystemServices::ACCESS_ALLOWED_ACE_TYPE;

    let mut owner: PSID = null_mut();
    let mut dacl: *mut ACL = null_mut();
    let mut descriptor: PSECURITY_DESCRIPTOR = null_mut();
    let status = unsafe {
        GetSecurityInfo(
            file.as_raw_handle(),
            SE_FILE_OBJECT,
            OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION,
            &mut owner,
            null_mut(),
            &mut dacl,
            null_mut(),
            &mut descriptor,
        )
    };
    if status != ERROR_SUCCESS {
        return Err(io::Error::from_raw_os_error(status as i32));
    }
    let _descriptor = WindowsLocalAllocation(descriptor);
    if owner.is_null() || unsafe { EqualSid(owner, user.as_ptr()) } == 0 {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "The mailbox item has another owner",
        ));
    }
    if dacl.is_null() {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "The mailbox item has no access control list",
        ));
    }

    if require_protected_dacl {
        let mut control = 0;
        let mut revision = 0;
        if unsafe { GetSecurityDescriptorControl(descriptor, &mut control, &mut revision) } == 0 {
            return Err(io::Error::last_os_error());
        }
        if control & SE_DACL_PROTECTED == 0 {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "The mailbox access control list is not protected",
            ));
        }
    }

    let mut information = ACL_SIZE_INFORMATION::default();
    if unsafe {
        GetAclInformation(
            dacl,
            (&mut information as *mut ACL_SIZE_INFORMATION).cast(),
            std::mem::size_of::<ACL_SIZE_INFORMATION>() as u32,
            AclSizeInformation,
        )
    } == 0
    {
        return Err(io::Error::last_os_error());
    }
    if information.AceCount == 0 {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "The mailbox access control list is empty",
        ));
    }

    for index in 0..information.AceCount {
        let mut raw_ace = null_mut();
        if unsafe { GetAce(dacl, index, &mut raw_ace) } == 0 {
            return Err(io::Error::last_os_error());
        }
        let header = unsafe { &*raw_ace.cast::<ACE_HEADER>() };
        if u32::from(header.AceType) != ACCESS_ALLOWED_ACE_TYPE
            || usize::from(header.AceSize) < std::mem::size_of::<ACCESS_ALLOWED_ACE>()
        {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "The mailbox access control list is not owner-only",
            ));
        }
        let ace = unsafe { &*raw_ace.cast::<ACCESS_ALLOWED_ACE>() };
        let ace_sid = addr_of!(ace.SidStart).cast_mut().cast();
        if unsafe { EqualSid(ace_sid, user.as_ptr()) } == 0 {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "The mailbox access control list is not owner-only",
            ));
        }
    }
    Ok(())
}

#[cfg(windows)]
fn set_private_windows_dacl(file: &File, user: &WindowsSid) -> io::Result<()> {
    use std::os::windows::io::AsRawHandle;
    use std::ptr::null_mut;
    use windows_sys::Win32::Foundation::ERROR_SUCCESS;
    use windows_sys::Win32::Security::Authorization::{
        EXPLICIT_ACCESS_W, NO_MULTIPLE_TRUSTEE, SE_FILE_OBJECT, SET_ACCESS, SetEntriesInAclW,
        SetSecurityInfo, TRUSTEE_IS_SID, TRUSTEE_IS_USER, TRUSTEE_W,
    };
    use windows_sys::Win32::Security::{
        DACL_SECURITY_INFORMATION, PROTECTED_DACL_SECURITY_INFORMATION,
        SUB_CONTAINERS_AND_OBJECTS_INHERIT,
    };
    use windows_sys::Win32::Storage::FileSystem::FILE_ALL_ACCESS;

    let entry = EXPLICIT_ACCESS_W {
        grfAccessPermissions: FILE_ALL_ACCESS,
        grfAccessMode: SET_ACCESS,
        grfInheritance: SUB_CONTAINERS_AND_OBJECTS_INHERIT,
        Trustee: TRUSTEE_W {
            pMultipleTrustee: null_mut(),
            MultipleTrusteeOperation: NO_MULTIPLE_TRUSTEE,
            TrusteeForm: TRUSTEE_IS_SID,
            TrusteeType: TRUSTEE_IS_USER,
            ptstrName: user.as_ptr().cast(),
        },
    };
    let mut dacl = null_mut();
    let status = unsafe { SetEntriesInAclW(1, &entry, null_mut(), &mut dacl) };
    if status != ERROR_SUCCESS {
        return Err(io::Error::from_raw_os_error(status as i32));
    }
    let _dacl = WindowsLocalAllocation(dacl.cast());
    let status = unsafe {
        SetSecurityInfo(
            file.as_raw_handle(),
            SE_FILE_OBJECT,
            DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION,
            null_mut(),
            null_mut(),
            dacl,
            null_mut(),
        )
    };
    if status != ERROR_SUCCESS {
        return Err(io::Error::from_raw_os_error(status as i32));
    }
    Ok(())
}

fn claim_request(mailbox: &Path, token: Uuid) -> io::Result<FileActionRequest> {
    let filename = format!("{}{REQUEST_SUFFIX}", token.hyphenated());
    let source = mailbox.join("requests").join(&filename);
    let claimed = mailbox.join("processing").join(filename);

    fs::hard_link(&source, &claimed)?;
    if let Err(error) = fs::remove_file(&source) {
        let _ = fs::remove_file(&claimed);
        return Err(error);
    }

    let result = read_request(&claimed);
    let _ = fs::remove_file(&claimed);
    result
}

fn read_request(path: &Path) -> io::Result<FileActionRequest> {
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        use windows_sys::Win32::Storage::FileSystem::FILE_FLAG_OPEN_REPARSE_POINT;
        options.custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
    }
    let mut file = options.open(path)?;
    let metadata = file.metadata()?;
    if !metadata.is_file() || metadata.len() > MAX_REQUEST_BYTES {
        return Err(invalid_data("The mailbox request size is not valid"));
    }
    validate_owner_and_mode(&metadata, false)?;
    #[cfg(windows)]
    validate_windows_request(&file)?;

    let mut bytes = Vec::with_capacity(metadata.len() as usize);
    Read::by_ref(&mut file)
        .take(MAX_REQUEST_BYTES + 1)
        .read_to_end(&mut bytes)?;
    if bytes.len() as u64 > MAX_REQUEST_BYTES {
        return Err(invalid_data("The mailbox request is too large"));
    }
    serde_json::from_slice(&bytes).map_err(|error| invalid_data(error.to_string()))
}

fn validate_request(request: &FileActionRequest, token: Uuid, now_ms: u64) -> io::Result<()> {
    if request.version != PROTOCOL_VERSION || request.id != token {
        return Err(invalid_data("The mailbox request identity is not valid"));
    }
    validate_root_id(&request.root_id)?;
    if request.paths.is_empty() || request.paths.len() > MAX_SELECTED_PATHS {
        return Err(invalid_data("The selected path count is not valid"));
    }
    if request.created_at_ms > now_ms.saturating_add(MAX_CLOCK_SKEW_MS)
        || request.expires_at_ms <= now_ms
        || request.expires_at_ms < request.created_at_ms
        || request.expires_at_ms - request.created_at_ms > MAX_REQUEST_LIFETIME_MS
    {
        return Err(invalid_data("The mailbox request has expired"));
    }
    Ok(())
}

fn validate_root(registration: RootRegistration) -> io::Result<RegisteredRoot> {
    validate_root_id(&registration.root_id)?;
    if !valid_provider(&registration.provider) {
        return Err(invalid_data("The file action provider is not valid"));
    }
    rpc::validate_config_name(&registration.config_name)
        .map_err(|error| invalid_data(error.to_string()))?;
    if registration.local_path.len() > 32_768
        || registration.local_path.chars().any(char::is_control)
    {
        return Err(invalid_data("The registered local path is not valid"));
    }

    let path = PathBuf::from(&registration.local_path);
    if !path.is_absolute() {
        return Err(invalid_data("The registered local path is not absolute"));
    }
    let metadata = fs::symlink_metadata(&path)?;
    if is_link_like(&metadata) || !metadata.is_dir() {
        return Err(invalid_data("The registered local path is not a directory"));
    }
    if path
        .components()
        .any(|component| matches!(component, Component::CurDir | Component::ParentDir))
    {
        return Err(invalid_data(
            "The registered local path has an unsafe component",
        ));
    }
    let canonical_path = fs::canonicalize(&path)?;
    let mut public = registration;
    public.local_path = path_to_string(&path)?;
    Ok(RegisteredRoot {
        public,
        path,
        canonical_path,
    })
}

fn validate_root_id(root_id: &str) -> io::Result<()> {
    if root_id.is_empty()
        || root_id.len() > MAX_ROOT_ID_BYTES
        || !root_id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-' | b':'))
    {
        return Err(invalid_data("The file action root ID is not valid"));
    }
    Ok(())
}

fn valid_provider(provider: &str) -> bool {
    provider.len() <= 32
        && provider
            .bytes()
            .next()
            .is_some_and(|byte| byte.is_ascii_lowercase())
        && provider.bytes().all(|byte| {
            byte.is_ascii_lowercase() || byte.is_ascii_digit() || matches!(byte, b'_' | b'-')
        })
}

fn resolve_pending(inner: &mut BrokerInner, now_ms: u64) {
    let mut pending = Vec::new();
    for request in inner.pending.drain(..) {
        if request.expires_at_ms <= now_ms {
            continue;
        }
        let Some(root) = inner.roots.get(&request.root_id) else {
            pending.push(request);
            continue;
        };
        if inner.ready.len() >= MAX_READY_ACTIONS {
            pending.push(request);
            continue;
        }
        if let Ok(ready) = resolve_request(&request, root) {
            inner.ready.push_back(ready);
        }
    }
    inner.pending = pending;
}

fn resolve_request(
    request: &FileActionRequest,
    root: &RegisteredRoot,
) -> io::Result<ReadyFileAction> {
    if request.action == FileAction::ViewOnDropbox
        && (root.public.provider != "dropbox" || request.paths.len() != 1)
    {
        return Err(invalid_data(
            "View on Dropbox requires one path from a Dropbox root",
        ));
    }
    let mut items = Vec::with_capacity(request.paths.len());
    let mut selected = HashSet::with_capacity(request.paths.len());
    for raw_path in &request.paths {
        if raw_path.len() > 32_768 || raw_path.chars().any(char::is_control) {
            return Err(invalid_data("A selected path is not valid"));
        }
        let path = PathBuf::from(raw_path);
        let (relative, metadata) = secure_relative_path(root, &path)?;
        let provider_path = provider_path(&relative)?;
        if request.action == FileAction::StopSyncing && provider_path == "/" {
            return Err(invalid_data("The provider root cannot stop syncing"));
        }
        let local_path = path_to_string(&path)?;
        if !selected.insert(provider_path.to_lowercase()) {
            return Err(invalid_data("A selected path occurs more than once"));
        }
        items.push(FileActionItem {
            local_path,
            provider_path,
            is_directory: metadata.is_dir(),
        });
    }

    Ok(ReadyFileAction {
        root_id: request.root_id.clone(),
        expires_at_ms: request.expires_at_ms,
        version: PROTOCOL_VERSION,
        request_id: request.id,
        action: request.action,
        provider: root.public.provider.clone(),
        config_name: root.public.config_name.clone(),
        items,
    })
}

fn secure_relative_path(
    root: &RegisteredRoot,
    selected: &Path,
) -> io::Result<(PathBuf, fs::Metadata)> {
    if !selected.is_absolute() {
        return Err(invalid_data("A selected path is not absolute"));
    }
    let relative = relative_to_root(&root.path, selected)
        .ok_or_else(|| invalid_data("A selected path is outside the registered root"))?;

    let mut current = root.path.clone();
    let mut metadata = fs::symlink_metadata(&current)?;
    if is_link_like(&metadata) || !metadata.is_dir() {
        return Err(invalid_data("The registered root is no longer safe"));
    }
    for component in relative.components() {
        let Component::Normal(name) = component else {
            return Err(invalid_data("A selected path has an unsafe component"));
        };
        current.push(name);
        metadata = fs::symlink_metadata(&current)?;
        if is_link_like(&metadata) {
            return Err(invalid_data("A selected path contains a symbolic link"));
        }
    }

    let canonical = fs::canonicalize(&current)?;
    if relative_to_root(&root.canonical_path, &canonical).is_none() {
        return Err(invalid_data("A selected path escapes the registered root"));
    }
    Ok((relative, metadata))
}

fn relative_to_root(root: &Path, selected: &Path) -> Option<PathBuf> {
    #[cfg(windows)]
    {
        if !windows_path_starts_with(root, selected) {
            return None;
        }
        Some(
            selected
                .components()
                .skip(root.components().count())
                .collect(),
        )
    }

    #[cfg(not(windows))]
    {
        selected.strip_prefix(root).ok().map(Path::to_path_buf)
    }
}

#[cfg(windows)]
fn windows_path_starts_with(root: &Path, selected: &Path) -> bool {
    let root: Vec<_> = root.components().map(component_key).collect();
    let selected: Vec<_> = selected.components().map(component_key).collect();
    components_start_with(&root, &selected, true)
}

#[cfg(windows)]
fn component_key(component: Component<'_>) -> String {
    component.as_os_str().to_string_lossy().into_owned()
}

#[cfg(any(windows, test))]
fn components_start_with(root: &[String], selected: &[String], case_insensitive: bool) -> bool {
    root.len() <= selected.len()
        && root.iter().zip(selected).all(|(expected, actual)| {
            if case_insensitive {
                expected.eq_ignore_ascii_case(actual)
            } else {
                expected == actual
            }
        })
}

fn provider_path(relative: &Path) -> io::Result<String> {
    let mut components = Vec::new();
    for component in relative.components() {
        let Component::Normal(name) = component else {
            return Err(invalid_data("A selected path has an unsafe component"));
        };
        let name = name
            .to_str()
            .ok_or_else(|| invalid_data("A selected path is not UTF-8"))?;
        components.push(name.nfc().collect::<String>());
    }
    if components.is_empty() {
        Ok("/".to_owned())
    } else {
        Ok(format!("/{}", components.join("/")))
    }
}

fn write_manifest(
    mailbox: &Path,
    roots: &HashMap<String, RegisteredRoot>,
    now_ms: u64,
) -> io::Result<()> {
    let mut public_roots: Vec<_> = roots.values().map(|root| &root.public).collect();
    public_roots.sort_by(|left, right| left.root_id.cmp(&right.root_id));
    let manifest = RootManifest {
        version: PROTOCOL_VERSION,
        expires_at_ms: now_ms.saturating_add(MANIFEST_LIFETIME_MS),
        request_directory: path_to_string(&mailbox.join("requests"))?,
        activation_argument: ACTIVATION_ARGUMENT,
        actions: [
            FileAction::Share,
            FileAction::CopyLink,
            FileAction::ViewOnDropbox,
            FileAction::StopSyncing,
            FileAction::ChooseFolders,
        ],
        roots: public_roots,
    };
    let bytes = serde_json::to_vec(&manifest).map_err(|error| invalid_data(error.to_string()))?;
    atomic_private_write(&mailbox.join("roots.json"), &bytes)
}

fn atomic_private_write(path: &Path, bytes: &[u8]) -> io::Result<()> {
    let parent = path
        .parent()
        .ok_or_else(|| invalid_data("The manifest path has no parent"))?;
    let temporary = parent.join(format!(".roots-{}.tmp", Uuid::new_v4().hyphenated()));
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600).custom_flags(libc::O_NOFOLLOW);
    }
    let mut file = options.open(&temporary)?;
    let result = (|| {
        file.write_all(bytes)?;
        file.sync_all()?;
        replace_file(&temporary, path)?;
        sync_directory(parent)
    })();
    if result.is_err() {
        let _ = fs::remove_file(&temporary);
    }
    result
}

#[cfg(not(windows))]
fn replace_file(source: &Path, destination: &Path) -> io::Result<()> {
    fs::rename(source, destination)
}

#[cfg(windows)]
fn replace_file(source: &Path, destination: &Path) -> io::Result<()> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::{
        MOVEFILE_REPLACE_EXISTING, MOVEFILE_WRITE_THROUGH, MoveFileExW,
    };

    let source: Vec<u16> = source.as_os_str().encode_wide().chain(Some(0)).collect();
    let destination: Vec<u16> = destination
        .as_os_str()
        .encode_wide()
        .chain(Some(0))
        .collect();
    if unsafe {
        MoveFileExW(
            source.as_ptr(),
            destination.as_ptr(),
            MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH,
        )
    } == 0
    {
        Err(io::Error::last_os_error())
    } else {
        Ok(())
    }
}

fn sync_directory(path: &Path) -> io::Result<()> {
    #[cfg(unix)]
    return File::open(path)?.sync_all();

    #[cfg(not(unix))]
    {
        let _ = path;
        Ok(())
    }
}

fn prune_state(inner: &mut BrokerInner, now_ms: u64) {
    inner.seen.retain(|_, expires_at| *expires_at > now_ms);
    inner
        .pending
        .retain(|request| request.expires_at_ms > now_ms);
    inner.ready.retain(|request| request.expires_at_ms > now_ms);
}

fn now_ms() -> Result<u64, String> {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as u64)
        .map_err(|_| "The system clock is before the Unix epoch".to_owned())
}

fn path_to_string(path: &Path) -> io::Result<String> {
    path.to_str()
        .map(str::to_owned)
        .ok_or_else(|| invalid_data("A local path is not UTF-8"))
}

fn invalid_data(message: impl Into<String>) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, message.into())
}

fn display_error(error: io::Error) -> String {
    error.to_string()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use tempfile::TempDir;

    const NOW: u64 = 1_800_000_000_000;

    struct Fixture {
        temp: TempDir,
        mailbox: PathBuf,
        root: PathBuf,
        broker: FileActionBroker,
    }

    impl Fixture {
        fn new() -> Self {
            let temp = tempfile::tempdir().unwrap();
            let mailbox = temp.path().join("mailbox");
            let root = temp.path().join("Dropbox");
            fs::create_dir(&root).unwrap();
            fs::create_dir(root.join("Projects")).unwrap();
            fs::write(root.join("Projects").join("notes.txt"), b"notes").unwrap();
            let broker = FileActionBroker::default();
            broker
                .register_root(registration("root-a", &root), NOW, || Ok(mailbox.clone()))
                .unwrap();
            Self {
                temp,
                mailbox,
                root,
                broker,
            }
        }

        fn request(&self, token: Uuid, action: FileAction, paths: Vec<String>) {
            write_request(
                &self.mailbox,
                token,
                json!({
                    "version": 2,
                    "id": token,
                    "rootId": "root-a",
                    "action": action,
                    "paths": paths,
                    "createdAtMs": NOW - 100,
                    "expiresAtMs": NOW + 5_000,
                }),
            );
        }
    }

    fn registration(root_id: &str, path: &Path) -> RootRegistration {
        RootRegistration {
            root_id: root_id.to_owned(),
            provider: "dropbox".to_owned(),
            config_name: "work".to_owned(),
            local_path: path.to_str().unwrap().to_owned(),
            ignore_symlinks: true,
        }
    }

    fn write_request(mailbox: &Path, token: Uuid, value: serde_json::Value) {
        ensure_mailbox(mailbox).unwrap();
        let path = mailbox
            .join("requests")
            .join(format!("{token}{REQUEST_SUFFIX}"));
        let bytes = serde_json::to_vec(&value).unwrap();
        let mut options = OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        options.open(path).unwrap().write_all(&bytes).unwrap();
    }

    #[test]
    fn resolves_exact_paths_for_a_provider_neutral_payload() {
        let fixture = Fixture::new();
        let token = Uuid::new_v4();
        fixture.request(
            token,
            FileAction::Share,
            vec![
                fixture
                    .root
                    .join("Projects/notes.txt")
                    .to_str()
                    .unwrap()
                    .to_owned(),
            ],
        );

        assert_eq!(
            fixture.broker.ingest(&fixture.mailbox, token, NOW),
            Ok(FileAction::Share)
        );
        let actions = fixture.broker.take().unwrap();
        assert_eq!(actions.len(), 1);
        assert_eq!(actions[0].request_id, token);
        assert_eq!(actions[0].provider, "dropbox");
        assert_eq!(actions[0].config_name, "work");
        assert_eq!(actions[0].items[0].provider_path, "/Projects/notes.txt");
        assert!(!actions[0].items[0].is_directory);
        let payload = serde_json::to_value(&actions[0]).unwrap();
        assert_eq!(payload.as_object().unwrap().len(), 6);
        assert_eq!(payload["items"][0].as_object().unwrap().len(), 3);
        assert_eq!(payload["items"][0]["isDirectory"], false);
        assert!(payload.get("rootId").is_none());
        assert_eq!(payload["action"], "share");
    }

    #[test]
    fn resolves_one_dropbox_view_action_without_showing_the_window() {
        let fixture = Fixture::new();
        let token = Uuid::new_v4();
        fixture.request(
            token,
            FileAction::ViewOnDropbox,
            vec![fixture.root.join("Projects").to_str().unwrap().to_owned()],
        );

        assert_eq!(
            fixture.broker.ingest(&fixture.mailbox, token, NOW),
            Ok(FileAction::ViewOnDropbox)
        );
        let actions = fixture.broker.take().unwrap();
        assert_eq!(actions.len(), 1);
        assert_eq!(actions[0].action, FileAction::ViewOnDropbox);
        assert_eq!(actions[0].items[0].provider_path, "/Projects");
        assert!(actions[0].items[0].is_directory);
        assert!(!FileAction::ViewOnDropbox.needs_window());
    }

    #[test]
    fn rejects_dropbox_view_actions_for_multiple_items_or_another_provider() {
        let fixture = Fixture::new();
        let multiple = Uuid::new_v4();
        fixture.request(
            multiple,
            FileAction::ViewOnDropbox,
            vec![
                fixture.root.join("Projects").to_str().unwrap().to_owned(),
                fixture
                    .root
                    .join("Projects/notes.txt")
                    .to_str()
                    .unwrap()
                    .to_owned(),
            ],
        );
        assert!(
            fixture
                .broker
                .ingest(&fixture.mailbox, multiple, NOW)
                .is_err()
        );

        let mut other_provider = registration("root-a", &fixture.root);
        other_provider.provider = "google_drive".to_owned();
        fixture
            .broker
            .register_root(other_provider, NOW + 1, || Ok(fixture.mailbox.clone()))
            .unwrap();
        let wrong_provider = Uuid::new_v4();
        fixture.request(
            wrong_provider,
            FileAction::ViewOnDropbox,
            vec![fixture.root.join("Projects").to_str().unwrap().to_owned()],
        );
        assert!(
            fixture
                .broker
                .ingest(&fixture.mailbox, wrong_provider, NOW + 1)
                .is_err()
        );
    }

    #[test]
    fn accepts_a_bounded_provider_identifier() {
        let temp = tempfile::tempdir().unwrap();
        let mailbox = temp.path().join("mailbox");
        let root = temp.path().join("root");
        fs::create_dir(&root).unwrap();
        let broker = FileActionBroker::default();
        let mut provider_root = registration("root-a", &root);
        provider_root.provider = "nextcloud-files".to_owned();
        broker
            .register_root(provider_root, NOW, || Ok(mailbox.clone()))
            .unwrap();

        let manifest: serde_json::Value =
            serde_json::from_slice(&fs::read(mailbox.join("roots.json")).unwrap()).unwrap();
        assert_eq!(manifest["roots"][0]["provider"], "nextcloud-files");

        for provider in ["", "Dropbox", "provider.name", &"x".repeat(33)] {
            let mut invalid = registration("root-b", &root);
            invalid.provider = provider.to_owned();
            assert!(
                broker
                    .register_root(invalid, NOW, || Ok(mailbox.clone()))
                    .is_err()
            );
        }
    }

    #[test]
    fn invalid_inputs_do_not_create_a_mailbox() {
        let temp = tempfile::tempdir().unwrap();
        let mailbox = temp.path().join("missing-mailbox");
        let root = temp.path().join("root");
        fs::create_dir(&root).unwrap();
        let broker = FileActionBroker::default();
        let mut invalid = registration("", &root);
        invalid.provider = "Dropbox".to_owned();
        let mut resolved = false;

        assert!(
            broker
                .register_root(invalid, NOW, || {
                    resolved = true;
                    Ok(mailbox.clone())
                })
                .is_err()
        );
        assert!(broker.ingest(&mailbox, Uuid::new_v4(), NOW).is_err());
        assert!(!resolved);
        assert!(!mailbox.exists());
    }

    #[test]
    fn absent_root_removal_clears_queued_actions_without_resolving_the_mailbox() {
        let temp = tempfile::tempdir().unwrap();
        let mailbox = temp.path().join("mailbox");
        let selected = temp.path().join("selected.txt");
        fs::write(&selected, b"selected").unwrap();
        let broker = FileActionBroker::default();
        let token = Uuid::new_v4();
        write_request(
            &mailbox,
            token,
            json!({
                "version": 2,
                "id": token,
                "rootId": "root-a",
                "action": "copy_link",
                "paths": [selected],
                "createdAtMs": NOW,
                "expiresAtMs": NOW + 5_000,
            }),
        );
        broker.ingest(&mailbox, token, NOW).unwrap();
        assert_eq!(broker.lock().unwrap().pending.len(), 1);
        let mut resolved = false;

        broker
            .unregister_root("root-a", NOW, || {
                resolved = true;
                Err("The mailbox must not be resolved".to_owned())
            })
            .unwrap();

        assert!(!resolved);
        assert!(broker.lock().unwrap().pending.is_empty());
    }

    #[cfg(all(target_os = "macos", not(feature = "macos-app-group")))]
    #[test]
    fn unsigned_macos_build_disables_the_shared_mailbox() {
        let error = macos_mailbox_path().unwrap_err();
        assert!(error.contains("signed macOS release"));
    }

    #[test]
    fn queues_an_action_until_its_root_is_registered() {
        let temp = tempfile::tempdir().unwrap();
        let mailbox = temp.path().join("mailbox");
        let root = temp.path().join("Dropbox");
        fs::create_dir(&root).unwrap();
        fs::write(root.join("hello.txt"), b"hello").unwrap();
        let broker = FileActionBroker::default();
        let token = Uuid::new_v4();
        write_request(
            &mailbox,
            token,
            json!({
                "version": 2,
                "id": token,
                "rootId": "root-a",
                "action": "copy_link",
                "paths": [root.join("hello.txt")],
                "createdAtMs": NOW,
                "expiresAtMs": NOW + 5_000,
            }),
        );

        broker.ingest(&mailbox, token, NOW).unwrap();
        assert!(broker.take().unwrap().is_empty());
        assert_eq!(
            broker
                .register_root(registration("root-a", &root), NOW, || Ok(mailbox.clone()))
                .unwrap(),
            1
        );
        assert_eq!(broker.take().unwrap().len(), 1);
    }

    #[test]
    fn rejects_expired_future_and_long_lived_requests() {
        let fixture = Fixture::new();
        for (created, expires) in [
            (NOW - 10_000, NOW),
            (NOW + MAX_CLOCK_SKEW_MS + 1, NOW + 10_000),
            (NOW, NOW + MAX_REQUEST_LIFETIME_MS + 1),
        ] {
            let token = Uuid::new_v4();
            write_request(
                &fixture.mailbox,
                token,
                json!({
                    "version": 2,
                    "id": token,
                    "rootId": "root-a",
                    "action": "share",
                    "paths": [fixture.root.join("Projects")],
                    "createdAtMs": created,
                    "expiresAtMs": expires,
                }),
            );
            assert!(fixture.broker.ingest(&fixture.mailbox, token, NOW).is_err());
        }
    }

    #[test]
    fn drops_a_ready_action_when_its_request_expires() {
        let fixture = Fixture::new();
        let token = Uuid::new_v4();
        fixture.request(
            token,
            FileAction::Share,
            vec![fixture.root.join("Projects").to_str().unwrap().to_owned()],
        );
        fixture.broker.ingest(&fixture.mailbox, token, NOW).unwrap();

        let mut inner = fixture.broker.lock().unwrap();
        assert_eq!(inner.ready.len(), 1);
        prune_state(&mut inner, NOW + 5_001);
        assert!(inner.ready.is_empty());
    }

    #[test]
    fn rejects_duplicate_request_ids_and_selected_paths() {
        let fixture = Fixture::new();
        let selected = fixture.root.join("Projects");
        let token = Uuid::new_v4();
        fixture.request(
            token,
            FileAction::Share,
            vec![selected.to_str().unwrap().to_owned()],
        );
        fixture.broker.ingest(&fixture.mailbox, token, NOW).unwrap();
        fixture.request(
            token,
            FileAction::Share,
            vec![selected.to_str().unwrap().to_owned()],
        );
        assert!(fixture.broker.ingest(&fixture.mailbox, token, NOW).is_err());

        let duplicate_paths = Uuid::new_v4();
        fixture.request(
            duplicate_paths,
            FileAction::Share,
            vec![
                selected.to_str().unwrap().to_owned(),
                selected.to_str().unwrap().to_owned(),
            ],
        );
        assert!(
            fixture
                .broker
                .ingest(&fixture.mailbox, duplicate_paths, NOW)
                .is_err()
        );
    }

    #[test]
    fn rejects_prefix_collisions_and_paths_from_another_root() {
        let fixture = Fixture::new();
        let collision = fixture.temp.path().join("Dropbox-copy");
        fs::create_dir(&collision).unwrap();
        let second = fixture.temp.path().join("Other Dropbox");
        fs::create_dir(&second).unwrap();
        fixture
            .broker
            .register_root(registration("root-b", &second), NOW, || {
                Ok(fixture.mailbox.clone())
            })
            .unwrap();

        for selected in [collision, second] {
            let token = Uuid::new_v4();
            fixture.request(
                token,
                FileAction::Share,
                vec![selected.to_str().unwrap().to_owned()],
            );
            assert!(fixture.broker.ingest(&fixture.mailbox, token, NOW).is_err());
        }
    }

    #[cfg(unix)]
    #[test]
    fn rejects_symlink_paths_and_symlink_mailbox_requests() {
        use std::os::unix::fs::{PermissionsExt, symlink};

        let fixture = Fixture::new();
        let outside = fixture.temp.path().join("outside.txt");
        fs::write(&outside, b"outside").unwrap();
        let linked = fixture.root.join("linked.txt");
        symlink(&outside, &linked).unwrap();
        let token = Uuid::new_v4();
        fixture.request(
            token,
            FileAction::Share,
            vec![linked.to_str().unwrap().to_owned()],
        );
        assert!(fixture.broker.ingest(&fixture.mailbox, token, NOW).is_err());

        let symlink_token = Uuid::new_v4();
        let target = fixture.temp.path().join("request.json");
        fs::write(&target, b"{}").unwrap();
        fs::set_permissions(&target, fs::Permissions::from_mode(0o600)).unwrap();
        symlink(
            &target,
            fixture
                .mailbox
                .join("requests")
                .join(format!("{symlink_token}{REQUEST_SUFFIX}")),
        )
        .unwrap();
        assert!(
            fixture
                .broker
                .ingest(&fixture.mailbox, symlink_token, NOW)
                .is_err()
        );

        let mailbox_target = fixture.temp.path().join("mailbox-target");
        fs::create_dir(&mailbox_target).unwrap();
        fs::set_permissions(&mailbox_target, fs::Permissions::from_mode(0o755)).unwrap();
        let linked_mailbox = fixture.temp.path().join("linked-mailbox");
        symlink(&mailbox_target, &linked_mailbox).unwrap();
        assert!(ensure_private_directory(&linked_mailbox).is_err());
        assert_eq!(
            fs::symlink_metadata(mailbox_target)
                .unwrap()
                .permissions()
                .mode()
                & 0o777,
            0o755
        );
    }

    #[cfg(unix)]
    #[test]
    fn rejects_non_private_request_permissions() {
        use std::os::unix::fs::PermissionsExt;

        let fixture = Fixture::new();
        let token = Uuid::new_v4();
        fixture.request(
            token,
            FileAction::Share,
            vec![fixture.root.to_str().unwrap().to_owned()],
        );
        let request = fixture
            .mailbox
            .join("requests")
            .join(format!("{token}{REQUEST_SUFFIX}"));
        fs::set_permissions(&request, fs::Permissions::from_mode(0o644)).unwrap();
        assert!(fixture.broker.ingest(&fixture.mailbox, token, NOW).is_err());
    }

    #[test]
    fn rejects_a_request_with_an_extra_hard_link() {
        let fixture = Fixture::new();
        let token = Uuid::new_v4();
        fixture.request(
            token,
            FileAction::Share,
            vec![fixture.root.to_str().unwrap().to_owned()],
        );
        let request = fixture
            .mailbox
            .join("requests")
            .join(format!("{token}{REQUEST_SUFFIX}"));
        let extra_link = fixture.temp.path().join("extra-request-link.json");
        fs::hard_link(request, &extra_link).unwrap();

        assert!(fixture.broker.ingest(&fixture.mailbox, token, NOW).is_err());
        assert!(extra_link.exists());
    }

    #[test]
    fn rejects_malformed_unknown_and_oversized_requests() {
        let fixture = Fixture::new();
        for bytes in [b"{".to_vec(), vec![b'x'; MAX_REQUEST_BYTES as usize + 1]] {
            let token = Uuid::new_v4();
            let path = fixture
                .mailbox
                .join("requests")
                .join(format!("{token}{REQUEST_SUFFIX}"));
            let mut options = OpenOptions::new();
            options.write(true).create_new(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                options.mode(0o600);
            }
            options.open(path).unwrap().write_all(&bytes).unwrap();
            assert!(fixture.broker.ingest(&fixture.mailbox, token, NOW).is_err());
        }

        let unknown = Uuid::new_v4();
        write_request(
            &fixture.mailbox,
            unknown,
            json!({
                "version": 2,
                "id": unknown,
                "rootId": "root-a",
                "action": "share",
                "paths": [fixture.root],
                "createdAtMs": NOW,
                "expiresAtMs": NOW + 1_000,
                "unexpected": true,
            }),
        );
        assert!(
            fixture
                .broker
                .ingest(&fixture.mailbox, unknown, NOW)
                .is_err()
        );

        let old_version = Uuid::new_v4();
        write_request(
            &fixture.mailbox,
            old_version,
            json!({
                "version": 1,
                "id": old_version,
                "rootId": "root-a",
                "action": "share",
                "paths": [fixture.root],
                "createdAtMs": NOW,
                "expiresAtMs": NOW + 1_000,
            }),
        );
        assert!(
            fixture
                .broker
                .ingest(&fixture.mailbox, old_version, NOW)
                .is_err()
        );
    }

    #[test]
    fn rejects_too_many_paths_and_stopping_the_root() {
        let fixture = Fixture::new();
        let token = Uuid::new_v4();
        fixture.request(
            token,
            FileAction::Share,
            vec![fixture.root.to_str().unwrap().to_owned(); MAX_SELECTED_PATHS + 1],
        );
        assert!(fixture.broker.ingest(&fixture.mailbox, token, NOW).is_err());

        let root_stop = Uuid::new_v4();
        fixture.request(
            root_stop,
            FileAction::StopSyncing,
            vec![fixture.root.to_str().unwrap().to_owned()],
        );
        assert!(
            fixture
                .broker
                .ingest(&fixture.mailbox, root_stop, NOW)
                .is_err()
        );
    }

    #[test]
    fn normalises_provider_paths_to_nfc() {
        let decomposed = format!("Cafe{}", '\u{301}');
        assert_eq!(provider_path(Path::new(&decomposed)).unwrap(), "/Café");
    }

    #[test]
    fn compares_windows_components_without_prefix_or_unc_collisions() {
        let root = vec!["\\\\server\\share".to_owned(), "Dropbox".to_owned()];
        assert!(components_start_with(
            &root,
            &[
                "\\\\SERVER\\SHARE".to_owned(),
                "dropbox".to_owned(),
                "A".to_owned()
            ],
            true,
        ));
        assert!(!components_start_with(
            &root,
            &["\\\\server\\share-copy".to_owned(), "Dropbox".to_owned()],
            true,
        ));
        assert!(!components_start_with(
            &root,
            &["\\\\server\\share".to_owned(), "Dropbox-copy".to_owned()],
            true,
        ));
    }

    #[test]
    fn accepts_only_one_canonical_uuid_activation_token() {
        let token = Uuid::new_v4().hyphenated().to_string();
        assert_eq!(
            activation_token(&[ACTIVATION_ARGUMENT.to_owned(), token.clone()]).unwrap(),
            Some(Uuid::parse_str(&token).unwrap())
        );
        assert!(
            activation_token(&["maestral".to_owned()])
                .unwrap()
                .is_none()
        );
        assert!(
            activation_token(&[
                "maestral".to_owned(),
                ACTIVATION_ARGUMENT.to_owned(),
                token.to_uppercase(),
            ])
            .is_err()
        );
        assert!(
            activation_token(&[
                ACTIVATION_ARGUMENT.to_owned(),
                "d9428888-122b-1f94-8f4f-4b80f0b98811".to_owned(),
            ])
            .is_err()
        );
        assert!(
            activation_token(&[
                "maestral".to_owned(),
                ACTIVATION_ARGUMENT.to_owned(),
                token,
                "/a/local/path".to_owned(),
            ])
            .is_err()
        );
    }

    #[test]
    fn buffers_early_activation_tokens_in_fifo_order() {
        let queue = FileActionActivationQueue::default();
        let first = Uuid::new_v4();
        let second = Uuid::new_v4();
        queue.enqueue(first).unwrap();
        queue.enqueue(second).unwrap();

        let mut receiver = queue.receiver.lock().unwrap().take().unwrap();
        assert_eq!(receiver.try_recv(), Ok(first));
        assert_eq!(receiver.try_recv(), Ok(second));
    }

    #[test]
    fn bounds_the_activation_queue() {
        let queue = FileActionActivationQueue::default();
        for _ in 0..MAX_PENDING_ACTIONS {
            queue.enqueue(Uuid::new_v4()).unwrap();
        }

        assert_eq!(
            queue.enqueue(Uuid::new_v4()),
            Err("The file action queue is full".to_owned())
        );
    }

    #[test]
    fn reports_a_closed_activation_queue() {
        let queue = FileActionActivationQueue::default();
        drop(queue.receiver.lock().unwrap().take().unwrap());

        assert_eq!(
            queue.enqueue(Uuid::new_v4()),
            Err("The file action queue is not available".to_owned())
        );
    }

    #[test]
    fn writes_an_atomic_private_root_manifest_and_unregisters_roots() {
        let fixture = Fixture::new();
        let manifest_path = fixture.mailbox.join("roots.json");
        let manifest: serde_json::Value =
            serde_json::from_slice(&fs::read(&manifest_path).unwrap()).unwrap();
        assert_eq!(manifest["version"], 2);
        assert_eq!(manifest["activationArgument"], ACTIVATION_ARGUMENT);
        assert_eq!(manifest["expiresAtMs"], NOW + MANIFEST_LIFETIME_MS);
        assert_eq!(manifest["roots"][0]["rootId"], "root-a");
        assert_eq!(manifest["actions"].as_array().unwrap().len(), 5);
        assert_eq!(manifest["actions"][1], "copy_link");
        assert_eq!(manifest["actions"][2], "view_on_dropbox");
        assert_eq!(
            fs::read_dir(&fixture.mailbox)
                .unwrap()
                .filter_map(Result::ok)
                .filter(|entry| entry.file_name().to_string_lossy().starts_with(".roots-"))
                .count(),
            0
        );

        fixture
            .broker
            .unregister_root("root-a", NOW + 1, || Ok(fixture.mailbox.clone()))
            .unwrap();
        let manifest: serde_json::Value =
            serde_json::from_slice(&fs::read(manifest_path).unwrap()).unwrap();
        assert_eq!(manifest["roots"].as_array().unwrap().len(), 0);
    }
}
