//! STEP (ISO 10303-21) import: B-rep bodies tessellated in pure Rust with monstertruck.
//!
//! Every manifold solid / surface model is tessellated once and then placed at each of its
//! assembly instances (`NEXT_ASSEMBLY_USAGE_OCCURRENCE` transforms). Bodies the assembly walk
//! does not reach are kept at their own coordinates, so nothing silently disappears.

use std::collections::{HashMap, HashSet};
use std::panic::{self, AssertUnwindSafe};

use monstertruck_io::step::load::Table;
use monstertruck_io::step::load::step_geometry::{Curve3D, ElementarySurface, Surface};
use monstertruck_meshing::prelude::*;
use monstertruck_topology::compress::{CompressedEdgeIndex, CompressedShell};

use crate::mesh::{MeshBuilder, MeshError, Vec3};

const ENGINE: &str = "monstertruck";
/// Chordal tolerance as a fraction of the model's bounding-box diagonal.
const RELATIVE_TOLERANCE: f64 = 1e-3;
/// Re-tessellate coarser while the result is above this, rather than dropping triangles.
const TRIANGLE_BUDGET: usize = 300_000;
const COARSEN_FACTOR: f64 = 3.0;
const MAX_COARSEN_STEPS: usize = 2;
const MAX_ASSEMBLY_DEPTH: usize = 32;
const MAX_INSTANCES: usize = 50_000;

type StepShell = CompressedShell<Point3, Curve3D, Surface>;

/// A tessellatable STEP entity, by its `#id`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
enum Body {
    Solid(u64),
    SurfaceModel(u64),
    Shell(u64),
}

/// One placement of a body in world coordinates.
struct Instance {
    body: Body,
    matrix: Matrix4,
}

/// Command-line flag that turns the proxy binary into a one-shot STEP tessellation worker.
pub const WORKER_FLAG: &str = "--step-mesh-worker";

/// Worker entry point: tessellates the STEP file at `path` and writes the mesh metadata JSON,
/// a newline, then the interleaved vertex bytes to stdout. Runs in its own process so the proxy
/// can kill a tessellation that never finishes and keep monstertruck's stderr noise out of its
/// logs.
#[must_use]
pub fn worker_main(path: &std::ffi::OsStr) -> std::process::ExitCode {
    use std::io::Write as _;
    use std::process::ExitCode;

    let Ok(data) = std::fs::read(path) else {
        return ExitCode::from(2);
    };
    let parsed = match crate::mesh::parse_mesh(
        crate::mesh::MeshFormat::Step,
        &data,
        std::path::Path::new(path),
    ) {
        Ok(parsed) => parsed,
        Err(err) => {
            eprintln!("{err}");
            return ExitCode::from(3);
        }
    };
    let Ok(meta) = serde_json::to_vec(&parsed.meta) else {
        return ExitCode::from(4);
    };
    let mut out = std::io::stdout().lock();
    let written = out
        .write_all(&meta)
        .and_then(|()| out.write_all(b"\n"))
        .and_then(|()| out.write_all(&parsed.vertex_bytes))
        .and_then(|()| out.flush());
    if written.is_ok() {
        ExitCode::SUCCESS
    } else {
        ExitCode::from(5)
    }
}

/// Splits worker output into `(meta_json, vertex_bytes)`, checking the vertex stride.
#[must_use]
pub fn split_worker_output(stdout: &[u8]) -> Option<(&str, &[u8])> {
    const TRI_BYTES: usize = 3 * 6 * 4;
    let newline = stdout.iter().position(|&b| b == b'\n')?;
    let meta = std::str::from_utf8(stdout.get(..newline)?).ok()?;
    let body = stdout.get(newline + 1..)?;
    (meta.starts_with('{') && !body.is_empty() && body.len() % TRI_BYTES == 0)
        .then_some((meta, body))
}

