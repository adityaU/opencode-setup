//! Server-side software renderer behind `/_inline-ui/mesh/frame`.
//!
//! Reproduces the old WebGL mesh viewer (`src/meshViewer.tsx`): same model normalisation,
//! orbit camera, per-pixel lighting, ground grid and shading modes. Triangles are rasterised
//! with exact integer edge functions (top-left fill rule) into horizontal bands that are drawn
//! in parallel; translucent passes keep GL's submission order so output is deterministic.

use std::borrow::Cow;
use std::cmp::Ordering;
use std::collections::VecDeque;
use std::fmt;
use std::num::NonZeroUsize;
use std::ops::{Add, Mul, Neg, Range, Sub};
use std::sync::{Arc, Mutex, OnceLock, PoisonError};
use std::time::Instant;

use image::codecs::jpeg::JpegEncoder;
use image::codecs::png::{CompressionType, FilterType, PngEncoder};
use image::{ExtendedColorType, ImageEncoder};
use serde::Deserialize;

use crate::preview::{PreviewOutput, percent_decode};

// ---------------------------------------------------------------------------------------------
// Query contract
// ---------------------------------------------------------------------------------------------

const MIN_SIDE: u32 = 16;
const MAX_SIDE: u32 = 4096;
const MAX_OUTPUT_PIXELS: u64 = 8_388_608;
const MAX_RENDER_PIXELS: u64 = 16_777_216;
const DEFAULT_WIDTH: u32 = 960;
const DEFAULT_HEIGHT: u32 = 720;
const DEFAULT_YAW: f32 = std::f32::consts::FRAC_PI_4;
const DEFAULT_PITCH: f32 = 0.42;
const DEFAULT_DISTANCE: f32 = 3.45;
const PITCH_LIMIT: f32 = 1.52;
const MIN_DISTANCE: f32 = 0.75;
const MAX_DISTANCE: f32 = 18.0;
const PAN_LIMIT: f32 = 50.0;
const JPEG_QUALITY: u8 = 88;
const DARK_BACKGROUND: Rgb = Rgb([0x15, 0x16, 0x18]);
const LIGHT_BACKGROUND: Rgb = Rgb([0xf6, 0xf7, 0xf9]);

/// Output size in device pixels: each side within `16..=4096`, area at most 8,388,608.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct FrameSize {
    width: u32,
    height: u32,
}

impl FrameSize {
    fn clamped(width: u32, height: u32) -> Self {
        let width = width.clamp(MIN_SIDE, MAX_SIDE);
        let height = height.clamp(MIN_SIDE, MAX_SIDE);
        let pixels = u64::from(width) * u64::from(height);
        if pixels <= MAX_OUTPUT_PIXELS {
            return Self { width, height };
        }
        // Uniform 16.16 fixed-point shrink that keeps the aspect ratio.
        let scale = ((MAX_OUTPUT_PIXELS << 32) / pixels).isqrt();
        let shrink = |side: u32| {
            u32::try_from((u64::from(side) * scale) >> 16).map_or(MIN_SIDE, |s| s.max(MIN_SIDE))
        };
        Self {
            width: shrink(width),
            height: shrink(height),
        }
    }

    const fn pixels(self) -> u64 {
        self.width as u64 * self.height as u64
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Supersample {
    X1,
    X2,
}

impl Supersample {
    const fn factor(self) -> u32 {
        match self {
            Self::X1 => 1,
            Self::X2 => 2,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Camera {
    yaw: f32,
    pitch: f32,
    distance: f32,
    pan_x: f32,
    pan_y: f32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ShadingMode {
    Shaded,
    Wireframe,
    XRay,
    Normals,
}

impl ShadingMode {
    fn parse(raw: &str) -> Option<Self> {
        match raw {
            "shaded" => Some(Self::Shaded),
            "wireframe" | "wire" => Some(Self::Wireframe),
            "xray" | "x-ray" => Some(Self::XRay),
            "normals" => Some(Self::Normals),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Theme {
    Dark,
    Light,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Rgb([u8; 3]);

impl Rgb {
    fn parse_hex(raw: &str) -> Option<Self> {
        let hex = raw.trim();
        let hex = hex.strip_prefix('#').unwrap_or(hex);
        if hex.len() != 6 || !hex.bytes().all(|b| b.is_ascii_hexdigit()) {
            return None;
        }
        let [_, r, g, b] = u32::from_str_radix(hex, 16).ok()?.to_be_bytes();
        Some(Self([r, g, b]))
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OutputFormat {
    Png,
    Jpeg,
}

impl OutputFormat {
    fn parse(raw: &str) -> Option<Self> {
        match raw {
            "png" => Some(Self::Png),
            "jpeg" | "jpg" => Some(Self::Jpeg),
            _ => None,
        }
    }

    const fn content_type(self) -> &'static str {
        match self {
            Self::Png => "image/png",
            Self::Jpeg => "image/jpeg",
        }
    }
}

/// Fully validated render settings; every field is in range by construction.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct RenderParams {
    size: FrameSize,
    supersample: Supersample,
    camera: Camera,
    mode: ShadingMode,
    grid: bool,
    theme: Theme,
    background: Rgb,
    format: OutputFormat,
}

impl RenderParams {
    #[must_use]
    pub const fn content_type(&self) -> &'static str {
        self.format.content_type()
    }
}

#[derive(Debug)]
pub struct FrameRequest {
    pub path: String,
    pub dir: Option<String>,
    pub params: RenderParams,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FrameQueryError {
    MissingPath,
    InvalidMode,
    InvalidFormat,
    InvalidBackground,
    InvalidGrid,
    InvalidLight,
}

impl FrameQueryError {
    #[must_use]
    pub const fn message(self) -> &'static str {
        match self {
            Self::MissingPath => "Missing path parameter\n",
            Self::InvalidMode => "Invalid mode (expected shaded, wireframe, xray or normals)\n",
            Self::InvalidFormat => "Invalid fmt (expected png or jpeg)\n",
            Self::InvalidBackground => "Invalid bg (expected RRGGBB hex)\n",
            Self::InvalidGrid => "Invalid grid (expected 1 or 0)\n",
            Self::InvalidLight => "Invalid light (expected 1 or 0)\n",
        }
    }
}

#[derive(Default)]
struct RawQuery<'a> {
    path: Option<&'a str>,
    dir: Option<&'a str>,
    width: Option<&'a str>,
    height: Option<&'a str>,
    supersample: Option<&'a str>,
    yaw: Option<&'a str>,
    pitch: Option<&'a str>,
    distance: Option<&'a str>,
    pan_x: Option<&'a str>,
    pan_y: Option<&'a str>,
    mode: Option<&'a str>,
    grid: Option<&'a str>,
    light: Option<&'a str>,
    background: Option<&'a str>,
    format: Option<&'a str>,
}

impl<'a> RawQuery<'a> {
    fn collect(query: &'a str) -> Self {
        let mut raw = Self::default();
        for pair in query.split('&').filter(|p| !p.is_empty()) {
            let (key, value) = pair.split_once('=').unwrap_or((pair, ""));
            let slot = match key {
                "path" => &mut raw.path,
                "dir" | "directory" => &mut raw.dir,
                "w" => &mut raw.width,
                "h" => &mut raw.height,
                "ss" => &mut raw.supersample,
                "yaw" => &mut raw.yaw,
                "pitch" => &mut raw.pitch,
                "dist" => &mut raw.distance,
                "panx" => &mut raw.pan_x,
                "pany" => &mut raw.pan_y,
                "mode" => &mut raw.mode,
                "grid" => &mut raw.grid,
                "light" => &mut raw.light,
                "bg" => &mut raw.background,
                "fmt" => &mut raw.format,
                _ => continue,
            };
            *slot = Some(value);
        }
        raw
    }
}

fn parse_side(raw: Option<&str>, default: u32) -> u32 {
    raw.and_then(|s| s.trim().parse::<u32>().ok())
        .unwrap_or(default)
}

fn parse_float(raw: Option<&str>, default: f32, limit: Range<f32>) -> f32 {
    raw.and_then(|s| s.trim().parse::<f32>().ok())
        .filter(|v| v.is_finite())
        .map_or(default, |v| v.clamp(limit.start, limit.end))
}

fn parse_flag<E>(raw: Option<&str>, default: bool, err: E) -> Result<bool, E> {
    match raw.map(str::trim) {
        None => Ok(default),
        Some("1" | "true" | "on" | "yes") => Ok(true),
        Some("0" | "false" | "off" | "no") => Ok(false),
        Some(_) => Err(err),
    }
}

impl FrameRequest {
    /// Validates the query string once into a typed request.
    ///
    /// # Errors
    /// Missing `path`, or an unknown `mode`/`fmt`/`bg`/`grid`/`light` value. Numeric values never
    /// fail: unparsable or non-finite numbers fall back to defaults and are clamped to range.
    pub fn parse(query: &str) -> Result<Self, FrameQueryError> {
        let raw = RawQuery::collect(query);
        let path = raw
            .path
            .map(percent_decode)
            .filter(|p| !p.trim().is_empty())
            .ok_or(FrameQueryError::MissingPath)?;
        let dir = raw.dir.map(percent_decode);

        let size = FrameSize::clamped(
            parse_side(raw.width, DEFAULT_WIDTH),
            parse_side(raw.height, DEFAULT_HEIGHT),
        );
        let wants_x2 = raw
            .supersample
            .and_then(|s| s.trim().parse::<u32>().ok())
            .is_some_and(|ss| ss >= 2);
        let supersample = if wants_x2 && size.pixels() * 4 <= MAX_RENDER_PIXELS {
            Supersample::X2
        } else {
            Supersample::X1
        };

        let camera = Camera {
            yaw: parse_float(raw.yaw, DEFAULT_YAW, f32::MIN..f32::MAX)
                .rem_euclid(std::f32::consts::TAU),
            pitch: parse_float(raw.pitch, DEFAULT_PITCH, -PITCH_LIMIT..PITCH_LIMIT),
            distance: parse_float(raw.distance, DEFAULT_DISTANCE, MIN_DISTANCE..MAX_DISTANCE),
            pan_x: parse_float(raw.pan_x, 0.0, -PAN_LIMIT..PAN_LIMIT),
            pan_y: parse_float(raw.pan_y, 0.0, -PAN_LIMIT..PAN_LIMIT),
        };

        let mode = match raw.mode.map(str::trim) {
            None => ShadingMode::Shaded,
            Some(m) => ShadingMode::parse(m).ok_or(FrameQueryError::InvalidMode)?,
        };
        let grid = parse_flag(raw.grid, true, FrameQueryError::InvalidGrid)?;
        let theme = if parse_flag(raw.light, false, FrameQueryError::InvalidLight)? {
            Theme::Light
        } else {
            Theme::Dark
        };
        let background = match raw.background {
            None => match theme {
                Theme::Dark => DARK_BACKGROUND,
                Theme::Light => LIGHT_BACKGROUND,
            },
            Some(bg) => {
                Rgb::parse_hex(&percent_decode(bg)).ok_or(FrameQueryError::InvalidBackground)?
            }
        };
        let format = match raw.format.map(str::trim) {
            None => OutputFormat::Png,
            Some(f) => OutputFormat::parse(f).ok_or(FrameQueryError::InvalidFormat)?,
        };

        Ok(Self {
            path,
            dir,
            params: RenderParams {
                size,
                supersample,
                camera,
                mode,
                grid,
                theme,
                background,
                format,
            },
        })
    }

    /// Scene-cache key: the request's file identity (`dir` + `path`).
    #[must_use]
    pub fn cache_key(&self) -> String {
        format!("{}\u{0}{}", self.dir.as_deref().unwrap_or(""), self.path)
    }
}

// ---------------------------------------------------------------------------------------------
// Math
// ---------------------------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, Default, PartialEq)]
struct Vec3 {
    x: f32,
    y: f32,
    z: f32,
}

impl Vec3 {
    const fn new(x: f32, y: f32, z: f32) -> Self {
        Self { x, y, z }
    }

    #[inline]
    fn dot(self, o: Self) -> f32 {
        self.x * o.x + self.y * o.y + self.z * o.z
    }

    fn cross(self, o: Self) -> Self {
        Self::new(
            self.y * o.z - self.z * o.y,
            self.z * o.x - self.x * o.z,
            self.x * o.y - self.y * o.x,
        )
    }

    #[inline]
    fn normalized(self) -> Self {
        let len_sq = self.dot(self);
        if len_sq > 1e-30 {
            self * len_sq.sqrt().recip()
        } else {
            self
        }
    }

    fn is_finite(self) -> bool {
        self.x.is_finite() && self.y.is_finite() && self.z.is_finite()
    }

    #[inline]
    fn lerp(self, o: Self, t: f32) -> Self {
        self + (o - self) * t
    }
}

impl Add for Vec3 {
    type Output = Self;
    #[inline]
    fn add(self, o: Self) -> Self {
        Self::new(self.x + o.x, self.y + o.y, self.z + o.z)
    }
}

impl Sub for Vec3 {
    type Output = Self;
    #[inline]
    fn sub(self, o: Self) -> Self {
        Self::new(self.x - o.x, self.y - o.y, self.z - o.z)
    }
}

impl Mul<f32> for Vec3 {
    type Output = Self;
    #[inline]
    fn mul(self, s: f32) -> Self {
        Self::new(self.x * s, self.y * s, self.z * s)
    }
}

impl Neg for Vec3 {
    type Output = Self;
    fn neg(self) -> Self {
        Self::new(-self.x, -self.y, -self.z)
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq)]
struct Vec4 {
    x: f32,
    y: f32,
    z: f32,
    w: f32,
}

impl Vec4 {
    #[inline]
    fn lerp(self, o: Self, t: f32) -> Self {
        Self {
            x: self.x + (o.x - self.x) * t,
            y: self.y + (o.y - self.y) * t,
            z: self.z + (o.z - self.z) * t,
            w: self.w + (o.w - self.w) * t,
        }
    }
}

/// One row of an affine 4×4 transform: `dot(axis, p) + offset`.
#[derive(Debug, Clone, Copy)]
struct Row {
    axis: Vec3,
    offset: f32,
}

impl Row {
    #[inline]
    fn apply(self, p: Vec3) -> f32 {
        self.axis.dot(p) + self.offset
    }

    fn scaled(self, k: f32) -> Self {
        Self {
            axis: self.axis * k,
            offset: self.offset * k,
        }
    }
}

/// World → clip transform (`proj * view`), mirroring `mat4Perspective` × `mat4LookAt`.
#[derive(Debug, Clone, Copy)]
struct ClipTransform {
    x: Row,
    y: Row,
    z: Row,
    w: Row,
}

impl ClipTransform {
    #[inline]
    fn apply(&self, p: Vec3) -> Vec4 {
        Vec4 {
            x: self.x.apply(p),
            y: self.y.apply(p),
            z: self.z.apply(p),
            w: self.w.apply(p),
        }
    }
}

// Numeric conversions used by the rasteriser. Values are pre-clamped by the guard band and
// framebuffer limits (< 2^24), so the casts are exact or intentionally rounded.
#[allow(
    clippy::cast_precision_loss,
    reason = "pixel coordinates are < 2^24, exact in f32"
)]
#[inline]
const fn px_f32(v: u32) -> f32 {
    v as f32
}

#[allow(
    clippy::cast_precision_loss,
    reason = "edge values only need relative precision"
)]
#[inline]
const fn lossy_f32(v: i64) -> f32 {
    v as f32
}

#[allow(
    clippy::cast_possible_truncation,
    reason = "guard-band clipping bounds coordinates far below i64 range; `as` saturates"
)]
#[inline]
fn to_fixed(v: f32) -> i64 {
    (v * SUBPIXEL_F).round() as i64
}

#[allow(
    clippy::cast_possible_truncation,
    reason = "callers clamp to framebuffer range; `as` saturates"
)]
#[inline]
const fn to_i32(v: f32) -> i32 {
    v as i32
}

