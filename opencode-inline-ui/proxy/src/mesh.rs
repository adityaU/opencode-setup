use std::collections::HashMap;
use std::fmt;
use std::io::Read as _;
use std::path::Path;

use flate2::read::DeflateDecoder;
use serde::Serialize;

const MAX_OUTPUT_TRIANGLES: usize = 300_000;
const MAX_ZIP_ENTRY_BYTES: usize = 128 * 1024 * 1024;
const MAX_RECURSION_DEPTH: usize = 16;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MeshFormat {
    Stl,
    ThreeMf,
    Obj,
    Ply,
    Glb,
    Gltf,
    Step,
}

impl MeshFormat {
    #[must_use]
    pub const fn label(self) -> &'static str {
        match self {
            Self::Stl => "STL",
            Self::ThreeMf => "3MF",
            Self::Obj => "OBJ",
            Self::Ply => "PLY",
            Self::Glb => "GLB",
            Self::Gltf => "GLTF",
            Self::Step => "STEP",
        }
    }
}

#[derive(Debug)]
pub enum MeshError {
    InvalidFormat(&'static str),
    EmptyMesh,
    DecompressFailed,
    Step(String),
}

impl fmt::Display for MeshError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InvalidFormat(msg) => write!(f, "invalid 3D mesh: {msg}"),
            Self::EmptyMesh => write!(f, "3D file contains no renderable triangles"),
            Self::DecompressFailed => write!(f, "failed to decompress 3MF archive"),
            Self::Step(msg) => write!(f, "STEP import failed: {msg}"),
        }
    }
}

#[derive(Debug, Serialize)]
pub struct MeshMeta {
    pub format: &'static str,
    pub triangles: usize,
    pub rendered_triangles: usize,
    pub vertices: usize,
    pub parts: usize,
    pub unit: String,
    pub bounds: [f32; 6],
    pub dimensions: [f32; 3],
    pub file_size: u64,
    pub decimated: bool,
    /// Which importer produced the mesh, for formats with more than one path (STEP).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub engine: Option<&'static str>,
}

pub struct ParsedMesh {
    /// Interleaved little-endian f32 vertices: `[px, py, pz, nx, ny, nz]` per vertex (3 per triangle).
    pub vertex_bytes: Vec<u8>,
    pub meta: MeshMeta,
}

#[derive(Debug, Clone, Copy)]
pub(crate) struct Vec3 {
    x: f32,
    y: f32,
    z: f32,
}

impl Vec3 {
    const ZERO: Self = Self {
        x: 0.0,
        y: 0.0,
        z: 0.0,
    };

    pub(crate) const fn new(x: f32, y: f32, z: f32) -> Self {
        Self { x, y, z }
    }

    fn sub(self, other: Self) -> Self {
        Self {
            x: self.x - other.x,
            y: self.y - other.y,
            z: self.z - other.z,
        }
    }

    fn cross(self, other: Self) -> Self {
        Self {
            x: self.y * other.z - self.z * other.y,
            y: self.z * other.x - self.x * other.z,
            z: self.x * other.y - self.y * other.x,
        }
    }

    fn normalize(self) -> Self {
        let len_sq = self.x * self.x + self.y * self.y + self.z * self.z;
        if !len_sq.is_finite() || len_sq <= 1e-20 {
            return Self::new(0.0, 0.0, 1.0);
        }
        let inv = len_sq.sqrt().recip();
        Self {
            x: self.x * inv,
            y: self.y * inv,
            z: self.z * inv,
        }
    }

    const fn is_finite(self) -> bool {
        self.x.is_finite() && self.y.is_finite() && self.z.is_finite()
    }
}

/// 3x4 affine transform matrix stored as 3 rows of 4 elements:
/// `x' = r0[0]*x + r0[1]*y + r0[2]*z + r0[3]`, etc.
#[derive(Debug, Clone, Copy)]
struct Mat3x4 {
    rows: [[f32; 4]; 3],
}

impl Mat3x4 {
    const IDENTITY: Self = Self {
        rows: [
            [1.0, 0.0, 0.0, 0.0],
            [0.0, 1.0, 0.0, 0.0],
            [0.0, 0.0, 1.0, 0.0],
        ],
    };

    fn transform_point(self, p: Vec3) -> Vec3 {
        let [r0, r1, r2] = self.rows;
        Vec3::new(
            r0[0] * p.x + r0[1] * p.y + r0[2] * p.z + r0[3],
            r1[0] * p.x + r1[1] * p.y + r1[2] * p.z + r1[3],
            r2[0] * p.x + r2[1] * p.y + r2[2] * p.z + r2[3],
        )
    }

    fn transform_dir(self, v: Vec3) -> Vec3 {
        let [r0, r1, r2] = self.rows;
        Vec3::new(
            r0[0] * v.x + r0[1] * v.y + r0[2] * v.z,
            r1[0] * v.x + r1[1] * v.y + r1[2] * v.z,
            r2[0] * v.x + r2[1] * v.y + r2[2] * v.z,
        )
        .normalize()
    }

    fn mul(self, rhs: Self) -> Self {
        let [a0, a1, a2] = self.rows;
        let [b0, b1, b2] = rhs.rows;
        let mut out = [[0.0_f32; 4]; 3];
        for (ri, a_row) in [a0, a1, a2].into_iter().enumerate() {
            if let Some(dst) = out.get_mut(ri) {
                for c in 0..3 {
                    let b_col0 = b0.get(c).copied().unwrap_or(0.0);
                    let b_col1 = b1.get(c).copied().unwrap_or(0.0);
                    let b_col2 = b2.get(c).copied().unwrap_or(0.0);
                    if let Some(slot) = dst.get_mut(c) {
                        *slot = a_row[0] * b_col0 + a_row[1] * b_col1 + a_row[2] * b_col2;
                    }
                }
                dst[3] = a_row[0] * b0[3] + a_row[1] * b1[3] + a_row[2] * b2[3] + a_row[3];
            }
        }
        Self { rows: out }
    }

    /// 3MF specification §3.3 stores 12 numbers: `m00 m01 m02 m10 m11 m12 m20 m21 m22 m30 m31 m32`
    /// where row-vector `[x y z 1] * M` gives:
    /// `x' = x*m00 + y*m10 + z*m20 + m30`.
    fn from_3mf_str(s: &str) -> Self {
        let mut vals = [0.0_f32; 12];
        let mut count = 0usize;
        for tok in s.split_whitespace() {
            if count >= 12 {
                break;
            }
            if let Ok(v) = tok.parse::<f32>()
                && let Some(slot) = vals.get_mut(count)
            {
                *slot = v;
                count += 1;
            }
        }
        if count != 12 {
            return Self::IDENTITY;
        }
        Self {
            rows: [
                [vals[0], vals[3], vals[6], vals[9]],
                [vals[1], vals[4], vals[7], vals[10]],
                [vals[2], vals[5], vals[8], vals[11]],
            ],
        }
    }

    /// glTF stores 4x4 column-major matrices (`[m0..m15]`).
    const fn from_gltf_col_major(m: [f32; 16]) -> Self {
        Self {
            rows: [
                [m[0], m[4], m[8], m[12]],
                [m[1], m[5], m[9], m[13]],
                [m[2], m[6], m[10], m[14]],
            ],
        }
    }

    fn from_trs(t: [f32; 3], q: [f32; 4], s: [f32; 3]) -> Self {
        let [qx, qy, qz, qw] = q;
        let x2 = qx + qx;
        let y2 = qy + qy;
        let z2 = qz + qz;
        let xx = qx * x2;
        let xy = qx * y2;
        let xz = qx * z2;
        let yy = qy * y2;
        let yz = qy * z2;
        let zz = qz * z2;
        let wx = qw * x2;
        let wy = qw * y2;
        let wz = qw * z2;
        let [sx, sy, sz] = s;
        Self {
            rows: [
                [(1.0 - (yy + zz)) * sx, (xy - wz) * sy, (xz + wy) * sz, t[0]],
                [(xy + wz) * sx, (1.0 - (xx + zz)) * sy, (yz - wx) * sz, t[1]],
                [(xz - wy) * sx, (yz + wx) * sy, (1.0 - (xx + yy)) * sz, t[2]],
            ],
        }
    }
}

