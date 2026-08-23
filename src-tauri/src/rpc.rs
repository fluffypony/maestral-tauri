use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::env;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;
use thiserror::Error;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::time::timeout;

const CONNECT_TIMEOUT: Duration = Duration::from_secs(3);
const RESPONSE_TIMEOUT: Duration = Duration::from_secs(70);
const MAX_RESPONSE_BYTES: usize = 16 * 1024 * 1024;
static NEXT_REQUEST_ID: AtomicU64 = AtomicU64::new(1);

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DaemonCallRequest {
    pub config_name: String,
    pub method: String,
    #[serde(default)]
    pub params: Option<Value>,
}

#[derive(Debug, Serialize)]
struct JsonRpcRequest<'a> {
    jsonrpc: &'static str,
    id: u64,
    method: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    params: Option<&'a Value>,
}

#[derive(Debug, Deserialize)]
struct JsonRpcError {
    code: i64,
    message: String,
    #[serde(default)]
    data: Value,
}

#[derive(Debug, Error)]
pub enum RpcClientError {
    #[error("The configuration name is not valid")]
    InvalidConfigName,
    #[error("The daemon method is not available to the app: {0}")]
    MethodNotAllowed(String),
    #[error("The parameters are not valid for {0}")]
    InvalidParams(String),
    #[error("The daemon endpoint is not available: {0}")]
    Endpoint(String),
    #[error("The daemon did not respond in time")]
    Timeout,
    #[error("The daemon connection failed: {0}")]
    Io(#[from] std::io::Error),
    #[error("The daemon sent invalid JSON: {0}")]
    InvalidJson(#[from] serde_json::Error),
    #[error("The daemon response exceeded the 16 MB limit")]
    ResponseTooLarge,
    #[error("The daemon response did not match request {0}")]
    InvalidResponse(u64),
    #[error("The daemon rejected the request ({code}): {message}")]
    Remote {
        code: i64,
        message: String,
        data: Value,
    },
}

impl RpcClientError {
    pub fn is_connection_error(&self) -> bool {
        matches!(
            self,
            Self::Endpoint(_) | Self::Timeout | Self::Io(_) | Self::InvalidJson(_)
        )
    }
}

pub fn validate_config_name(name: &str) -> Result<(), RpcClientError> {
    if name.is_empty()
        || name == "."
        || name == ".."
        || !name
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-'))
    {
        return Err(RpcClientError::InvalidConfigName);
    }

    Ok(())
}

fn validate_method(method: &str) -> Result<(), RpcClientError> {
    const ALLOWED: &[&str] = &[
        "rpc.handshake",
        "rpc.set",
        "get_app_snapshot",
        "wait_for_sync_events",
        "status_change_longpoll",
        "configure_encryption",
        "disable_encryption",
        "initialise_encrypted_vault",
        "attach_encrypted_vault",
        "unlock_encrypted_vault",
        "lock_encrypted_vault",
        "get_auth_url",
        "link",
        "unlink",
        "create_dropbox_directory",
        "list_folder",
        "start_sync",
        "stop_sync",
        "set_selective_sync",
        "selective_sync_status",
        "list_shared_links",
        "create_shared_link",
        "clear_fatal_errors",
        "shutdown_daemon",
    ];

    if ALLOWED.contains(&method) {
        Ok(())
    } else {
        Err(RpcClientError::MethodNotAllowed(method.to_owned()))
    }
}

fn validate_params(method: &str, params: Option<&Value>) -> Result<(), RpcClientError> {
    match method {
        "rpc.set" => validate_property_write(params),
        "configure_encryption" => validate_encryption_configuration(params),
        "initialise_encrypted_vault" | "attach_encrypted_vault" => {
            validate_vault_password(method, params)
        }
        "disable_encryption" | "unlock_encrypted_vault" | "lock_encrypted_vault" => {
            validate_no_params(method, params)
        }
        "set_selective_sync" => validate_selective_sync(params),
        "selective_sync_status" => validate_selective_sync_status(params),
        "list_shared_links" => validate_list_shared_links(params),
        "create_shared_link" => validate_create_shared_link(params),
        _ => Ok(()),
    }
}

fn validate_encryption_configuration(params: Option<&Value>) -> Result<(), RpcClientError> {
    let method = "configure_encryption";
    let values = params
        .and_then(Value::as_object)
        .filter(|values| values.len() == 1 || values.len() == 2)
        .filter(|values| {
            values
                .keys()
                .all(|name| matches!(name.as_str(), "remote_path" | "cache_path"))
        })
        .ok_or_else(|| RpcClientError::InvalidParams(method.to_owned()))?;
    let valid_remote_path = values
        .get("remote_path")
        .and_then(Value::as_str)
        .is_some_and(|path| path != "/" && valid_dropbox_path(path));
    let valid_cache_path = match values.get("cache_path") {
        None | Some(Value::Null) => true,
        Some(Value::String(path)) => {
            !path.is_empty() && path.len() <= 4096 && !path.chars().any(char::is_control)
        }
        _ => false,
    };
    if valid_remote_path && valid_cache_path {
        Ok(())
    } else {
        Err(RpcClientError::InvalidParams(method.to_owned()))
    }
}

fn validate_vault_password(method: &str, params: Option<&Value>) -> Result<(), RpcClientError> {
    let valid = params
        .and_then(Value::as_object)
        .filter(|values| values.len() == 1)
        .and_then(|values| values.get("password"))
        .and_then(Value::as_str)
        .is_some_and(|password| !password.is_empty() && password.len() <= 4096);
    if valid {
        Ok(())
    } else {
        Err(RpcClientError::InvalidParams(method.to_owned()))
    }
}

fn validate_no_params(method: &str, params: Option<&Value>) -> Result<(), RpcClientError> {
    if params.is_none() {
        Ok(())
    } else {
        Err(RpcClientError::InvalidParams(method.to_owned()))
    }
}

fn validate_property_write(params: Option<&Value>) -> Result<(), RpcClientError> {
    let method = "rpc.set";
    let values = params
        .and_then(Value::as_object)
        .ok_or_else(|| RpcClientError::InvalidParams(method.to_owned()))?;
    let name = values
        .get("name")
        .and_then(Value::as_str)
        .ok_or_else(|| RpcClientError::InvalidParams(method.to_owned()))?;
    let valid = match name {
        "ignore_symlinks" => values.get("value").and_then(Value::as_bool).is_some(),
        "notification_level" => valid_non_negative_number(values.get("value"))
            .is_some_and(|number| [15.0, 30.0, 40.0, 100.0].contains(&number)),
        "notification_snooze" => {
            valid_non_negative_number(values.get("value")).is_some_and(|number| number <= 10_080.0)
        }
        "bandwidth_limit_down" | "bandwidth_limit_up" => {
            valid_non_negative_number(values.get("value")).is_some()
        }
        _ => false,
    };
    if valid {
        Ok(())
    } else {
        Err(RpcClientError::InvalidParams(method.to_owned()))
    }
}

fn valid_non_negative_number(value: Option<&Value>) -> Option<f64> {
    value
        .and_then(Value::as_f64)
        .filter(|number| number.is_finite() && *number >= 0.0)
}

fn validate_selective_sync(params: Option<&Value>) -> Result<(), RpcClientError> {
    let method = "set_selective_sync";
    let values = params
        .and_then(Value::as_object)
        .filter(|values| values.len() == 2)
        .ok_or_else(|| RpcClientError::InvalidParams(method.to_owned()))?;
    let valid_mode = matches!(
        values.get("mode").and_then(Value::as_str),
        Some("exclude" | "include")
    );
    let valid_paths = values
        .get("dbx_paths")
        .and_then(Value::as_array)
        .filter(|paths| paths.len() <= 100_000)
        .is_some_and(|paths| {
            paths
                .iter()
                .all(|path| path.as_str().is_some_and(valid_dropbox_path))
        });
    if valid_mode && valid_paths {
        Ok(())
    } else {
        Err(RpcClientError::InvalidParams(method.to_owned()))
    }
}

fn validate_selective_sync_status(params: Option<&Value>) -> Result<(), RpcClientError> {
    let method = "selective_sync_status";
    let valid = params
        .and_then(Value::as_object)
        .filter(|values| values.len() == 1)
        .and_then(|values| values.get("dbx_path"))
        .and_then(Value::as_str)
        .is_some_and(valid_dropbox_path);
    if valid {
        Ok(())
    } else {
        Err(RpcClientError::InvalidParams(method.to_owned()))
    }
}

fn validate_list_shared_links(params: Option<&Value>) -> Result<(), RpcClientError> {
    let method = "list_shared_links";
    let values = params
        .and_then(Value::as_object)
        .filter(|values| values.len() == 2)
        .ok_or_else(|| RpcClientError::InvalidParams(method.to_owned()))?;
    let valid = values
        .get("dbx_path")
        .and_then(Value::as_str)
        .is_some_and(valid_dropbox_path)
        && values.get("direct_only").and_then(Value::as_bool) == Some(true);
    if valid {
        Ok(())
    } else {
        Err(RpcClientError::InvalidParams(method.to_owned()))
    }
}

fn validate_create_shared_link(params: Option<&Value>) -> Result<(), RpcClientError> {
    let method = "create_shared_link";
    let values = params
        .and_then(Value::as_object)
        .filter(|values| values.len() == 6)
        .ok_or_else(|| RpcClientError::InvalidParams(method.to_owned()))?;
    let valid = values
        .get("dbx_path")
        .and_then(Value::as_str)
        .is_some_and(valid_dropbox_path)
        && valid_tagged_enum(
            values.get("visibility"),
            "maestral.core.LinkAudience",
            "public",
        )
        && valid_tagged_enum(
            values.get("access_level"),
            "maestral.core.LinkAccessLevel",
            "viewer",
        )
        && ["allow_download", "password", "expires"]
            .iter()
            .all(|name| values.get(*name).is_some_and(Value::is_null));
    if valid {
        Ok(())
    } else {
        Err(RpcClientError::InvalidParams(method.to_owned()))
    }
}

fn valid_tagged_enum(value: Option<&Value>, class: &str, enum_value: &str) -> bool {
    value
        .and_then(Value::as_object)
        .filter(|values| values.len() == 3)
        .is_some_and(|values| {
            values.get("__maestral_type__").and_then(Value::as_str) == Some("enum")
                && values.get("class").and_then(Value::as_str) == Some(class)
                && values.get("value").and_then(Value::as_str) == Some(enum_value)
        })
}

fn valid_dropbox_path(path: &str) -> bool {
    if path == "/" {
        return true;
    }
    if path.len() > 4096
        || !path.starts_with('/')
        || path.ends_with('/')
        || path.contains('\\')
        || path.chars().any(char::is_control)
    {
        return false;
    }
    path[1..]
        .split('/')
        .all(|part| !part.is_empty() && part != "." && part != "..")
}

pub async fn call(
    config_name: &str,
    method: &str,
    params: Option<Value>,
) -> Result<Value, RpcClientError> {
    validate_config_name(config_name)?;
    validate_method(method)?;
    validate_params(method, params.as_ref())?;

    let id = NEXT_REQUEST_ID.fetch_add(1, Ordering::Relaxed);
    let request = JsonRpcRequest {
        jsonrpc: "2.0",
        id,
        method,
        params: params.as_ref(),
    };

    let mut encoded = serde_json::to_vec(&request)?;
    encoded.push(b'\n');

    #[cfg(unix)]
    let response = {
        use tokio::net::UnixStream;

        let socket_path = unix_socket_path(config_name)?;
        let stream = timeout(CONNECT_TIMEOUT, UnixStream::connect(socket_path))
            .await
            .map_err(|_| RpcClientError::Timeout)??;
        exchange(stream, &encoded).await?
    };

    #[cfg(windows)]
    let response = {
        use tokio::net::TcpStream;

        let endpoint = windows_endpoint(config_name).await?;
        let stream = timeout(CONNECT_TIMEOUT, TcpStream::connect(endpoint))
            .await
            .map_err(|_| RpcClientError::Timeout)??;
        exchange(stream, &encoded).await?
    };

    parse_response(id, &response)
}

#[tauri::command]
pub async fn daemon_call(request: DaemonCallRequest) -> Result<Value, String> {
    call(&request.config_name, &request.method, request.params)
        .await
        .map_err(|error| error.to_string())
}

async fn exchange<S>(mut stream: S, request: &[u8]) -> Result<Vec<u8>, RpcClientError>
where
    S: AsyncRead + AsyncWrite + Unpin,
{
    timeout(CONNECT_TIMEOUT, stream.write_all(request))
        .await
        .map_err(|_| RpcClientError::Timeout)??;
    timeout(CONNECT_TIMEOUT, stream.flush())
        .await
        .map_err(|_| RpcClientError::Timeout)??;

    let response = timeout(RESPONSE_TIMEOUT, read_json_line(&mut stream))
        .await
        .map_err(|_| RpcClientError::Timeout)??;
    Ok(response)
}

async fn read_json_line<S>(stream: &mut S) -> Result<Vec<u8>, RpcClientError>
where
    S: AsyncRead + Unpin,
{
    let mut response = Vec::with_capacity(4096);
    let mut chunk = [0_u8; 8192];

    loop {
        let read = stream.read(&mut chunk).await?;
        if read == 0 {
            break;
        }

        let bytes = &chunk[..read];
        if let Some(newline) = bytes.iter().position(|byte| *byte == b'\n') {
            response.extend_from_slice(&bytes[..newline]);
            break;
        }

        response.extend_from_slice(bytes);
        if response.len() > MAX_RESPONSE_BYTES {
            return Err(RpcClientError::ResponseTooLarge);
        }
    }

    if response.len() > MAX_RESPONSE_BYTES {
        return Err(RpcClientError::ResponseTooLarge);
    }

    Ok(response)
}

fn parse_response(id: u64, bytes: &[u8]) -> Result<Value, RpcClientError> {
    let response: Value = serde_json::from_slice(bytes)?;
    let response = response
        .as_object()
        .ok_or(RpcClientError::InvalidResponse(id))?;
    let response_id = response.get("id").and_then(Value::as_u64);

    if response.get("jsonrpc").and_then(Value::as_str) != Some("2.0") || response_id != Some(id) {
        return Err(RpcClientError::InvalidResponse(id));
    }

    if let Some(error) = response.get("error").filter(|value| !value.is_null()) {
        let error: JsonRpcError = serde_json::from_value(error.clone())?;
        return Err(RpcClientError::Remote {
            code: error.code,
            message: error.message,
            data: error.data,
        });
    }

    response
        .get("result")
        .cloned()
        .ok_or(RpcClientError::InvalidResponse(id))
}

#[cfg(unix)]
fn unix_socket_path(config_name: &str) -> Result<std::path::PathBuf, RpcClientError> {
    use std::path::PathBuf;

    #[cfg(target_os = "macos")]
    let base = {
        let home = env::var_os("HOME")
            .ok_or_else(|| RpcClientError::Endpoint("HOME is not set".to_owned()))?;
        PathBuf::from(home).join("Library/Application Support")
    };

    #[cfg(target_os = "linux")]
    let base = if let Some(runtime) = env::var_os("XDG_RUNTIME_DIR") {
        PathBuf::from(runtime)
    } else if let Some(cache) = env::var_os("XDG_CACHE_HOME") {
        PathBuf::from(cache)
    } else {
        let home = env::var_os("HOME")
            .ok_or_else(|| RpcClientError::Endpoint("HOME is not set".to_owned()))?;
        PathBuf::from(home).join(".cache")
    };

    Ok(base.join("maestral").join(format!("{config_name}.sock")))
}

#[cfg(windows)]
#[derive(Deserialize)]
struct WindowsEndpoint {
    host: String,
    port: u16,
}

#[cfg(windows)]
async fn windows_endpoint(config_name: &str) -> Result<std::net::SocketAddr, RpcClientError> {
    use std::net::{IpAddr, SocketAddr};
    use std::path::PathBuf;

    let local_app_data = env::var_os("LOCALAPPDATA")
        .ok_or_else(|| RpcClientError::Endpoint("LOCALAPPDATA is not set".to_owned()))?;
    let path = PathBuf::from(local_app_data)
        .join("Maestral Data")
        .join(format!("{config_name}.endpoint"));
    let bytes = tokio::fs::read(path).await?;
    let endpoint: WindowsEndpoint = serde_json::from_slice(&bytes)?;
    let host: IpAddr = endpoint
        .host
        .parse()
        .map_err(|_| RpcClientError::Endpoint("The endpoint host is invalid".to_owned()))?;

    if !host.is_loopback() {
        return Err(RpcClientError::Endpoint(
            "The daemon endpoint is not on the loopback interface".to_owned(),
        ));
    }

    Ok(SocketAddr::new(host, endpoint.port))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_config_names() {
        for name in ["maestral", "work-2", "name.test", "A_B"] {
            assert!(validate_config_name(name).is_ok());
        }

        for name in ["", ".", "..", "with space", "../escape", "name/"] {
            assert!(validate_config_name(name).is_err());
        }
    }

    #[test]
    fn limits_property_writes() {
        assert!(
            validate_params(
                "rpc.set",
                Some(&serde_json::json!({ "name": "notification_level", "value": 30 })),
            )
            .is_ok()
        );
        assert!(
            validate_params(
                "rpc.set",
                Some(&serde_json::json!({ "name": "dropbox_path", "value": "/tmp" })),
            )
            .is_err()
        );
        assert!(
            validate_params(
                "rpc.set",
                Some(&serde_json::json!({ "name": "bandwidth_limit_up", "value": -1 })),
            )
            .is_err()
        );
        assert!(
            validate_params(
                "rpc.set",
                Some(&serde_json::json!({ "name": "ignore_symlinks", "value": true })),
            )
            .is_ok()
        );
        assert!(
            validate_params(
                "rpc.set",
                Some(&serde_json::json!({ "name": "ignore_symlinks", "value": 1 })),
            )
            .is_err()
        );
    }

    #[test]
    fn validates_atomic_selective_sync_calls() {
        assert!(validate_method("set_selective_sync").is_ok());
        assert!(validate_method("selective_sync_status").is_ok());
        assert!(validate_method("exclude_items").is_err());
        assert!(validate_method("include_items").is_err());
        assert!(
            validate_params(
                "set_selective_sync",
                Some(&serde_json::json!({
                    "mode": "include",
                    "dbx_paths": ["/Projects/App", "/Notes"]
                })),
            )
            .is_ok()
        );
        for params in [
            serde_json::json!({ "mode": "legacy", "dbx_paths": [] }),
            serde_json::json!({ "mode": "exclude", "dbx_paths": ["../escape"] }),
            serde_json::json!({ "mode": "exclude", "dbx_paths": ["/safe/../escape"] }),
        ] {
            assert!(validate_params("set_selective_sync", Some(&params)).is_err());
        }
        assert!(
            validate_params(
                "selective_sync_status",
                Some(&serde_json::json!({ "dbx_path": "/Projects" })),
            )
            .is_ok()
        );
        assert!(
            validate_params(
                "selective_sync_status",
                Some(&serde_json::json!({ "dbx_path": "/Projects//App" })),
            )
            .is_err()
        );
    }

    #[test]
    fn limits_encrypted_vault_calls() {
        for method in [
            "configure_encryption",
            "disable_encryption",
            "initialise_encrypted_vault",
            "attach_encrypted_vault",
            "unlock_encrypted_vault",
            "lock_encrypted_vault",
        ] {
            assert!(validate_method(method).is_ok());
        }

        assert!(
            validate_params(
                "configure_encryption",
                Some(&serde_json::json!({ "remote_path": "/Maestral Vault" })),
            )
            .is_ok()
        );
        assert!(
            validate_params(
                "configure_encryption",
                Some(&serde_json::json!({
                    "remote_path": "/Maestral Vault",
                    "cache_path": "C:\\Users\\Avery\\AppData\\Local\\Maestral Data\\vault"
                })),
            )
            .is_ok()
        );
        for params in [
            serde_json::json!({ "remote_path": "/" }),
            serde_json::json!({ "remote_path": "/safe/../escape" }),
            serde_json::json!({ "remote_path": "/Vault", "cache_path": 4 }),
            serde_json::json!({ "remote_path": "/Vault", "extra": true }),
        ] {
            assert!(validate_params("configure_encryption", Some(&params)).is_err());
        }

        let password = serde_json::json!({ "password": "correct horse" });
        assert!(validate_params("initialise_encrypted_vault", Some(&password)).is_ok());
        assert!(validate_params("attach_encrypted_vault", Some(&password)).is_ok());
        assert!(
            validate_params(
                "initialise_encrypted_vault",
                Some(&serde_json::json!({ "password": "" })),
            )
            .is_err()
        );
        assert!(validate_params("disable_encryption", None).is_ok());
        assert!(validate_params("lock_encrypted_vault", Some(&serde_json::json!({}))).is_err());
    }

    #[test]
    fn requires_exact_direct_shared_link_lookups() {
        assert!(validate_method("list_shared_links").is_ok());
        assert!(
            validate_params(
                "list_shared_links",
                Some(&serde_json::json!({
                    "dbx_path": "/Projects/App",
                    "direct_only": true
                })),
            )
            .is_ok()
        );
        for params in [
            serde_json::json!({ "dbx_path": "/Projects/App" }),
            serde_json::json!({ "dbx_path": "/Projects/App", "direct_only": false }),
            serde_json::json!({
                "dbx_path": "/Projects/App",
                "direct_only": true,
                "parent_links": true
            }),
            serde_json::json!({ "dbx_path": "../App", "direct_only": true }),
        ] {
            assert!(validate_params("list_shared_links", Some(&params)).is_err());
        }
    }

    #[test]
    fn allows_only_the_explicit_initial_public_link_contract() {
        assert!(validate_method("create_shared_link").is_ok());
        let valid = serde_json::json!({
            "dbx_path": "/Projects/App",
            "visibility": {
                "__maestral_type__": "enum",
                "class": "maestral.core.LinkAudience",
                "value": "public"
            },
            "access_level": {
                "__maestral_type__": "enum",
                "class": "maestral.core.LinkAccessLevel",
                "value": "viewer"
            },
            "allow_download": null,
            "password": null,
            "expires": null
        });
        assert!(validate_params("create_shared_link", Some(&valid)).is_ok());

        let mut invalid = Vec::new();
        let mut plain_enums = valid.clone();
        plain_enums["visibility"] = serde_json::json!("public");
        invalid.push(plain_enums);
        let mut wrong_audience = valid.clone();
        wrong_audience["visibility"]["value"] = serde_json::json!("team");
        invalid.push(wrong_audience);
        let mut wrong_access = valid.clone();
        wrong_access["access_level"]["class"] = serde_json::json!("maestral.core.LinkAudience");
        invalid.push(wrong_access);
        let mut hidden_option = valid.clone();
        hidden_option["password"] = serde_json::json!("secret");
        invalid.push(hidden_option);
        let mut extra = valid.clone();
        extra["silent"] = serde_json::json!(true);
        invalid.push(extra);

        for params in invalid {
            assert!(validate_params("create_shared_link", Some(&params)).is_err());
        }
    }

    #[test]
    fn parses_a_matching_response() {
        let response = br#"{"jsonrpc":"2.0","id":7,"result":{"status":"Idle"}}"#;
        assert_eq!(parse_response(7, response).unwrap()["status"], "Idle");
    }

    #[test]
    fn accepts_a_null_result() {
        let response = br#"{"jsonrpc":"2.0","id":7,"result":null}"#;
        assert_eq!(parse_response(7, response).unwrap(), Value::Null);
    }

    #[test]
    fn omits_params_for_parameterless_methods() {
        let request = JsonRpcRequest {
            jsonrpc: "2.0",
            id: 7,
            method: "rpc.handshake",
            params: None,
        };
        let value = serde_json::to_value(request).unwrap();
        assert!(value.get("params").is_none());
    }

    #[test]
    fn returns_remote_errors() {
        let response =
            br#"{"jsonrpc":"2.0","id":7,"error":{"code":-32602,"message":"Bad params"}}"#;
        let error = parse_response(7, response).unwrap_err();
        assert!(matches!(error, RpcClientError::Remote { code: -32602, .. }));
    }

    #[test]
    fn allows_the_tray_to_stop_the_daemon() {
        assert!(validate_method("shutdown_daemon").is_ok());
        assert!(validate_params("shutdown_daemon", None).is_ok());
    }
}