/// Parses and tessellates a STEP file.
///
/// # Errors
/// The file isn't parseable STEP, holds no B-rep bodies, or tessellates to nothing.
pub fn parse_step(data: &[u8]) -> Result<MeshBuilder, MeshError> {
    let unit = length_unit(&String::from_utf8_lossy(data));
    match load_bodies(data) {
        Ok(loaded) => tessellate_scene(&loaded, unit),
        // Some exporters write `$` for required entity labels, which the strict reader
        // refuses; retry once with empty labels before giving up.
        Err(first) => match fill_missing_labels(data) {
            Some(fixed) => tessellate_scene(&load_bodies(&fixed)?, unit),
            None => Err(first),
        },
    }
}

struct LoadedBodies {
    instances: Vec<Instance>,
    shells: HashMap<Body, Vec<StepShell>>,
    diagonal: f64,
}

fn load_bodies(data: &[u8]) -> Result<LoadedBodies, MeshError> {
    let table = Table::from_step_bytes(data).map_err(|e| MeshError::Step(e.to_string()))?;
    let instances = collect_instances(&table);
    if instances.is_empty() {
        return Err(MeshError::Step("no B-rep bodies in file".to_owned()));
    }
    let mut shells: HashMap<Body, Vec<StepShell>> = HashMap::new();
    for inst in &instances {
        if !shells.contains_key(&inst.body)
            && let Some(converted) = guarded(|| convert_body(&table, inst.body))
        {
            shells.insert(inst.body, converted);
        }
    }
    let diagonal = world_diagonal(&instances, &shells)
        .ok_or_else(|| MeshError::Step("no B-rep body could be read".to_owned()))?;
    Ok(LoadedBodies {
        instances,
        shells,
        diagonal,
    })
}

/// Rewrites `=ENTITY($,` to `=ENTITY('',` in simple records; `None` if nothing changed.
fn fill_missing_labels(data: &[u8]) -> Option<Vec<u8>> {
    const NEEDLE: &[u8] = b"($,";
    let mut out = Vec::with_capacity(data.len() + data.len() / 64);
    let mut last = 0usize;
    let mut changed = false;
    let mut at = 0usize;
    while let Some(found) = data
        .get(at..)
        .and_then(|rest| rest.windows(NEEDLE.len()).position(|w| w == NEEDLE))
    {
        let open = at + found;
        let head = data.get(..open).unwrap_or_default();
        let ident_len = head
            .iter()
            .rev()
            .take_while(|b| b.is_ascii_uppercase() || b.is_ascii_digit() || **b == b'_')
            .count();
        let before_ident = head.get(..open - ident_len).unwrap_or_default();
        let is_simple_record = ident_len > 0
            && before_ident.trim_ascii_end().ends_with(b"=")
            && head.get(open - ident_len..) != Some(b"SI_UNIT".as_slice());
        if is_simple_record {
            out.extend_from_slice(data.get(last..=open).unwrap_or_default());
            out.extend_from_slice(b"''");
            last = open + 2;
            changed = true;
        }
        at = open + NEEDLE.len();
    }
    if !changed {
        return None;
    }
    out.extend_from_slice(data.get(last..).unwrap_or_default());
    Some(out)
}

fn tessellate_scene(loaded: &LoadedBodies, unit: &str) -> Result<MeshBuilder, MeshError> {
    let LoadedBodies {
        instances,
        shells,
        diagonal,
    } = loaded;
    let mut tolerance = (diagonal * RELATIVE_TOLERANCE).max(1e-6);
    for _ in 0..MAX_COARSEN_STEPS {
        let builder = tessellate(instances, shells, tolerance, unit);
        if builder.triangle_count() <= TRIANGLE_BUDGET {
            return finish(builder);
        }
        tolerance *= COARSEN_FACTOR;
    }
    finish(tessellate(instances, shells, tolerance, unit))
}