pub(crate) struct MeshBuilder {
    tris: Vec<[Vec3; 6]>,
    total_triangles: usize,
    pub(crate) parts: usize,
    unit: String,
    pub(crate) engine: Option<&'static str>,
    min: Vec3,
    max: Vec3,
    has_bounds: bool,
}

impl MeshBuilder {
    pub(crate) fn new(unit: &str) -> Self {
        Self {
            tris: Vec::new(),
            total_triangles: 0,
            parts: 1,
            unit: unit.to_owned(),
            engine: None,
            min: Vec3::ZERO,
            max: Vec3::ZERO,
            has_bounds: false,
        }
    }

    pub(crate) fn reserve(&mut self, expected_tris: usize) {
        self.tris.reserve(expected_tris.min(MAX_OUTPUT_TRIANGLES));
    }

    fn update_bounds(&mut self, p: Vec3) {
        if self.has_bounds {
            self.min.x = self.min.x.min(p.x);
            self.min.y = self.min.y.min(p.y);
            self.min.z = self.min.z.min(p.z);
            self.max.x = self.max.x.max(p.x);
            self.max.y = self.max.y.max(p.y);
            self.max.z = self.max.z.max(p.z);
        } else {
            self.min = p;
            self.max = p;
            self.has_bounds = true;
        }
    }

    pub(crate) fn push_tri(&mut self, v0: Vec3, v1: Vec3, v2: Vec3, n0: Vec3, n1: Vec3, n2: Vec3) {
        if !v0.is_finite() || !v1.is_finite() || !v2.is_finite() {
            return;
        }
        self.update_bounds(v0);
        self.update_bounds(v1);
        self.update_bounds(v2);
        self.total_triangles += 1;
        self.tris.push([v0, v1, v2, n0, n1, n2]);
    }

    pub(crate) fn push_flat_tri(&mut self, v0: Vec3, v1: Vec3, v2: Vec3) {
        let n = v1.sub(v0).cross(v2.sub(v0)).normalize();
        self.push_tri(v0, v1, v2, n, n, n);
    }

    pub(crate) const fn triangle_count(&self) -> usize {
        self.tris.len()
    }

    pub(crate) fn finish(self, format: MeshFormat, file_size: u64) -> Result<ParsedMesh, MeshError> {
        if self.tris.is_empty() || !self.has_bounds {
            return Err(MeshError::EmptyMesh);
        }

        let total = self.total_triangles;
        let decimated = self.tris.len() > MAX_OUTPUT_TRIANGLES;
        let step = if decimated {
            self.tris.len().div_ceil(MAX_OUTPUT_TRIANGLES).max(1)
        } else {
            1
        };

        let rendered_triangles = if step == 1 {
            self.tris.len()
        } else {
            self.tris.len().div_ceil(step)
        };

        let mut raw = Vec::with_capacity(rendered_triangles * 3 * 6 * 4);
        for tri in self.tris.iter().step_by(step) {
            let [v0, v1, v2, n0, n1, n2] = *tri;
            for (v, n) in [(v0, n0), (v1, n1), (v2, n2)] {
                raw.extend_from_slice(&v.x.to_le_bytes());
                raw.extend_from_slice(&v.y.to_le_bytes());
                raw.extend_from_slice(&v.z.to_le_bytes());
                raw.extend_from_slice(&n.x.to_le_bytes());
                raw.extend_from_slice(&n.y.to_le_bytes());
                raw.extend_from_slice(&n.z.to_le_bytes());
            }
        }

        let dims = [
            (self.max.x - self.min.x).abs(),
            (self.max.y - self.min.y).abs(),
            (self.max.z - self.min.z).abs(),
        ];

        Ok(ParsedMesh {
            vertex_bytes: raw,
            meta: MeshMeta {
                format: format.label(),
                triangles: total,
                rendered_triangles,
                vertices: total * 3,
                parts: self.parts.max(1),
                unit: self.unit,
                bounds: [
                    self.min.x, self.min.y, self.min.z, self.max.x, self.max.y, self.max.z,
                ],
                dimensions: dims,
                file_size,
                decimated,
                engine: self.engine,
            },
        })
    }
}

pub fn parse_mesh(
    format: MeshFormat,
    data: &[u8],
    source_path: &Path,
) -> Result<ParsedMesh, MeshError> {
    let file_size = u64::try_from(data.len()).unwrap_or(u64::MAX);
    let builder = match format {
        MeshFormat::Stl => parse_stl(data)?,
        MeshFormat::ThreeMf => parse_3mf(data)?,
        MeshFormat::Obj => parse_obj(data)?,
        MeshFormat::Ply => parse_ply(data)?,
        MeshFormat::Glb => parse_glb(data)?,
        MeshFormat::Gltf => parse_gltf(data, source_path)?,
        MeshFormat::Step => crate::step::parse_step(data)?,
    };
    builder.finish(format, file_size)
}

// ── Binary / Primitive Byte Helpers ───────────────────────────────

fn read_u16_le(data: &[u8], off: usize) -> Option<u16> {
    let slice = data.get(off..off.checked_add(2)?)?;
    let arr: [u8; 2] = slice.try_into().ok()?;
    Some(u16::from_le_bytes(arr))
}

fn read_u16_be(data: &[u8], off: usize) -> Option<u16> {
    let slice = data.get(off..off.checked_add(2)?)?;
    let arr: [u8; 2] = slice.try_into().ok()?;
    Some(u16::from_be_bytes(arr))
}

fn read_u32_le(data: &[u8], off: usize) -> Option<u32> {
    let slice = data.get(off..off.checked_add(4)?)?;
    let arr: [u8; 4] = slice.try_into().ok()?;
    Some(u32::from_le_bytes(arr))
}

fn read_u32_be(data: &[u8], off: usize) -> Option<u32> {
    let slice = data.get(off..off.checked_add(4)?)?;
    let arr: [u8; 4] = slice.try_into().ok()?;
    Some(u32::from_be_bytes(arr))
}

fn read_f32_le(data: &[u8], off: usize) -> Option<f32> {
    let slice = data.get(off..off.checked_add(4)?)?;
    let arr: [u8; 4] = slice.try_into().ok()?;
    Some(f32::from_le_bytes(arr))
}

fn read_f32_be(data: &[u8], off: usize) -> Option<f32> {
    let slice = data.get(off..off.checked_add(4)?)?;
    let arr: [u8; 4] = slice.try_into().ok()?;
    Some(f32::from_be_bytes(arr))
}

fn read_f64_le(data: &[u8], off: usize) -> Option<f64> {
    let slice = data.get(off..off.checked_add(8)?)?;
    let arr: [u8; 8] = slice.try_into().ok()?;
    Some(f64::from_le_bytes(arr))
}

fn read_f64_be(data: &[u8], off: usize) -> Option<f64> {
    let slice = data.get(off..off.checked_add(8)?)?;
    let arr: [u8; 8] = slice.try_into().ok()?;
    Some(f64::from_be_bytes(arr))
}

// ── 1. STL (Binary & ASCII) ───────────────────────────────────────

