use bytes::Bytes;
use futures_util::TryStreamExt;
use reqwest::{header::HeaderMap, Client, Method, Response, Url};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
    time::Duration,
};
use tauri::{ipc::Channel, Emitter, Manager, State};
use tauri_plugin_dialog::DialogExt;
use tokio::{
    io::{AsyncSeekExt, AsyncWriteExt},
    sync::Mutex as AsyncMutex,
};
use tokio_util::{io::ReaderStream, sync::CancellationToken};

const MAX_REQUEST: usize = 16 * 1024 * 1024;
const CHUNK: usize = 256 * 1024;
const MAX_OPERATIONS: usize = 32;

#[derive(Debug, Serialize)]
pub struct Failure {
    pub message: String,
    pub status: u16,
}
impl Failure {
    pub fn new(message: impl Into<String>, status: u16) -> Self {
        Self {
            message: message.into(),
            status,
        }
    }
}
impl From<reqwest::Error> for Failure {
    fn from(_: reqwest::Error) -> Self {
        Self::new("Network request failed or timed out", 0)
    }
}
impl From<std::io::Error> for Failure {
    fn from(error: std::io::Error) -> Self {
        Self::new(format!("File operation failed: {error}"), 0)
    }
}
type Result<T> = std::result::Result<T, Failure>;

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Endpoints {
    pub worker_origin: String,
    pub pages_origin: String,
}

pub fn validate_origin(value: &str) -> Result<Url> {
    let url = Url::parse(value).map_err(|_| Failure::new("Invalid service origin", 400))?;
    let local = cfg!(debug_assertions)
        && url.scheme() == "http"
        && matches!(url.host_str(), Some("localhost" | "127.0.0.1"));
    if (url.scheme() != "https" && !local)
        || !url.username().is_empty()
        || url.password().is_some()
        || url.path() != "/"
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err(Failure::new(
            "Service origins must use HTTPS and contain no credentials or path",
            400,
        ));
    }
    Ok(url)
}

struct Session {
    token: Option<String>,
    generation: u64,
}
struct Body {
    response: Response,
    pending: Bytes,
}
struct Operation {
    cancel: CancellationToken,
    body: AsyncMutex<Option<Body>>,
}
struct Staged {
    file: tokio::fs::File,
    size: u64,
    written: u64,
    generation: u64,
}
type Operations = Arc<Mutex<HashMap<String, Arc<Operation>>>>;
type Stages = Arc<Mutex<HashMap<String, Arc<AsyncMutex<Staged>>>>>;

pub struct Network {
    pub endpoints: Endpoints,
    client: Client,
    credential: keyring::Entry,
    session: Mutex<Session>,
    operations: Operations,
    stages: Stages,
}

impl Network {
    pub fn new() -> std::result::Result<Self, Box<dyn std::error::Error>> {
        let endpoints: Endpoints = serde_json::from_str(include_str!("../../desktop.config.json"))?;
        validate_origin(&endpoints.worker_origin).map_err(|e| e.message)?;
        validate_origin(&endpoints.pages_origin).map_err(|e| e.message)?;
        let identity = format!(
            "{:x}",
            Sha256::digest(format!(
                "{}|{}",
                endpoints.worker_origin, endpoints.pages_origin
            ))
        );
        let credential = keyring::Entry::new("TrueSpace", &identity)?;
        let token = match credential.get_password() {
            Ok(token) if valid_token(&token) => Some(token),
            Ok(_) | Err(keyring::Error::NoEntry) => None,
            Err(error) => return Err(error.into()),
        };
        Ok(Self {
            endpoints,
            credential,
            session: Mutex::new(Session {
                token,
                generation: 0,
            }),
            client: Client::builder()
                .redirect(reqwest::redirect::Policy::none())
                .connect_timeout(Duration::from_secs(20))
                .timeout(Duration::from_secs(1800))
                .user_agent(concat!(
                    "TrueSpace/",
                    env!("CARGO_PKG_VERSION"),
                    " (Windows)"
                ))
                .build()?,
            operations: Arc::default(),
            stages: Arc::default(),
        })
    }

