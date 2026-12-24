//! Phone notifications: Web Push (RFC 8030) for the sessions of the server behind this proxy.
//!
//! The phone's browser subscribes with this proxy's VAPID key (RFC 8292) and hands over its push
//! address. While there are subscriptions, the proxy follows the server's events and sends a
//! notification when a turn finishes, fails, asks a question or needs a permission. The text is
//! encrypted for that browser (RFC 8291), so the push service carries it without being able to read
//! it. The key and the subscriptions stay in one private file on this machine.

use std::fmt;
use std::io::{self, Read as _};
use std::net::IpAddr;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use aes_gcm::aead::{Aead as _, KeyInit as _};
use aes_gcm::{Aes128Gcm, Nonce};
use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use hkdf::Hkdf;
use http_body_util::BodyExt as _;
use p256::ecdsa::signature::Signer as _;
use p256::ecdsa::{Signature, SigningKey};
use p256::elliptic_curve::sec1::ToEncodedPoint as _;
use p256::{PublicKey, SecretKey};
use serde::Deserialize;
use serde_json::json;
use sha2::Sha256;
use tokio::sync::Notify;
use url::Url;

use crate::config::ProxyConfig;
use crate::outline::SessionId;
use crate::upstream;

const MAX_SUBSCRIPTIONS: usize = 16;
/// How long a push service keeps a notification for a phone that is offline.
const TTL_SECS: u32 = 6 * 60 * 60;
/// The upstream sends heartbeats; silence for this long means the connection is gone.
const EVENTS_SILENCE: Duration = Duration::from_secs(90);
const RETRY: Duration = Duration::from_secs(5);
const RECORD_SIZE: u32 = 4096;

#[derive(Debug)]
pub enum PushError {
    /// Not a push address, or not from a push service browsers use.
    BadEndpoint,
    BadKeys,
    Io(io::Error),
    Store(serde_json::Error),
    Crypto,
    Http(reqwest::Error),
    /// The browser dropped this subscription.
    Gone,
    Refused(u16),
}

impl fmt::Display for PushError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::BadEndpoint => f.write_str("not a known push service's address"),
            Self::BadKeys => f.write_str("unreadable subscription keys"),
            Self::Io(err) => write!(f, "push store: {err}"),
            Self::Store(err) => write!(f, "push store: {err}"),
            Self::Crypto => f.write_str("the notification couldn't be encrypted"),
            Self::Http(err) => write!(f, "push service: {err}"),
            Self::Gone => f.write_str("the subscription has ended"),
            Self::Refused(status) => write!(f, "the push service answered {status}"),
        }
    }
}

impl std::error::Error for PushError {}

impl From<io::Error> for PushError {
    fn from(err: io::Error) -> Self {
        Self::Io(err)
    }
}

impl From<serde_json::Error> for PushError {
    fn from(err: serde_json::Error) -> Self {
        Self::Store(err)
    }
}

fn random<const N: usize>() -> io::Result<[u8; N]> {
    let mut bytes = [0u8; N];
    std::fs::File::open("/dev/urandom")?.read_exact(&mut bytes)?;
    Ok(bytes)
}

fn new_key() -> Result<SecretKey, PushError> {
    // Almost every 32 bytes are a P-256 key; draw again for the ones that aren't
    for _ in 0..8 {
        if let Ok(key) = SecretKey::from_slice(&random::<32>()?) {
            return Ok(key);
        }
    }
    Err(PushError::Crypto)
}

/// The address of a push service a browser may name. The proxy sends requests there, so it takes
/// only the services browsers use, over https.
#[derive(PartialEq, Eq, Debug, Deserialize)]
#[serde(try_from = "Url")]
struct Endpoint(Url);

impl TryFrom<Url> for Endpoint {
    type Error = PushError;