fn finish(builder: MeshBuilder) -> Result<MeshBuilder, MeshError> {
    if builder.triangle_count() == 0 {
        Err(MeshError::EmptyMesh)
    } else {
        Ok(builder)
    }
}

/// Runs monstertruck code that may panic on malformed geometry; a panic skips that body.
fn guarded<T>(f: impl FnOnce() -> Option<T>) -> Option<T> {
    panic::catch_unwind(AssertUnwindSafe(f)).ok().flatten()
}

fn convert_body(table: &Table, body: Body) -> Option<Vec<StepShell>> {
    match body {
        Body::Solid(id) => table
            .to_compressed_solid(table.manifold_solid_brep.get(&id)?)
            .ok()
            .map(|solid| solid.boundaries),
        Body::SurfaceModel(id) => table
            .to_compressed_shells(table.shell_based_surface_model.get(&id)?)
            .ok(),
        Body::Shell(id) => table
            .to_compressed_shell(table.shell.get(&id)?)
            .ok()
            .map(|shell| vec![shell]),
    }
}

fn body_of_item(table: &Table, id: u64) -> Option<Body> {
    if table.manifold_solid_brep.contains_key(&id) {
        Some(Body::Solid(id))
    } else if table.shell_based_surface_model.contains_key(&id) {
        Some(Body::SurfaceModel(id))
    } else {
        None
    }
}

/// Walks the product structure from its roots, accumulating placement matrices.
fn collect_instances(table: &Table) -> Vec<Instance> {
    let mut instances = Vec::new();
    let mut placed = HashSet::new();
    if let Ok(assembly) = table.step_assy() {
        let mut stack: Vec<(usize, _, Matrix4)> = assembly
            .all_nodes()
            .filter(|node| node.is_top())
            .map(|node| (0, node.index(), Matrix4::identity()))
            .collect();
        while let Some((depth, index, matrix)) = stack.pop() {
            if instances.len() >= MAX_INSTANCES {
                break;
            }
            let node = assembly.node(index);
            let mut bodies: Vec<Body> = node
                .shape()
                .iter()
                .filter_map(|&id| body_of_item(table, id))
                .collect();
            if let Some(rep) = table.shape_representation_of_node(node.entity()) {
                bodies.extend(
                    table
                        .solids_via_shape_relationship(rep)
                        .0
                        .into_iter()
                        .map(Body::Solid),
                );
            }
            for body in bodies {
                placed.insert(body);
                instances.push(Instance { body, matrix });
            }
            if depth >= MAX_ASSEMBLY_DEPTH {
                continue;
            }
            for edge in node.edges() {
                let Ok(local) = Matrix4::try_from(edge.matrix()) else {
                    continue;
                };
                stack.push((depth + 1, edge.nodes().1, matrix * local));
            }
        }
    }

    let mut loose: Vec<Body> = table
        .manifold_solid_brep
        .keys()
        .map(|&id| Body::Solid(id))
        .chain(
            table
                .shell_based_surface_model
                .keys()
                .map(|&id| Body::SurfaceModel(id)),
        )
        .filter(|body| !placed.contains(body))
        .collect();
    if instances.is_empty() && loose.is_empty() {
        loose.extend(table.shell.keys().map(|&id| Body::Shell(id)));
    }
    loose.sort_unstable_by_key(|body| match *body {
        Body::Solid(id) | Body::SurfaceModel(id) | Body::Shell(id) => id,
    });
    instances.extend(loose.into_iter().map(|body| Instance {
        body,
        matrix: Matrix4::identity(),
    }));
    instances
}