#[allow(
    clippy::cast_possible_truncation,
    clippy::cast_sign_loss,
    reason = "value is clamped to 0..=255.5 first"
)]
#[inline]
fn unorm8(v: f32) -> u8 {
    (v.clamp(0.0, 1.0) * 255.0 + 0.5) as u8
}

// ---------------------------------------------------------------------------------------------
// Scene (decoded once per preview output, cached)
// ---------------------------------------------------------------------------------------------

const TRI_BYTES: usize = 18 * 4;
const WIRE_TRI_CAP: usize = 45_000;
const SCENE_CACHE_ENTRIES: usize = 4;

/// One triangle in normalised world space (model matrix already applied).
#[derive(Debug, Clone, Copy)]
struct Triangle {
    pos: [Vec3; 3],
    nrm: [Vec3; 3],
}

#[derive(Debug)]
pub struct Scene {
    tris: Vec<Triangle>,
    ground_y: f32,
    wire_stride: usize,
}

#[derive(Deserialize)]
struct MeshMetaView<'a> {
    #[serde(borrow)]
    format: Cow<'a, str>,
    bounds: [f32; 6],
}

/// `mat4ModelNormalize`: centre, scale to 1.8 / max dimension, Z-up → Y-up for STL/3MF.
struct ModelTransform {
    center: Vec3,
    scale: f32,
    z_up: bool,
}

impl ModelTransform {
    fn point(&self, p: Vec3) -> Vec3 {
        let d = (p - self.center) * self.scale;
        if self.z_up {
            Vec3::new(d.x, d.z, -d.y)
        } else {
            d
        }
    }

    fn normal(&self, n: Vec3) -> Vec3 {
        let n = if self.z_up {
            Vec3::new(n.x, n.z, -n.y)
        } else {
            n
        };
        n.normalized()
    }
}

fn decode_triangle(chunk: &[u8; TRI_BYTES], model: &ModelTransform) -> Option<Triangle> {
    let mut floats = [0.0_f32; 18];
    for (dst, src) in floats.iter_mut().zip(chunk.as_chunks::<4>().0) {
        *dst = f32::from_le_bytes(*src);
    }
    #[rustfmt::skip]
    let [
        px0, py0, pz0, nx0, ny0, nz0,
        px1, py1, pz1, nx1, ny1, nz1,
        px2, py2, pz2, nx2, ny2, nz2,
    ] = floats;
    let pos = [
        model.point(Vec3::new(px0, py0, pz0)),
        model.point(Vec3::new(px1, py1, pz1)),
        model.point(Vec3::new(px2, py2, pz2)),
    ];
    if !pos.iter().all(|p| p.is_finite()) {
        return None;
    }
    let [p0, p1, p2] = pos;
    let face = (p1 - p0).cross(p2 - p0).normalized();
    let face = if face.dot(face) > 0.5 {
        face
    } else {
        Vec3::new(0.0, 1.0, 0.0)
    };
    let fix = |n: Vec3| {
        let n = model.normal(n);
        if n.is_finite() && n.dot(n) > 0.5 {
            n
        } else {
            face
        }
    };
    Some(Triangle {
        pos,
        nrm: [
            fix(Vec3::new(nx0, ny0, nz0)),
            fix(Vec3::new(nx1, ny1, nz1)),
            fix(Vec3::new(nx2, ny2, nz2)),
        ],
    })
}

impl Scene {
    fn from_preview(source: &PreviewOutput) -> Result<Self, RenderError> {
        let meta: MeshMetaView<'_> =
            serde_json::from_str(&source.meta_json).map_err(|_| RenderError::BadMeta)?;
        let z_up = matches!(&*meta.format, "STL" | "3MF" | "STEP");
        Ok(Self::from_vertex_bytes(&source.body, meta.bounds, z_up))
    }

    fn from_vertex_bytes(bytes: &[u8], bounds: [f32; 6], z_up: bool) -> Self {
        let [min_x, min_y, min_z, max_x, max_y, max_z] = bounds;
        let center = Vec3::new(
            f32::midpoint(min_x, max_x),
            f32::midpoint(min_y, max_y),
            f32::midpoint(min_z, max_z),
        );
        let max_dim = (max_x - min_x)
            .max(max_y - min_y)
            .max(max_z - min_z)
            .max(1e-5);
        let scale = 1.8 / max_dim;
        let model = if center.is_finite() && scale.is_finite() {
            ModelTransform {
                center,
                scale,
                z_up,
            }
        } else {
            ModelTransform {
                center: Vec3::default(),
                scale: 1.0,
                z_up,
            }
        };
        let height = if z_up { max_z - min_z } else { max_y - min_y };
        let half_h = height * 0.5 * model.scale;
        let tris: Vec<Triangle> = bytes
            .as_chunks::<TRI_BYTES>()
            .0
            .iter()
            .filter_map(|chunk| decode_triangle(chunk, &model))
            .collect();
        let wire_stride = if tris.len() > WIRE_TRI_CAP {
            tris.len().div_ceil(WIRE_TRI_CAP)
        } else {
            1
        };
        Self {
            tris,
            ground_y: if half_h.is_finite() {
                -half_h - 0.01
            } else {
                -1.0
            },
            wire_stride,
        }
    }
}

struct SceneEntry {
    key: String,
    source: Arc<PreviewOutput>,
    scene: Arc<Scene>,
}

static SCENES: Mutex<VecDeque<SceneEntry>> = Mutex::new(VecDeque::new());

/// Small LRU keyed by request path; an entry is stale once the preview cache hands out a
/// different `PreviewOutput` for the same key (file changed).
fn cached_scene(key: String, source: &Arc<PreviewOutput>) -> Result<Arc<Scene>, RenderError> {
    {
        let mut cache = SCENES.lock().unwrap_or_else(PoisonError::into_inner);
        if let Some(index) = cache
            .iter()
            .position(|e| e.key == key && Arc::ptr_eq(&e.source, source))
            && let Some(entry) = cache.remove(index)
        {
            let scene = Arc::clone(&entry.scene);
            cache.push_back(entry);
            return Ok(scene);
        }
    }
    let scene = Arc::new(Scene::from_preview(source)?);
    let mut cache = SCENES.lock().unwrap_or_else(PoisonError::into_inner);
    cache.retain(|e| e.key != key);
    while cache.len() >= SCENE_CACHE_ENTRIES {
        cache.pop_front();
    }
    cache.push_back(SceneEntry {
        key,
        source: Arc::clone(source),
        scene: Arc::clone(&scene),
    });
    Ok(scene)
}