fn parse_stl(data: &[u8]) -> Result<MeshBuilder, MeshError> {
    // Check binary STL exact length first (even if 80-byte header starts with "solid").
    if data.len() >= 84
        && let Some(tri_count_u32) = read_u32_le(data, 80)
    {
        let tri_count = tri_count_u32 as usize;
        if let Some(expected_len) = tri_count.checked_mul(50).and_then(|n| n.checked_add(84))
            && tri_count > 0
            && (expected_len == data.len()
                || (expected_len < data.len() && data.len() - expected_len <= 16))
        {
            return parse_stl_binary(data, tri_count);
        }
    }

    if let Ok(text) = std::str::from_utf8(data)
        && text.contains("facet")
        && text.contains("vertex")
    {
        return parse_stl_ascii(text);
    }

    if data.len() >= 84
        && let Some(tri_count_u32) = read_u32_le(data, 80)
    {
        let max_fit = (data.len() - 84) / 50;
        let tri_count = (tri_count_u32 as usize).min(max_fit);
        if tri_count > 0 {
            return parse_stl_binary(data, tri_count);
        }
    }

    Err(MeshError::InvalidFormat("unrecognized STL file"))
}

fn parse_stl_binary(data: &[u8], tri_count: usize) -> Result<MeshBuilder, MeshError> {
    let mut builder = MeshBuilder::new("mm");
    builder.reserve(tri_count);

    for i in 0..tri_count {
        let Some(base) = i.checked_mul(50).and_then(|n| n.checked_add(84)) else {
            break;
        };
        let (Some(nx), Some(ny), Some(nz)) = (
            read_f32_le(data, base),
            read_f32_le(data, base + 4),
            read_f32_le(data, base + 8),
        ) else {
            break;
        };
        let (Some(x0), Some(y0), Some(z0)) = (
            read_f32_le(data, base + 12),
            read_f32_le(data, base + 16),
            read_f32_le(data, base + 20),
        ) else {
            break;
        };
        let (Some(x1), Some(y1), Some(z1)) = (
            read_f32_le(data, base + 24),
            read_f32_le(data, base + 28),
            read_f32_le(data, base + 32),
        ) else {
            break;
        };
        let (Some(x2), Some(y2), Some(z2)) = (
            read_f32_le(data, base + 36),
            read_f32_le(data, base + 40),
            read_f32_le(data, base + 44),
        ) else {
            break;
        };

        let v0 = Vec3::new(x0, y0, z0);
        let v1 = Vec3::new(x1, y1, z1);
        let v2 = Vec3::new(x2, y2, z2);
        let raw_n = Vec3::new(nx, ny, nz);
        let n_len_sq = raw_n.x * raw_n.x + raw_n.y * raw_n.y + raw_n.z * raw_n.z;
        let n = if raw_n.is_finite() && n_len_sq > 1e-12 {
            raw_n.normalize()
        } else {
            v1.sub(v0).cross(v2.sub(v0)).normalize()
        };
        builder.push_tri(v0, v1, v2, n, n, n);
    }

    if builder.tris.is_empty() {
        return Err(MeshError::EmptyMesh);
    }
    Ok(builder)
}

fn parse_stl_ascii(text: &str) -> Result<MeshBuilder, MeshError> {
    let mut builder = MeshBuilder::new("mm");
    let mut verts: [Vec3; 3] = [Vec3::ZERO; 3];
    let mut v_idx = 0usize;

    for raw_line in text.lines() {
        let line = raw_line.trim();
        if let Some(rest) = line
            .strip_prefix("vertex")
            .or_else(|| line.strip_prefix("VERTEX"))
        {
            let mut nums = rest.split_whitespace().filter_map(|t| t.parse::<f32>().ok());
            if let (Some(x), Some(y), Some(z)) = (nums.next(), nums.next(), nums.next()) {
                if let Some(slot) = verts.get_mut(v_idx) {
                    *slot = Vec3::new(x, y, z);
                    v_idx += 1;
                }
                if v_idx == 3 {
                    builder.push_flat_tri(verts[0], verts[1], verts[2]);
                    v_idx = 0;
                }
            }
        } else if line.starts_with("endfacet") || line.starts_with("ENDFACET") {
            v_idx = 0;
        }
    }

    if builder.tris.is_empty() {
        return Err(MeshError::EmptyMesh);
    }
    Ok(builder)
}

// ── 2. 3MF (ZIP + Multi-Part XML) ─────────────────────────────────

struct ZipEntry<'a> {
    name: &'a str,
    method: u16,
    compressed_size: usize,
    uncompressed_size: usize,
    local_header_offset: usize,
}

fn list_zip_entries(data: &[u8]) -> Result<Vec<ZipEntry<'_>>, MeshError> {
    if data.len() < 22 {
        return Err(MeshError::InvalidFormat("3MF ZIP too short"));
    }
    let search_start = data.len().saturating_sub(65_557);
    let mut eocd_pos = None;
    let mut pos = data.len().saturating_sub(22);
    loop {
        if read_u32_le(data, pos) == Some(0x0605_4b50) {
            eocd_pos = Some(pos);
            break;
        }
        if pos <= search_start {
            break;
        }
        pos -= 1;
    }

    let Some(eocd) = eocd_pos else {
        return Err(MeshError::InvalidFormat("3MF missing ZIP central directory"));
    };

    let cd_entries = usize::from(read_u16_le(data, eocd + 10).unwrap_or(0));
    let cd_size = read_u32_le(data, eocd + 12).unwrap_or(0) as usize;
    let cd_offset = read_u32_le(data, eocd + 16).unwrap_or(0) as usize;
    let cd_end = cd_offset.saturating_add(cd_size).min(data.len());

    let mut entries = Vec::with_capacity(cd_entries.min(256));
    let mut cur = cd_offset;

    while cur + 46 <= cd_end {
        if read_u32_le(data, cur) != Some(0x0201_4b50) {
            break;
        }
        let method = read_u16_le(data, cur + 10).unwrap_or(0);
        let comp_size = read_u32_le(data, cur + 20).unwrap_or(0) as usize;
        let uncomp_size = read_u32_le(data, cur + 24).unwrap_or(0) as usize;
        let name_len = usize::from(read_u16_le(data, cur + 28).unwrap_or(0));
        let extra_len = usize::from(read_u16_le(data, cur + 30).unwrap_or(0));
        let comment_len = usize::from(read_u16_le(data, cur + 32).unwrap_or(0));
        let local_off = read_u32_le(data, cur + 42).unwrap_or(0) as usize;

        let name_start = cur + 46;
        let Some(name_end) = name_start.checked_add(name_len) else {
            break;
        };
        if let Some(name_bytes) = data.get(name_start..name_end)
            && let Ok(name) = std::str::from_utf8(name_bytes)
        {
            entries.push(ZipEntry {
                name,
                method,
                compressed_size: comp_size,
                uncompressed_size: uncomp_size,
                local_header_offset: local_off,
            });
        }

        let Some(next) = name_end
            .checked_add(extra_len)
            .and_then(|v| v.checked_add(comment_len))
        else {
            break;
        };
        if next <= cur {
            break;
        }
        cur = next;
    }

    Ok(entries)
}

fn read_zip_entry(data: &[u8], entry: &ZipEntry<'_>) -> Result<Vec<u8>, MeshError> {
    if entry.uncompressed_size > MAX_ZIP_ENTRY_BYTES {
        return Err(MeshError::InvalidFormat("3MF model entry exceeds size limit"));
    }
    let off = entry.local_header_offset;
    if read_u32_le(data, off) != Some(0x0403_4b50) {
        return Err(MeshError::InvalidFormat("invalid ZIP local header"));
    }
    let name_len = usize::from(read_u16_le(data, off + 26).unwrap_or(0));
    let extra_len = usize::from(read_u16_le(data, off + 28).unwrap_or(0));
    let Some(data_start) = off
        .checked_add(30)
        .and_then(|v| v.checked_add(name_len))
        .and_then(|v| v.checked_add(extra_len))
    else {
        return Err(MeshError::InvalidFormat("corrupt ZIP offset"));
    };
    let Some(data_end) = data_start.checked_add(entry.compressed_size) else {
        return Err(MeshError::InvalidFormat("corrupt ZIP length"));
    };
    let Some(comp_slice) = data.get(data_start..data_end) else {
        return Err(MeshError::InvalidFormat("truncated ZIP entry"));
    };

    match entry.method {
        0 => Ok(comp_slice.to_vec()),
        8 => {
            let mut decoder = DeflateDecoder::new(comp_slice);
            let mut out = Vec::with_capacity(entry.uncompressed_size.min(8 * 1024 * 1024));
            let mut limited = decoder.by_ref().take(MAX_ZIP_ENTRY_BYTES as u64);
            limited
                .read_to_end(&mut out)
                .map_err(|_| MeshError::DecompressFailed)?;
            Ok(out)
        }
        _ => Err(MeshError::DecompressFailed),
    }
}