fn world_diagonal(instances: &[Instance], shells: &HashMap<Body, Vec<StepShell>>) -> Option<f64> {
    let mut lo = Point3::new(f64::INFINITY, f64::INFINITY, f64::INFINITY);
    let mut hi = Point3::new(f64::NEG_INFINITY, f64::NEG_INFINITY, f64::NEG_INFINITY);
    let mut any = false;
    for inst in instances {
        for shell in shells.get(&inst.body).into_iter().flatten() {
            for &p in &shell.vertices {
                let q = inst.matrix.transform_point(p);
                if q.x.is_finite() && q.y.is_finite() && q.z.is_finite() {
                    lo = Point3::new(lo.x.min(q.x), lo.y.min(q.y), lo.z.min(q.z));
                    hi = Point3::new(hi.x.max(q.x), hi.y.max(q.y), hi.z.max(q.z));
                    any = true;
                }
            }
        }
    }
    let diagonal = (hi - lo).magnitude();
    (any && diagonal.is_finite() && diagonal > 0.0).then_some(diagonal)
}

/// Axis-aligned bounds accumulated from points.
#[derive(Clone, Copy)]
struct Bounds {
    lo: Point3,
    hi: Point3,
}

impl Bounds {
    const EMPTY: Self = Self {
        lo: Point3::new(f64::INFINITY, f64::INFINITY, f64::INFINITY),
        hi: Point3::new(f64::NEG_INFINITY, f64::NEG_INFINITY, f64::NEG_INFINITY),
    };

    fn add(&mut self, p: Point3) {
        if p.x.is_finite() && p.y.is_finite() && p.z.is_finite() {
            self.lo = Point3::new(self.lo.x.min(p.x), self.lo.y.min(p.y), self.lo.z.min(p.z));
            self.hi = Point3::new(self.hi.x.max(p.x), self.hi.y.max(p.y), self.hi.z.max(p.z));
        }
    }

    /// `None` while empty.
    fn diagonal(&self) -> Option<f64> {
        (self.lo.x <= self.hi.x).then(|| (self.hi - self.lo).magnitude())
    }
}

/// When a trim fails the tessellator meshes the surface's whole (often huge) parameter range.
/// A face mesh this many times larger than its own boundary loops is treated as untrimmed...
const UNTRIMMED_FACE_RATIO: f64 = 3.0;
/// ...except on spheres and tori, which can legitimately dwarf a small boundary (a ball with a
/// drilled hole); those only have to stay within this multiple of all the shell's edges.
const UNTRIMMED_CLOSED_SURFACE_RATIO: f64 = 20.0;

type MeshedShell = CompressedShell<Point3, PolylineCurve<Point3>, Option<PolygonMesh>>;

const fn is_closed_surface(surface: &Surface) -> bool {
    matches!(
        surface,
        Surface::ElementarySurface(
            ElementarySurface::Sphere(_) | ElementarySurface::ToroidalSurface(_)
        )
    )
}

fn edge_bounds<'a>(
    meshed: &MeshedShell,
    edges: impl IntoIterator<Item = &'a CompressedEdgeIndex>,
) -> Bounds {
    let mut b = Bounds::EMPTY;
    for idx in edges {
        if let Some(edge) = meshed.edges.get(idx.index) {
            edge.curve.0.iter().for_each(|&p| b.add(p));
        }
    }
    b
}

/// Tessellates one shell and drops faces that came out untrimmed.
fn mesh_shell(shell: &StepShell, tolerance: f64) -> Option<MeshedShell> {
    // `robust_triangulation` never returns on some real-world files; the plain tessellator
    // handles everything in the test corpus.
    let mut meshed = guarded(|| Some(shell.triangulation(tolerance)))?;
    let mut all_edges = Bounds::EMPTY;
    for edge in &meshed.edges {
        edge.curve.0.iter().for_each(|&p| all_edges.add(p));
    }
    let shell_limit = all_edges
        .diagonal()
        .map(|d| d * UNTRIMMED_CLOSED_SURFACE_RATIO + tolerance * 10.0);
    // Triangulation maps faces one to one; without that, only the shell-wide limit applies.
    let aligned = meshed.faces.len() == shell.faces.len();
    let limits: Vec<Option<f64>> = meshed
        .faces
        .iter()
        .zip(shell.faces.iter().map(Some).chain(std::iter::repeat(None)))
        .map(|(face, source)| match source {
            Some(src) if aligned && !is_closed_surface(&src.surface) => {
                edge_bounds(&meshed, face.boundaries.iter().flatten())
                    .diagonal()
                    .map(|d| d * UNTRIMMED_FACE_RATIO + tolerance * 10.0)
                    .or(shell_limit)
            }
            _ => shell_limit,
        })
        .collect();
    for (face, limit) in meshed.faces.iter_mut().zip(limits) {
        let Some(limit) = limit else { continue };
        let too_big = face.surface.as_ref().is_some_and(|mesh| {
            let mut b = Bounds::EMPTY;
            mesh.positions().iter().for_each(|&p| b.add(p));
            b.diagonal().is_some_and(|d| d > limit)
        });
        if too_big {
            face.surface = None;
        }
    }
    Some(meshed)
}