// ---------------------------------------------------------------------------------------------
// Camera, lighting, shaders
// ---------------------------------------------------------------------------------------------

const NEAR: f32 = 0.05;
const FAR: f32 = 80.0;
/// Guard band in NDC units: geometry beyond ±GUARD is clipped so fixed-point maths can't overflow.
const GUARD: f32 = 32.0;
const SUBPIXEL: i64 = 256;
const SUBPIXEL_F: f32 = 256.0;
const HALF_SUBPIXEL: i64 = 128;
const MAX_THREADS: usize = 8;
const BANDS_PER_THREAD: usize = 6;
/// Meshes smaller than this are set up on the calling thread only.
const PARALLEL_SETUP_MIN_TRIS: usize = 4096;

const GRID_ALPHA: f32 = 0.85;
const WIRE_COLOR: Vec3 = Vec3::new(0.46, 0.74, 0.98);

const FRESNEL_STEPS: u16 = 1024;
const FRESNEL_STEPS_F: f32 = 1024.0;
static FRESNEL_LUT: OnceLock<Vec<f32>> = OnceLock::new();

fn fresnel_lut() -> &'static [f32] {
    FRESNEL_LUT.get_or_init(|| {
        (0..=FRESNEL_STEPS)
            .map(|i| (f32::from(i) / FRESNEL_STEPS_F).powf(2.2))
            .collect()
    })
}

struct Lighting {
    eye: Vec3,
    key: Vec3,
    fill: Vec3,
    rim: Vec3,
    base: Vec3,
}

impl Lighting {
    fn new(eye: Vec3, theme: Theme) -> Self {
        Self {
            eye,
            key: Vec3::new(0.55, 0.85, 0.65).normalized(),
            fill: Vec3::new(-0.7, 0.35, -0.45).normalized(),
            rim: Vec3::new(0.0, -0.6, -0.8).normalized(),
            base: match theme {
                Theme::Dark => Vec3::new(0.68, 0.72, 0.78),
                Theme::Light => Vec3::new(0.42, 0.47, 0.54),
            },
        }
    }

    #[inline]
    fn view_dir(&self, pos: Vec3) -> Vec3 {
        (self.eye - pos).normalized()
    }

    /// `pow(1 - max(n·v, 0), 2.2)` via a linearly interpolated table (error < 1e-5, far
    /// below 8-bit quantisation).
    #[inline]
    fn fresnel(n: Vec3, v: Vec3) -> f32 {
        let scaled = (1.0 - n.dot(v).max(0.0)).clamp(0.0, 1.0) * FRESNEL_STEPS_F;
        let base = scaled.floor();
        let lut = fresnel_lut();
        let index = usize::from(u16::try_from(to_i32(base)).unwrap_or(0));
        match (lut.get(index), lut.get(index + 1)) {
            (Some(&lo), Some(&hi)) => lo + (hi - lo) * (scaled - base),
            (Some(&lo), None) => lo,
            _ => 0.0,
        }
    }

    /// `lit` from `FRAG_SRC`.
    #[inline]
    fn lit(&self, n: Vec3, v: Vec3, fresnel: f32) -> Vec3 {
        let key = n.dot(self.key).max(0.0);
        let fill = n.dot(self.fill).max(0.0);
        let rim = n.dot(self.rim).max(0.0);
        let h = (self.key + v).normalized();
        let s2 = {
            let s = n.dot(h).max(0.0);
            s * s
        };
        let s4 = s2 * s2;
        let s32 = {
            let s8 = s4 * s4;
            let s16 = s8 * s8;
            s16 * s16
        };
        let spec = s32 * s4 * 0.28;
        let hemi = 0.24 + 0.14 * (n.y * 0.5 + 0.5);
        self.base * (hemi + key * 0.72 + fill * 0.24 + rim * 0.12)
            + Vec3::new(0.92, 0.96, 1.0) * spec
            + Vec3::new(0.38, 0.58, 0.88) * (fresnel * 0.14)
    }
}

#[derive(Clone, Copy)]
struct Fragment {
    rgb: Vec3,
    alpha: f32,
}

/// Per-mode fragment shader; monomorphised into the triangle loop.
trait SurfaceShader: Sync {
    /// Opaque passes write depth and replace colour; translucent ones blend without depth write.
    const OPAQUE: bool;
    const NEEDS_POS: bool;
    fn shade(&self, n: Vec3, pos: Vec3) -> Fragment;
}

struct ShadedShader<'a>(&'a Lighting);
struct WireSurfaceShader<'a>(&'a Lighting);
struct XRayShader<'a>(&'a Lighting);
struct NormalsShader;

impl SurfaceShader for ShadedShader<'_> {
    const OPAQUE: bool = true;
    const NEEDS_POS: bool = true;
    #[inline]
    fn shade(&self, n: Vec3, pos: Vec3) -> Fragment {
        let v = self.0.view_dir(pos);
        let fresnel = Lighting::fresnel(n, v);
        Fragment {
            rgb: self.0.lit(n, v, fresnel),
            alpha: 1.0,
        }
    }
}

impl SurfaceShader for WireSurfaceShader<'_> {
    const OPAQUE: bool = false;
    const NEEDS_POS: bool = true;
    #[inline]
    fn shade(&self, n: Vec3, pos: Vec3) -> Fragment {
        let v = self.0.view_dir(pos);
        let fresnel = Lighting::fresnel(n, v);
        Fragment {
            rgb: self.0.lit(n, v, fresnel) * 0.45,
            alpha: 0.32,
        }
    }
}

impl SurfaceShader for XRayShader<'_> {
    const OPAQUE: bool = false;
    const NEEDS_POS: bool = true;
    #[inline]
    fn shade(&self, n: Vec3, pos: Vec3) -> Fragment {
        let fresnel = Lighting::fresnel(n, self.0.view_dir(pos));
        Fragment {
            rgb: Vec3::new(0.24, 0.58, 0.96).lerp(Vec3::new(0.72, 0.90, 1.0), fresnel),
            alpha: (0.16 + fresnel * 0.68).clamp(0.14, 0.86),
        }
    }
}

impl SurfaceShader for NormalsShader {
    const OPAQUE: bool = true;
    const NEEDS_POS: bool = false;
    #[inline]
    fn shade(&self, n: Vec3, _pos: Vec3) -> Fragment {
        Fragment {
            rgb: n * 0.5 + Vec3::new(0.5, 0.5, 0.5),
            alpha: 1.0,
        }
    }
}

#[inline]
fn store(dst: &mut [u8; 3], rgb: Vec3) {
    *dst = [unorm8(rgb.x), unorm8(rgb.y), unorm8(rgb.z)];
}

/// `SRC_ALPHA, ONE_MINUS_SRC_ALPHA` onto an 8-bit target, like GL.
#[inline]
fn blend(dst: &mut [u8; 3], rgb: Vec3, alpha: f32) {
    let keep = (1.0 - alpha) * (1.0 / 255.0);
    let [r, g, b] = *dst;
    *dst = [
        unorm8(rgb.x * alpha + f32::from(r) * keep),
        unorm8(rgb.y * alpha + f32::from(g) * keep),
        unorm8(rgb.z * alpha + f32::from(b) * keep),
    ];
}

struct View {
    width: u32,
    height: u32,
    half_w: f32,
    half_h: f32,
    clip: ClipTransform,
    lighting: Lighting,
    line_half_width: f32,
}

#[derive(Clone, Copy)]
struct Projected {
    sx: f32,
    sy: f32,
    depth: f32,
    inv_w: f32,
}

impl View {
    fn new(params: &RenderParams) -> Self {
        let ss = params.supersample.factor();
        let width = params.size.width * ss;
        let height = params.size.height * ss;
        let cam = params.camera;
        let (sin_yaw, cos_yaw) = cam.yaw.sin_cos();
        let (sin_pitch, cos_pitch) = cam.pitch.sin_cos();
        let eye = Vec3::new(
            sin_yaw * cos_pitch * cam.distance + cam.pan_x,
            sin_pitch * cam.distance + cam.pan_y,
            cos_yaw * cos_pitch * cam.distance,
        );
        let target = Vec3::new(cam.pan_x, cam.pan_y, 0.0);
        let z_axis = (eye - target).normalized();
        let x_axis = Vec3::new(0.0, 1.0, 0.0).cross(z_axis).normalized();
        let y_axis = z_axis.cross(x_axis);
        let row = |axis: Vec3| Row {
            axis,
            offset: -axis.dot(eye),
        };

        let aspect = px_f32(params.size.width) / px_f32(params.size.height);
        let focal = 1.0 / (std::f32::consts::FRAC_PI_4 * 0.5).tan();
        let nf = 1.0 / (NEAR - FAR);
        let view_z = row(z_axis);
        let depth_row = view_z.scaled((FAR + NEAR) * nf);
        let clip = ClipTransform {
            x: row(x_axis).scaled(focal / aspect),
            y: row(y_axis).scaled(focal),
            z: Row {
                axis: depth_row.axis,
                offset: depth_row.offset + 2.0 * FAR * NEAR * nf,
            },
            w: view_z.scaled(-1.0),
        };
        Self {
            width,
            height,
            half_w: px_f32(width) * 0.5,
            half_h: px_f32(height) * 0.5,
            clip,
            lighting: Lighting::new(eye, params.theme),
            line_half_width: px_f32(ss) * 0.5,
        }
    }

    #[inline]
    fn project(&self, c: Vec4) -> Projected {
        let inv_w = 1.0 / c.w;
        Projected {
            sx: (c.x * inv_w + 1.0) * self.half_w,
            sy: (1.0 - c.y * inv_w) * self.half_h,
            depth: c.z * inv_w * 0.5 + 0.5,
            inv_w,
        }
    }
}

// ---------------------------------------------------------------------------------------------
// Clipping
// ---------------------------------------------------------------------------------------------

#[derive(Debug, Clone, Copy)]
enum Plane {
    Near,
    Left,
    Right,
    Bottom,
    Top,
}

const PLANES: [Plane; 5] = [
    Plane::Near,
    Plane::Left,
    Plane::Right,
    Plane::Bottom,
    Plane::Top,
];

impl Plane {
    /// Signed distance; `>= 0` is inside. Side planes sit at the guard band, not the viewport.
    #[inline]
    fn distance(self, v: Vec4) -> f32 {
        match self {
            Self::Near => v.w - NEAR,
            Self::Left => GUARD * v.w + v.x,
            Self::Right => GUARD * v.w - v.x,
            Self::Bottom => GUARD * v.w + v.y,
            Self::Top => GUARD * v.w - v.y,
        }
    }
}

#[inline]
fn inside_guard(v: Vec4) -> bool {
    v.w >= NEAR && v.x.abs() <= GUARD * v.w && v.y.abs() <= GUARD * v.w
}

