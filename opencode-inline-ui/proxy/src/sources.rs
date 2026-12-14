mod formats;
mod grpc;

use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::LazyLock;
use std::time::Duration;

use base64::Engine as _;
use reqwest::{Client, RequestBuilder, Url, header};
use serde::Deserialize;
use serde_json::{Value, json};

const MAX_BYTES: usize = 2_000_000;
const TIMEOUT: Duration = Duration::from_secs(15);
static HTTP: LazyLock<std::result::Result<Client, reqwest::Error>> = LazyLock::new(|| {
    Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .no_proxy()
        .timeout(TIMEOUT)
        .build()
});
static REQUESTS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(12);

pub type Result<T> = std::result::Result<T, &'static str>;

#[derive(Default, Deserialize)]
#[serde(deny_unknown_fields)]
struct Config {
    connections: BTreeMap<String, Connection>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Connection {
    base_url: Url,
    #[serde(default)]
    description: String,
    #[serde(default)]
    auth: Auth,
    #[serde(default)]
    openapi: Option<String>,
    operations: BTreeMap<String, Operation>,
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
enum Operation {
    Rest {
        path: String,
        #[serde(default)]
        format: Option<formats::Format>,
    },
    Graphql {
        path: String,
        query: String,
        #[serde(default)]
        variables: Value,
    },
    Grpc {
        service: String,
        method: String,
        #[serde(default)]
        proto_files: Vec<PathBuf>,
        #[serde(default)]
        import_paths: Vec<PathBuf>,
        request: Option<Value>,
    },
}

impl Operation {
    const fn kind(&self) -> &'static str {
        match self {
            Self::Rest { .. } => "rest",
            Self::Graphql { .. } => "graphql",
            Self::Grpc { .. } => "grpc",
        }
    }
}

#[derive(Default, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
enum Auth {
    #[default]
    None,
    Bearer {
        token: Secret,
    },
    Basic {
        username: String,
        password: Secret,
    },
    Header {
        name: String,
        value: Secret,
    },
    Cookie {
        value: Secret,
    },
    Query {
        name: String,
        value: Secret,
    },
    Oauth2ClientCredentials {
        token_url: Url,
        client_id: String,
        client_secret: Secret,
        scope: Option<String>,
        audience: Option<String>,
    },
}

#[derive(Deserialize)]
#[serde(untagged, deny_unknown_fields)]
enum Secret {
    Env { env: String },
    File { file: PathBuf },
    Keychain { keychain: KeychainItem },
    Value(String),
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct KeychainItem {
    service: String,
    account: String,
}

impl Secret {
    async fn resolve(&self) -> Result<std::borrow::Cow<'_, str>> {
        use std::borrow::Cow;
        let value = match self {
            Self::Value(value) => Cow::Borrowed(value.as_str()),
            Self::Env { env } => Cow::Owned(
                std::env::var(env).map_err(|_| "A credential environment variable is missing.")?,
            ),
            Self::File { file } => Cow::Owned(
                tokio::fs::read_to_string(expand_home(file))
                    .await
                    .map_err(|_| "Could not read a credential file.")?,
            ),
            Self::Keychain { keychain } => {
                let out = tokio::process::Command::new("/usr/bin/security")
                    .args([
                        "find-generic-password",
                        "-s",
                        &keychain.service,
                        "-a",
                        &keychain.account,
                        "-w",
                    ])
                    .kill_on_drop(true)
                    .output()
                    .await
                    .map_err(|_| "Could not open macOS Keychain.")?;
                if !out.status.success() {
                    return Err("Credential was not found in macOS Keychain.");
                }
                Cow::Owned(
                    String::from_utf8(out.stdout).map_err(|_| "Invalid Keychain credential.")?,
                )
            }
        };
        if value.trim().is_empty() {
            return Err("The source credential is empty.");
        }
        Ok(value)
    }
}

fn expand_home(path: &std::path::Path) -> PathBuf {
    if let Ok(relative) = path.strip_prefix("~")
        && let Some(home) = std::env::home_dir()
    {
        return home.join(relative);
    }
    path.to_path_buf()
}

async fn config() -> Result<Config> {
    let path = std::env::var_os("OPENCODE_UI_SOURCES").map_or_else(
        || {
            std::env::var_os("XDG_CONFIG_HOME")
                .map(PathBuf::from)
                .or_else(|| std::env::home_dir().map(|home| home.join(".config")))
                .map(|dir| dir.join("opencode/ui-sources.json"))
        },
        |path| Some(PathBuf::from(path)),
    );
    let Some(path) = path else {
        return Ok(Config::default());
    };
    let bytes = match tokio::fs::read(path).await {
        Ok(bytes) if bytes.len() <= MAX_BYTES => bytes,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Config::default()),
        _ => return Err("Could not read ui-sources.json (limit: 2 MB)."),
    };
    serde_json::from_slice(&bytes)
        .map_err(|_| "Invalid ui-sources.json; see the example configuration.")
}