fn shell_triangles(shell: &MeshedShell) -> usize {
    shell
        .faces
        .iter()
        .filter_map(|face| face.surface.as_ref())
        .map(|mesh| mesh.faces().triangle_iter().len())
        .sum()
}

fn tessellate(
    instances: &[Instance],
    shells: &HashMap<Body, Vec<StepShell>>,
    tolerance: f64,
    unit: &str,
) -> MeshBuilder {
    let meshes: HashMap<Body, Vec<MeshedShell>> = shells
        .iter()
        .map(|(&body, body_shells)| {
            let meshed = body_shells
                .iter()
                .filter_map(|shell| mesh_shell(shell, tolerance))
                .collect();
            (body, meshed)
        })
        .collect();

    let mut builder = MeshBuilder::new(unit);
    builder.engine = Some(ENGINE);
    builder.reserve(
        instances
            .iter()
            .filter_map(|inst| meshes.get(&inst.body))
            .flatten()
            .map(shell_triangles)
            .sum(),
    );
    let mut parts = 0usize;
    for inst in instances {
        let Some(body_shells) = meshes.get(&inst.body) else {
            continue;
        };
        let before = builder.triangle_count();
        for face in body_shells.iter().flat_map(|shell| &shell.faces) {
            if let Some(mesh) = &face.surface {
                push_mesh(&mut builder, mesh, &inst.matrix, !face.orientation);
            }
        }
        if builder.triangle_count() > before {
            parts += 1;
        }
    }
    builder.parts = parts.max(1);
    builder
}

#[allow(
    clippy::cast_possible_truncation,
    reason = "the vertex buffer is f32; STEP coordinates fit comfortably"
)]
const fn to_vec3(x: f64, y: f64, z: f64) -> Vec3 {
    Vec3::new(x as f32, y as f32, z as f32)
}

/// Appends `mesh` placed by `matrix`; `flip` reverses winding and normals (reversed faces).
fn push_mesh(builder: &mut MeshBuilder, mesh: &PolygonMesh, matrix: &Matrix4, flip: bool) {
    let positions = mesh.positions();
    let normals = mesh.normals();
    let sign = if flip { -1.0 } else { 1.0 };
    let point = |v: &StandardVertex| {
        positions.get(v.pos).map(|p| {
            let q = matrix.transform_point(p);
            to_vec3(q.x, q.y, q.z)
        })
    };
    let normal = |v: &StandardVertex| {
        v.nor.and_then(|i| normals.get(i)).and_then(|n| {
            let m = matrix.transform_vector(n) * sign;
            let len = m.magnitude();
            (len.is_finite() && len > 1e-12).then(|| to_vec3(m.x / len, m.y / len, m.z / len))
        })
    };
    for [a, b, c] in mesh.faces().triangle_iter() {
        let [a, b, c] = if flip { [c, b, a] } else { [a, b, c] };
        let (Some(p0), Some(p1), Some(p2)) = (point(&a), point(&b), point(&c)) else {
            continue;
        };
        match (normal(&a), normal(&b), normal(&c)) {
            (Some(n0), Some(n1), Some(n2)) => builder.push_tri(p0, p1, p2, n0, n1, n2),
            _ => builder.push_flat_tri(p0, p1, p2),
        }
    }
}