/// Viewport outcode (not guard band) for trivial rejection.
#[inline]
fn outcode(v: Vec4) -> u8 {
    u8::from(v.x < -v.w)
        | (u8::from(v.x > v.w) << 1)
        | (u8::from(v.y < -v.w) << 2)
        | (u8::from(v.y > v.w) << 3)
        | (u8::from(v.w < NEAR) << 4)
}

#[derive(Debug, Clone, Copy, Default)]
struct ClipVert {
    clip: Vec4,
    pos: Vec3,
    nrm: Vec3,
}

impl ClipVert {
    #[inline]
    fn lerp(&self, o: &Self, t: f32) -> Self {
        Self {
            clip: self.clip.lerp(o.clip, t),
            pos: self.pos.lerp(o.pos, t),
            nrm: self.nrm.lerp(o.nrm, t),
        }
    }
}

const MAX_POLY: usize = 3 + PLANES.len();

/// Convex polygon produced by Sutherland–Hodgman (each plane adds at most one vertex).
#[derive(Debug, Clone, Copy)]
struct Poly {
    verts: [ClipVert; MAX_POLY],
    len: usize,
}

impl Poly {
    fn empty() -> Self {
        Self {
            verts: [ClipVert::default(); MAX_POLY],
            len: 0,
        }
    }

    fn verts(&self) -> &[ClipVert] {
        self.verts.get(..self.len).unwrap_or(&[])
    }

    fn push(&mut self, v: ClipVert) {
        if let Some(slot) = self.verts.get_mut(self.len) {
            *slot = v;
            self.len += 1;
        }
    }

    fn clipped(&self, plane: Plane) -> Self {
        let mut out = Self::empty();
        let verts = self.verts();
        for (cur, next) in verts.iter().zip(verts.iter().cycle().skip(1)) {
            let dc = plane.distance(cur.clip);
            let dn = plane.distance(next.clip);
            if dc >= 0.0 {
                out.push(*cur);
            }
            if (dc >= 0.0) != (dn >= 0.0) {
                out.push(cur.lerp(next, dc / (dc - dn)));
            }
        }
        out
    }

    /// Fan triangulation; preserves winding.
    fn triangles(&self) -> impl Iterator<Item = [ClipVert; 3]> + '_ {
        let (first, rest) = self
            .verts()
            .split_first()
            .map_or((None, &[][..]), |(f, r)| (Some(*f), r));
        rest.windows(2).filter_map(move |w| match (first, w) {
            (Some(a), [b, c]) => Some([a, *b, *c]),
            _ => None,
        })
    }
}

/// Clips a triangle against the near plane (`w >= NEAR`) and the guard band.
fn clip_triangle(tri: [ClipVert; 3]) -> Poly {
    let mut poly = Poly::empty();
    for v in tri {
        poly.push(v);
    }
    for plane in PLANES {
        poly = poly.clipped(plane);
        if poly.len < 3 {
            return Poly::empty();
        }
    }
    poly
}

// ---------------------------------------------------------------------------------------------
// Triangle setup & rasterisation
// ---------------------------------------------------------------------------------------------

#[derive(Debug, Clone, Copy)]
struct FixedPt {
    x: i64,
    y: i64,
}

impl FixedPt {
    fn from_projected(p: Projected) -> Self {
        Self {
            x: to_fixed(p.sx),
            y: to_fixed(p.sy),
        }
    }
}

#[inline]
const fn orient(a: FixedPt, b: FixedPt, c: FixedPt) -> i64 {
    (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x)
}

/// Integer edge function evaluated at pixel centres: `E(px, py) = origin + step_x·px + step_y·py`.
#[derive(Debug, Clone, Copy)]
struct Edge {
    step_x: i64,
    step_y: i64,
    origin: i64,
}

impl Edge {
    /// Edge `from → to` of a positively oriented (y-down) triangle. Non top-left edges get a
    /// −1 bias so pixels exactly on a shared edge belong to exactly one triangle.
    fn new(from: FixedPt, to: FixedPt) -> Self {
        let dx = to.x - from.x;
        let dy = to.y - from.y;
        let top_left = dy < 0 || (dy == 0 && dx > 0);
        Self {
            step_x: -dy * SUBPIXEL,
            step_y: dx * SUBPIXEL,
            origin: dx * (HALF_SUBPIXEL - from.y)
                - dy * (HALF_SUBPIXEL - from.x)
                - i64::from(!top_left),
        }
    }

    #[inline]
    const fn at(self, x: i64, y: i64) -> i64 {
        self.origin + self.step_x * x + self.step_y * y
    }

    /// Pixel offsets `0..=max_off` along a row (starting at value `row`) where this edge is
    /// non-negative, or `None` if it is negative everywhere.
    #[inline]
    fn row_span(self, row: i64, max_off: i64) -> Option<(i64, i64)> {
        match self.step_x.signum() {
            1 if row >= 0 => Some((0, max_off)),
            1 => Some(((-row + self.step_x - 1) / self.step_x, max_off)),
            -1 if row >= 0 => Some((0, max_off.min(row / -self.step_x))),
            0 if row >= 0 => Some((0, max_off)),
            _ => None,
        }
    }
}

/// A screen-space triangle ready for rasterisation. Attributes are pre-divided by `w` for
/// perspective-correct interpolation; normals also carry the facing sign (`gl_FrontFacing`).
#[derive(Debug, Clone, Copy)]
struct SetupTri {
    edges: [Edge; 3],
    x0: u32,
    x1: u32,
    y0: u32,
    y1: u32,
    inv_area: f32,
    z0: f32,
    dz1: f32,
    dz2: f32,
    inv_w: [f32; 3],
    pos: [Vec3; 3],
    nrm: [Vec3; 3],
}

fn pixel_span(min_fixed: i64, max_fixed: i64, limit: u32) -> Option<(u32, u32)> {
    let lo = (min_fixed - HALF_SUBPIXEL + SUBPIXEL - 1)
        .div_euclid(SUBPIXEL)
        .max(0);
    let hi = (max_fixed - HALF_SUBPIXEL)
        .div_euclid(SUBPIXEL)
        .min(i64::from(limit) - 1);
    if lo > hi {
        return None;
    }
    Some((u32::try_from(lo).ok()?, u32::try_from(hi).ok()?))
}

fn setup_triangle(view: &View, verts: [ClipVert; 3]) -> Option<SetupTri> {
    let [a, mut b, mut c] = verts;
    let pa = view.project(a.clip);
    let mut pb = view.project(b.clip);
    let mut pc = view.project(c.clip);
    let fa = FixedPt::from_projected(pa);
    let mut fb = FixedPt::from_projected(pb);
    let mut fc = FixedPt::from_projected(pc);
    let mut area = orient(fa, fb, fc);
    if area == 0 {
        return None;
    }
    // GL front faces are CCW in y-up window space, i.e. negative area in y-down screen space.
    let facing = if area < 0 { 1.0 } else { -1.0 };
    if area < 0 {
        std::mem::swap(&mut b, &mut c);
        std::mem::swap(&mut pb, &mut pc);
        std::mem::swap(&mut fb, &mut fc);
        area = -area;
    }
    let (x0, x1) = pixel_span(
        fa.x.min(fb.x).min(fc.x),
        fa.x.max(fb.x).max(fc.x),
        view.width,
    )?;
    let (y0, y1) = pixel_span(
        fa.y.min(fb.y).min(fc.y),
        fa.y.max(fb.y).max(fc.y),
        view.height,
    )?;
    let nrm_scale = |v: &ClipVert, p: &Projected| v.nrm * (p.inv_w * facing);
    Some(SetupTri {
        edges: [Edge::new(fb, fc), Edge::new(fc, fa), Edge::new(fa, fb)],
        x0,
        x1,
        y0,
        y1,
        inv_area: 1.0 / lossy_f32(area),
        z0: pa.depth,
        dz1: pb.depth - pa.depth,
        dz2: pc.depth - pa.depth,
        inv_w: [pa.inv_w, pb.inv_w, pc.inv_w],
        pos: [a.pos * pa.inv_w, b.pos * pb.inv_w, c.pos * pc.inv_w],
        nrm: [nrm_scale(&a, &pa), nrm_scale(&b, &pb), nrm_scale(&c, &pc)],
    })
}

/// Visibility-buffer entry: setup-chunk index in the top bits, triangle index below.
const NO_TRI: u32 = u32::MAX;
const LOCAL_BITS: u32 = 28;
const LOCAL_MASK: u32 = (1 << LOCAL_BITS) - 1;

/// Rows of the framebuffer owned by one worker.
struct Band<'a> {
    y0: u32,
    rows: u32,
    width: u32,
    color: &'a mut [[u8; 3]],
    depth: &'a mut [f32],
    ids: &'a mut [u32],
}

impl Band<'_> {
    const fn last_row(&self) -> u32 {
        self.y0 + self.rows.saturating_sub(1)
    }
}

#[inline]
fn weighted(v: [Vec3; 3], l0: f32, l1: f32, l2: f32) -> Vec3 {
    let [a, b, c] = v;
    a * l0 + b * l1 + c * l2
}

/// Perspective-correct attributes at barycentrics `(1 − l1 − l2, l1, l2)`, then the shader.
#[inline]
fn fragment_at<S: SurfaceShader>(tri: &SetupTri, l1: f32, l2: f32, shader: &S) -> Fragment {
    let l0 = 1.0 - l1 - l2;
    // Normals are renormalised, so the common 1/w factor can be skipped.
    let n = weighted(tri.nrm, l0, l1, l2).normalized();
    let pos = if S::NEEDS_POS {
        let [iw0, iw1, iw2] = tri.inv_w;
        weighted(tri.pos, l0, l1, l2) * (1.0 / (l0 * iw0 + l1 * iw1 + l2 * iw2))
    } else {
        Vec3::default()
    };
    shader.shade(n, pos)
}

/// A covered run of pixels on one row: band-relative start index, length, and the values of
/// edges 1 and 2 at its first pixel.
#[derive(Clone, Copy)]
struct Span {
    start: usize,
    len: usize,
    w1: i64,
    w2: i64,
}

/// Exact covered span per row (no per-pixel inside tests, no bbox walking).
fn row_spans(
    tri: &SetupTri,
    band_y0: u32,
    band_rows: u32,
    band_width: u32,
) -> impl Iterator<Item = Span> {
    let width = band_width as usize;
    let y_start = tri.y0.max(band_y0);
    let y_end = if band_rows == 0 {
        0
    } else {
        tri.y1.min(band_y0 + band_rows - 1)
    };
    let max_off = i64::from(tri.x1 - tri.x0);
    let x0 = i64::from(tri.x0);
    let row_base = tri.x0 as usize;
    let [e0, e1, e2] = tri.edges;
    (y_start..=y_end).filter_map(move |py| {
        let y = i64::from(py);
        let (r0, r1, r2) = (e0.at(x0, y), e1.at(x0, y), e2.at(x0, y));
        let (lo, hi) = [(r0, e0), (r1, e1), (r2, e2)].into_iter().try_fold(
            (0, max_off),
            |(lo, hi), (value, edge)| {
                let (elo, ehi) = edge.row_span(value, max_off)?;
                let span = (lo.max(elo), hi.min(ehi));
                (span.0 <= span.1).then_some(span)
            },
        )?;
        let (lo_px, hi_px) = (usize::try_from(lo).ok()?, usize::try_from(hi).ok()?);
        Some(Span {
            start: (py - band_y0) as usize * width + row_base + lo_px,
            len: hi_px - lo_px + 1,
            w1: r1 + e1.step_x * lo,
            w2: r2 + e2.step_x * lo,
        })
    })
}