struct ThreeMfComponent {
    object_id: u32,
    path: Option<String>,
    transform: Mat3x4,
}

struct ThreeMfObject {
    vertices: Vec<Vec3>,
    triangles: Vec<[usize; 3]>,
    components: Vec<ThreeMfComponent>,
}

struct ThreeMfBuildItem {
    object_id: u32,
    transform: Mat3x4,
}

struct ThreeMfModel {
    unit: String,
    objects: HashMap<u32, ThreeMfObject>,
    build_items: Vec<ThreeMfBuildItem>,
}

fn xml_attr<'a>(tag: &'a str, names: &[&str]) -> Option<&'a str> {
    let bytes = tag.as_bytes();
    let mut i = 0usize;
    while i < bytes.len() {
        while i < bytes.len() && bytes.get(i).is_some_and(|b| !b.is_ascii_whitespace()) {
            i += 1;
        }
        while i < bytes.len() && bytes.get(i).is_some_and(u8::is_ascii_whitespace) {
            i += 1;
        }
        let name_start = i;
        while i < bytes.len()
            && bytes
                .get(i)
                .is_some_and(|&b| b != b'=' && !b.is_ascii_whitespace() && b != b'/' && b != b'>')
        {
            i += 1;
        }
        let attr_name = tag.get(name_start..i)?;
        while i < bytes.len() && bytes.get(i).is_some_and(u8::is_ascii_whitespace) {
            i += 1;
        }
        if bytes.get(i) != Some(&b'=') {
            continue;
        }
        i += 1;
        while i < bytes.len() && bytes.get(i).is_some_and(u8::is_ascii_whitespace) {
            i += 1;
        }
        let Some(&quote) = bytes.get(i) else {
            break;
        };
        if quote != b'"' && quote != b'\'' {
            continue;
        }
        i += 1;
        let val_start = i;
        while i < bytes.len() && bytes.get(i) != Some(&quote) {
            i += 1;
        }
        let val = tag.get(val_start..i)?;
        i += 1;
        let local_name = attr_name.rsplit(':').next().unwrap_or(attr_name);
        if names
            .iter()
            .any(|candidate| attr_name.eq_ignore_ascii_case(candidate) || local_name.eq_ignore_ascii_case(candidate))
        {
            return Some(val);
        }
    }
    None
}

fn handle_3mf_tag(
    tag: &str,
    model: &mut ThreeMfModel,
    current_object_id: &mut Option<u32>,
) {
    if let Some(closing) = tag.strip_prefix('/') {
        let name = closing.split_whitespace().next().unwrap_or("");
        let local = name.rsplit(':').next().unwrap_or(name);
        if local.eq_ignore_ascii_case("object") {
            *current_object_id = None;
        }
        return;
    }

    let name = tag
        .split(|c: char| c.is_ascii_whitespace() || c == '/')
        .next()
        .unwrap_or("");
    let local = name.rsplit(':').next().unwrap_or(name);

    if local.eq_ignore_ascii_case("model") {
        if let Some(u) = xml_attr(tag, &["unit"]) {
            model.unit = match u.to_ascii_lowercase().as_str() {
                "millimeter" => "mm".to_owned(),
                "centimeter" => "cm".to_owned(),
                "meter" => "m".to_owned(),
                "inch" => "in".to_owned(),
                "foot" => "ft".to_owned(),
                "micron" => "µm".to_owned(),
                other => other.to_owned(),
            };
        }
    } else if local.eq_ignore_ascii_case("object") {
        if let Some(id) = xml_attr(tag, &["id"]).and_then(|v| v.parse::<u32>().ok()) {
            model.objects.entry(id).or_insert_with(|| ThreeMfObject {
                vertices: Vec::new(),
                triangles: Vec::new(),
                components: Vec::new(),
            });
            *current_object_id = Some(id);
        }
    } else if local.eq_ignore_ascii_case("vertex") {
        if let Some(oid) = *current_object_id
            && let (Some(x), Some(y), Some(z)) = (
                xml_attr(tag, &["x"]).and_then(|v| v.parse::<f32>().ok()),
                xml_attr(tag, &["y"]).and_then(|v| v.parse::<f32>().ok()),
                xml_attr(tag, &["z"]).and_then(|v| v.parse::<f32>().ok()),
            )
            && let Some(obj) = model.objects.get_mut(&oid)
        {
            obj.vertices.push(Vec3::new(x, y, z));
        }
    } else if local.eq_ignore_ascii_case("triangle") {
        if let Some(oid) = *current_object_id
            && let (Some(v1), Some(v2), Some(v3)) = (
                xml_attr(tag, &["v1"]).and_then(|v| v.parse::<usize>().ok()),
                xml_attr(tag, &["v2"]).and_then(|v| v.parse::<usize>().ok()),
                xml_attr(tag, &["v3"]).and_then(|v| v.parse::<usize>().ok()),
            )
            && let Some(obj) = model.objects.get_mut(&oid)
        {
            obj.triangles.push([v1, v2, v3]);
        }
    } else if local.eq_ignore_ascii_case("component") {
        if let Some(oid) = *current_object_id
            && let Some(target_id) =
                xml_attr(tag, &["objectid"]).and_then(|v| v.parse::<u32>().ok())
            && let Some(obj) = model.objects.get_mut(&oid)
        {
            let transform = xml_attr(tag, &["transform"])
                .map_or(Mat3x4::IDENTITY, Mat3x4::from_3mf_str);
            let path = xml_attr(tag, &["p:path", "path"])
                .map(|p| p.trim_start_matches('/').to_ascii_lowercase());
            obj.components.push(ThreeMfComponent {
                object_id: target_id,
                path,
                transform,
            });
        }
    } else if local.eq_ignore_ascii_case("item")
        && let Some(oid) = xml_attr(tag, &["objectid"]).and_then(|v| v.parse::<u32>().ok())
    {
        let transform =
            xml_attr(tag, &["transform"]).map_or(Mat3x4::IDENTITY, Mat3x4::from_3mf_str);
        model.build_items.push(ThreeMfBuildItem {
            object_id: oid,
            transform,
        });
    }
}

fn parse_3mf_model_xml(xml: &str) -> ThreeMfModel {
    let mut model = ThreeMfModel {
        unit: "mm".to_owned(),
        objects: HashMap::new(),
        build_items: Vec::new(),
    };
    let mut current_object_id: Option<u32> = None;
    let mut pos = 0usize;

    while let Some(rel_start) = xml.get(pos..).and_then(|s| s.find('<')) {
        let start = pos + rel_start;
        let Some(rel_end) = xml.get(start + 1..).and_then(|s| s.find('>')) else {
            break;
        };
        let end = start + 1 + rel_end;
        pos = end + 1;

        let Some(raw_tag) = xml.get(start + 1..end) else {
            continue;
        };
        let tag = raw_tag.trim();
        if tag.is_empty() || tag.starts_with('?') || tag.starts_with('!') {
            continue;
        }
        handle_3mf_tag(tag, &mut model, &mut current_object_id);
    }

    model
}