/// The `LENGTH_UNIT` the file's `GLOBAL_UNIT_ASSIGNED_CONTEXT` points at; `mm` if absent.
fn length_unit(text: &str) -> &'static str {
    let Some(start) = text.find("GLOBAL_UNIT_ASSIGNED_CONTEXT") else {
        return "mm";
    };
    let refs = text
        .get(start..)
        .and_then(|rest| rest.split_once(')'))
        .map_or("", |(head, _)| head);
    refs.split('#')
        .skip(1)
        .filter_map(|tok| {
            let digits: &str = tok
                .split(|c: char| !c.is_ascii_digit())
                .next()
                .unwrap_or_default();
            entity_text(text, digits)
        })
        .find(|body| body.contains("LENGTH_UNIT"))
        .map_or("mm", unit_of_entity)
}

/// The text of `#id=...;`, where `#id` begins a record (start of a line, optional spaces).
fn entity_text<'a>(text: &'a str, id: &str) -> Option<&'a str> {
    if id.is_empty() {
        return None;
    }
    let needle = format!("#{id}");
    text.match_indices(&needle).find_map(|(at, _)| {
        let line_start = at == 0 || text.get(..at)?.ends_with('\n');
        let rest = text.get(at + needle.len()..)?;
        let after = rest.trim_start_matches([' ', '\t']);
        if !line_start || !after.starts_with('=') {
            return None;
        }
        after.split_once(';').map(|(body, _)| body)
    })
}