/// Opaque pass: depth test/write plus triangle id; shading happens once per pixel in `resolve`.
fn raster_visibility(band: &mut Band<'_>, tri: &SetupTri, id: u32) {
    let [_, e1, e2] = tri.edges;
    for span in row_spans(tri, band.y0, band.rows, band.width) {
        let range = span.start..span.start + span.len;
        let (Some(depths), Some(ids)) =
            (band.depth.get_mut(range.clone()), band.ids.get_mut(range))
        else {
            continue;
        };
        let (mut w1, mut w2) = (span.w1, span.w2);
        for (depth, slot) in depths.iter_mut().zip(ids.iter_mut()) {
            let z = tri.z0
                + lossy_f32(w1) * tri.inv_area * tri.dz1
                + lossy_f32(w2) * tri.inv_area * tri.dz2;
            w1 += e1.step_x;
            w2 += e2.step_x;
            if z < *depth {
                *depth = z;
                *slot = id;
            }
        }
    }
}

/// Shades every pixel whose visibility entry names a triangle.
fn resolve<S: SurfaceShader>(band: &mut Band<'_>, chunks: &[ChunkScratch], shader: &S) {
    let width = band.width as usize;
    let rows = band
        .ids
        .chunks_exact(width)
        .zip(band.color.chunks_exact_mut(width));
    for (y, (ids, colors)) in (i64::from(band.y0)..).zip(rows) {
        for (x, (&id, dst)) in (0_i64..).zip(ids.iter().zip(colors.iter_mut())) {
            if id == NO_TRI {
                continue;
            }
            let Some(tri) = chunks
                .get((id >> LOCAL_BITS) as usize)
                .and_then(|c| c.tris.get((id & LOCAL_MASK) as usize))
            else {
                continue;
            };
            let [_, e1, e2] = tri.edges;
            let l1 = lossy_f32(e1.at(x, y)) * tri.inv_area;
            let l2 = lossy_f32(e2.at(x, y)) * tri.inv_area;
            store(dst, fragment_at(tri, l1, l2, shader).rgb);
        }
    }
}

/// Translucent pass: depth test without write, blended in submission order (like GL).
fn raster_blend<S: SurfaceShader>(band: &mut Band<'_>, tri: &SetupTri, shader: &S) {
    let [_, e1, e2] = tri.edges;
    for span in row_spans(tri, band.y0, band.rows, band.width) {
        let range = span.start..span.start + span.len;
        let (Some(colors), Some(depths)) =
            (band.color.get_mut(range.clone()), band.depth.get(range))
        else {
            continue;
        };
        let (mut w1, mut w2) = (span.w1, span.w2);
        for (dst, &depth) in colors.iter_mut().zip(depths) {
            let l1 = lossy_f32(w1) * tri.inv_area;
            let l2 = lossy_f32(w2) * tri.inv_area;
            w1 += e1.step_x;
            w2 += e2.step_x;
            if tri.z0 + l1 * tri.dz1 + l2 * tri.dz2 < depth {
                let frag = fragment_at(tri, l1, l2, shader);
                blend(dst, frag.rgb, frag.alpha);
            }
        }
    }
}

// ---------------------------------------------------------------------------------------------
// Lines (grid, axes, wire edges)
// ---------------------------------------------------------------------------------------------

#[derive(Debug, Clone, Copy)]
struct SetupLine {
    x0: f32,
    y0: f32,
    z0: f32,
    x1: f32,
    y1: f32,
    z1: f32,
    color: Vec3,
    alpha: f32,
    row_lo: u32,
    row_hi: u32,
}

fn setup_line(view: &View, a: Vec3, b: Vec3, color: Vec3, alpha: f32) -> Option<SetupLine> {
    let ca = view.clip.apply(a);
    let cb = view.clip.apply(b);
    if outcode(ca) & outcode(cb) != 0 {
        return None;
    }
    let (mut t0, mut t1) = (0.0_f32, 1.0_f32);
    for plane in PLANES {
        let da = plane.distance(ca);
        let db = plane.distance(cb);
        match (da < 0.0, db < 0.0) {
            (true, true) => return None,
            (true, false) => t0 = t0.max(da / (da - db)),
            (false, true) => t1 = t1.min(da / (da - db)),
            (false, false) => {}
        }
    }
    if t0 > t1 {
        return None;
    }
    let pa = view.project(ca.lerp(cb, t0));
    let pb = view.project(ca.lerp(cb, t1));
    let reach = view.line_half_width + 1.5;
    let lo = (pa.sy.min(pb.sy) - reach).floor().max(0.0);
    let hi = (pa.sy.max(pb.sy) + reach)
        .ceil()
        .min(px_f32(view.height) - 1.0);
    if lo.partial_cmp(&hi).is_none_or(Ordering::is_gt) {
        return None;
    }
    Some(SetupLine {
        x0: pa.sx,
        y0: pa.sy,
        z0: pa.depth,
        x1: pb.sx,
        y1: pb.sy,
        z1: pb.depth,
        color,
        alpha,
        row_lo: u32::try_from(to_i32(lo)).ok()?,
        row_hi: u32::try_from(to_i32(hi)).ok()?,
    })
}

#[inline]
fn plot_line_pixel(band: &mut Band<'_>, x: i32, y: i32, z: f32, frag: Fragment, coverage: f32) {
    let (Ok(x), Ok(row)) = (
        usize::try_from(x),
        usize::try_from(y - to_i32(px_f32(band.y0))),
    ) else {
        return;
    };
    let index = row * band.width as usize + x;
    let (Some(depth), Some(dst)) = (band.depth.get_mut(index), band.color.get_mut(index)) else {
        return;
    };
    // Lines depth-test and write depth like GL (depthMask stays true); only well-covered
    // pixels write so AA fringes don't occlude neighbours.
    if z < *depth {
        blend(dst, frag.rgb, frag.alpha * coverage);
        if coverage >= 0.5 {
            *depth = z;
        }
    }
}

/// Anti-aliased line of width `2·half_width` px, walked along its major axis and clipped to the band.
fn raster_line(band: &mut Band<'_>, line: &SetupLine, half_width: f32) {
    if band.rows == 0 || line.row_hi < band.y0 || line.row_lo > band.last_row() {
        return;
    }
    let dx = line.x1 - line.x0;
    let dy = line.y1 - line.y0;
    let len = dx.hypot(dy);
    if len.is_nan() || len <= 1e-4 {
        return;
    }
    let x_major = dx.abs() >= dy.abs();
    let (mut u0, mut v0, mut za, mut u1, mut v1, mut zb) = if x_major {
        (line.x0, line.y0, line.z0, line.x1, line.y1, line.z1)
    } else {
        (line.y0, line.x0, line.z0, line.y1, line.x1, line.z1)
    };
    if u0 > u1 {
        std::mem::swap(&mut u0, &mut u1);
        std::mem::swap(&mut v0, &mut v1);
        std::mem::swap(&mut za, &mut zb);
    }
    let du = u1 - u0;
    let slope = (v1 - v0) / du;
    let inv_cos = len / du;
    let reach = half_width + 0.5;
    let extent = reach * inv_cos;

    let band_top = px_f32(band.y0);
    let band_bottom = px_f32(band.last_row());
    let right = px_f32(band.width) - 1.0;
    let (major_range, minor_range) = if x_major {
        (0.0..right, band_top..band_bottom)
    } else {
        (band_top..band_bottom, 0.0..right)
    };

    let mut u_lo = (u0 - 1.0).ceil().max(major_range.start);
    let mut u_hi = u1.floor().min(major_range.end);
    if x_major {
        // Only walk the columns whose centre line comes near this band's rows.
        let v_lo = band_top + 0.5 - extent;
        let v_hi = band_bottom + 0.5 + extent;
        if slope.abs() > 1e-6 {
            let ua = u0 + (v_lo - v0) / slope;
            let ub = u0 + (v_hi - v0) / slope;
            u_lo = u_lo.max(ua.min(ub).floor() - 1.0);
            u_hi = u_hi.min(ua.max(ub).ceil() + 1.0);
        } else if v0 < v_lo || v0 > v_hi {
            return;
        }
    }
    if u_lo.partial_cmp(&u_hi).is_none_or(Ordering::is_gt) {
        return;
    }
    let frag = Fragment {
        rgb: line.color,
        alpha: line.alpha,
    };
    for pu in to_i32(u_lo)..=to_i32(u_hi) {
        let cu = px_f32_signed(pu) + 0.5;
        let cap = (cu - u0 + 0.5).clamp(0.0, 1.0) * (u1 - cu + 0.5).clamp(0.0, 1.0);
        if cap <= 0.0 {
            continue;
        }
        let vc = v0 + slope * (cu - u0);
        let along = ((cu - u0) / du).clamp(0.0, 1.0);
        let depth = za + (zb - za) * along;
        let v_lo = (vc - extent - 0.5).ceil().max(minor_range.start);
        let v_hi = (vc + extent - 0.5).floor().min(minor_range.end);
        if v_lo.partial_cmp(&v_hi).is_none_or(Ordering::is_gt) {
            continue;
        }
        for pv in to_i32(v_lo)..=to_i32(v_hi) {
            let dist = (px_f32_signed(pv) + 0.5 - vc).abs() / inv_cos;
            let coverage = (reach - dist).clamp(0.0, 1.0) * cap;
            if coverage <= 0.0 {
                continue;
            }
            let (x, y) = if x_major { (pu, pv) } else { (pv, pu) };
            plot_line_pixel(band, x, y, depth, frag, coverage);
        }
    }
}

#[allow(
    clippy::cast_precision_loss,
    reason = "pixel indices are < 2^24, exact in f32"
)]
#[inline]
const fn px_f32_signed(v: i32) -> f32 {
    v as f32
}

fn grid_lines(view: &View, ground_y: f32, theme: Theme, out: &mut Vec<SetupLine>) {
    const HALF: f32 = 1.6;
    const STEPS: u8 = 12;
    let step = HALF * 2.0 / f32::from(STEPS);
    let (main, sub) = match theme {
        Theme::Light => (Vec3::new(0.68, 0.7, 0.74), Vec3::new(0.8, 0.82, 0.85)),
        Theme::Dark => (Vec3::new(0.24, 0.26, 0.3), Vec3::new(0.17, 0.18, 0.21)),
    };
    let mut push = |a: Vec3, b: Vec3, color: Vec3| {
        if let Some(line) = setup_line(view, a, b, color, GRID_ALPHA) {
            out.push(line);
        }
    };
    for i in 0..=STEPS {
        let t = -HALF + f32::from(i) * step;
        let color = if i == STEPS / 2 { main } else { sub };
        push(
            Vec3::new(-HALF, ground_y, t),
            Vec3::new(HALF, ground_y, t),
            color,
        );
        push(
            Vec3::new(t, ground_y, -HALF),
            Vec3::new(t, ground_y, HALF),
            color,
        );
    }
    let axis_y = ground_y + 0.002;
    let origin = Vec3::new(0.0, axis_y, 0.0);
    push(
        origin,
        Vec3::new(0.55, axis_y, 0.0),
        Vec3::new(0.86, 0.34, 0.34),
    );
    push(
        origin,
        Vec3::new(0.0, axis_y, 0.55),
        Vec3::new(0.35, 0.62, 0.94),
    );
    push(
        origin,
        Vec3::new(0.0, ground_y + 0.42, 0.0),
        Vec3::new(0.32, 0.78, 0.48),
    );
}