fn emit_3mf_object(
    models: &HashMap<String, ThreeMfModel>,
    model_key: &str,
    object_id: u32,
    transform: Mat3x4,
    depth: usize,
    builder: &mut MeshBuilder,
) {
    if depth > MAX_RECURSION_DEPTH {
        return;
    }
    let Some(model) = models.get(model_key) else {
        return;
    };
    let Some(obj) = model.objects.get(&object_id) else {
        return;
    };

    for &[i0, i1, i2] in &obj.triangles {
        if let (Some(&v0), Some(&v1), Some(&v2)) = (
            obj.vertices.get(i0),
            obj.vertices.get(i1),
            obj.vertices.get(i2),
        ) {
            let p0 = transform.transform_point(v0);
            let p1 = transform.transform_point(v1);
            let p2 = transform.transform_point(v2);
            builder.push_flat_tri(p0, p1, p2);
        }
    }

    for comp in &obj.components {
        let next_key = comp.path.as_deref().unwrap_or(model_key);
        let next_xform = transform.mul(comp.transform);
        emit_3mf_object(models, next_key, comp.object_id, next_xform, depth + 1, builder);
    }
}

fn parse_3mf(data: &[u8]) -> Result<MeshBuilder, MeshError> {
    let entries = list_zip_entries(data)?;
    let mut models: HashMap<String, ThreeMfModel> = HashMap::new();

    for entry in &entries {
        let lower = entry.name.trim_start_matches('/').to_ascii_lowercase();
        if !Path::new(&lower)
            .extension()
            .is_some_and(|ext| ext.eq_ignore_ascii_case("model"))
        {
            continue;
        }
        let xml_bytes = read_zip_entry(data, entry)?;
        let Ok(xml_str) = std::str::from_utf8(&xml_bytes) else {
            continue;
        };
        let parsed = parse_3mf_model_xml(xml_str);
        models.insert(lower, parsed);
    }

    let root_key = if models.contains_key("3d/3dmodel.model") {
        "3d/3dmodel.model"
    } else if let Some(first_key) = models.keys().next() {
        first_key.as_str()
    } else {
        return Err(MeshError::InvalidFormat("3MF contains no .model XML"));
    };

    let root_unit = models.get(root_key).map_or("mm", |m| m.unit.as_str());
    let mut builder = MeshBuilder::new(root_unit);

    if let Some(root_model) = models.get(root_key) {
        if root_model.build_items.is_empty() {
            let mut ids: Vec<u32> = root_model.objects.keys().copied().collect();
            ids.sort_unstable();
            builder.parts = ids.len().max(1);
            for oid in ids {
                emit_3mf_object(&models, root_key, oid, Mat3x4::IDENTITY, 0, &mut builder);
            }
        } else {
            builder.parts = root_model.build_items.len().max(1);
            for item in &root_model.build_items {
                emit_3mf_object(&models, root_key, item.object_id, item.transform, 0, &mut builder);
            }
        }
    }

    // Fallback: if build items didn't yield triangles (e.g., unusual Bambu/custom path), scan all models.
    if builder.tris.is_empty() {
        let mut keys: Vec<&str> = models.keys().map(String::as_str).collect();
        keys.sort_unstable();
        for key in keys {
            if let Some(model) = models.get(key) {
                for obj in model.objects.values() {
                    for &[i0, i1, i2] in &obj.triangles {
                        if let (Some(&v0), Some(&v1), Some(&v2)) = (
                            obj.vertices.get(i0),
                            obj.vertices.get(i1),
                            obj.vertices.get(i2),
                        ) {
                            builder.push_flat_tri(v0, v1, v2);
                        }
                    }
                }
            }
        }
    }

    if builder.tris.is_empty() {
        return Err(MeshError::EmptyMesh);
    }
    Ok(builder)
}

// ── 3. Wavefront OBJ ──────────────────────────────────────────────

fn resolve_obj_index(raw: isize, len: usize) -> Option<usize> {
    match raw.cmp(&0) {
        std::cmp::Ordering::Greater => {
            let idx = usize::try_from(raw - 1).ok()?;
            (idx < len).then_some(idx)
        }
        std::cmp::Ordering::Less => len.checked_sub(raw.unsigned_abs()),
        std::cmp::Ordering::Equal => None,
    }
}

fn parse_obj(data: &[u8]) -> Result<MeshBuilder, MeshError> {
    let text = std::str::from_utf8(data).map_err(|_| MeshError::InvalidFormat("non-UTF8 OBJ"))?;
    let mut verts: Vec<Vec3> = Vec::new();
    let mut norms: Vec<Vec3> = Vec::new();
    let mut builder = MeshBuilder::new("units");
    let mut group_count = 0usize;

    for raw_line in text.lines() {
        let line = raw_line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        if let Some(rest) = line.strip_prefix("v ") {
            let mut nums = rest.split_whitespace().filter_map(|t| t.parse::<f32>().ok());
            if let (Some(x), Some(y), Some(z)) = (nums.next(), nums.next(), nums.next()) {
                verts.push(Vec3::new(x, y, z));
            }
        } else if let Some(rest) = line.strip_prefix("vn ") {
            let mut nums = rest.split_whitespace().filter_map(|t| t.parse::<f32>().ok());
            if let (Some(x), Some(y), Some(z)) = (nums.next(), nums.next(), nums.next()) {
                norms.push(Vec3::new(x, y, z).normalize());
            }
        } else if line.starts_with("o ") || line.starts_with("g ") {
            group_count += 1;
        } else if let Some(rest) = line.strip_prefix("f ") {
            let mut face_verts: Vec<(Vec3, Option<Vec3>)> = Vec::new();
            for tok in rest.split_whitespace() {
                let mut parts = tok.split('/');
                let pos_token = parts.next().unwrap_or("");
                let _tex_token = parts.next();
                let norm_token = parts.next().unwrap_or("");
                if let Ok(vi) = pos_token.parse::<isize>()
                    && let Some(idx) = resolve_obj_index(vi, verts.len())
                    && let Some(&pos) = verts.get(idx)
                {
                    let n = norm_token
                        .parse::<isize>()
                        .ok()
                        .and_then(|ni| resolve_obj_index(ni, norms.len()))
                        .and_then(|idx| norms.get(idx).copied());
                    face_verts.push((pos, n));
                }
            }
            if face_verts.len() >= 3
                && let Some(&(v0, n0)) = face_verts.first()
            {
                for pair in face_verts.get(1..).unwrap_or(&[]).windows(2) {
                    if let (Some(&(v1, n1)), Some(&(v2, n2))) = (pair.first(), pair.get(1)) {
                        match (n0, n1, n2) {
                            (Some(a), Some(b), Some(c)) => builder.push_tri(v0, v1, v2, a, b, c),
                            _ => builder.push_flat_tri(v0, v1, v2),
                        }
                    }
                }
            }
        }
    }

    builder.parts = group_count.max(1);
    if builder.tris.is_empty() {
        return Err(MeshError::EmptyMesh);
    }
    Ok(builder)
}

// ── 4. PLY (ASCII & Binary LE/BE) ─────────────────────────────────

#[derive(Debug, Clone, Copy)]
enum PlyFormat {
    Ascii,
    BinaryLe,
    BinaryBe,
}

#[derive(Debug, Clone, Copy)]
enum PlyScalar {
    I8,
    U8,
    I16,
    U16,
    I32,
    U32,
    F32,
    F64,
}

impl PlyScalar {
    fn from_name(s: &str) -> Option<Self> {
        match s {
            "char" | "int8" => Some(Self::I8),
            "uchar" | "uint8" => Some(Self::U8),
            "short" | "int16" => Some(Self::I16),
            "ushort" | "uint16" => Some(Self::U16),
            "int" | "int32" => Some(Self::I32),
            "uint" | "uint32" => Some(Self::U32),
            "float" | "float32" => Some(Self::F32),
            "double" | "float64" => Some(Self::F64),
            _ => None,
        }
    }

    const fn byte_size(self) -> usize {
        match self {
            Self::I8 | Self::U8 => 1,
            Self::I16 | Self::U16 => 2,
            Self::I32 | Self::U32 | Self::F32 => 4,
            Self::F64 => 8,
        }
    }