    fn try_from(url: Url) -> Result<Self, PushError> {
        let host = url.host_str().unwrap_or_default();
        let known = ["fcm.googleapis.com", "updates.push.services.mozilla.com"].contains(&host)
            || [".push.apple.com", ".notify.windows.com", ".push.services.mozilla.com"].iter().any(|s| host.ends_with(s));
        let plain = url.scheme() == "https" && url.port().is_none() && url.username().is_empty() && host.parse::<IpAddr>().is_err();
        if known && plain { Ok(Self(url)) } else { Err(PushError::BadEndpoint) }
    }
}

/// A subscription as the browser's `PushSubscription.toJSON()` writes it.
#[derive(Deserialize)]
struct RawSubscription {
    endpoint: Endpoint,
    keys: RawKeys,
}

#[derive(Deserialize)]
struct RawKeys {
    p256dh: String,
    auth: String,
}

#[derive(Clone, Copy, PartialEq, Eq)]
struct AuthSecret([u8; 16]);

struct Subscription {
    endpoint: Endpoint,
    key: PublicKey,
    auth: AuthSecret,
}

impl TryFrom<RawSubscription> for Subscription {
    type Error = PushError;

    fn try_from(raw: RawSubscription) -> Result<Self, PushError> {
        let decode = |text: &str| URL_SAFE_NO_PAD.decode(text.trim_end_matches('=')).map_err(|_| PushError::BadKeys);
        let key = PublicKey::from_sec1_bytes(&decode(&raw.keys.p256dh)?).map_err(|_| PushError::BadKeys)?;
        let auth = decode(&raw.keys.auth)?.try_into().map_err(|_| PushError::BadKeys)?;
        Ok(Self { endpoint: raw.endpoint, key, auth: AuthSecret(auth) })
    }
}

impl Subscription {
    fn stored(&self) -> serde_json::Value {
        json!({
            "endpoint": self.endpoint.0.as_str(),
            "keys": {
                "p256dh": URL_SAFE_NO_PAD.encode(self.key.to_encoded_point(false).as_bytes()),
                "auth": URL_SAFE_NO_PAD.encode(self.auth.0),
            },
        })
    }
}

/// This proxy's identity to push services.
struct Identity {
    key: SigningKey,
    public: String,
}

impl Identity {
    fn new(secret: &SecretKey) -> Self {
        let public = URL_SAFE_NO_PAD.encode(secret.public_key().to_encoded_point(false).as_bytes());
        Self { key: SigningKey::from(secret), public }
    }