// ---------------------------------------------------------------------------------------------
// Frame pipeline
// ---------------------------------------------------------------------------------------------

#[derive(Debug, Clone, Copy)]
struct Binning {
    band_rows: u32,
    bands: usize,
}

impl Binning {
    fn bands_for(self, row_lo: u32, row_hi: u32) -> Range<usize> {
        let first = (row_lo / self.band_rows) as usize;
        let last = ((row_hi / self.band_rows) as usize).min(self.bands.saturating_sub(1));
        first..last + 1
    }
}

/// Per-thread setup output, reused across frames.
#[derive(Default)]
struct ChunkScratch {
    tris: Vec<SetupTri>,
    tri_bins: Vec<Vec<u32>>,
    lines: Vec<SetupLine>,
    line_bins: Vec<Vec<u32>>,
}

impl ChunkScratch {
    fn reset(&mut self, bands: usize) {
        self.tris.clear();
        self.lines.clear();
        for bins in [&mut self.tri_bins, &mut self.line_bins] {
            bins.resize_with(bands, Vec::new);
            bins.iter_mut().for_each(Vec::clear);
        }
    }

    fn tri_bin(&self, band: usize) -> &[u32] {
        self.tri_bins.get(band).map_or(&[], Vec::as_slice)
    }

    fn push_tri(&mut self, tri: SetupTri, binning: Binning) {
        let Some(index) = u32::try_from(self.tris.len())
            .ok()
            .filter(|&i| i <= LOCAL_MASK)
        else {
            return;
        };
        for bin in self
            .tri_bins
            .get_mut(binning.bands_for(tri.y0, tri.y1))
            .into_iter()
            .flatten()
        {
            bin.push(index);
        }
        self.tris.push(tri);
    }

    fn push_line(&mut self, line: SetupLine, binning: Binning) {
        let Ok(index) = u32::try_from(self.lines.len()) else {
            return;
        };
        let bands = binning.bands_for(line.row_lo, line.row_hi);
        for bin in self.line_bins.get_mut(bands).into_iter().flatten() {
            bin.push(index);
        }
        self.lines.push(line);
    }

    fn retained_bytes(&self) -> usize {
        let bins = |b: &Vec<Vec<u32>>| b.iter().map(|v| v.capacity() * 4).sum::<usize>();
        self.tris.capacity() * size_of::<SetupTri>()
            + self.lines.capacity() * size_of::<SetupLine>()
            + bins(&self.tri_bins)
            + bins(&self.line_bins)
    }
}

#[derive(Clone, Copy)]
struct WireStyle {
    stride: usize,
    alpha: f32,
}

struct SetupContext<'a> {
    view: &'a View,
    binning: Binning,
    wire: Option<WireStyle>,
}

fn setup_chunk(
    ctx: &SetupContext<'_>,
    tris: &[Triangle],
    first_index: usize,
    out: &mut ChunkScratch,
) {
    for (offset, tri) in tris.iter().enumerate() {
        let [p0, p1, p2] = tri.pos;
        let [n0, n1, n2] = tri.nrm;
        let verts = [
            ClipVert {
                clip: ctx.view.clip.apply(p0),
                pos: p0,
                nrm: n0,
            },
            ClipVert {
                clip: ctx.view.clip.apply(p1),
                pos: p1,
                nrm: n1,
            },
            ClipVert {
                clip: ctx.view.clip.apply(p2),
                pos: p2,
                nrm: n2,
            },
        ];
        let [va, vb, vc] = verts;
        if outcode(va.clip) & outcode(vb.clip) & outcode(vc.clip) == 0 {
            if inside_guard(va.clip) && inside_guard(vb.clip) && inside_guard(vc.clip) {
                if let Some(setup) = setup_triangle(ctx.view, verts) {
                    out.push_tri(setup, ctx.binning);
                }
            } else {
                let poly = clip_triangle(verts);
                for piece in poly.triangles() {
                    if let Some(setup) = setup_triangle(ctx.view, piece) {
                        out.push_tri(setup, ctx.binning);
                    }
                }
            }
        }
        if let Some(wire) = ctx.wire
            && (first_index + offset).is_multiple_of(wire.stride)
        {
            for (a, b) in [(p0, p1), (p1, p2), (p2, p0)] {
                if let Some(line) = setup_line(ctx.view, a, b, WIRE_COLOR, wire.alpha) {
                    out.push_line(line, ctx.binning);
                }
            }
        }
    }
}

struct FrameGeometry<'a> {
    grid: &'a [SetupLine],
    chunks: &'a [ChunkScratch],
    half_width: f32,
    background: [u8; 3],
}

fn draw_band<S: SurfaceShader>(
    band: &mut Band<'_>,
    index: usize,
    geo: &FrameGeometry<'_>,
    shader: &S,
) {
    band.color.fill(geo.background);
    band.depth.fill(1.0);
    for line in geo.grid {
        raster_line(band, line, geo.half_width);
    }
    if S::OPAQUE {
        band.ids.fill(NO_TRI);
        for (chunk, tag) in geo.chunks.iter().zip((0_u32..).map(|c| c << LOCAL_BITS)) {
            for &i in chunk.tri_bin(index) {
                if let Some(tri) = chunk.tris.get(i as usize) {
                    raster_visibility(band, tri, tag | i);
                }
            }
        }
        resolve(band, geo.chunks, shader);
    } else {
        for chunk in geo.chunks {
            for &i in chunk.tri_bin(index) {
                if let Some(tri) = chunk.tris.get(i as usize) {
                    raster_blend(band, tri, shader);
                }
            }
        }
    }
    for chunk in geo.chunks {
        for &i in chunk.line_bins.get(index).map_or(&[][..], Vec::as_slice) {
            if let Some(line) = chunk.lines.get(i as usize) {
                raster_line(band, line, geo.half_width);
            }
        }
    }
}

fn draw_band_mode(
    band: &mut Band<'_>,
    index: usize,
    geo: &FrameGeometry<'_>,
    view: &View,
    mode: ShadingMode,
) {
    let light = &view.lighting;
    match mode {
        ShadingMode::Shaded => draw_band(band, index, geo, &ShadedShader(light)),
        ShadingMode::Wireframe => draw_band(band, index, geo, &WireSurfaceShader(light)),
        ShadingMode::XRay => draw_band(band, index, geo, &XRayShader(light)),
        ShadingMode::Normals => draw_band(band, index, geo, &NormalsShader),
    }
}

/// Framebuffers and setup scratch, pooled so steady-state frames don't page-fault fresh memory.
#[derive(Default)]
struct FrameBuffers {
    color: Vec<[u8; 3]>,
    depth: Vec<f32>,
    ids: Vec<u32>,
    resolved: Vec<[u8; 3]>,
    grid: Vec<SetupLine>,
    chunks: Vec<ChunkScratch>,
}

const POOL_SLOTS: usize = 2;
const POOL_MAX_BYTES: usize = 96 * 1024 * 1024;
static POOL: Mutex<Vec<FrameBuffers>> = Mutex::new(Vec::new());

impl FrameBuffers {
    fn take() -> Self {
        POOL.lock()
            .unwrap_or_else(PoisonError::into_inner)
            .pop()
            .unwrap_or_default()
    }

    fn give_back(self) {
        let bytes = self.color.capacity() * 3
            + self.depth.capacity() * 4
            + self.ids.capacity() * 4
            + self.resolved.capacity() * 3
            + self
                .chunks
                .iter()
                .map(ChunkScratch::retained_bytes)
                .sum::<usize>();
        if bytes > POOL_MAX_BYTES {
            return;
        }
        let mut pool = POOL.lock().unwrap_or_else(PoisonError::into_inner);
        if pool.len() < POOL_SLOTS {
            pool.push(self);
        }
    }
}

fn worker_threads() -> usize {
    std::thread::available_parallelism()
        .map_or(1, NonZeroUsize::get)
        .clamp(1, MAX_THREADS)
}

/// Renders into `bufs` and returns the final (downsampled) RGB8 pixels.
#[allow(
    clippy::too_many_lines,
    reason = "one linear pipeline of render passes; splitting it would only scatter shared state"
)]
fn render_to_rgb<'b>(scene: &Scene, params: &RenderParams, bufs: &'b mut FrameBuffers) -> &'b [u8] {
    let view = View::new(params);
    let width = view.width as usize;
    let height = view.height as usize;
    let FrameBuffers {
        color,
        depth,
        ids,
        resolved,
        grid,
        chunks,
    } = bufs;
    // Only the length matters here; every band clears its own rows in parallel.
    color.resize(width * height, params.background.0);
    depth.resize(width * height, 1.0);
    ids.resize(width * height, NO_TRI);

    let threads = worker_threads();
    let band_target = (threads * BANDS_PER_THREAD).clamp(1, height.max(1));
    let band_rows = height.div_ceil(band_target).max(1);
    let binning = Binning {
        band_rows: u32::try_from(band_rows).unwrap_or(u32::MAX),
        bands: height.div_ceil(band_rows),
    };

    let setup_threads = if scene.tris.len() >= PARALLEL_SETUP_MIN_TRIS {
        threads
    } else {
        1
    };
    chunks.resize_with(setup_threads, ChunkScratch::default);
    chunks.truncate(setup_threads);
    for chunk in chunks.iter_mut() {
        chunk.reset(binning.bands);
    }
    let ctx = SetupContext {
        view: &view,
        binning,
        wire: (params.mode == ShadingMode::Wireframe).then_some(WireStyle {
            stride: scene.wire_stride,
            alpha: match params.theme {
                Theme::Light => 0.72,
                Theme::Dark => 0.8,
            },
        }),
    };
    let chunk_len = scene.tris.len().div_ceil(setup_threads).max(1);
    std::thread::scope(|s| {
        let ctx = &ctx;
        let mut jobs = scene
            .tris
            .chunks(chunk_len)
            .zip(chunks.iter_mut())
            .enumerate();
        let first = jobs.next();
        for (i, (tris, out)) in jobs {
            s.spawn(move || setup_chunk(ctx, tris, i * chunk_len, out));
        }
        if let Some((_, (tris, out))) = first {
            setup_chunk(ctx, tris, 0, out);
        }
    });

    grid.clear();
    if params.grid {
        grid_lines(&view, scene.ground_y, params.theme, grid);
    }

    let geo = FrameGeometry {
        grid,
        chunks,
        half_width: view.line_half_width,
        background: params.background.0,
    };
    let band_px = band_rows * width;
    let band_width = view.width;
    let queue = Mutex::new(
        color
            .chunks_mut(band_px)
            .zip(depth.chunks_mut(band_px))
            .zip(ids.chunks_mut(band_px))
            .enumerate()
            .map(move |(i, ((color, depth), ids))| {
                let y0 = u32::try_from(i * band_rows).unwrap_or(u32::MAX);
                let rows = u32::try_from(color.len() / width.max(1)).unwrap_or(0);
                (
                    i,
                    Band {
                        y0,
                        rows,
                        width: band_width,
                        color,
                        depth,
                        ids,
                    },
                )
            }),
    );
    let worker = || {
        loop {
            let next = queue.lock().unwrap_or_else(PoisonError::into_inner).next();
            let Some((index, mut band)) = next else {
                break;
            };
            draw_band_mode(&mut band, index, &geo, &view, params.mode);
        }
    };
    std::thread::scope(|s| {
        for _ in 1..threads {
            s.spawn(worker);
        }
        worker();
    });

    match params.supersample {
        Supersample::X1 => color.as_flattened(),
        Supersample::X2 => {
            downsample_2x(color, width, params.size, resolved, threads);
            resolved.as_flattened()
        }
    }
}