    pub fn has_session(&self) -> bool {
        self.session.lock().unwrap().token.is_some()
    }

    pub fn profile_key(&self) -> String {
        format!(
            "{:x}",
            Sha256::digest(format!(
                "{}|{}",
                self.endpoints.worker_origin, self.endpoints.pages_origin
            ))
        )
    }

    fn url(&self, service: &str, path: &str) -> Result<Url> {
        let origin = match service {
            "worker" => &self.endpoints.worker_origin,
            "pages" => &self.endpoints.pages_origin,
            _ => return Err(Failure::new("Unknown service", 400)),
        };
        api_url(origin, service, path)
    }

    fn operation(&self, id: &str) -> Result<Arc<Operation>> {
        if uuid::Uuid::parse_str(id).is_err() {
            return Err(Failure::new("Invalid request identifier", 400));
        }
        let mut map = self.operations.lock().unwrap();
        if map.len() >= MAX_OPERATIONS || map.contains_key(id) {
            return Err(Failure::new("Too many active requests", 429));
        }
        let operation = Arc::new(Operation {
            cancel: CancellationToken::new(),
            body: AsyncMutex::new(None),
        });
        map.insert(id.to_string(), operation.clone());
        let operations = self.operations.clone();
        let id = id.to_string();
        let expiry = operation.cancel.clone();
        tauri::async_runtime::spawn(async move {
            tokio::select! {
                _ = expiry.cancelled() => {},
                _ = tokio::time::sleep(Duration::from_secs(1800)) => {
                    if let Some(op) = operations.lock().unwrap().remove(&id) { op.cancel.cancel(); }
                }
            }
        });
        Ok(operation)
    }

    fn cancel(&self, id: &str) {
        if let Some(operation) = self.operations.lock().unwrap().remove(id) {
            operation.cancel.cancel();
        }
        self.stages.lock().unwrap().remove(id);
    }

    fn request(
        &self,
        method: Method,
        url: Url,
        headers: Vec<(String, String)>,
    ) -> Result<reqwest::RequestBuilder> {
        let session = self.session.lock().unwrap();
        let token = session
            .token
            .as_ref()
            .ok_or_else(|| Failure::new("Authentication required", 401))?;
        let headers = allowed_headers(headers)?;
        Ok(self
            .client
            .request(method, url)
            .headers(headers)
            .bearer_auth(token))
    }
}

pub fn api_url(origin: &str, service: &str, path: &str) -> Result<Url> {
    if !path.starts_with("/api/v1/") || path.contains(['\\', '#']) || path.len() > 16 * 1024 {
        return Err(Failure::new("Invalid API path", 400));
    }
    let base = validate_origin(origin)?;
    let url = base
        .join(path)
        .map_err(|_| Failure::new("Invalid API path", 400))?;
    if url.origin() != base.origin()
        || !url.path().starts_with("/api/v1/")
        || url.path().starts_with("/api/v1/auth/login")
    {
        return Err(Failure::new("API path is not permitted", 403));
    }
    let route = url
        .path()
        .trim_start_matches("/api/v1/")
        .split('/')
        .next()
        .unwrap_or("");
    if (service == "pages" && !matches!(route, "notes" | "ai"))
        || (service == "worker" && !matches!(route, "auth" | "fs" | "calendars" | "bookmarks"))
    {
        return Err(Failure::new("Service route is not permitted", 403));
    }
    Ok(url)
}