    #[allow(clippy::cast_possible_truncation, clippy::cast_precision_loss)]
    fn read_f32(self, data: &[u8], off: usize, le: bool) -> Option<f32> {
        match self {
            Self::I8 => data.get(off).map(|&b| f32::from(i8::from_ne_bytes([b]))),
            Self::U8 => data.get(off).map(|&b| f32::from(b)),
            Self::I16 => {
                let v = if le { read_u16_le(data, off)? } else { read_u16_be(data, off)? };
                Some(f32::from(i16::from_ne_bytes(v.to_ne_bytes())))
            }
            Self::U16 => {
                let v = if le { read_u16_le(data, off)? } else { read_u16_be(data, off)? };
                Some(f32::from(v))
            }
            Self::I32 => {
                let v = if le { read_u32_le(data, off)? } else { read_u32_be(data, off)? };
                Some(i32::from_ne_bytes(v.to_ne_bytes()) as f32)
            }
            Self::U32 => {
                let v = if le { read_u32_le(data, off)? } else { read_u32_be(data, off)? };
                Some(v as f32)
            }
            Self::F32 => if le { read_f32_le(data, off) } else { read_f32_be(data, off) },
            Self::F64 => {
                let v = if le { read_f64_le(data, off)? } else { read_f64_be(data, off)? };
                Some(v as f32)
            }
        }
    }

    fn read_usize(self, data: &[u8], off: usize, le: bool) -> Option<usize> {
        match self {
            Self::I8 | Self::U8 => data.get(off).map(|&b| usize::from(b)),
            Self::I16 | Self::U16 => {
                let v = if le { read_u16_le(data, off)? } else { read_u16_be(data, off)? };
                Some(usize::from(v))
            }
            Self::I32 | Self::U32 => {
                let v = if le { read_u32_le(data, off)? } else { read_u32_be(data, off)? };
                Some(v as usize)
            }
            Self::F32 | Self::F64 => None,
        }
    }
}

struct PlyVertexProp {
    name: String,
    ty: PlyScalar,
}

struct PlyHeader {
    format: PlyFormat,
    vertex_count: usize,
    face_count: usize,
    vertex_props: Vec<PlyVertexProp>,
    face_count_ty: PlyScalar,
    face_idx_ty: PlyScalar,
    xi: usize,
    yi: usize,
    zi: usize,
    body_start: usize,
}

fn parse_ply_header(data: &[u8]) -> Result<PlyHeader, MeshError> {
    let header_end_marker = b"end_header";
    let marker_pos = data
        .windows(header_end_marker.len())
        .position(|w| w == header_end_marker)
        .ok_or(MeshError::InvalidFormat("PLY missing end_header"))?;

    let mut body_start = marker_pos + header_end_marker.len();
    if data.get(body_start) == Some(&b'\r') {
        body_start += 1;
    }
    if data.get(body_start) == Some(&b'\n') {
        body_start += 1;
    }

    let header_bytes = data
        .get(..marker_pos)
        .ok_or(MeshError::InvalidFormat("PLY header slice error"))?;
    let header_str = std::str::from_utf8(header_bytes)
        .map_err(|_| MeshError::InvalidFormat("non-UTF8 PLY header"))?;

    let mut format = PlyFormat::Ascii;
    let mut vertex_count = 0usize;
    let mut face_count = 0usize;
    let mut cur_element = "";
    let mut vertex_props: Vec<PlyVertexProp> = Vec::new();
    let mut face_count_ty = PlyScalar::U8;
    let mut face_idx_ty = PlyScalar::I32;

    for raw_line in header_str.lines() {
        let toks: Vec<&str> = raw_line.split_whitespace().collect();
        match toks.first().copied() {
            Some("format") => match toks.get(1).copied() {
                Some("ascii") => format = PlyFormat::Ascii,
                Some("binary_little_endian") => format = PlyFormat::BinaryLe,
                Some("binary_big_endian") => format = PlyFormat::BinaryBe,
                _ => {}
            },
            Some("element") => {
                cur_element = toks.get(1).copied().unwrap_or("");
                let cnt = toks.get(2).and_then(|s| s.parse::<usize>().ok()).unwrap_or(0);
                if cur_element == "vertex" {
                    vertex_count = cnt;
                } else if cur_element == "face" {
                    face_count = cnt;
                }
            }
            Some("property") => {
                if cur_element == "vertex"
                    && let (Some(ty_name), Some(prop_name)) = (toks.get(1), toks.get(2))
                    && let Some(ty) = PlyScalar::from_name(ty_name)
                {
                    vertex_props.push(PlyVertexProp {
                        name: (*prop_name).to_owned(),
                        ty,
                    });
                } else if cur_element == "face"
                    && toks.get(1).copied() == Some("list")
                    && let (Some(c_ty), Some(i_ty)) = (
                        toks.get(2).and_then(|s| PlyScalar::from_name(s)),
                        toks.get(3).and_then(|s| PlyScalar::from_name(s)),
                    )
                {
                    face_count_ty = c_ty;
                    face_idx_ty = i_ty;
                }
            }
            _ => {}
        }
    }

    if vertex_count == 0 || face_count == 0 {
        return Err(MeshError::EmptyMesh);
    }

    let (Some(xi), Some(yi), Some(zi)) = (
        vertex_props.iter().position(|p| p.name == "x"),
        vertex_props.iter().position(|p| p.name == "y"),
        vertex_props.iter().position(|p| p.name == "z"),
    ) else {
        return Err(MeshError::InvalidFormat("PLY missing x/y/z vertex properties"));
    };

    Ok(PlyHeader {
        format,
        vertex_count,
        face_count,
        vertex_props,
        face_count_ty,
        face_idx_ty,
        xi,
        yi,
        zi,
        body_start,
    })
}

fn push_ply_polygon(indices: &[usize], verts: &[Vec3], builder: &mut MeshBuilder) {
    if indices.len() >= 3
        && let Some(&i0) = indices.first()
        && let Some(&v0) = verts.get(i0)
    {
        for pair in indices.get(1..).unwrap_or(&[]).windows(2) {
            if let (Some(&i1), Some(&i2)) = (pair.first(), pair.get(1))
                && let (Some(&v1), Some(&v2)) = (verts.get(i1), verts.get(i2))
            {
                builder.push_flat_tri(v0, v1, v2);
            }
        }
    }
}

fn parse_ply(data: &[u8]) -> Result<MeshBuilder, MeshError> {
    let hdr = parse_ply_header(data)?;
    let mut verts = Vec::with_capacity(hdr.vertex_count.min(1_000_000));
    let mut builder = MeshBuilder::new("units");
    builder.reserve(hdr.face_count);

    match hdr.format {
        PlyFormat::Ascii => {
            let body = data
                .get(hdr.body_start..)
                .and_then(|b| std::str::from_utf8(b).ok())
                .ok_or(MeshError::InvalidFormat("non-UTF8 ASCII PLY body"))?;
            let mut lines = body.lines().map(str::trim).filter(|l| !l.is_empty());
            for _ in 0..hdr.vertex_count {
                let Some(line) = lines.next() else {
                    break;
                };
                let vals: Vec<f32> = line
                    .split_whitespace()
                    .filter_map(|t| t.parse::<f32>().ok())
                    .collect();
                if let (Some(&x), Some(&y), Some(&z)) =
                    (vals.get(hdr.xi), vals.get(hdr.yi), vals.get(hdr.zi))
                {
                    verts.push(Vec3::new(x, y, z));
                }
            }
            for _ in 0..hdr.face_count {
                let Some(line) = lines.next() else {
                    break;
                };
                let mut nums = line.split_whitespace().filter_map(|t| t.parse::<usize>().ok());
                let Some(n) = nums.next() else {
                    continue;
                };
                let indices: Vec<usize> = nums.take(n).collect();
                push_ply_polygon(&indices, &verts, &mut builder);
            }
        }
        PlyFormat::BinaryLe | PlyFormat::BinaryBe => {
            let le = matches!(hdr.format, PlyFormat::BinaryLe);
            let mut cur = hdr.body_start;
            for _ in 0..hdr.vertex_count {
                let (mut x, mut y, mut z) = (0.0_f32, 0.0_f32, 0.0_f32);
                for (pi, prop) in hdr.vertex_props.iter().enumerate() {
                    if pi == hdr.xi {
                        x = prop.ty.read_f32(data, cur, le).unwrap_or(0.0);
                    } else if pi == hdr.yi {
                        y = prop.ty.read_f32(data, cur, le).unwrap_or(0.0);
                    } else if pi == hdr.zi {
                        z = prop.ty.read_f32(data, cur, le).unwrap_or(0.0);
                    }
                    cur = cur.saturating_add(prop.ty.byte_size());
                }
                verts.push(Vec3::new(x, y, z));
            }
            for _ in 0..hdr.face_count {
                let Some(n) = hdr.face_count_ty.read_usize(data, cur, le) else {
                    break;
                };
                cur = cur.saturating_add(hdr.face_count_ty.byte_size());
                if n > 64 {
                    break;
                }
                let mut indices = Vec::with_capacity(n);
                for _ in 0..n {
                    let Some(idx) = hdr.face_idx_ty.read_usize(data, cur, le) else {
                        break;
                    };
                    cur = cur.saturating_add(hdr.face_idx_ty.byte_size());
                    indices.push(idx);
                }
                push_ply_polygon(&indices, &verts, &mut builder);
            }
        }
    }

    if builder.tris.is_empty() {
        return Err(MeshError::EmptyMesh);
    }
    Ok(builder)
}