/// 2×2 box filter from the supersampled buffer into `out`.
fn downsample_2x(
    src: &[[u8; 3]],
    src_width: usize,
    size: FrameSize,
    out: &mut Vec<[u8; 3]>,
    threads: usize,
) {
    let out_w = size.width as usize;
    let out_h = size.height as usize;
    out.clear();
    out.resize(out_w * out_h, [0; 3]);
    let rows_per_job = out_h.div_ceil(threads).max(1);
    std::thread::scope(|s| {
        for (dst, src) in out
            .chunks_mut(rows_per_job * out_w)
            .zip(src.chunks(rows_per_job * 2 * src_width))
        {
            s.spawn(move || {
                for (dst_row, pair) in dst
                    .chunks_exact_mut(out_w)
                    .zip(src.chunks_exact(2 * src_width))
                {
                    let (top, bottom) = pair.split_at(src_width);
                    for ((out_px, [a, b]), [c, d]) in dst_row
                        .iter_mut()
                        .zip(top.as_chunks::<2>().0)
                        .zip(bottom.as_chunks::<2>().0)
                    {
                        *out_px = average4(*a, *b, *c, *d);
                    }
                }
            });
        }
    });
}

#[inline]
fn average4(a: [u8; 3], b: [u8; 3], c: [u8; 3], d: [u8; 3]) -> [u8; 3] {
    let avg = |p: u8, q: u8, r: u8, s: u8| {
        let sum = u16::from(p) + u16::from(q) + u16::from(r) + u16::from(s) + 2;
        u8::try_from(sum >> 2).unwrap_or(u8::MAX)
    };
    let ([a0, a1, a2], [b0, b1, b2], [c0, c1, c2], [d0, d1, d2]) = (a, b, c, d);
    [
        avg(a0, b0, c0, d0),
        avg(a1, b1, c1, d1),
        avg(a2, b2, c2, d2),
    ]
}

fn encode(rgb: &[u8], size: FrameSize, format: OutputFormat) -> Result<Vec<u8>, image::ImageError> {
    let mut out = Vec::with_capacity(rgb.len() / 6);
    match format {
        OutputFormat::Png => {
            PngEncoder::new_with_quality(&mut out, CompressionType::Fast, FilterType::Sub)
                .write_image(rgb, size.width, size.height, ExtendedColorType::Rgb8)?;
        }
        OutputFormat::Jpeg => {
            JpegEncoder::new_with_quality(&mut out, JPEG_QUALITY).write_image(rgb, size.width, size.height, ExtendedColorType::Rgb8)?;
        }
    }
    Ok(out)
}

fn render_and_encode(scene: &Scene, params: &RenderParams) -> Result<Vec<u8>, RenderError> {
    let mut bufs = FrameBuffers::take();
    let encoded = encode(
        render_to_rgb(scene, params, &mut bufs),
        params.size,
        params.format,
    );
    bufs.give_back();
    encoded.map_err(RenderError::Encode)
}

// ---------------------------------------------------------------------------------------------
// Public entry point
// ---------------------------------------------------------------------------------------------

#[derive(Debug)]
pub enum RenderError {
    BadMeta,
    Encode(image::ImageError),
    Worker,
}

impl fmt::Display for RenderError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::BadMeta => f.write_str("mesh metadata is unreadable"),
            Self::Encode(err) => write!(f, "frame encoding failed: {err}"),
            Self::Worker => f.write_str("render worker failed"),
        }
    }
}

pub struct EncodedFrame {
    pub bytes: Vec<u8>,
    pub content_type: &'static str,
    /// Render + encode wall time.
    pub millis: f64,
}

/// Renders one frame of a mesh preview on the blocking pool.
///
/// # Errors
/// Unreadable mesh metadata, an encoder failure, or a crashed worker.
pub async fn render_frame(
    cache_key: String,
    source: Arc<PreviewOutput>,
    params: RenderParams,
) -> Result<EncodedFrame, RenderError> {
    tokio::task::spawn_blocking(move || {
        let scene = cached_scene(cache_key, &source)?;
        let started = Instant::now();
        let bytes = render_and_encode(&scene, &params)?;
        Ok(EncodedFrame {
            bytes,
            content_type: params.format.content_type(),
            millis: started.elapsed().as_secs_f64() * 1000.0,
        })
    })
    .await
    .map_err(|_| RenderError::Worker)?
}