    /// The `Authorization` header for one push service (RFC 8292). It names no contact: the "sub"
    /// claim is optional, and there is nothing to say there without giving the owner away.
    fn authorization(&self, endpoint: &Endpoint, now: u64) -> String {
        let claims = json!({ "aud": endpoint.0.origin().ascii_serialization(), "exp": now.saturating_add(12 * 60 * 60) });
        let head = URL_SAFE_NO_PAD.encode(r#"{"typ":"JWT","alg":"ES256"}"#);
        let body = URL_SAFE_NO_PAD.encode(claims.to_string());
        let signed = format!("{head}.{body}");
        let signature: Signature = self.key.sign(signed.as_bytes());
        format!("vapid t={signed}.{}, k={}", URL_SAFE_NO_PAD.encode(signature.to_bytes()), self.public)
    }
}

/// Encrypts `text` for the subscription's browser: one `aes128gcm` record (RFC 8188, RFC 8291).
fn encrypt(sub: &Subscription, text: &[u8], ephemeral: &SecretKey, salt: [u8; 16]) -> Result<Vec<u8>, PushError> {
    let browser = sub.key.to_encoded_point(false);
    let ours = ephemeral.public_key().to_encoded_point(false);
    let shared = p256::ecdh::diffie_hellman(ephemeral.to_nonzero_scalar(), sub.key.as_affine());

    let info = [b"WebPush: info\0".as_slice(), browser.as_bytes(), ours.as_bytes()].concat();
    let mut ikm = [0u8; 32];
    Hkdf::<Sha256>::new(Some(&sub.auth.0), shared.raw_secret_bytes())
        .expand(&info, &mut ikm)
        .map_err(|_| PushError::Crypto)?;
    let derived = Hkdf::<Sha256>::new(Some(&salt), &ikm);
    let mut key = [0u8; 16];
    let mut nonce = [0u8; 12];
    derived.expand(b"Content-Encoding: aes128gcm\0", &mut key).map_err(|_| PushError::Crypto)?;
    derived.expand(b"Content-Encoding: nonce\0", &mut nonce).map_err(|_| PushError::Crypto)?;

    // 2 marks the last record
    let record = [text, &[2]].concat();
    let sealed = Aes128Gcm::new(&key.into()).encrypt(Nonce::from_slice(&nonce), record.as_slice()).map_err(|_| PushError::Crypto)?;
    let id_len = u8::try_from(ours.as_bytes().len()).map_err(|_| PushError::Crypto)?;
    Ok([&salt, RECORD_SIZE.to_be_bytes().as_slice(), &[id_len], ours.as_bytes(), &sealed].concat())
}

// ── The store ──

#[derive(Deserialize)]
struct StoreFile {
    key: String,
    subscriptions: Vec<RawSubscription>,
}

struct State {
    identity: Arc<Identity>,
    secret: SecretKey,
    subscriptions: Vec<Arc<Subscription>>,
}

impl State {
    fn load(path: &Path) -> Result<Self, PushError> {
        let raw = match std::fs::read(path) {
            Ok(raw) => raw,
            Err(err) if err.kind() == io::ErrorKind::NotFound => {
                let secret = new_key()?;
                return Ok(Self { identity: Arc::new(Identity::new(&secret)), secret, subscriptions: Vec::new() });
            }
            Err(err) => return Err(err.into()),
        };
        let file: StoreFile = serde_json::from_slice(&raw)?;
        let bytes = URL_SAFE_NO_PAD.decode(&file.key).map_err(|_| PushError::BadKeys)?;
        let secret = SecretKey::from_slice(&bytes).map_err(|_| PushError::BadKeys)?;
        let subscriptions = file.subscriptions.into_iter().filter_map(|raw| Subscription::try_from(raw).ok().map(Arc::new)).collect();
        Ok(Self { identity: Arc::new(Identity::new(&secret)), secret, subscriptions })
    }

    /// Writes the file whole and readable only by its owner.
    fn save(&self, path: &Path) -> Result<(), PushError> {
        use std::io::Write as _;
        use std::os::unix::fs::OpenOptionsExt as _;
        let body = json!({
            "key": URL_SAFE_NO_PAD.encode(self.secret.to_bytes()),
            "subscriptions": self.subscriptions.iter().map(|s| s.stored()).collect::<Vec<_>>(),
        });
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir)?;
        }
        let next = path.with_extension("json.new");
        let mut file = std::fs::OpenOptions::new().write(true).create(true).truncate(true).mode(0o600).open(&next)?;
        file.write_all(body.to_string().as_bytes())?;
        file.sync_all()?;
        Ok(std::fs::rename(&next, path)?)
    }
}

pub struct Push {
    path: PathBuf,
    /// Read on first use, so a proxy nobody subscribes to never makes a key.
    state: Mutex<Option<State>>,
    changed: Notify,
}

impl Default for Push {
    fn default() -> Self {
        let path = std::env::var_os("OPENCODE_PUSH_FILE").map_or_else(
            || std::env::home_dir().unwrap_or_default().join(".local/share/opencode/inline-ui-push.json"),
            PathBuf::from,
        );
        Self { path, state: Mutex::new(None), changed: Notify::new() }
    }
}

impl Push {
    fn with<T>(&self, run: impl FnOnce(&mut State) -> Result<T, PushError>) -> Result<T, PushError> {
        let mut state = self.state.lock().unwrap_or_else(PoisonError::into_inner);
        let state = match &mut *state {
            Some(state) => state,
            empty => empty.insert(State::load(&self.path)?),
        };
        run(state)
    }

    /// The key browsers subscribe with. Saved before it is given out.
    pub fn public_key(&self) -> Result<String, PushError> {
        self.with(|state| {
            if !self.path.exists() {
                state.save(&self.path)?;
            }
            Ok(state.identity.public.as_str().to_owned())
        })
    }