fn allowed_headers(input: Vec<(String, String)>) -> Result<HeaderMap> {
    let mut result = HeaderMap::new();
    for (name, value) in input {
        if !matches!(
            name.to_ascii_lowercase().as_str(),
            "accept"
                | "content-type"
                | "range"
                | "if-match"
                | "if-none-match"
                | "if-modified-since"
                | "if-unmodified-since"
        ) {
            return Err(Failure::new("Request header is not permitted", 400));
        }
        result.insert(
            reqwest::header::HeaderName::from_bytes(name.as_bytes())
                .map_err(|_| Failure::new("Invalid header", 400))?,
            value
                .parse()
                .map_err(|_| Failure::new("Invalid header value", 400))?,
        );
    }
    Ok(result)
}

fn valid_token(token: &str) -> bool {
    let Some((id, secret)) = token.split_once('.') else {
        return false;
    };
    id.len() == 36
        && uuid::Uuid::parse_str(id).is_ok()
        && secret.len() == 43
        && secret
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || c == b'_' || c == b'-')
}
fn cancelled() -> Failure {
    Failure::new("Request was cancelled", 0)
}

#[derive(Serialize)]
pub struct Login {
    #[serde(rename = "expiresAt")]
    expires_at: String,
}

#[tauri::command]
pub async fn desktop_login(
    state: State<'_, Network>,
    username: String,
    password: String,
) -> Result<Login> {
    if username.len() > 1024 || password.len() > 4096 {
        return Err(Failure::new("Credentials are too long", 400));
    }
    let generation = state.session.lock().unwrap().generation;
    let url = validate_origin(&state.endpoints.worker_origin)?
        .join("api/v1/auth/login")
        .unwrap();
    let mut response = state
        .client
        .post(url)
        .timeout(Duration::from_secs(25))
        .json(&serde_json::json!({"username": username, "password": password}))
        .send()
        .await?;
    let status = response.status();
    let mut body = Vec::new();
    while let Some(chunk) = response.chunk().await? {
        if body.len() + chunk.len() > 65536 {
            return Err(Failure::new("Invalid login response", 502));
        }
        body.extend_from_slice(&chunk);
    }
    let payload: serde_json::Value = serde_json::from_slice(&body)
        .map_err(|_| Failure::new("Invalid login response", status.as_u16()))?;
    if !status.is_success() || payload["ok"] != true {
        return Err(Failure::new(
            payload["error"]["message"]
                .as_str()
                .unwrap_or("Login failed"),
            status.as_u16(),
        ));
    }
    let token = payload["data"]["token"]
        .as_str()
        .filter(|t| valid_token(t))
        .ok_or_else(|| Failure::new("Invalid session token", 502))?;
    let expires_at = payload["data"]["expiresAt"]
        .as_str()
        .ok_or_else(|| Failure::new("Invalid session expiry", 502))?
        .to_string();
    let mut session = state.session.lock().unwrap();
    if generation != session.generation {
        return Err(cancelled());
    }
    state
        .credential
        .set_password(token)
        .map_err(|_| Failure::new("Windows could not save the session credential", 0))?;
    session.token = Some(token.to_string());
    session.generation += 1;
    Ok(Login { expires_at })
}

#[tauri::command]
pub async fn desktop_clear_session(app: tauri::AppHandle, state: State<'_, Network>) -> Result<()> {
    // Serialize logout with companion-window creation, then cancel all requests
    // before closing their views so no stale authenticated surface survives.
    let windows = app.state::<crate::window::DesktopWindows>();
    let _lifecycle = windows.lifecycle.lock().await;
    let mut session = state.session.lock().unwrap();
    session.token = None;
    session.generation += 1;
    for (_, operation) in state.operations.lock().unwrap().drain() {
        operation.cancel.cancel();
    }
    state.stages.lock().unwrap().clear();
    let result = match state.credential.delete_credential() {
        Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
        Err(_) => Err(Failure::new(
            "Windows could not remove the saved session",
            0,
        )),
    };
    drop(session);
    let _ = app.emit_to("main", "truespace:session-cleared", ());
    crate::window::close_auxiliary(&app);
    result
}