// ---------------------------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    fn params(query: &str) -> RenderParams {
        let parsed = FrameRequest::parse(query);
        assert!(parsed.is_ok(), "query {query:?} rejected: {parsed:?}");
        parsed.map_or_else(|_| fallback_params(), |r| r.params)
    }

    fn fallback_params() -> RenderParams {
        RenderParams {
            size: FrameSize::clamped(64, 64),
            supersample: Supersample::X1,
            camera: Camera {
                yaw: 0.0,
                pitch: 0.0,
                distance: DEFAULT_DISTANCE,
                pan_x: 0.0,
                pan_y: 0.0,
            },
            mode: ShadingMode::Shaded,
            grid: false,
            theme: Theme::Dark,
            background: DARK_BACKGROUND,
            format: OutputFormat::Png,
        }
    }

    fn approx(a: f32, b: f32) -> bool {
        (a - b).abs() < 1e-5
    }

    #[test]
    fn query_defaults() {
        let req = FrameRequest::parse("path=%2Ftmp%2Fa.stl");
        assert!(req.is_ok());
        let Ok(req) = req else { return };
        assert_eq!(req.path, "/tmp/a.stl");
        assert_eq!(req.dir, None);
        let p = req.params;
        assert_eq!(
            p.size,
            FrameSize {
                width: DEFAULT_WIDTH,
                height: DEFAULT_HEIGHT
            }
        );
        assert_eq!(p.supersample, Supersample::X1);
        assert!(approx(p.camera.yaw, DEFAULT_YAW));
        assert!(approx(p.camera.pitch, DEFAULT_PITCH));
        assert!(approx(p.camera.distance, DEFAULT_DISTANCE));
        assert!(approx(p.camera.pan_x, 0.0) && approx(p.camera.pan_y, 0.0));
        assert_eq!(p.mode, ShadingMode::Shaded);
        assert!(p.grid);
        assert_eq!(p.theme, Theme::Dark);
        assert_eq!(p.background, DARK_BACKGROUND);
        assert_eq!(p.format, OutputFormat::Png);
        assert_eq!(params("path=a&light=1").background, LIGHT_BACKGROUND);
    }

    #[test]
    fn query_clamping() {
        let p = params("path=a&w=1&h=99999&ss=5&pitch=3&dist=100&panx=-1e9&pany=nan&yaw=inf");
        assert_eq!(
            p.size,
            FrameSize {
                width: MIN_SIDE,
                height: MAX_SIDE
            }
        );
        assert_eq!(p.supersample, Supersample::X2);
        assert!(approx(p.camera.pitch, PITCH_LIMIT));
        assert!(approx(p.camera.distance, MAX_DISTANCE));
        assert!(approx(p.camera.pan_x, -PAN_LIMIT));
        assert!(approx(p.camera.pan_y, 0.0));
        assert!(approx(p.camera.yaw, DEFAULT_YAW));

        let big = params("path=a&w=4096&h=4096&ss=2");
        assert!(big.size.pixels() <= MAX_OUTPUT_PIXELS);
        assert_eq!(big.size.width, big.size.height);
        assert_eq!(big.supersample, Supersample::X1);

        let p = params("path=a&w=abc&dist=0.1&mode=xray&grid=0&light=1&bg=%23102030&fmt=jpeg");
        assert_eq!(p.size.width, DEFAULT_WIDTH);
        assert!(approx(p.camera.distance, MIN_DISTANCE));
        assert_eq!(p.mode, ShadingMode::XRay);
        assert!(!p.grid);
        assert_eq!(p.theme, Theme::Light);
        assert_eq!(p.background, Rgb([0x10, 0x20, 0x30]));
        assert_eq!(p.format, OutputFormat::Jpeg);
    }

    #[test]
    fn query_rejects_bad_values() {
        let err = |q: &str| FrameRequest::parse(q).err();
        assert_eq!(err("w=10"), Some(FrameQueryError::MissingPath));
        assert_eq!(err("path="), Some(FrameQueryError::MissingPath));
        assert_eq!(err("path=a&mode=solid"), Some(FrameQueryError::InvalidMode));
        assert_eq!(err("path=a&fmt=gif"), Some(FrameQueryError::InvalidFormat));
        assert_eq!(
            err("path=a&bg=12345"),
            Some(FrameQueryError::InvalidBackground)
        );
        assert_eq!(
            err("path=a&bg=zzzzzz"),
            Some(FrameQueryError::InvalidBackground)
        );
        assert_eq!(err("path=a&grid=maybe"), Some(FrameQueryError::InvalidGrid));
        assert_eq!(err("path=a&light=2"), Some(FrameQueryError::InvalidLight));
    }

    fn cv(x: f32, y: f32, w: f32) -> ClipVert {
        ClipVert {
            clip: Vec4 { x, y, z: 0.0, w },
            ..ClipVert::default()
        }
    }

    #[test]
    fn near_plane_clipping() {
        // One vertex behind the near plane → quad → two triangles.
        let poly = clip_triangle([cv(0.0, 0.0, 1.0), cv(0.5, 0.0, 1.0), cv(0.0, 0.5, -1.0)]);
        assert_eq!(poly.len, 4);
        assert_eq!(poly.triangles().count(), 2);
        assert!(poly.verts().iter().all(|v| v.clip.w >= NEAR - 1e-6));
        // The clipped vertices sit exactly on the near plane.
        assert_eq!(
            poly.verts()
                .iter()
                .filter(|v| (v.clip.w - NEAR).abs() < 1e-6)
                .count(),
            2
        );

        // Two vertices behind → one smaller triangle.
        let poly = clip_triangle([cv(0.0, 0.0, 1.0), cv(0.5, 0.0, -1.0), cv(0.0, 0.5, -1.0)]);
        assert_eq!(poly.len, 3);
        assert_eq!(poly.triangles().count(), 1);
        assert!(poly.verts().iter().all(|v| v.clip.w >= NEAR - 1e-6));

        // All behind → nothing.
        let poly = clip_triangle([cv(0.0, 0.0, -1.0), cv(0.5, 0.0, -1.0), cv(0.0, 0.5, -0.5)]);
        assert_eq!(poly.triangles().count(), 0);

        // Fully inside → unchanged.
        let poly = clip_triangle([cv(0.0, 0.0, 1.0), cv(0.5, 0.0, 1.0), cv(0.0, 0.5, 1.0)]);
        assert_eq!(poly.len, 3);
    }

    fn tri_bytes(verts: [[f32; 3]; 3], normal: [f32; 3]) -> Vec<u8> {
        verts
            .iter()
            .flat_map(|p| p.iter().chain(normal.iter()))
            .flat_map(|f| f.to_le_bytes())
            .collect()
    }

    fn render_pixels(scene: &Scene, query: &str) -> (Vec<u8>, FrameSize) {
        let p = params(query);
        let mut bufs = FrameBuffers::default();
        (render_to_rgb(scene, &p, &mut bufs).to_vec(), p.size)
    }

    fn pixel(rgb: &[u8], size: FrameSize, x: u32, y: u32) -> Option<[u8; 3]> {
        let i = (y as usize * size.width as usize + x as usize) * 3;
        let px = rgb.get(i..i + 3)?;
        px.try_into().ok()
    }

    #[test]
    fn single_triangle_covers_centre() {
        let ccw = [[-1.0, -1.0, 0.0], [1.0, -1.0, 0.0], [0.0, 1.0, 0.0]];
        let scene = Scene::from_vertex_bytes(
            &tri_bytes(ccw, [0.0, 0.0, 1.0]),
            [-1.0, -1.0, 0.0, 1.0, 1.0, 0.0],
            false,
        );
        let q = "path=a&w=64&h=48&yaw=0&pitch=0&grid=0";
        let (rgb, size) = render_pixels(&scene, q);
        let centre = pixel(&rgb, size, 32, 24);
        assert!(centre.is_some_and(|c| c != DARK_BACKGROUND.0));
        assert_eq!(pixel(&rgb, size, 0, 0), Some(DARK_BACKGROUND.0));

        // Normals mode: front face keeps +Z → (0.5, 0.5, 1.0).
        let (rgb, size) = render_pixels(&scene, &format!("{q}&mode=normals"));
        assert_eq!(pixel(&rgb, size, 32, 24), Some([128, 128, 255]));

        // Reversed winding is back-facing, so the shader flips the normal (gl_FrontFacing).
        let cw = [[-1.0, -1.0, 0.0], [0.0, 1.0, 0.0], [1.0, -1.0, 0.0]];
        let back = Scene::from_vertex_bytes(
            &tri_bytes(cw, [0.0, 0.0, 1.0]),
            [-1.0, -1.0, 0.0, 1.0, 1.0, 0.0],
            false,
        );
        let (rgb, size) = render_pixels(&back, &format!("{q}&mode=normals&ss=2"));
        assert_eq!(pixel(&rgb, size, 32, 24), Some([128, 128, 0]));
    }

    #[test]
    fn empty_scene_without_grid_is_background() {
        let scene = Scene::from_vertex_bytes(&[], [0.0; 6], true);
        let (rgb, _) = render_pixels(&scene, "path=a&w=40&h=30&grid=0&bg=abcdef&ss=2");
        assert!(
            rgb.as_chunks::<3>()
                .0
                .iter()
                .all(|px| *px == [0xab, 0xcd, 0xef])
        );
        let (rgb, _) = render_pixels(&scene, "path=a&w=40&h=30&grid=1&bg=abcdef");
        assert!(
            rgb.as_chunks::<3>()
                .0
                .iter()
                .any(|px| *px != [0xab, 0xcd, 0xef])
        );
    }

    /// Translucent white at alpha ½: a pixel hit once becomes 128, twice 191.
    struct CountShader;
    impl SurfaceShader for CountShader {
        const OPAQUE: bool = false;
        const NEEDS_POS: bool = false;
        fn shade(&self, _n: Vec3, _pos: Vec3) -> Fragment {
            Fragment {
                rgb: Vec3::new(1.0, 1.0, 1.0),
                alpha: 0.5,
            }
        }
    }

    #[test]
    fn shared_edges_are_watertight() {
        let p = params("path=a&w=97&h=61&yaw=0&pitch=0&grid=0&bg=000000");
        let view = View::new(&p);
        let (w, h) = (view.width as usize, view.height as usize);
        let mut color = vec![[0_u8; 3]; w * h];
        let mut depth = vec![1.0_f32; w * h];
        let mut ids = vec![NO_TRI; w * h];
        let mut band = Band {
            y0: 0,
            rows: view.height,
            width: view.width,
            color: &mut color,
            depth: &mut depth,
            ids: &mut ids,
        };
        // A fan of 24 triangles around an off-centre hub, plus a vertex exactly on a pixel centre.
        let hub = Vec3::new(0.013, -0.021, 0.0);
        let ring = |k: u32| {
            let a = px_f32(k) / 24.0 * std::f32::consts::TAU;
            Vec3::new(a.cos() * 1.1, a.sin() * 0.9, 0.0)
        };
        let vert = |p: Vec3| ClipVert {
            clip: view.clip.apply(p),
            pos: p,
            nrm: Vec3::new(0.0, 0.0, 1.0),
        };
        for k in 0..24 {
            let tri = [vert(hub), vert(ring(k)), vert(ring(k + 1))];
            if let Some(setup) = setup_triangle(&view, tri) {
                raster_blend(&mut band, &setup, &CountShader);
            }
        }
        let hits = |v: u8| color.iter().filter(|c| c[0] == v).count();
        assert!(hits(128) > 1000);
        assert_eq!(hits(191), 0, "pixel covered twice");
        // Interior pixels (well inside the ring) must all be covered exactly once.
        let centre = color.get((h / 2) * w + w / 2).copied();
        assert_eq!(centre, Some([128; 3]));
    }

    #[test]
    fn closeup_clips_without_artifacts() {
        let scene = torus_scene(64, 32);
        let (rgb, _) = render_pixels(&scene, "path=a&w=200&h=150&dist=0.75&pitch=0.1&panx=0.9");
        assert!(
            rgb.as_chunks::<3>()
                .0
                .iter()
                .any(|px| *px != DARK_BACKGROUND.0)
        );
    }

    /// Z-up torus (like an STL), `major × minor` quads.
    fn torus_scene(major: u32, minor: u32) -> Scene {
        let (big_r, small_r) = (1.0_f32, 0.35_f32);
        let point = |i: u32, j: u32| {
            let u = px_f32(i) / px_f32(major) * std::f32::consts::TAU;
            let v = px_f32(j) / px_f32(minor) * std::f32::consts::TAU;
            let n = Vec3::new(u.cos() * v.cos(), u.sin() * v.cos(), v.sin());
            let p = Vec3::new(
                u.cos() * (big_r + small_r * v.cos()),
                u.sin() * (big_r + small_r * v.cos()),
                small_r * v.sin(),
            );
            (p, n)
        };
        let mut bytes = Vec::new();
        let mut push = |(p, n): (Vec3, Vec3)| {
            for f in [p.x, p.y, p.z, n.x, n.y, n.z] {
                bytes.extend_from_slice(&f.to_le_bytes());
            }
        };
        for i in 0..major {
            for j in 0..minor {
                let (a, b, c, d) = (
                    point(i, j),
                    point(i + 1, j),
                    point(i + 1, j + 1),
                    point(i, j + 1),
                );
                for v in [a, b, c, a, c, d] {
                    push(v);
                }
            }
        }
        let e = big_r + small_r;
        Scene::from_vertex_bytes(&bytes, [-e, -e, -small_r, e, e, small_r], true)
    }

    fn time_ms(scene: &Scene, query: &str, runs: u32) -> (f64, usize) {
        let p = params(query);
        let mut best = f64::MAX;
        let mut len = 0;
        for _ in 0..runs {
            let started = Instant::now();
            len = render_and_encode(scene, &p).map_or(0, |b| b.len());
            best = best.min(started.elapsed().as_secs_f64() * 1000.0);
        }
        (best, len)
    }

    /// `cargo test --release -- --ignored --nocapture bench_frames`
    #[test]
    #[ignore = "benchmark; run in release"]
    fn bench_frames() {
        let scene = torus_scene(320, 160);
        println!("synthetic torus: {} triangles", scene.tris.len());
        for q in [
            "w=1200&h=1000&ss=1&fmt=jpeg",
            "w=1200&h=1000&ss=1&fmt=png",
            "w=1200&h=1000&ss=2&fmt=png",
            "w=1200&h=1000&ss=2&fmt=jpeg",
            "w=2400&h=2000&ss=2&fmt=png",
            "w=1200&h=1000&ss=2&fmt=png&mode=wireframe",
            "w=1200&h=1000&ss=2&fmt=png&mode=xray",
            "w=1200&h=1000&ss=2&fmt=png&mode=normals",
            "w=1200&h=1000&ss=2&fmt=png&dist=0.8",
        ] {
            let (ms, bytes) = time_ms(&scene, &format!("path=a&{q}"), 12);
            println!("{q:<48} best {ms:7.2} ms  {bytes:>9} bytes");
        }
        // Few huge triangles filling the screen after near clipping.
        let quad = |y: f32, n: f32| -> Vec<u8> {
            let (a, b, c, d) = (
                [-1.0, y, -1.0],
                [1.0, y, -1.0],
                [1.0, y, 1.0],
                [-1.0, y, 1.0],
            );
            [
                tri_bytes([a, b, c], [0.0, n, 0.0]),
                tri_bytes([a, c, d], [0.0, n, 0.0]),
            ]
            .concat()
        };
        let slabs: Vec<u8> = (0..8)
            .flat_map(|i| quad(px_f32(i) * 0.1 - 0.4, 1.0))
            .collect();
        let slabs = Scene::from_vertex_bytes(&slabs, [-1.0, -0.4, -1.0, 1.0, 0.3, 1.0], false);
        for q in [
            "w=1200&h=900&ss=2&dist=0.8",
            "w=1200&h=900&ss=2&dist=0.8&mode=xray",
        ] {
            let (ms, bytes) = time_ms(&slabs, &format!("path=a&{q}"), 12);
            println!("8 stacked slabs {q:<32} best {ms:7.2} ms  {bytes:>9} bytes");
        }

        let p = params("path=a&w=1200&h=1000&ss=2");
        let mut bufs = FrameBuffers::default();
        let _ = render_to_rgb(&scene, &p, &mut bufs);
        let mut best = f64::MAX;
        for _ in 0..12 {
            let started = Instant::now();
            let _ = render_to_rgb(&scene, &p, &mut bufs);
            best = best.min(started.elapsed().as_secs_f64() * 1000.0);
        }
        println!("render only 1200x1000 ss2 (warm buffers): {best:.2} ms");
    }
}