// ── 5. glTF 2.0 / GLB ─────────────────────────────────────────────

fn decode_base64_simple(input: &str) -> Option<Vec<u8>> {
    let mut out = Vec::with_capacity(input.len() * 3 / 4);
    let mut acc = 0_u32;
    let mut bits = 0_u32;
    for b in input.bytes() {
        let val = match b {
            b'A'..=b'Z' => u32::from(b - b'A'),
            b'a'..=b'z' => u32::from(b - b'a') + 26,
            b'0'..=b'9' => u32::from(b - b'0') + 52,
            b'+' => 62,
            b'/' => 63,
            b'=' | b'\r' | b'\n' | b' ' | b'\t' => continue,
            _ => return None,
        };
        acc = (acc << 6) | val;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            let byte = u8::try_from((acc >> bits) & 0xFF).ok()?;
            out.push(byte);
        }
    }
    Some(out)
}

fn parse_glb(data: &[u8]) -> Result<MeshBuilder, MeshError> {
    if data.len() < 20 || read_u32_le(data, 0) != Some(0x4654_6C67) {
        return Err(MeshError::InvalidFormat("invalid GLB magic"));
    }
    let mut cur = 12usize;
    let mut json_slice: Option<&[u8]> = None;
    let mut bin_slice: Option<&[u8]> = None;

    while cur + 8 <= data.len() {
        let chunk_len = read_u32_le(data, cur).unwrap_or(0) as usize;
        let chunk_type = read_u32_le(data, cur + 4).unwrap_or(0);
        let chunk_start = cur + 8;
        let Some(chunk_end) = chunk_start.checked_add(chunk_len) else {
            break;
        };
        let Some(chunk_bytes) = data.get(chunk_start..chunk_end) else {
            break;
        };
        if chunk_type == 0x4E4F_534A && json_slice.is_none() {
            json_slice = Some(chunk_bytes);
        } else if chunk_type == 0x004E_4942 && bin_slice.is_none() {
            bin_slice = Some(chunk_bytes);
        }
        cur = chunk_end;
    }

    let json_bytes = json_slice.ok_or(MeshError::InvalidFormat("GLB missing JSON chunk"))?;
    let doc: serde_json::Value =
        serde_json::from_slice(json_bytes).map_err(|_| MeshError::InvalidFormat("invalid GLB JSON"))?;
    let buffers = bin_slice.map_or_else(Vec::new, |b| vec![b.to_vec()]);
    parse_gltf_doc(&doc, &buffers)
}

fn parse_gltf(data: &[u8], source_path: &Path) -> Result<MeshBuilder, MeshError> {
    let doc: serde_json::Value =
        serde_json::from_slice(data).map_err(|_| MeshError::InvalidFormat("invalid glTF JSON"))?;
    let parent_dir = source_path.parent();
    let mut buffers = Vec::new();
    if let Some(buf_arr) = doc.get("buffers").and_then(serde_json::Value::as_array) {
        for buf in buf_arr {
            let bytes = if let Some(uri) = buf.get("uri").and_then(serde_json::Value::as_str) {
                if let Some(comma) = uri.find(',')
                    && uri.starts_with("data:")
                {
                    uri.get(comma + 1..)
                        .and_then(decode_base64_simple)
                        .unwrap_or_default()
                } else if !uri.contains("..")
                    && let Some(dir) = parent_dir
                {
                    std::fs::read(dir.join(uri)).unwrap_or_default()
                } else {
                    Vec::new()
                }
            } else {
                Vec::new()
            };
            buffers.push(bytes);
        }
    }
    parse_gltf_doc(&doc, &buffers)
}

fn read_gltf_vec3_accessor(
    doc: &serde_json::Value,
    buffers: &[Vec<u8>],
    accessor_idx: usize,
) -> Option<Vec<Vec3>> {
    let acc = doc.get("accessors")?.as_array()?.get(accessor_idx)?;
    let bv_idx = usize::try_from(acc.get("bufferView")?.as_u64()?).ok()?;
    let count = usize::try_from(acc.get("count")?.as_u64()?).ok()?;
    let comp_type = acc.get("componentType")?.as_u64()?;
    if comp_type != 5126 {
        return None;
    }
    let acc_off = usize::try_from(acc.get("byteOffset").and_then(serde_json::Value::as_u64).unwrap_or(0)).ok()?;
    let bv = doc.get("bufferViews")?.as_array()?.get(bv_idx)?;
    let buf_idx = usize::try_from(bv.get("buffer")?.as_u64()?).ok()?;
    let bv_off = usize::try_from(bv.get("byteOffset").and_then(serde_json::Value::as_u64).unwrap_or(0)).ok()?;
    let stride = usize::try_from(bv.get("byteStride").and_then(serde_json::Value::as_u64).unwrap_or(12)).ok()?.max(12);
    let buf = buffers.get(buf_idx)?;
    let base = bv_off.checked_add(acc_off)?;

    let mut out = Vec::with_capacity(count.min(1_000_000));
    for i in 0..count {
        let off = base.checked_add(i.checked_mul(stride)?)?;
        let x = read_f32_le(buf, off)?;
        let y = read_f32_le(buf, off + 4)?;
        let z = read_f32_le(buf, off + 8)?;
        out.push(Vec3::new(x, y, z));
    }
    Some(out)
}

fn read_gltf_indices_accessor(
    doc: &serde_json::Value,
    buffers: &[Vec<u8>],
    accessor_idx: usize,
) -> Option<Vec<usize>> {
    let acc = doc.get("accessors")?.as_array()?.get(accessor_idx)?;
    let bv_idx = usize::try_from(acc.get("bufferView")?.as_u64()?).ok()?;
    let count = usize::try_from(acc.get("count")?.as_u64()?).ok()?;
    let comp_type = acc.get("componentType")?.as_u64()?;
    let acc_off = usize::try_from(acc.get("byteOffset").and_then(serde_json::Value::as_u64).unwrap_or(0)).ok()?;
    let bv = doc.get("bufferViews")?.as_array()?.get(bv_idx)?;
    let buf_idx = usize::try_from(bv.get("buffer")?.as_u64()?).ok()?;
    let bv_off = usize::try_from(bv.get("byteOffset").and_then(serde_json::Value::as_u64).unwrap_or(0)).ok()?;
    let buf = buffers.get(buf_idx)?;
    let base = bv_off.checked_add(acc_off)?;

    let mut out = Vec::with_capacity(count.min(3_000_000));
    for i in 0..count {
        let val = match comp_type {
            5121 => usize::from(*buf.get(base.checked_add(i)?)?),
            5123 => usize::from(read_u16_le(buf, base.checked_add(i.checked_mul(2)?)?)?),
            5125 => read_u32_le(buf, base.checked_add(i.checked_mul(4)?)?)? as usize,
            _ => return None,
        };
        out.push(val);
    }
    Some(out)
}