#[derive(Deserialize)]
pub struct FetchRequest {
    id: String,
    service: String,
    path: String,
    method: String,
    headers: Vec<(String, String)>,
    body: Option<String>,
}
#[derive(Serialize)]
pub struct ResponseHead {
    status: u16,
    headers: Vec<(String, String)>,
}

#[tauri::command]
pub fn desktop_prepare(state: State<'_, Network>, id: String) -> Result<()> {
    state.operation(&id).map(|_| ())
}

#[tauri::command]
pub async fn desktop_fetch(
    state: State<'_, Network>,
    request: FetchRequest,
) -> Result<ResponseHead> {
    if request.body.as_ref().is_some_and(|s| s.len() > MAX_REQUEST) {
        return Err(Failure::new("Request is too large", 413));
    }
    let method = Method::from_bytes(request.method.as_bytes())
        .map_err(|_| Failure::new("Invalid method", 400))?;
    if !matches!(
        method,
        Method::GET | Method::HEAD | Method::POST | Method::PUT | Method::PATCH | Method::DELETE
    ) {
        return Err(Failure::new("Method is not permitted", 400));
    }
    let builder = state.request(
        method,
        state.url(&request.service, &request.path)?,
        request.headers,
    )?;
    let builder = if let Some(body) = request.body {
        builder.body(body)
    } else {
        builder
    };
    let operation = state
        .operations
        .lock()
        .unwrap()
        .get(&request.id)
        .cloned()
        .ok_or_else(cancelled)?;
    let result = tokio::select! {
        _ = operation.cancel.cancelled() => Err(cancelled()),
        response = builder.send() => response.map_err(Failure::from),
    };
    match result {
        Ok(response) => {
            let head = ResponseHead {
                status: response.status().as_u16(),
                headers: response
                    .headers()
                    .iter()
                    .filter(|(name, _)| name.as_str() != "set-cookie")
                    .filter_map(|(k, v)| v.to_str().ok().map(|v| (k.to_string(), v.to_string())))
                    .collect(),
            };
            *operation.body.lock().await = Some(Body {
                response,
                pending: Bytes::new(),
            });
            Ok(head)
        }
        Err(error) => {
            state.cancel(&request.id);
            Err(error)
        }
    }
}

#[tauri::command]
pub async fn desktop_read(state: State<'_, Network>, id: String) -> Result<Option<Vec<u8>>> {
    let operation = state
        .operations
        .lock()
        .unwrap()
        .get(&id)
        .cloned()
        .ok_or_else(cancelled)?;
    if operation.cancel.is_cancelled() {
        return Err(cancelled());
    }
    let mut locked = operation.body.lock().await;
    let body = locked.as_mut().ok_or_else(cancelled)?;
    if body.pending.is_empty() {
        let next = tokio::select! {
            _ = operation.cancel.cancelled() => Err(cancelled()),
            chunk = body.response.chunk() => chunk.map_err(Failure::from),
        };
        match next {
            Ok(Some(chunk)) => body.pending = chunk,
            Ok(None) => {
                state.cancel(&id);
                return Ok(None);
            }
            Err(error) => {
                state.cancel(&id);
                return Err(error);
            }
        }
    }
    let length = body.pending.len().min(CHUNK);
    Ok(Some(body.pending.split_to(length).to_vec()))
}

#[tauri::command]
pub fn desktop_cancel(state: State<'_, Network>, id: String) {
    state.cancel(&id);
}