    pub fn subscribe(&self, body: &[u8]) -> Result<(), PushError> {
        let sub = Subscription::try_from(serde_json::from_slice::<RawSubscription>(body)?)?;
        self.with(|state| {
            state.subscriptions.retain(|s| s.endpoint != sub.endpoint);
            if state.subscriptions.len() >= MAX_SUBSCRIPTIONS {
                state.subscriptions.remove(0);
            }
            state.subscriptions.push(Arc::new(sub));
            state.save(&self.path)
        })?;
        self.changed.notify_one();
        Ok(())
    }

    pub fn unsubscribe(&self, body: &[u8]) -> Result<(), PushError> {
        #[derive(Deserialize)]
        struct Gone {
            endpoint: Endpoint,
        }
        let gone: Gone = serde_json::from_slice(body)?;
        self.remove(&gone.endpoint)
    }

    fn remove(&self, endpoint: &Endpoint) -> Result<(), PushError> {
        self.with(|state| {
            let before = state.subscriptions.len();
            state.subscriptions.retain(|s| s.endpoint != *endpoint);
            if state.subscriptions.len() == before { Ok(()) } else { state.save(&self.path) }
        })
    }

    fn targets(&self) -> Result<(Arc<Identity>, Vec<Arc<Subscription>>), PushError> {
        if !self.path.exists() {
            // Nobody has asked for the key yet
            return Err(PushError::Gone);
        }
        self.with(|state| Ok((Arc::clone(&state.identity), state.subscriptions.iter().map(Arc::clone).collect())))
    }

    fn wanted(&self) -> bool {
        self.targets().is_ok_and(|(_, subs)| !subs.is_empty())
    }

    /// Sends one notification to every subscription, and forgets the ones their browser has ended.
    async fn send(&self, client: &reqwest::Client, note: &Note) {
        let Ok((identity, subs)) = self.targets() else { return };
        let text = note.payload();
        for sub in subs {
            match deliver(client, &identity, &sub, text.as_bytes(), note.urgent).await {
                Ok(()) => {}
                Err(PushError::Gone) => {
                    if let Err(err) = self.remove(&sub.endpoint) {
                        eprintln!("push: {err}");
                    }
                }
                Err(err) => eprintln!("push: {err}"),
            }
        }
    }
}

async fn deliver(client: &reqwest::Client, identity: &Identity, sub: &Subscription, text: &[u8], urgent: bool) -> Result<(), PushError> {
    let body = encrypt(sub, text, &new_key()?, random()?)?;
    let now = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or_default();
    let res = client
        .post(sub.endpoint.0.as_str())
        .header("authorization", identity.authorization(&sub.endpoint, now))
        .header("content-encoding", "aes128gcm")
        .header("content-type", "application/octet-stream")
        .header("ttl", TTL_SECS)
        .header("urgency", if urgent { "high" } else { "normal" })
        .body(body)
        .send()
        .await
        .map_err(|err| PushError::Http(err.without_url()))?;
    match res.status().as_u16() {
        200..=299 => Ok(()),
        404 | 410 => Err(PushError::Gone),
        status => Err(PushError::Refused(status)),
    }
}

// ── What to notify about ──

struct Note {
    session: SessionId,
    title: String,
    body: String,
    /// Waits for an answer: worth waking the phone for.
    urgent: bool,
}