#[allow(clippy::cast_possible_truncation)]
fn node_local_transform(node: &serde_json::Value) -> Mat3x4 {
    if let Some(arr) = node.get("matrix").and_then(serde_json::Value::as_array)
        && arr.len() == 16
    {
        let mut m = [0.0_f32; 16];
        for (i, v) in arr.iter().enumerate() {
            if let Some(slot) = m.get_mut(i) {
                *slot = v.as_f64().unwrap_or(0.0) as f32;
            }
        }
        return Mat3x4::from_gltf_col_major(m);
    }
    let read_arr3 = |key: &str, default: [f32; 3]| -> [f32; 3] {
        node.get(key)
            .and_then(serde_json::Value::as_array)
            .filter(|a| a.len() == 3)
            .map_or(default, |a| {
                [
                    a.first().and_then(serde_json::Value::as_f64).unwrap_or(f64::from(default[0])) as f32,
                    a.get(1).and_then(serde_json::Value::as_f64).unwrap_or(f64::from(default[1])) as f32,
                    a.get(2).and_then(serde_json::Value::as_f64).unwrap_or(f64::from(default[2])) as f32,
                ]
            })
    };
    let read_arr4 = |key: &str, default: [f32; 4]| -> [f32; 4] {
        node.get(key)
            .and_then(serde_json::Value::as_array)
            .filter(|a| a.len() == 4)
            .map_or(default, |a| {
                [
                    a.first().and_then(serde_json::Value::as_f64).unwrap_or(f64::from(default[0])) as f32,
                    a.get(1).and_then(serde_json::Value::as_f64).unwrap_or(f64::from(default[1])) as f32,
                    a.get(2).and_then(serde_json::Value::as_f64).unwrap_or(f64::from(default[2])) as f32,
                    a.get(3).and_then(serde_json::Value::as_f64).unwrap_or(f64::from(default[3])) as f32,
                ]
            })
    };
    let t = read_arr3("translation", [0.0, 0.0, 0.0]);
    let r = read_arr4("rotation", [0.0, 0.0, 0.0, 1.0]);
    let s = read_arr3("scale", [1.0, 1.0, 1.0]);
    Mat3x4::from_trs(t, r, s)
}

fn emit_gltf_mesh(
    doc: &serde_json::Value,
    buffers: &[Vec<u8>],
    mesh_idx: usize,
    transform: Mat3x4,
    builder: &mut MeshBuilder,
) {
    let Some(mesh) = doc
        .get("meshes")
        .and_then(serde_json::Value::as_array)
        .and_then(|arr| arr.get(mesh_idx))
    else {
        return;
    };
    let Some(prims) = mesh.get("primitives").and_then(serde_json::Value::as_array) else {
        return;
    };

    for prim in prims {
        // Default glTF mode is 4 (TRIANGLES)
        let mode = prim.get("mode").and_then(serde_json::Value::as_u64).unwrap_or(4);
        if mode != 4 {
            continue;
        }
        let Some(pos_idx) = prim
            .get("attributes")
            .and_then(|a| a.get("POSITION"))
            .and_then(serde_json::Value::as_u64)
            .and_then(|v| usize::try_from(v).ok())
        else {
            continue;
        };
        let Some(positions) = read_gltf_vec3_accessor(doc, buffers, pos_idx) else {
            continue;
        };
        let normals = prim
            .get("attributes")
            .and_then(|a| a.get("NORMAL"))
            .and_then(serde_json::Value::as_u64)
            .and_then(|v| usize::try_from(v).ok())
            .and_then(|idx| read_gltf_vec3_accessor(doc, buffers, idx));

        let indices = prim
            .get("indices")
            .and_then(serde_json::Value::as_u64)
            .and_then(|v| usize::try_from(v).ok())
            .and_then(|idx| read_gltf_indices_accessor(doc, buffers, idx));

        let emit_tri = |builder: &mut MeshBuilder, i0: usize, i1: usize, i2: usize| {
            if let (Some(&p0), Some(&p1), Some(&p2)) =
                (positions.get(i0), positions.get(i1), positions.get(i2))
            {
                let v0 = transform.transform_point(p0);
                let v1 = transform.transform_point(p1);
                let v2 = transform.transform_point(p2);
                if let Some(ref ns) = normals
                    && let (Some(&n0), Some(&n1), Some(&n2)) = (ns.get(i0), ns.get(i1), ns.get(i2))
                {
                    builder.push_tri(
                        v0,
                        v1,
                        v2,
                        transform.transform_dir(n0),
                        transform.transform_dir(n1),
                        transform.transform_dir(n2),
                    );
                } else {
                    builder.push_flat_tri(v0, v1, v2);
                }
            }
        };

        if let Some(idxs) = indices {
            for &[i0, i1, i2] in idxs.as_chunks::<3>().0 {
                emit_tri(builder, i0, i1, i2);
            }
        } else {
            let mut i = 0usize;
            while i + 2 < positions.len() {
                emit_tri(builder, i, i + 1, i + 2);
                i += 3;
            }
        }
    }
}

fn walk_gltf_node(
    doc: &serde_json::Value,
    buffers: &[Vec<u8>],
    node_idx: usize,
    parent_xform: Mat3x4,
    depth: usize,
    builder: &mut MeshBuilder,
) {
    if depth > MAX_RECURSION_DEPTH {
        return;
    }
    let Some(node) = doc
        .get("nodes")
        .and_then(serde_json::Value::as_array)
        .and_then(|arr| arr.get(node_idx))
    else {
        return;
    };
    let world = parent_xform.mul(node_local_transform(node));
    if let Some(mesh_idx) = node
        .get("mesh")
        .and_then(serde_json::Value::as_u64)
        .and_then(|v| usize::try_from(v).ok())
    {
        emit_gltf_mesh(doc, buffers, mesh_idx, world, builder);
    }
    if let Some(children) = node.get("children").and_then(serde_json::Value::as_array) {
        for ch in children {
            if let Some(ci) = ch.as_u64().and_then(|v| usize::try_from(v).ok()) {
                walk_gltf_node(doc, buffers, ci, world, depth + 1, builder);
            }
        }
    }
}

fn parse_gltf_doc(doc: &serde_json::Value, buffers: &[Vec<u8>]) -> Result<MeshBuilder, MeshError> {
    let mut builder = MeshBuilder::new("m");
    let mesh_count = doc
        .get("meshes")
        .and_then(serde_json::Value::as_array)
        .map_or(1, Vec::len);
    builder.parts = mesh_count.max(1);

    let scene_idx = doc
        .get("scene")
        .and_then(serde_json::Value::as_u64)
        .and_then(|v| usize::try_from(v).ok())
        .unwrap_or(0);

    if let Some(root_nodes) = doc
        .get("scenes")
        .and_then(serde_json::Value::as_array)
        .and_then(|scenes| scenes.get(scene_idx))
        .and_then(|s| s.get("nodes"))
        .and_then(serde_json::Value::as_array)
    {
        for n in root_nodes {
            if let Some(ni) = n.as_u64().and_then(|v| usize::try_from(v).ok()) {
                walk_gltf_node(doc, buffers, ni, Mat3x4::IDENTITY, 0, &mut builder);
            }
        }
    }

    if builder.tris.is_empty() {
        for mi in 0..mesh_count {
            emit_gltf_mesh(doc, buffers, mi, Mat3x4::IDENTITY, &mut builder);
        }
    }

    if builder.tris.is_empty() {
        return Err(MeshError::EmptyMesh);
    }
    Ok(builder)
}