#[tauri::command]
pub fn desktop_stage(state: State<'_, Network>, id: String, size: u64) -> Result<()> {
    if uuid::Uuid::parse_str(&id).is_err() || size > 5 * 1024 * 1024 * 1024 {
        return Err(Failure::new("Invalid upload size or identifier", 413));
    }
    let generation = state.session.lock().unwrap().generation;
    if !state.has_session() {
        return Err(Failure::new("Authentication required", 401));
    }
    let mut stages = state.stages.lock().unwrap();
    if stages.len() >= 3 || stages.contains_key(&id) {
        return Err(Failure::new("Too many staged uploads", 429));
    }
    let file = tokio::fs::File::from_std(tempfile::tempfile()?);
    let operation = state.operation(&id)?;
    stages.insert(
        id.clone(),
        Arc::new(AsyncMutex::new(Staged {
            file,
            size,
            written: 0,
            generation,
        })),
    );
    let staged = state.stages.clone();
    tauri::async_runtime::spawn(async move {
        tokio::select! {
            _ = operation.cancel.cancelled() => {},
            _ = tokio::time::sleep(Duration::from_secs(1800)) => {},
        }
        staged.lock().unwrap().remove(&id);
    });
    Ok(())
}

#[tauri::command]
pub async fn desktop_write(state: State<'_, Network>, id: String, bytes: Vec<u8>) -> Result<()> {
    if bytes.len() > CHUNK {
        return Err(Failure::new("Upload chunk is too large", 413));
    }
    let stage = state
        .stages
        .lock()
        .unwrap()
        .get(&id)
        .cloned()
        .ok_or_else(cancelled)?;
    let mut stage = stage.lock().await;
    if stage.written + bytes.len() as u64 > stage.size {
        return Err(Failure::new("Upload exceeds declared size", 413));
    }
    stage.file.write_all(&bytes).await?;
    stage.written += bytes.len() as u64;
    Ok(())
}

#[tauri::command]
pub async fn desktop_upload(
    state: State<'_, Network>,
    id: String,
    path: String,
    headers: Vec<(String, String)>,
    progress: Channel<u64>,
) -> Result<()> {
    let stage = state
        .stages
        .lock()
        .unwrap()
        .remove(&id)
        .ok_or_else(cancelled)?;
    let mut stage = stage.lock().await;
    if stage.generation != state.session.lock().unwrap().generation || stage.size != stage.written {
        return Err(cancelled());
    }
    stage.file.flush().await?;
    stage.file.rewind().await?;
    let stream = ReaderStream::with_capacity(stage.file.try_clone().await?, CHUNK);
    let mut sent = 0_u64;
    let stream = stream.inspect_ok(move |bytes| {
        sent += bytes.len() as u64;
        let _ = progress.send(sent);
    });
    let builder = state
        .request(Method::PUT, state.url("worker", &path)?, headers)?
        .header(reqwest::header::CONTENT_LENGTH, stage.size)
        .body(reqwest::Body::wrap_stream(stream));
    let operation = state
        .operations
        .lock()
        .unwrap()
        .get(&id)
        .cloned()
        .ok_or_else(cancelled)?;
    let result = tokio::select! {
        _ = operation.cancel.cancelled() => Err(cancelled()),
        response = builder.send() => match response {
            Ok(response) if response.status().is_success() => Ok(()),
            Ok(response) => Err(Failure::new("Upload failed", response.status().as_u16())),
            Err(error) => Err(error.into()),
        },
    };
    state.cancel(&id);
    result
}

