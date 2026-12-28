use std::collections::{HashMap, VecDeque};
use std::io::Cursor;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, OnceLock, RwLock};
use std::time::{Duration, UNIX_EPOCH};

use image::{ImageFormat, Rgba, RgbaImage};
use serde::Serialize;
use tokio::process::Command;

use crate::mesh::{self, MeshFormat};
use crate::step;

pub(crate) const MAX_FILE_BYTES: u64 = 256 * 1024 * 1024;
const MAX_CACHE_ENTRIES: usize = 48;
const MAX_CACHE_BYTES: usize = 64 * 1024 * 1024;
const SUBPROCESS_TIMEOUT: Duration = Duration::from_secs(15);
const STEP_WORKER_TIMEOUT: Duration = Duration::from_secs(60);

static TMP_SEQ: AtomicU64 = AtomicU64::new(1);
static CACHE: OnceLock<RwLock<PreviewCache>> = OnceLock::new();

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PreviewKind {
    Mesh,
    Image,
    Pdf,
    Html,
}

impl PreviewKind {
    #[must_use]
    pub const fn as_header_value(self) -> &'static str {
        match self {
            Self::Mesh => "mesh",
            Self::Image => "image",
            Self::Pdf => "pdf",
            Self::Html => "html",
        }
    }
}

#[derive(Debug, Clone, Copy)]
enum PreviewStrategy {
    Mesh(MeshFormat),
    PdfOrAi,
    LocalizedPdf,
    RichTextHtml,
    Xbm,
    Netpbm,
    AppleImage,
    QuickLook,
}

impl PreviewStrategy {
    fn from_extension(ext: &str) -> Self {
        match ext {
            "stl" => Self::Mesh(MeshFormat::Stl),
            "3mf" => Self::Mesh(MeshFormat::ThreeMf),
            "obj" => Self::Mesh(MeshFormat::Obj),
            "ply" => Self::Mesh(MeshFormat::Ply),
            "glb" => Self::Mesh(MeshFormat::Glb),
            "gltf" => Self::Mesh(MeshFormat::Gltf),
            "step" | "stp" => Self::Mesh(MeshFormat::Step),
            "pdf" | "ai" => Self::PdfOrAi,
            "lpdf" => Self::LocalizedPdf,
            "rtf" | "rtfd" | "doc" | "odt" | "webarchive" => Self::RichTextHtml,
            "xbm" => Self::Xbm,
            "pbm" | "pgm" | "ppm" | "pnm" | "pfm" => Self::Netpbm,
            "heic" | "heif" | "heics" | "heifs" | "hif" | "avci" | "avcs" | "avif" | "tiff"
            | "tif" | "fax" | "g3" | "psd" | "icns" | "cur" | "jp2" | "j2k" | "j2c" | "jpf"
            | "jpx" | "jxl" | "exr" | "hdr" | "pic" | "tga" | "sgi" | "rgb" | "pict" | "pct"
            | "pntg" | "fpx" | "dds" | "ktx" | "ktx2" | "astc" | "pvr" | "mpo" | "dib" | "bmp"
            | "ico" | "png" | "jpg" | "jpeg" | "jpe" | "gif" | "webp" | "dng" | "cr2" | "cr3"
            | "crw" | "nef" | "nrw" | "arw" | "srf" | "sr2" | "raf" | "orf" | "rw2" | "pef"
            | "srw" | "raw" | "3fr" | "iiq" | "kdc" | "dcr" | "mrw" | "erf" | "gpr" => {
                Self::AppleImage
            }
            _ => Self::QuickLook,
        }
    }
}

#[derive(Debug)]
pub struct PreviewOutput {
    pub kind: PreviewKind,
    pub content_type: &'static str,
    pub meta_json: String,
    pub body: Arc<[u8]>,
}