fn validate_url(url: &Url) -> Result<()> {
    if matches!(url.scheme(), "http" | "https")
        && url.host().is_some()
        && url.username().is_empty()
        && url.password().is_none()
        && url.fragment().is_none()
        && url.query().is_none()
    {
        return Ok(());
    }
    Err("Configure an HTTP(S) URL without credentials, a query or a fragment.")
}

fn endpoint(base: &Url, path: &str) -> Result<Url> {
    validate_url(base)?;
    if !path.starts_with('/') || path.starts_with("//") || path.contains('\\') {
        return Err("Configure a root-relative API path.");
    }
    let url = base.join(path).map_err(|_| "Invalid API path.")?;
    if url.origin() != base.origin() || url.fragment().is_some() {
        return Err("An API path must stay on the configured origin.");
    }
    Ok(url)
}

fn http() -> Result<&'static Client> {
    HTTP.as_ref()
        .map_err(|_| "Could not initialize the HTTP client.")
}

async fn read_response(mut response: reqwest::Response) -> Result<Vec<u8>> {
    if !response.status().is_success() {
        return Err("The API returned an unsuccessful HTTP status.");
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|_| "The API response was interrupted.")?
    {
        if bytes.len().saturating_add(chunk.len()) > MAX_BYTES {
            return Err("The API response exceeds the 2 MB limit.");
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(bytes)
}

#[derive(Deserialize)]
struct OAuthToken {
    access_token: String,
}

async fn oauth_token(
    url: &Url,
    id: &str,
    secret: &Secret,
    scope: Option<&str>,
    audience: Option<&str>,
) -> Result<String> {
    validate_url(url)?;
    if url.scheme() != "https" {
        return Err("OAuth requires an HTTPS token endpoint.");
    }
    let secret = secret.resolve().await?;
    let mut form = vec![("grant_type", "client_credentials")];
    form.extend(scope.map(|s| ("scope", s)));
    form.extend(audience.map(|a| ("audience", a)));
    let response = http()?
        .post(url.as_str())
        .basic_auth(id, Some(secret.trim()))
        .form(&form)
        .send()
        .await
        .map_err(|_| "Could not reach the OAuth token endpoint.")?;
    let bytes = read_response(response).await?;
    let token: OAuthToken =
        serde_json::from_slice(&bytes).map_err(|_| "Invalid OAuth token response.")?;
    Ok(token.access_token)
}

impl Auth {
    async fn header(&self) -> Result<Option<(&str, String)>> {
        let pair = match self {
            Self::None | Self::Query { .. } => return Ok(None),
            Self::Bearer { token } => (
                "authorization",
                format!("Bearer {}", token.resolve().await?.trim()),
            ),
            Self::Basic { username, password } => {
                let password = password.resolve().await?;
                let encoded = base64::engine::general_purpose::STANDARD
                    .encode(format!("{username}:{}", password.trim()));
                ("authorization", format!("Basic {encoded}"))
            }
            Self::Header { name, value } => {
                (name.as_str(), value.resolve().await?.trim().to_owned())
            }
            Self::Cookie { value } => ("cookie", value.resolve().await?.trim().to_owned()),
            Self::Oauth2ClientCredentials {
                token_url,
                client_id,
                client_secret,
                scope,
                audience,
            } => {
                let token = oauth_token(
                    token_url,
                    client_id,
                    client_secret,
                    scope.as_deref(),
                    audience.as_deref(),
                )
                .await?;
                ("authorization", format!("Bearer {token}"))
            }
        };
        Ok(Some(pair))
    }
}

async fn fetch_http(
    auth: &Auth,
    mut url: Url,
    graphql: Option<Value>,
    format: Option<formats::Format>,
) -> Result<(Value, &'static str)> {
    if let Auth::Query { name, value } = auth {
        let value = value.resolve().await?;
        url.query_pairs_mut().append_pair(name, value.trim());
    }
    let mut request: RequestBuilder = match graphql {
        Some(body) => http()?.post(url).json(&body),
        None => http()?.get(url),
    };
    if let Some((name, value)) = auth.header().await? {
        request = request.header(name, value);
    }
    let response = request
        .send()
        .await
        .map_err(|_| "Could not reach the configured API.")?;
    let format = format.unwrap_or_else(|| {
        formats::Format::detect(
            response
                .headers()
                .get(header::CONTENT_TYPE)
                .and_then(|value| value.to_str().ok())
                .unwrap_or(""),
        )
    });
    let bytes = read_response(response).await?;
    formats::parse(format, &bytes)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Selection {
    connection: String,
    operation: String,
}

pub async fn list() -> Result<Value> {
    let config = config().await?;
    let connections = config
        .connections
        .iter()
        .map(|(name, connection)| {
            let operations = connection
                .operations
                .iter()
                .map(|(name, op)| json!({"name": name, "kind": op.kind()}))
                .collect::<Vec<_>>();
            json!({"name": name, "description": connection.description, "operations": operations})
        })
        .collect::<Vec<_>>();
    Ok(json!({ "connections": connections }))
}

async fn request(
    connection: &Connection,
    operation: &Operation,
    describe: bool,
) -> Result<(Value, &'static str)> {
    match operation {
        Operation::Rest { path, format } => {
            fetch_http(
                &connection.auth,
                endpoint(&connection.base_url, path)?,
                None,
                *format,
            )
            .await
        }
        Operation::Graphql {
            path,
            query,
            variables,
        } => {
            validate_graphql(query)?;
            let body = if variables.is_null() {
                json!({"query": query})
            } else {
                json!({"query": query, "variables": variables})
            };
            let (mut envelope, _) = fetch_http(
                &connection.auth,
                endpoint(&connection.base_url, path)?,
                Some(body),
                Some(formats::Format::Json),
            )
            .await?;
            let data = envelope
                .get_mut("data")
                .map(Value::take)
                .filter(|data| !data.is_null())
                .ok_or("GraphQL did not return data.")?;
            Ok((data, "json"))
        }
        Operation::Grpc {
            service,
            method,
            proto_files,
            import_paths,
            request,
        } => {
            validate_url(&connection.base_url)?;
            if matches!(connection.auth, Auth::Query { .. }) {
                return Err("Query authentication is unavailable for gRPC.");
            }
            let auth = if describe && !proto_files.is_empty() {
                None
            } else {
                connection.auth.header().await?
            };
            let data = grpc::call(
                grpc::Call {
                    url: &connection.base_url,
                    service,
                    method,
                    files: proto_files,
                    imports: import_paths,
                    input: request.as_ref(),
                    auth,
                },
                describe,
            )
            .await?;
            Ok((data, "json"))
        }
    }
}

fn validate_graphql(query: &str) -> Result<()> {
    use graphql_parser::query::{Definition, OperationDefinition};
    let doc =
        graphql_parser::parse_query::<&str>(query).map_err(|_| "Invalid GraphQL document.")?;
    if doc.definitions.iter().any(|d| {
        matches!(
            d,
            Definition::Operation(
                OperationDefinition::Mutation(_) | OperationDefinition::Subscription(_)
            )
        )
    }) {
        return Err("Live widgets support only GraphQL queries.");
    }
    Ok(())
}

fn schema(value: &Value, depth: u8) -> Value {
    match value {
        Value::Object(fields) if depth > 0 => json!({
            "type": "object",
            "fields": fields.iter().take(32).map(|(key, value)| (key.as_str(), schema(value, depth - 1))).collect::<BTreeMap<_, _>>()
        }),
        Value::Array(items) if depth > 0 => {
            json!({"type": "array", "items": items.first().map(|v| schema(v, depth - 1))})
        }
        _ => json!(match value {
            Value::Null => "null",
            Value::Bool(_) => "boolean",
            Value::Number(_) => "number",
            Value::String(_) => "string",
            Value::Array(_) => "array",
            Value::Object(_) => "object",
        }),
    }
}

fn openapi_schema(doc: &Value, node: &Value, depth: u8) -> Value {
    if depth == 0 {
        return json!(
            node.get("type")
                .and_then(Value::as_str)
                .unwrap_or("unknown")
        );
    }
    if let Some(pointer) = node
        .get("$ref")
        .and_then(Value::as_str)
        .and_then(|reference| reference.strip_prefix('#'))
        && let Some(resolved) = doc.pointer(pointer)
    {
        return openapi_schema(doc, resolved, depth - 1);
    }
    if let Some(properties) = node.get("properties").and_then(Value::as_object) {
        let fields: BTreeMap<_, _> = properties
            .iter()
            .take(32)
            .map(|(name, property)| (name.as_str(), openapi_schema(doc, property, depth - 1)))
            .collect();
        return json!({"type": "object", "fields": fields});
    }
    if let Some(items) = node.get("items") {
        return json!({"type": "array", "items": openapi_schema(doc, items, depth - 1)});
    }
    json!(
        node.get("type")
            .and_then(Value::as_str)
            .unwrap_or("unknown")
    )
}

fn openapi_response(doc: &Value, path: &str) -> Option<Value> {
    let entry = doc.get("paths")?.get(path.split('?').next()?)?.get("get")?;
    let responses = entry.get("responses")?.as_object()?;
    let (_, result) = responses
        .iter()
        .find(|(status, _)| status.starts_with('2'))?;
    let response = result
        .get("$ref")
        .and_then(Value::as_str)
        .and_then(|r| r.strip_prefix('#'))
        .and_then(|pointer| doc.pointer(pointer))
        .unwrap_or(result);
    let data = response.get("schema").or_else(|| {
        let entries = response.get("content")?.as_object()?;
        entries
            .get("application/json")
            .or_else(|| entries.values().next())?
            .get("schema")
    })?;
    Some(json!({"kind": "rest", "schema": openapi_schema(doc, data, 5)}))
}

pub async fn execute(selection: Selection, describe: bool) -> Result<Value> {
    let _permit = REQUESTS
        .try_acquire()
        .map_err(|_| "Too many live requests. Try again shortly.")?;
    let config = config().await?;
    let connection = config
        .connections
        .get(&selection.connection)
        .ok_or("Unknown live connection.")?;
    let operation = connection
        .operations
        .get(&selection.operation)
        .ok_or("Unknown live operation.")?;
    tokio::time::timeout(TIMEOUT, async {
        if describe
            && let Some(path) = &connection.openapi
            && let Operation::Rest { path: resource, .. } = operation
            && let Ok((doc, _)) = fetch_http(
                &connection.auth,
                endpoint(&connection.base_url, path)?,
                None,
                None,
            )
            .await
            && let Some(summary) = openapi_response(&doc, resource)
        {
            return Ok(summary);
        }
        let (data, format) = request(connection, operation, describe).await?;
        Ok(if describe && matches!(operation, Operation::Grpc { .. }) {
            data
        } else if describe {
            json!({"kind": operation.kind(), "format": format, "schema": schema(&data, 3)})
        } else {
            json!({"ok": true, "format": format, "data": data})
        })
    })
    .await
    .map_err(|_| "The live API request timed out.")?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn named_operations_and_request_boundary() -> std::result::Result<(), Box<dyn std::error::Error>>
    {
        let example: Config =
            serde_json::from_str(include_str!("../../../config/ui-sources.example.json"))?;
        assert_eq!(example.connections.len(), 3);
        assert!(
            serde_json::from_str::<Selection>(
                r#"{"connection":"x","operation":"y","path":"/override"}"#
            )
            .is_err()
        );
        let base = Url::parse("https://api.example.com")?;
        assert!(endpoint(&base, "//other.example").is_err());
        assert!(endpoint(&base, "/\\other.example").is_err());
        assert_eq!(
            endpoint(&base, "/status?q=ready")?.as_str(),
            "https://api.example.com/status?q=ready"
        );
        assert!(validate_graphql("query Q { version }").is_ok());
        assert!(validate_graphql("query Q { v } mutation M { reset }").is_err());
        Ok(())
    }

    #[test]
    fn summaries_omit_response_examples() {
        let doc = json!({
            "paths": {"/status": {"get": {"responses": {"200": {"content": {"application/json": {
                "schema": {"$ref": "#/components/schemas/Status"}
            }}}}}}},
            "components": {"schemas": {"Status": {"properties": {"count": {"type": "integer", "example": 19}}}}},
        });
        assert_eq!(
            openapi_response(&doc, "/status?q=ready"),
            Some(json!({
                "kind": "rest", "schema": {"type": "object", "fields":{"count":"integer"}}
            }))
        );
        assert_eq!(
            schema(&json!([{"status":"example"}]), 3),
            json!({"type":"array","items":{"type":"object","fields":{"status":"string"}}})
        );
    }
}