#[tauri::command]
pub async fn desktop_download(
    app: tauri::AppHandle,
    state: State<'_, Network>,
    id: String,
    path: String,
    name: String,
) -> Result<()> {
    let operation = state
        .operations
        .lock()
        .unwrap()
        .get(&id)
        .cloned()
        .ok_or_else(cancelled)?;
    let generation = state.session.lock().unwrap().generation;
    let filename: String = name
        .chars()
        .filter(|c| !c.is_control() && !"<>:\"/\\|?*".contains(*c))
        .take(150)
        .collect();
    let dialog = app.dialog().file().set_file_name(if filename.is_empty() {
        "download"
    } else {
        &filename
    });
    let result = async {
        let selected = tauri::async_runtime::spawn_blocking(move || dialog.blocking_save_file())
            .await
            .map_err(|_| Failure::new("Save dialog failed", 0))?;
        let Some(selected) = selected else {
            return Ok(());
        };
        let destination = selected
            .into_path()
            .map_err(|_| Failure::new("Invalid save location", 400))?;
        let parent = destination
            .parent()
            .ok_or_else(|| Failure::new("Invalid save location", 400))?;
        let temporary = tempfile::NamedTempFile::new_in(parent)?;
        let mut file = tokio::fs::File::from_std(temporary.reopen()?);
        let mut response = state
            .request(Method::GET, state.url("worker", &path)?, vec![])?
            .send()
            .await?;
        if !response.status().is_success() {
            return Err(Failure::new("Download failed", response.status().as_u16()));
        }
        while let Some(chunk) = response.chunk().await? {
            file.write_all(&chunk).await?;
        }
        file.flush().await?;
        file.sync_all().await?;
        drop(file);
        let session = state.session.lock().unwrap();
        if generation != session.generation || operation.cancel.is_cancelled() {
            return Err(cancelled());
        }
        temporary.persist(destination).map_err(|error| {
            Failure::new(format!("Could not save download: {}", error.error), 0)
        })?;
        Ok(())
    };
    let result = tokio::select! { _ = operation.cancel.cancelled() => Err(cancelled()), result = result => result };
    state.cancel(&id);
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn credentials_cannot_escape_service_boundary() {
        let origin = "https://dav.example.com";
        for path in [
            "//evil.example/api/v1/fs",
            "/api/v1/../../secret",
            "/api/v1/fs#secret",
            "/api/v1/auth/login",
            "/api/v1/\\evil",
        ] {
            assert!(api_url(origin, "worker", path).is_err(), "{path}");
        }
        assert!(api_url(origin, "pages", "/api/v1/fs").is_err());
        assert!(api_url(origin, "worker", "/api/v1/fs/content?path=a%2Fb").is_ok());
        assert!(api_url(origin, "pages", "/api/v1/notes/123").is_ok());
    }
    #[test]
    fn callers_cannot_supply_credentials_or_origin_headers() {
        for header in [
            "Authorization",
            "Cookie",
            "Host",
            "Origin",
            "Sec-Fetch-Site",
        ] {
            assert!(allowed_headers(vec![(header.into(), "secret".into())]).is_err());
        }
        assert!(allowed_headers(vec![("If-Match".into(), "\"etag\"".into())]).is_ok());
        assert!(validate_origin("https://user:password@example.com").is_err());
        assert!(validate_origin("https://example.com/path").is_err());
    }

    #[test]
    fn accepts_the_existing_worker_session_format() {
        assert!(valid_token(
            "00000000-0000-4000-8000-000000000000.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"
        ));
        assert!(!valid_token(&"a".repeat(64)));
        assert!(!valid_token("00000000-0000-4000-8000-000000000000.short"));
        assert!(!valid_token(
            "not-a-uuid.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"
        ));
    }

    #[test]
    fn native_requests_use_bearer_without_browser_cookie_or_origin() {
        let network = Network {
            endpoints: Endpoints {
                worker_origin: "https://dav.example.com".into(),
                pages_origin: "https://app.example.com".into(),
            },
            client: Client::new(),
            credential: keyring::Entry::new("TrueSpace-test-unused", "unused").unwrap(),
            session: Mutex::new(Session {
                token: Some("test-token".into()),
                generation: 0,
            }),
            operations: Arc::default(),
            stages: Arc::default(),
        };
        let request = network
            .request(
                Method::GET,
                network.url("worker", "/api/v1/fs").unwrap(),
                vec![],
            )
            .unwrap()
            .build()
            .unwrap();
        assert_eq!(request.headers()["authorization"], "Bearer test-token");
        for header in ["cookie", "origin", "sec-fetch-site"] {
            assert!(!request.headers().contains_key(header));
        }
    }
}