#[derive(Debug)]
pub enum PreviewError {
    BadRequest(&'static str),
    Forbidden(&'static str),
    NotFound,
    TooLarge,
    Unsupported(String),
}

#[derive(Debug, PartialEq, Eq, Hash)]
struct CacheKey {
    path: Arc<Path>,
    mtime_nanos: u128,
    size: u64,
}

struct PreviewCache {
    entries: HashMap<CacheKey, Arc<PreviewOutput>>,
    order: VecDeque<CacheKey>,
    total_bytes: usize,
}

impl PreviewCache {
    fn new() -> Self {
        Self {
            entries: HashMap::new(),
            order: VecDeque::new(),
            total_bytes: 0,
        }
    }

    fn get(&self, key: &CacheKey) -> Option<Arc<PreviewOutput>> {
        self.entries.get(key).map(Arc::clone)
    }

    fn insert(&mut self, key: CacheKey, value: Arc<PreviewOutput>) {
        let entry_bytes = value.body.len();
        if entry_bytes > MAX_CACHE_BYTES / 2 {
            return;
        }
        while self.entries.len() >= MAX_CACHE_ENTRIES
            || self.total_bytes.saturating_add(entry_bytes) > MAX_CACHE_BYTES
        {
            let Some(oldest) = self.order.pop_front() else {
                break;
            };
            if let Some(removed) = self.entries.remove(&oldest) {
                self.total_bytes = self.total_bytes.saturating_sub(removed.body.len());
            }
        }
        self.total_bytes = self.total_bytes.saturating_add(entry_bytes);
        self.order.push_back(CacheKey {
            path: Arc::clone(&key.path),
            mtime_nanos: key.mtime_nanos,
            size: key.size,
        });
        self.entries.insert(key, value);
    }
}

fn preview_cache() -> &'static RwLock<PreviewCache> {
    CACHE.get_or_init(|| RwLock::new(PreviewCache::new()))
}

pub(crate) struct TempDirGuard {
    pub(crate) dir: PathBuf,
}

impl TempDirGuard {
    pub(crate) fn create() -> Option<Self> {
        let seq = TMP_SEQ.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "ocui-preview-{}-{seq}",
            std::process::id()
        ));
        std::fs::create_dir_all(&dir).ok()?;
        Some(Self { dir })
    }
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

#[derive(Debug, Serialize)]
struct ImagePreviewMeta {
    format: String,
    width: u32,
    height: u32,
    file_size: u64,
    engine: &'static str,
}

#[derive(Debug, Serialize)]
struct DocPreviewMeta {
    format: String,
    file_size: u64,
    engine: &'static str,
}