fn unit_of_entity(body: &str) -> &'static str {
    let upper = body.to_ascii_uppercase();
    if let Some(at) = upper.find("CONVERSION_BASED_UNIT") {
        let name = upper
            .get(at..)
            .and_then(|rest| rest.split('\'').nth(1))
            .unwrap_or_default();
        return match name.trim() {
            "INCH" | "INCHES" => "in",
            "FOOT" | "FEET" => "ft",
            "MIL" | "THOU" => "mil",
            _ => "units",
        };
    }
    let Some(at) = upper.find("SI_UNIT") else {
        return "mm";
    };
    let prefix = upper
        .get(at..)
        .and_then(|rest| rest.split_once('('))
        .and_then(|(_, args)| args.split(',').next())
        .map_or("", str::trim);
    match prefix {
        ".MILLI." => "mm",
        ".CENTI." => "cm",
        ".DECI." => "dm",
        ".MICRO." => "µm",
        ".NANO." => "nm",
        ".KILO." => "km",
        _ => "m",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A folder of real STEP files for the corpus tests, from `STEP_CORPUS_DIR`; they skip without it.
    fn corpus_dir() -> String {
        std::env::var("STEP_CORPUS_DIR").unwrap_or_default()
    }

    #[test]
    fn units_from_global_context() {
        let mm = "#1=(GEOMETRIC_REPRESENTATION_CONTEXT(3) GLOBAL_UNIT_ASSIGNED_CONTEXT((#2,#3)) REPRESENTATION_CONTEXT('',''));\n#2=( LENGTH_UNIT() NAMED_UNIT(*) SI_UNIT(.MILLI.,.METRE.) );\n#3=(NAMED_UNIT(*) PLANE_ANGLE_UNIT() SI_UNIT($,.RADIAN.));\n";
        assert_eq!(length_unit(mm), "mm");
        let cm = mm.replace(".MILLI.", ".CENTI.");
        assert_eq!(length_unit(&cm), "cm");
        let m = mm.replace(".MILLI.", "$");
        assert_eq!(length_unit(&m), "m");
        let inch = "#1=(GLOBAL_UNIT_ASSIGNED_CONTEXT((#20)));\n#20 = ( CONVERSION_BASED_UNIT('INCH',#21) LENGTH_UNIT() NAMED_UNIT(#22) );\n";
        assert_eq!(length_unit(inch), "in");
        assert_eq!(length_unit("no units here"), "mm");
    }

    #[test]
    fn missing_labels_are_filled_in_simple_records_only() {
        let src = b"#1=ADVANCED_FACE($,(#2),#3,.T.);\n#4 = VERTEX_POINT($,#5);\n#6=(LENGTH_UNIT() NAMED_UNIT(*) SI_UNIT($,.METRE.));\n#7=SI_UNIT($,.METRE.);\n#8=LINE('x',#9,#10);\n";
        let fixed = fill_missing_labels(src);
        assert_eq!(
            fixed.as_deref(),
            Some(b"#1=ADVANCED_FACE('',(#2),#3,.T.);\n#4 = VERTEX_POINT('',#5);\n#6=(LENGTH_UNIT() NAMED_UNIT(*) SI_UNIT($,.METRE.));\n#7=SI_UNIT($,.METRE.);\n#8=LINE('x',#9,#10);\n".as_slice())
        );
        assert_eq!(fill_missing_labels(b"#8=LINE('x',#9,#10);"), None);
    }

    #[test]
    fn worker_output_framing() {
        let mut out = b"{\"format\":\"STEP\"}\n".to_vec();
        out.extend_from_slice(&[0u8; 72]);
        assert_eq!(
            split_worker_output(&out),
            Some(("{\"format\":\"STEP\"}", [0u8; 72].as_slice()))
        );
        out.push(0);
        assert_eq!(split_worker_output(&out), None);
        assert_eq!(split_worker_output(b"{}\n"), None);
        assert_eq!(split_worker_output(b"no newline"), None);
    }

    /// `STEP_PROBE="a.step:b.stp" cargo test --release probe_step_files -- --ignored --nocapture`
    #[test]
    #[ignore = "manual timing probe over local files"]
    fn probe_step_files() {
        let list = std::env::var("STEP_PROBE").unwrap_or_default();
        for path in list.split(':').filter(|p| !p.is_empty()) {
            let Ok(data) = std::fs::read(path) else {
                eprintln!("{path}: unreadable");
                continue;
            };
            let started = std::time::Instant::now();
            let parsed = crate::mesh::parse_mesh(
                crate::mesh::MeshFormat::Step,
                &data,
                std::path::Path::new(path),
            );
            let ms = started.elapsed().as_millis();
            match parsed {
                Ok(m) => eprintln!(
                    "{path}: {ms} ms, {} tris, {} parts, unit {}, dims {:?}",
                    m.meta.triangles, m.meta.parts, m.meta.unit, m.meta.dimensions
                ),
                Err(e) => eprintln!("{path}: {ms} ms, error {e}"),
            }
        }
    }

    #[test]
    fn corpus_step_tessellates() -> Result<(), String> {
        let path = format!("{}/front-1-crescent.step", corpus_dir());
        let Ok(data) = std::fs::read(&path) else {
            eprintln!("skipping: {path} missing");
            return Ok(());
        };
        let parsed = crate::mesh::parse_mesh(
            crate::mesh::MeshFormat::Step,
            &data,
            std::path::Path::new(&path),
        )
        .map_err(|e| e.to_string())?;
        let meta = parsed.meta;
        assert_eq!(meta.format, "STEP");
        assert_eq!(meta.engine, Some(ENGINE));
        assert_eq!(meta.unit, "mm");
        assert!(meta.triangles > 0);
        assert!(meta.parts >= 1);
        let [dx, dy, dz] = meta.dimensions;
        for d in [dx, dy, dz] {
            assert!(d.is_finite() && d > 0.01 && d < 10_000.0, "{:?}", meta.dimensions);
        }
        Ok(())
    }
}