impl Note {
    fn payload(&self) -> String {
        json!({ "title": self.title, "body": self.body, "session": self.session.as_str(), "urgent": self.urgent }).to_string()
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Occasion {
    Finished,
    Failed,
    Question,
    Permission,
}

#[derive(Deserialize)]
struct Event {
    #[serde(rename = "type")]
    kind: String,
    #[serde(default)]
    data: serde_json::Value,
}

impl Event {
    /// The session and what happened to it, for the events worth a notification.
    fn occasion(&self) -> Option<(SessionId, Occasion)> {
        let (at, occasion) = match self.kind.as_str() {
            "session.execution.succeeded" => ("/sessionID", Occasion::Finished),
            "session.execution.failed" => ("/sessionID", Occasion::Failed),
            "form.created" => ("/form/sessionID", Occasion::Question),
            "permission.asked" => ("/sessionID", Occasion::Permission),
            _ => return None,
        };
        Some((SessionId::parse(self.data.pointer(at)?.as_str()?)?, occasion))
    }
}

#[derive(Deserialize)]
struct SessionReply {
    data: SessionInfo,
}

#[derive(Deserialize)]
struct SessionInfo {
    #[serde(default)]
    title: String,
    #[serde(rename = "parentID")]
    parent: Option<String>,
}

async fn note_for(config: &ProxyConfig, session: SessionId, occasion: Occasion) -> Option<Note> {
    let raw = upstream::get_json(config, &format!("/api/session/{}", session.as_str())).await.ok()?;
    let info = serde_json::from_slice::<SessionReply>(&raw).ok()?.data;
    let urgent = matches!(occasion, Occasion::Question | Occasion::Permission);
    // A subagent finishing is a step of its parent's turn; its questions still need an answer
    if info.parent.is_some() && !urgent {
        return None;
    }
    let body = match occasion {
        Occasion::Finished => config
            .outlines
            .read(config, &session)
            .await
            .ok()
            .and_then(|read| read.outline().turns.last().map(crate::outline::Turn::headline))
            .unwrap_or_else(|| "Finished".to_owned()),
        Occasion::Failed => "Stopped with an error".to_owned(),
        Occasion::Question => "Has a question for you".to_owned(),
        Occasion::Permission => "Needs your permission".to_owned(),
    };
    let title = if info.title.is_empty() { "OpenCode".to_owned() } else { info.title };
    Some(Note { session, title, body, urgent })
}

/// Follows the server's events for as long as someone is subscribed. Never returns.
pub async fn watch(config: Arc<ProxyConfig>) {
    let Ok(client) = reqwest::Client::builder().timeout(Duration::from_secs(20)).redirect(reqwest::redirect::Policy::none()).build() else {
        eprintln!("push: no HTTPS client, so no notifications");
        return;
    };
    let client = Arc::new(client);
    loop {
        if !config.push.wanted() {
            config.push.changed.notified().await;
            continue;
        }
        if let Err(err) = follow(&config, &client).await {
            eprintln!("push: {err}");
        }
        tokio::time::sleep(RETRY).await;
    }
}

async fn follow(config: &Arc<ProxyConfig>, client: &Arc<reqwest::Client>) -> Result<(), upstream::UpstreamError> {
    let mut body = upstream::open(config, "/api/event", "text/event-stream").await?.into_body();
    let mut buffer: Vec<u8> = Vec::new();
    loop {
        let Ok(Some(Ok(frame))) = tokio::time::timeout(EVENTS_SILENCE, body.frame()).await else {
            return Ok(());
        };
        let Ok(data) = frame.into_data() else { continue };
        buffer.extend_from_slice(&data);
        while let Some(end) = buffer.iter().position(|b| *b == b'\n') {
            let line: Vec<u8> = buffer.drain(..=end).collect();
            let Some(json) = line.strip_prefix(b"data:") else { continue };
            // Most events are streamed text: look at the name before reading the whole of one
            if !["session.execution.", "form.created", "permission.asked"].iter().any(|n| contains(json, n.as_bytes())) {
                continue;
            }
            let Some((session, occasion)) = serde_json::from_slice::<Event>(json).ok().and_then(|e| e.occasion()) else {
                continue;
            };
            let config = Arc::clone(config);
            let client = Arc::clone(client);
            tokio::spawn(async move {
                if let Some(note) = note_for(&config, session, occasion).await {
                    config.push.send(&client, &note).await;
                }
            });
        }
        if !config.push.wanted() {
            return Ok(());
        }
    }
}

fn contains(haystack: &[u8], needle: &[u8]) -> bool {
    haystack.windows(needle.len()).any(|w| w == needle)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn subscription(p256dh: &str, auth: &str) -> Result<Subscription, PushError> {
        let raw = json!({ "endpoint": "https://fcm.googleapis.com/fcm/send/x", "keys": { "p256dh": p256dh, "auth": auth } });
        Subscription::try_from(serde_json::from_value::<RawSubscription>(raw)?)
    }

    /// RFC 8291, appendix A.
    #[test]
    fn encrypts_as_the_rfc_example() -> Result<(), Box<dyn std::error::Error>> {
        let sub = subscription(
            "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
            "BTBZMqHH6r4Tts7J_aSIgg",
        )?;
        let ephemeral = SecretKey::from_slice(&URL_SAFE_NO_PAD.decode("yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw")?)?;
        let salt: [u8; 16] = URL_SAFE_NO_PAD.decode("DGv6ra1nlYgDCS1FRnbzlw")?.try_into().map_err(|_| "salt length")?;
        let sealed = encrypt(&sub, b"When I grow up, I want to be a watermelon", &ephemeral, salt)?;
        assert_eq!(
            URL_SAFE_NO_PAD.encode(sealed),
            "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN"
        );
        Ok(())
    }

    #[test]
    fn takes_only_push_services() -> Result<(), url::ParseError> {
        for ok in ["https://fcm.googleapis.com/fcm/send/a", "https://web.push.apple.com/x", "https://updates.push.services.mozilla.com/wpush/v2/x"] {
            assert!(Endpoint::try_from(Url::parse(ok)?).is_ok(), "{ok}");
        }
        for bad in [
            "http://fcm.googleapis.com/x",
            "https://127.0.0.1/x",
            "https://fcm.googleapis.com.evil.com/x",
            "https://fcm.googleapis.com:8443/x",
            "https://evilpush.apple.com/x",
        ] {
            assert!(Endpoint::try_from(Url::parse(bad)?).is_err(), "{bad}");
        }
        Ok(())
    }

    #[test]
    fn signs_a_token_the_public_key_verifies() -> Result<(), Box<dyn std::error::Error>> {
        use p256::ecdsa::VerifyingKey;
        use p256::ecdsa::signature::Verifier as _;
        let secret = new_key()?;
        let identity = Identity::new(&secret);
        let endpoint = Endpoint::try_from(Url::parse("https://fcm.googleapis.com/fcm/send/abc")?)?;
        let header = identity.authorization(&endpoint, 1000);
        let token = header.strip_prefix("vapid t=").and_then(|h| h.split_once(", k=")).ok_or("header form")?.0;
        let (signed, signature) = token.rsplit_once('.').ok_or("token form")?;
        let signature = Signature::from_slice(&URL_SAFE_NO_PAD.decode(signature)?)?;
        VerifyingKey::from(&identity.key).verify(signed.as_bytes(), &signature)?;
        let claims: serde_json::Value = serde_json::from_slice(&URL_SAFE_NO_PAD.decode(signed.split_once('.').ok_or("claims")?.1)?)?;
        assert_eq!(claims, json!({ "aud": "https://fcm.googleapis.com", "exp": 44200 }));
        Ok(())
    }

    #[test]
    fn reads_the_events_that_matter() -> Result<(), serde_json::Error> {
        let read = |raw: &str| serde_json::from_str::<Event>(raw).map(|e| e.occasion().map(|(s, o)| (s.as_str().to_owned(), o)));
        assert_eq!(
            read(r#"{"type":"session.execution.succeeded","data":{"sessionID":"ses_1"}}"#)?,
            Some(("ses_1".to_owned(), Occasion::Finished))
        );
        assert_eq!(
            read(r#"{"type":"form.created","data":{"form":{"sessionID":"ses_2"}}}"#)?,
            Some(("ses_2".to_owned(), Occasion::Question))
        );
        assert_eq!(read(r#"{"type":"session.execution.interrupted","data":{"sessionID":"ses_1"}}"#)?, None);
        Ok(())
    }
}