pub fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0usize;
    while i < bytes.len() {
        match bytes.get(i).copied() {
            Some(b'+') => {
                out.push(b' ');
                i += 1;
            }
            Some(b'%') => {
                if let (Some(h1), Some(h2)) = (bytes.get(i + 1).copied(), bytes.get(i + 2).copied())
                    && let (Some(n1), Some(n2)) = (hex_nibble(h1), hex_nibble(h2))
                {
                    out.push((n1 << 4) | n2);
                    i += 3;
                    continue;
                }
                out.push(b'%');
                i += 1;
            }
            Some(b) => {
                out.push(b);
                i += 1;
            }
            None => break,
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

const fn hex_nibble(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

pub fn parse_query_params(query: &str) -> (Option<String>, Option<String>) {
    let mut path_param = None;
    let mut dir_param = None;
    for pair in query.split('&') {
        if let Some((k, v)) = pair.split_once('=') {
            match k {
                "path" => path_param = Some(percent_decode(v)),
                "dir" | "directory" => dir_param = Some(percent_decode(v)),
                _ => {}
            }
        }
    }
    (path_param, dir_param)
}

/// Folders that hold keys and passwords. Nothing in them has a preview worth the risk.
const PRIVATE_FOLDERS: [&str; 8] =
    [".ssh", ".gnupg", ".aws", ".azure", ".kube", ".password-store", "Keychains", "1Password"];
const PRIVATE_FILES: [&str; 3] = [".netrc", ".pgpass", ".git-credentials"];
/// Not files on a disk: reading one can block, or drive a device.
const SYSTEM_FOLDERS: [&str; 3] = ["/dev", "/proc", "/sys"];

/// Any file may be previewed, in the session's folder or not: who asks was checked before, and
/// their link is for this file only. Left out are keys and passwords, and what isn't a file.
fn check_canonical_path(canonical: &Path) -> Result<(), PreviewError> {
    if SYSTEM_FOLDERS.iter().any(|folder| canonical.starts_with(folder)) {
        return Err(PreviewError::Forbidden("This is part of the system, not a file"));
    }
    let named = |name: &std::ffi::OsStr, list: &[&str]| list.iter().any(|entry| name.eq_ignore_ascii_case(entry));
    let in_private_folder = canonical.iter().any(|part| named(part, &PRIVATE_FOLDERS));
    if in_private_folder || canonical.file_name().is_some_and(|name| named(name, &PRIVATE_FILES)) {
        return Err(PreviewError::Forbidden("This file holds keys or passwords, so it isn't previewed"));
    }
    Ok(())
}

pub(crate) fn resolve_and_validate(
    raw_path: &str,
    raw_dir: Option<&str>,
) -> Result<PathBuf, PreviewError> {
    let trimmed = raw_path.trim();
    if trimmed.is_empty() || trimmed.contains('\0') {
        return Err(PreviewError::BadRequest("missing path"));
    }

    let candidate = if Path::new(trimmed).is_absolute() {
        PathBuf::from(trimmed)
    } else if let Some(dir) = raw_dir.map(str::trim).filter(|d| !d.is_empty()) {
        Path::new(dir).join(trimmed)
    } else {
        return Err(PreviewError::BadRequest("relative path requires dir"));
    };

    let canonical = std::fs::canonicalize(&candidate).map_err(|_| PreviewError::NotFound)?;
    check_canonical_path(&canonical)?;
    // Folders are left in: some documents (`.pages`, `.rtfd`) are one. A pipe or socket would never end
    let kind = std::fs::metadata(&canonical).map_err(|_| PreviewError::NotFound)?.file_type();
    if !kind.is_file() && !kind.is_dir() {
        return Err(PreviewError::Forbidden("This isn't a file that can be shown"));
    }
    Ok(canonical)
}

pub(crate) fn extract_extension(path: &Path) -> String {
    path.extension()
        .and_then(|e| e.to_str())
        .map(str::to_ascii_lowercase)
        .unwrap_or_default()
}

fn read_png_dimensions(png: &[u8]) -> (u32, u32) {
    // PNG IHDR width/height live at bytes 16..24 (big-endian u32)
    if png.len() >= 24
        && png.get(..8) == Some(b"\x89PNG\r\n\x1a\n")
        && let (Some(w_slice), Some(h_slice)) = (png.get(16..20), png.get(20..24))
        && let (Ok(w_arr), Ok(h_arr)) = (<[u8; 4]>::try_from(w_slice), <[u8; 4]>::try_from(h_slice))
    {
        return (u32::from_be_bytes(w_arr), u32::from_be_bytes(h_arr));
    }
    (0, 0)
}

async fn run_command_with_timeout(
    program: &str,
    args: &[String],
) -> Option<std::process::Output> {
    run_command_with_timeout_for(program, args, SUBPROCESS_TIMEOUT).await
}

/// Runs `program`, killing it after `timeout`; `None` unless it exits successfully in time.
pub(crate) async fn run_command_with_timeout_for(
    program: &str,
    args: &[String],
    timeout: Duration,
) -> Option<std::process::Output> {
    let mut cmd = Command::new(program);
    cmd.args(args);
    cmd.stdin(std::process::Stdio::null());
    cmd.stdout(std::process::Stdio::piped());
    cmd.stderr(std::process::Stdio::piped());
    cmd.kill_on_drop(true);
    let child = cmd.spawn().ok()?;
    match tokio::time::timeout(timeout, child.wait_with_output()).await {
        Ok(Ok(out)) if out.status.success() => Some(out),
        _ => None,
    }
}

async fn render_via_sips(src: &Path) -> Option<Vec<u8>> {
    let tmp = TempDirGuard::create()?;
    let out_path = tmp.dir.join("preview.png");
    let src_str = src.to_str()?.to_owned();
    let out_str = out_path.to_str()?.to_owned();
    let args = vec![
        "-s".to_owned(),
        "format".to_owned(),
        "png".to_owned(),
        src_str,
        "--out".to_owned(),
        out_str,
    ];
    let _ = run_command_with_timeout("/usr/bin/sips", &args).await?;
    let bytes = tokio::fs::read(&out_path).await.ok()?;
    if bytes.len() >= 24 && bytes.get(..8) == Some(b"\x89PNG\r\n\x1a\n") {
        Some(bytes)
    } else {
        None
    }
}

async fn render_via_qlmanage(src: &Path) -> Option<Vec<u8>> {
    let tmp = TempDirGuard::create()?;
    let out_dir = tmp.dir.to_str()?.to_owned();
    let src_str = src.to_str()?.to_owned();
    let args = vec![
        "-t".to_owned(),
        "-s".to_owned(),
        "2048".to_owned(),
        "-o".to_owned(),
        out_dir,
        src_str,
    ];
    let _ = run_command_with_timeout("/usr/bin/qlmanage", &args).await?;
    let mut entries = tokio::fs::read_dir(&tmp.dir).await.ok()?;
    while let Ok(Some(entry)) = entries.next_entry().await {
        let path = entry.path();
        if path
            .extension()
            .and_then(|e| e.to_str())
            .is_some_and(|e| e.eq_ignore_ascii_case("png"))
            && let Ok(bytes) = tokio::fs::read(&path).await
            && bytes.len() >= 24
        {
            return Some(bytes);
        }
    }
    None
}

async fn render_via_textutil_html(src: &Path) -> Option<Vec<u8>> {
    let src_str = src.to_str()?.to_owned();
    let args = vec![
        "-convert".to_owned(),
        "html".to_owned(),
        "-stdout".to_owned(),
        src_str,
    ];
    let out = run_command_with_timeout("/usr/bin/textutil", &args).await?;
    if out.stdout.is_empty() {
        None
    } else {
        Some(out.stdout)
    }
}

fn decode_with_image_crate(data: &[u8]) -> Option<Vec<u8>> {
    let img = image::load_from_memory(data).ok()?;
    let resized = if img.width() > 2400 || img.height() > 2400 {
        img.thumbnail(2400, 2400)
    } else {
        img
    };
    let mut out = Cursor::new(Vec::new());
    resized.write_to(&mut out, ImageFormat::Png).ok()?;
    Some(out.into_inner())
}

/// Pure-Rust X11 Bitmap (`.xbm`) decoder into PNG bytes.
fn decode_xbm_to_png(data: &[u8]) -> Option<Vec<u8>> {
    let text = std::str::from_utf8(data).ok()?;
    let mut width: Option<u32> = None;
    let mut height: Option<u32> = None;

    for line in text.lines() {
        let trimmed = line.trim();
        if trimmed.starts_with("#define") {
            let toks: Vec<&str> = trimmed.split_whitespace().collect();
            if let (Some(&name), Some(&val_str)) = (toks.get(1), toks.get(2))
                && let Ok(v) = val_str.parse::<u32>()
            {
                if name.ends_with("_width") {
                    width = Some(v);
                } else if name.ends_with("_height") {
                    height = Some(v);
                }
            }
        }
    }

    let (w, h) = (width?, height?);
    if w == 0 || h == 0 || w > 4096 || h > 4096 {
        return None;
    }
    let brace_start = text.find('{')?;
    let brace_end = text.rfind('}')?;
    let body = text.get(brace_start + 1..brace_end)?;

    let mut bits = Vec::new();
    for raw_tok in body.split(',') {
        let tok = raw_tok.trim();
        if tok.is_empty() {
            continue;
        }
        let val = if let Some(hex) = tok.strip_prefix("0x").or_else(|| tok.strip_prefix("0X")) {
            u8::from_str_radix(hex, 16).ok()?
        } else {
            tok.parse::<u8>().ok()?
        };
        bits.push(val);
    }

    let row_bytes = (w as usize).div_ceil(8);
    let mut rgba = RgbaImage::new(w, h);
    for y in 0..h {
        let row_off = (y as usize).saturating_mul(row_bytes);
        for x in 0..w {
            let byte_val = bits.get(row_off + (x as usize) / 8).copied().unwrap_or(0);
            let is_set = ((byte_val >> ((x as usize) % 8)) & 1) != 0;
            let px = if is_set {
                Rgba([240, 240, 245, 255])
            } else {
                Rgba([24, 24, 28, 255])
            };
            rgba.put_pixel(x, y, px);
        }
    }

    let mut out = Cursor::new(Vec::new());
    image::DynamicImage::ImageRgba8(rgba)
        .write_to(&mut out, ImageFormat::Png)
        .ok()?;
    Some(out.into_inner())
}

fn make_image_output(
    png_bytes: Vec<u8>,
    ext_upper: String,
    file_size: u64,
    engine: &'static str,
) -> PreviewOutput {
    let (width, height) = read_png_dimensions(&png_bytes);
    let meta = ImagePreviewMeta {
        format: ext_upper,
        width,
        height,
        file_size,
        engine,
    };
    let meta_json = serde_json::to_string(&meta).unwrap_or_else(|_| "{}".to_owned());
    PreviewOutput {
        kind: PreviewKind::Image,
        content_type: "image/png",
        meta_json,
        body: Arc::from(png_bytes),
    }
}

async fn find_pdf_in_lpdf_bundle(bundle_dir: &Path) -> Option<PathBuf> {
    let mut stack = vec![bundle_dir.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let Ok(mut rd) = tokio::fs::read_dir(&dir).await else {
            continue;
        };
        while let Ok(Some(entry)) = rd.next_entry().await {
            let path = entry.path();
            if path.is_dir() {
                stack.push(path);
            } else if path
                .extension()
                .and_then(|e| e.to_str())
                .is_some_and(|e| e.eq_ignore_ascii_case("pdf"))
            {
                return Some(path);
            }
        }
    }
    None
}

async fn execute_strategy(
    strategy: PreviewStrategy,
    canonical: &Arc<Path>,
    ext_upper: String,
    file_size: u64,
) -> Result<PreviewOutput, PreviewError> {
    match strategy {
        PreviewStrategy::Mesh(mesh_fmt) => {
            render_mesh_strategy(mesh_fmt, canonical, ext_upper, file_size).await
        }
        PreviewStrategy::PdfOrAi => render_pdf_or_ai(canonical, ext_upper, file_size).await,
        PreviewStrategy::LocalizedPdf => render_lpdf(canonical, ext_upper, file_size).await,
        PreviewStrategy::RichTextHtml => render_rich_text(canonical, ext_upper, file_size).await,
        PreviewStrategy::Xbm => render_xbm(canonical, ext_upper, file_size).await,
        PreviewStrategy::Netpbm => render_netpbm(canonical, ext_upper, file_size).await,
        PreviewStrategy::AppleImage => render_apple_image(canonical, ext_upper, file_size).await,
        PreviewStrategy::QuickLook => render_quicklook_only(canonical, ext_upper, file_size).await,
    }
}

/// Tessellates a STEP file in a worker process (see [`step::worker_main`]) with a hard timeout.
async fn render_step_mesh(canonical: &Path) -> Result<PreviewOutput, PreviewError> {
    let exe = std::env::current_exe()
        .map_err(|_| PreviewError::Unsupported("worker binary unavailable".to_owned()))?;
    let args = [
        step::WORKER_FLAG.to_owned(),
        canonical
            .to_str()
            .ok_or(PreviewError::BadRequest("non-UTF-8 path"))?
            .to_owned(),
    ];
    let program = exe
        .to_str()
        .ok_or_else(|| PreviewError::Unsupported("worker binary unavailable".to_owned()))?;
    let out = run_command_with_timeout_for(program, &args, STEP_WORKER_TIMEOUT)
        .await
        .ok_or_else(|| {
            PreviewError::Unsupported("STEP import failed or timed out".to_owned())
        })?;
    let (meta_json, body) = step::split_worker_output(&out.stdout)
        .ok_or_else(|| PreviewError::Unsupported("STEP worker returned no mesh".to_owned()))?;
    Ok(PreviewOutput {
        kind: PreviewKind::Mesh,
        content_type: "application/octet-stream",
        meta_json: meta_json.to_owned(),
        body: Arc::from(body),
    })
}

async fn render_mesh_strategy(
    mesh_fmt: MeshFormat,
    canonical: &Arc<Path>,
    ext_upper: String,
    file_size: u64,
) -> Result<PreviewOutput, PreviewError> {
    if mesh_fmt == MeshFormat::Step {
        return render_step_mesh(canonical).await;
    }
    let bytes = tokio::fs::read(&**canonical)
        .await
        .map_err(|_| PreviewError::NotFound)?;
    let src_path = Arc::clone(canonical);
    let parsed = tokio::task::spawn_blocking(move || mesh::parse_mesh(mesh_fmt, &bytes, &src_path))
        .await
        .map_err(|_| PreviewError::Unsupported("mesh worker panicked".to_owned()))?;

    match parsed {
        Ok(m) => {
            let meta_json = serde_json::to_string(&m.meta).unwrap_or_else(|_| "{}".to_owned());
            Ok(PreviewOutput {
                kind: PreviewKind::Mesh,
                content_type: "application/octet-stream",
                meta_json,
                body: Arc::from(m.vertex_bytes),
            })
        }
        Err(mesh_err) => {
            if let Some(png) = render_via_qlmanage(canonical).await {
                Ok(make_image_output(png, ext_upper, file_size, "quicklook"))
            } else {
                Err(PreviewError::Unsupported(mesh_err.to_string()))
            }
        }
    }
}

async fn render_pdf_or_ai(
    canonical: &Path,
    ext_upper: String,
    file_size: u64,
) -> Result<PreviewOutput, PreviewError> {
    let bytes = tokio::fs::read(canonical)
        .await
        .map_err(|_| PreviewError::NotFound)?;
    if bytes.get(..5) == Some(b"%PDF-") {
        let meta = DocPreviewMeta {
            format: ext_upper,
            file_size,
            engine: "pdf-native",
        };
        Ok(PreviewOutput {
            kind: PreviewKind::Pdf,
            content_type: "application/pdf",
            meta_json: serde_json::to_string(&meta).unwrap_or_else(|_| "{}".to_owned()),
            body: Arc::from(bytes),
        })
    } else if let Some(png) = render_via_sips(canonical).await {
        Ok(make_image_output(png, ext_upper, file_size, "apple-sips"))
    } else if let Some(png) = render_via_qlmanage(canonical).await {
        Ok(make_image_output(png, ext_upper, file_size, "quicklook"))
    } else {
        Err(PreviewError::Unsupported(format!(
            "Unable to preview {ext_upper} document"
        )))
    }
}

async fn render_lpdf(
    canonical: &Path,
    ext_upper: String,
    file_size: u64,
) -> Result<PreviewOutput, PreviewError> {
    if let Some(inner_pdf) = find_pdf_in_lpdf_bundle(canonical).await
        && let Ok(bytes) = tokio::fs::read(&inner_pdf).await
    {
        let meta = DocPreviewMeta {
            format: "LPDF".to_owned(),
            file_size: u64::try_from(bytes.len()).unwrap_or(file_size),
            engine: "lpdf-bundle",
        };
        Ok(PreviewOutput {
            kind: PreviewKind::Pdf,
            content_type: "application/pdf",
            meta_json: serde_json::to_string(&meta).unwrap_or_else(|_| "{}".to_owned()),
            body: Arc::from(bytes),
        })
    } else if let Some(png) = render_via_qlmanage(canonical).await {
        Ok(make_image_output(png, ext_upper, file_size, "quicklook"))
    } else {
        Err(PreviewError::Unsupported("Empty .lpdf bundle".to_owned()))
    }
}

async fn render_rich_text(
    canonical: &Path,
    ext_upper: String,
    file_size: u64,
) -> Result<PreviewOutput, PreviewError> {
    if let Some(html) = render_via_textutil_html(canonical).await {
        let meta = DocPreviewMeta {
            format: ext_upper,
            file_size,
            engine: "apple-textutil",
        };
        Ok(PreviewOutput {
            kind: PreviewKind::Html,
            content_type: "text/html; charset=utf-8",
            meta_json: serde_json::to_string(&meta).unwrap_or_else(|_| "{}".to_owned()),
            body: Arc::from(html),
        })
    } else if let Some(png) = render_via_qlmanage(canonical).await {
        Ok(make_image_output(png, ext_upper, file_size, "quicklook"))
    } else {
        Err(PreviewError::Unsupported(format!(
            "Unable to convert {ext_upper} document"
        )))
    }
}

async fn render_xbm(
    canonical: &Path,
    ext_upper: String,
    file_size: u64,
) -> Result<PreviewOutput, PreviewError> {
    let bytes = tokio::fs::read(canonical)
        .await
        .map_err(|_| PreviewError::NotFound)?;
    if let Some(png) = decode_xbm_to_png(&bytes) {
        Ok(make_image_output(png, ext_upper, file_size, "rust-xbm"))
    } else if let Some(png) = render_via_qlmanage(canonical).await {
        Ok(make_image_output(png, ext_upper, file_size, "quicklook"))
    } else {
        Err(PreviewError::Unsupported("Invalid XBM bitmap".to_owned()))
    }
}

async fn render_netpbm(
    canonical: &Path,
    ext_upper: String,
    file_size: u64,
) -> Result<PreviewOutput, PreviewError> {
    let bytes = tokio::fs::read(canonical)
        .await
        .map_err(|_| PreviewError::NotFound)?;
    let rust_png = tokio::task::spawn_blocking(move || decode_with_image_crate(&bytes))
        .await
        .ok()
        .flatten();
    if let Some(png) = rust_png {
        Ok(make_image_output(png, ext_upper, file_size, "rust-image"))
    } else if let Some(png) = render_via_sips(canonical).await {
        Ok(make_image_output(png, ext_upper, file_size, "apple-sips"))
    } else if let Some(png) = render_via_qlmanage(canonical).await {
        Ok(make_image_output(png, ext_upper, file_size, "quicklook"))
    } else {
        Err(PreviewError::Unsupported(format!(
            "Unable to decode {ext_upper} image"
        )))
    }
}

async fn render_apple_image(
    canonical: &Path,
    ext_upper: String,
    file_size: u64,
) -> Result<PreviewOutput, PreviewError> {
    if let Some(png) = render_via_sips(canonical).await {
        return Ok(make_image_output(png, ext_upper, file_size, "apple-sips"));
    }
    let bytes = tokio::fs::read(canonical).await.ok();
    let rust_png = match bytes {
        Some(b) => tokio::task::spawn_blocking(move || decode_with_image_crate(&b))
            .await
            .ok()
            .flatten(),
        None => None,
    };
    if let Some(png) = rust_png {
        Ok(make_image_output(png, ext_upper, file_size, "rust-image"))
    } else if let Some(png) = render_via_qlmanage(canonical).await {
        Ok(make_image_output(png, ext_upper, file_size, "quicklook"))
    } else {
        Err(PreviewError::Unsupported(format!(
            "Unable to decode {ext_upper} image"
        )))
    }
}

async fn render_quicklook_only(
    canonical: &Path,
    ext_upper: String,
    file_size: u64,
) -> Result<PreviewOutput, PreviewError> {
    if let Some(png) = render_via_qlmanage(canonical).await {
        Ok(make_image_output(png, ext_upper, file_size, "quicklook"))
    } else if let Some(png) = render_via_sips(canonical).await {
        Ok(make_image_output(png, ext_upper, file_size, "apple-sips"))
    } else {
        Err(PreviewError::Unsupported(format!(
            "No QuickLook preview available for {ext_upper}"
        )))
    }
}

pub async fn generate_preview(
    raw_path: &str,
    raw_dir: Option<&str>,
) -> Result<Arc<PreviewOutput>, PreviewError> {
    let canonical: Arc<Path> = Arc::from(resolve_and_validate(raw_path, raw_dir)?);
    let metadata = tokio::fs::metadata(&*canonical)
        .await
        .map_err(|_| PreviewError::NotFound)?;

    let ext = extract_extension(&canonical);
    let strategy = PreviewStrategy::from_extension(&ext);
    let is_bundle_dir = metadata.is_dir()
        && matches!(ext.as_str(), "lpdf" | "rtfd" | "pages" | "numbers" | "key");
    if metadata.is_dir() && !is_bundle_dir {
        return Err(PreviewError::BadRequest("path is a directory"));
    }

    let file_size = metadata.len();
    if file_size > MAX_FILE_BYTES {
        return Err(PreviewError::TooLarge);
    }

    let mtime_nanos = metadata
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map_or(0, |d| d.as_nanos());

    let cache_key = CacheKey {
        path: Arc::clone(&canonical),
        mtime_nanos,
        size: file_size,
    };

    if let Ok(guard) = preview_cache().read()
        && let Some(hit) = guard.get(&cache_key)
    {
        return Ok(hit);
    }

    let ext_upper = if ext.is_empty() {
        "FILE".to_owned()
    } else {
        ext.to_ascii_uppercase()
    };

    let output = execute_strategy(strategy, &canonical, ext_upper, file_size).await?;
    let arc = Arc::new(output);
    if let Ok(mut guard) = preview_cache().write() {
        guard.insert(cache_key, Arc::clone(&arc));
    }
    Ok(arc)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn any_file_but_keys_and_devices() {
        let refused = |path: &str| matches!(check_canonical_path(Path::new(path)), Err(PreviewError::Forbidden(_)));
        for path in ["/Users/a/.ssh/id_ed25519", "/home/a/.aws/credentials", "/Users/a/Library/Keychains/login.keychain-db", "/Users/a/.netrc", "/dev/disk0", "/proc/1/environ"] {
            assert!(refused(path), "{path}");
        }
        for path in ["/opt/app/logo.svg", "/private/var/folders/x/T/clip.mp4", "/srv/media/a.pdf", "/Users/a/ssh/notes.pdf", "/developer/a.png"] {
            assert!(!refused(path), "{path}");
        }
    }
}
