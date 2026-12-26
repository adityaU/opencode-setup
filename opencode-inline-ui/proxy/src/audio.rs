//! Audio previews: `/_inline-ui/audio/info` (metadata + waveform) and `/_inline-ui/audio/stream`
//! (bytes the desktop app's native player can play, with HTTP range support).
//!
//! Decoding is pure Rust (symphonia) on the blocking pool. Files symphonia can't read (opus, amr,
//! ac3, some caf) are converted to 16-bit WAV with macOS `afconvert` first.

use std::collections::{HashMap, VecDeque};
use std::hash::Hash;
use std::ops::ControlFlow;
use std::path::Path;
use std::sync::{Arc, Mutex, OnceLock, PoisonError};
use std::time::{Duration, UNIX_EPOCH};

use serde::Serialize;
use symphonia::core::codecs::audio::AudioDecoderOptions;
use symphonia::core::errors::Error as SymphoniaError;
use symphonia::core::formats::probe::Hint;
use symphonia::core::formats::{FormatOptions, FormatReader, TrackType};
use symphonia::core::io::{MediaSourceStream, MediaSourceStreamOptions};
use symphonia::core::meta::{MetadataOptions, MetadataRevision, StandardTag};

use crate::preview::{self, PreviewError, TempDirGuard, percent_decode};

const DEFAULT_BINS: u16 = 800;
const MIN_BINS: u16 = 32;
const MAX_BINS: u16 = 4096;
const INFO_CACHE_ENTRIES: usize = 64;
const INFO_CACHE_BYTES: usize = 16 * 1024 * 1024;
const STREAM_CACHE_ENTRIES: usize = 16;
const STREAM_CACHE_BYTES: usize = 256 * 1024 * 1024;
/// Longest transcode kept in memory (about 50 minutes of 44.1 kHz stereo).
const MAX_TRANSCODE_BYTES: usize = 512 * 1024 * 1024;
const AFCONVERT_TIMEOUT: Duration = Duration::from_secs(60);
const AFINFO_TIMEOUT: Duration = Duration::from_secs(10);
const STREAM_CHUNK: usize = 256 * 1024;
const WAV_HEADER_LEN: usize = 44;

// ---------------------------------------------------------------------------------------------
// Query contract
// ---------------------------------------------------------------------------------------------

/// Waveform resolution: always within `32..=4096`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct Bins(u16);

impl Bins {
    fn parse(raw: Option<&str>) -> Result<Self, AudioQueryError> {
        let Some(raw) = raw.map(str::trim) else {
            return Ok(Self(DEFAULT_BINS));
        };
        raw.parse::<u16>()
            .ok()
            .filter(|n| (MIN_BINS..=MAX_BINS).contains(n))
            .map(Self)
            .ok_or(AudioQueryError::InvalidBins)
    }

    const fn get(self) -> usize {
        self.0 as usize
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AudioQueryError {
    MissingPath,
    InvalidBins,
}

impl AudioQueryError {
    #[must_use]
    pub const fn message(self) -> &'static str {
        match self {
            Self::MissingPath => "Missing path parameter\n",
            Self::InvalidBins => "Invalid bins (expected an integer in 32..=4096)\n",
        }
    }
}

/// The file a request points at, before path validation.
#[derive(Debug)]
pub struct AudioTarget {
    pub path: String,
    pub dir: Option<String>,
}

#[derive(Debug)]
pub struct InfoRequest {
    pub target: AudioTarget,
    pub bins: Bins,
}

fn query_value<'a>(query: &'a str, keys: &[&str]) -> Option<&'a str> {
    query
        .split('&')
        .filter_map(|pair| pair.split_once('='))
        .find(|(k, _)| keys.contains(k))
        .map(|(_, v)| v)
}

impl AudioTarget {
    /// # Errors
    /// `path` is missing or blank.
    pub fn parse(query: &str) -> Result<Self, AudioQueryError> {
        let path = query_value(query, &["path"])
            .map(percent_decode)
            .filter(|p| !p.trim().is_empty())
            .ok_or(AudioQueryError::MissingPath)?;
        let dir = query_value(query, &["dir", "directory"]).map(percent_decode);
        Ok(Self { path, dir })
    }
}

/// What the player can take: any container it knows, or only WAV (`format=wav`), as for a browser
/// that can't play the original.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StreamFormat {
    Native,
    Wav,
}

#[derive(Debug)]
pub struct StreamRequest {
    pub target: AudioTarget,
    pub format: StreamFormat,
}

impl StreamRequest {
    /// # Errors
    /// `path` is missing.
    pub fn parse(query: &str) -> Result<Self, AudioQueryError> {
        let format = match query_value(query, &["format"]) {
            Some("wav") => StreamFormat::Wav,
            Some(_) | None => StreamFormat::Native,
        };
        Ok(Self { target: AudioTarget::parse(query)?, format })
    }
}

impl InfoRequest {
    /// # Errors
    /// `path` is missing, or `bins` isn't an integer in `32..=4096`.
    pub fn parse(query: &str) -> Result<Self, AudioQueryError> {
        Ok(Self {
            target: AudioTarget::parse(query)?,
            bins: Bins::parse(query_value(query, &["bins"]))?,
        })
    }
}

/// A satisfiable byte range of a body of known length.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ByteRange {
    Full,
    /// Inclusive bounds with `start <= end < len`.
    Partial { start: u64, end: u64 },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RangeNotSatisfiable;

impl ByteRange {
    /// Parses a `Range` header against a body of `len` bytes (RFC 9110 §14). Malformed or
    /// multi-range headers are ignored (full body); a well-formed range past the end is an error.
    ///
    /// # Errors
    /// The range is well-formed but starts beyond the body, or is an empty suffix.
    pub fn parse(header: Option<&str>, len: u64) -> Result<Self, RangeNotSatisfiable> {
        let Some(spec) = header.and_then(|h| h.trim().strip_prefix("bytes=")) else {
            return Ok(Self::Full);
        };
        if spec.contains(',') {
            return Ok(Self::Full);
        }
        let Some((first, last)) = spec.trim().split_once('-') else {
            return Ok(Self::Full);
        };
        let (first, last) = (first.trim(), last.trim());
        let parse = |s: &str| {
            (!s.is_empty() && s.bytes().all(|b| b.is_ascii_digit()))
                .then(|| s.parse::<u64>().ok())
                .flatten()
        };
        let (start, end) = match (parse(first), parse(last)) {
            (Some(start), Some(end)) if start <= end => (start, end.min(len.saturating_sub(1))),
            (Some(start), None) if last.is_empty() => (start, len.saturating_sub(1)),
            (None, Some(suffix)) if first.is_empty() => {
                if suffix == 0 {
                    return Err(RangeNotSatisfiable);
                }
                (len.saturating_sub(suffix), len.saturating_sub(1))
            }
            _ => return Ok(Self::Full),
        };
        if start >= len {
            return Err(RangeNotSatisfiable);
        }
        // `bytes=0-` stays a 206: players probe range support with it.
        Ok(Self::Partial { start, end })
    }

    #[must_use]
    pub const fn length(self, total: u64) -> u64 {
        match self {
            Self::Full => total,
            Self::Partial { start, end } => end - start + 1,
        }
    }

    #[must_use]
    pub const fn start(self) -> u64 {
        match self {
            Self::Full => 0,
            Self::Partial { start, .. } => start,
        }
    }
}

// ---------------------------------------------------------------------------------------------
// Caches
// ---------------------------------------------------------------------------------------------

#[derive(Debug, PartialEq, Eq, Hash)]
struct FileKey {
    path: Arc<Path>,
    mtime_nanos: u128,
    size: u64,
}

impl FileKey {
    fn share(&self) -> Self {
        Self {
            path: Arc::clone(&self.path),
            mtime_nanos: self.mtime_nanos,
            size: self.size,
        }
    }
}

#[derive(Debug, PartialEq, Eq, Hash)]
struct InfoKey {
    file: FileKey,
    bins: Bins,
}

trait ShareKey: Eq + Hash {
    fn share(&self) -> Self;
}

impl ShareKey for FileKey {
    fn share(&self) -> Self {
        Self::share(self)
    }
}

impl ShareKey for InfoKey {
    fn share(&self) -> Self {
        Self {
            file: self.file.share(),
            bins: self.bins,
        }
    }
}

/// Byte-bounded LRU of immutable blobs.
struct BlobLru<K> {
    entries: HashMap<K, Arc<[u8]>>,
    order: VecDeque<K>,
    total: usize,
    max_entries: usize,
    max_bytes: usize,
}

impl<K: ShareKey> BlobLru<K> {
    fn new(max_entries: usize, max_bytes: usize) -> Self {
        Self {
            entries: HashMap::new(),
            order: VecDeque::new(),
            total: 0,
            max_entries,
            max_bytes,
        }
    }

    fn get(&mut self, key: &K) -> Option<Arc<[u8]>> {
        let hit = self.entries.get(key).map(Arc::clone)?;
        if let Some(pos) = self.order.iter().position(|k| k == key)
            && let Some(k) = self.order.remove(pos)
        {
            self.order.push_back(k);
        }
        Some(hit)
    }

    fn insert(&mut self, key: K, value: Arc<[u8]>) {
        let size = value.len();
        if size > self.max_bytes / 2 || self.entries.contains_key(&key) {
            return;
        }
        while self.entries.len() >= self.max_entries || self.total + size > self.max_bytes {
            let Some(oldest) = self.order.pop_front() else {
                break;
            };
            if let Some(removed) = self.entries.remove(&oldest) {
                self.total = self.total.saturating_sub(removed.len());
            }
        }
        self.total += size;
        self.order.push_back(key.share());
        self.entries.insert(key, value);
    }
}

fn info_cache() -> &'static Mutex<BlobLru<InfoKey>> {
    static CACHE: OnceLock<Mutex<BlobLru<InfoKey>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(BlobLru::new(INFO_CACHE_ENTRIES, INFO_CACHE_BYTES)))
}

fn stream_cache() -> &'static Mutex<BlobLru<FileKey>> {
    static CACHE: OnceLock<Mutex<BlobLru<FileKey>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(BlobLru::new(STREAM_CACHE_ENTRIES, STREAM_CACHE_BYTES)))
}

// ---------------------------------------------------------------------------------------------
// Waveform binning
// ---------------------------------------------------------------------------------------------

#[derive(Debug, Clone, Copy)]
struct BinAcc {
    min: f32,
    max: f32,
    sum_sq: f64,
    count: u64,
}

impl BinAcc {
    const EMPTY: Self = Self {
        min: f32::INFINITY,
        max: f32::NEG_INFINITY,
        sum_sq: 0.0,
        count: 0,
    };

    fn push(&mut self, s: f32) {
        self.min = self.min.min(s);
        self.max = self.max.max(s);
        self.sum_sq += f64::from(s) * f64::from(s);
        self.count += 1;
    }

    const fn merge(self, other: Self) -> Self {
        Self {
            min: self.min.min(other.min),
            max: self.max.max(other.max),
            sum_sq: self.sum_sq + other.sum_sq,
            count: self.count + other.count,
        }
    }
}

/// Streaming min/max/RMS binning for audio of unknown length: fixed-span fine bins that merge
/// pairwise (doubling the span) whenever they fill, so memory stays `O(bins)`.
struct Binner {
    fine: Vec<BinAcc>,
    capacity: usize,
    span: u64,
    current: BinAcc,
}

impl Binner {
    fn new(bins: Bins) -> Self {
        let capacity = bins.get() * 8;
        Self {
            fine: Vec::with_capacity(capacity),
            capacity,
            span: 1,
            current: BinAcc::EMPTY,
        }
    }

    fn push(&mut self, sample: f32) {
        self.current.push(if sample.is_finite() { sample } else { 0.0 });
        if self.current.count >= self.span {
            self.fine.push(self.current);
            self.current = BinAcc::EMPTY;
            if self.fine.len() >= self.capacity {
                self.fine = self
                    .fine
                    .chunks(2)
                    .map(|pair| pair.iter().fold(BinAcc::EMPTY, |a, &b| a.merge(b)))
                    .collect();
                self.span *= 2;
            }
        }
    }

    fn finish(mut self, bins: Bins) -> (Vec<[f32; 2]>, Vec<f32>) {
        if self.current.count > 0 {
            self.fine.push(self.current);
        }
        let n = self.fine.len();
        let out = bins.get();
        let mut peaks = Vec::with_capacity(out);
        let mut rms = Vec::with_capacity(out);
        for j in 0..out {
            let lo = j * n / out;
            let hi = ((j + 1) * n / out).max(lo + 1).min(n);
            let acc = self
                .fine
                .get(lo..hi)
                .unwrap_or_default()
                .iter()
                .fold(BinAcc::EMPTY, |a, &b| a.merge(b));
            if acc.count == 0 {
                peaks.push([0.0, 0.0]);
                rms.push(0.0);
                continue;
            }
            peaks.push([round4(acc.min.clamp(-1.0, 1.0)), round4(acc.max.clamp(-1.0, 1.0))]);
            #[allow(clippy::cast_precision_loss, reason = "sample counts are far below 2^52")]
            let mean_sq = acc.sum_sq / acc.count as f64;
            #[allow(clippy::cast_possible_truncation, reason = "RMS of -1..1 samples fits f32")]
            rms.push(round4((mean_sq.sqrt() as f32).clamp(0.0, 1.0)));
        }
        (peaks, rms)
    }
}

fn round4(v: f32) -> f32 {
    (v * 10_000.0).round() / 10_000.0
}

// ---------------------------------------------------------------------------------------------
// Decoding
// ---------------------------------------------------------------------------------------------

#[derive(Debug, Default)]
struct Tags {
    title: Option<String>,
    artist: Option<String>,
    album: Option<String>,
}

impl Tags {
    fn absorb(&mut self, rev: &MetadataRevision) {
        let tags = rev
            .media
            .tags
            .iter()
            .chain(rev.per_track.iter().flat_map(|t| t.metadata.tags.iter()));
        for tag in tags {
            let (slot, value) = match &tag.std {
                Some(StandardTag::TrackTitle(v)) => (&mut self.title, v),
                Some(StandardTag::Artist(v)) => (&mut self.artist, v),
                Some(StandardTag::Album(v)) => (&mut self.album, v),
                _ => continue,
            };
            let value = value.trim();
            if slot.is_none() && !value.is_empty() {
                *slot = Some(value.to_owned());
            }
        }
    }

    fn absorb_all(&mut self, reader: &mut dyn FormatReader) {
        let mut log = reader.metadata();
        while let Some(rev) = log.pop() {
            self.absorb(&rev);
        }
        if let Some(rev) = log.current() {
            self.absorb(rev);
        }
    }
}

#[derive(Debug)]
struct Decoded {
    codec: &'static str,
    sample_rate: u32,
    channels: u16,
    bits_per_sample: Option<u32>,
    frames: u64,
    tags: Tags,
}

#[derive(Debug)]
enum DecodeFailure {
    /// symphonia can't open or decode this file; worth trying `afconvert`.
    Unsupported,
    /// The sink refused more data (transcode size cap).
    Aborted,
}

fn open_reader(path: &Path, ext: &str) -> Option<Box<dyn FormatReader>> {
    let file = std::fs::File::open(path).ok()?;
    let mss = MediaSourceStream::new(Box::new(file), MediaSourceStreamOptions::default());
    let mut hint = Hint::new();
    if !ext.is_empty() {
        hint.with_extension(ext);
    }
    symphonia::default::get_probe()
        .probe(&hint, mss, FormatOptions::default(), MetadataOptions::default())
        .ok()
}

/// Tags of a file whose container symphonia reads but whose codec it can't (Ogg Opus).
fn container_tags(path: &Path, ext: &str) -> Tags {
    let mut tags = Tags::default();
    if let Some(mut reader) = open_reader(path, ext) {
        tags.absorb_all(reader.as_mut());
    }
    tags
}

/// Decodes the default audio track, handing each buffer to `sink` as interleaved f32 samples.
fn decode_file(
    path: &Path,
    ext: &str,
    mut sink: impl FnMut(&[f32], u16, u32) -> ControlFlow<()>,
) -> Result<Decoded, DecodeFailure> {
    let mut reader = open_reader(path, ext).ok_or(DecodeFailure::Unsupported)?;

    let (track_id, mut decoder, params_rate, bits_per_sample, container_frames) = {
        let track = reader
            .default_track(TrackType::Audio)
            .ok_or(DecodeFailure::Unsupported)?;
        let params = track
            .codec_params
            .as_ref()
            .and_then(|p| p.audio())
            .ok_or(DecodeFailure::Unsupported)?;
        let decoder = symphonia::default::get_codecs()
            .make_audio_decoder(params, &AudioDecoderOptions::default())
            .map_err(|_| DecodeFailure::Unsupported)?;
        (
            track.id,
            decoder,
            params.sample_rate,
            params.bits_per_sample.filter(|&b| b > 0),
            track.num_frames,
        )
    };

    let mut tags = Tags::default();
    tags.absorb_all(reader.as_mut());

    let mut scratch: Vec<f32> = Vec::new();
    let mut frames = 0u64;
    let mut rate = params_rate.unwrap_or(0);
    let mut channels = 0u16;
    while let Ok(Some(packet)) = reader.next_packet() {
        if packet.track_id != track_id {
            continue;
        }
        let buf = match decoder.decode(&packet) {
            Ok(buf) => buf,
            Err(SymphoniaError::DecodeError(_) | SymphoniaError::IoError(_)) => continue,
            Err(_) => break,
        };
        let spec = buf.spec();
        let ch = u16::try_from(spec.channels().count()).unwrap_or(0);
        if ch == 0 || buf.frames() == 0 {
            continue;
        }
        rate = spec.rate();
        channels = ch;
        buf.copy_to_vec_interleaved(&mut scratch);
        frames += u64::try_from(buf.frames()).unwrap_or(0);
        if sink(&scratch, ch, rate).is_break() {
            return Err(DecodeFailure::Aborted);
        }
    }
    tags.absorb_all(reader.as_mut());

    if frames == 0 || rate == 0 || channels == 0 {
        return Err(DecodeFailure::Unsupported);
    }
    // Decoders without gapless support (AAC) also emit encoder priming and padding. MP4 gapless
    // metadata, else the container's frame count, is the truth when it roughly agrees.
    let gapless = matches!(ext, "m4a" | "m4b" | "m4r" | "mp4" | "m4p")
        .then(|| mp4_playable_frames(path, rate))
        .flatten();
    let playable = gapless
        .or(container_frames)
        .filter(|&n| n > 0 && n.abs_diff(frames) <= frames / 10)
        .unwrap_or(frames);
    Ok(Decoded {
        codec: decoder.codec_info().short_name,
        sample_rate: rate,
        channels,
        bits_per_sample,
        frames: playable,
        tags,
    })
}

// ---------------------------------------------------------------------------------------------
// MP4 gapless metadata (symphonia's MP4 reader ignores it)
// ---------------------------------------------------------------------------------------------

/// How much of each end of an MP4 file to scan for `moov` metadata.
const MP4_SCAN_BYTES: u64 = 2 * 1024 * 1024;

/// Playable frame count from Apple's `iTunSMPB` tag or the first audio edit list (`elst`).
fn mp4_playable_frames(path: &Path, sample_rate: u32) -> Option<u64> {
    use std::io::{Read as _, Seek as _, SeekFrom};
    let mut file = std::fs::File::open(path).ok()?;
    let len = file.metadata().ok()?.len();
    let mut bytes = Vec::new();
    if len <= MP4_SCAN_BYTES * 2 {
        file.read_to_end(&mut bytes).ok()?;
    } else {
        file.by_ref().take(MP4_SCAN_BYTES).read_to_end(&mut bytes).ok()?;
        file.seek(SeekFrom::End(-i64::try_from(MP4_SCAN_BYTES).ok()?)).ok()?;
        file.read_to_end(&mut bytes).ok()?;
    }
    itunsmpb_frames(&bytes).or_else(|| elst_frames(&bytes, sample_rate))
}

fn find(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    haystack.windows(needle.len()).position(|w| w == needle)
}

/// `iTunSMPB` = ` 00000000 <delay> <padding> <total frames as 16 hex digits> …`.
fn itunsmpb_frames(bytes: &[u8]) -> Option<u64> {
    let at = find(bytes, b"iTunSMPB")?;
    let window = bytes.get(at..)?.get(..256).unwrap_or_else(|| bytes.get(at..).unwrap_or_default());
    let text = String::from_utf8_lossy(window);
    let is_hex = |t: &&str| !t.is_empty() && t.bytes().all(|b| b.is_ascii_hexdigit());
    let mut tokens = text
        .split(|c: char| !c.is_ascii_hexdigit())
        .filter(is_hex)
        .skip_while(|t| t.len() != 8);
    let (_, _, _, total) = (tokens.next()?, tokens.next()?, tokens.next()?, tokens.next()?);
    u64::from_str_radix(total, 16).ok().filter(|&n| n > 0)
}

fn be_u32(bytes: &[u8], at: usize) -> Option<u32> {
    Some(u32::from_be_bytes(bytes.get(at..at + 4)?.try_into().ok()?))
}

fn be_u64(bytes: &[u8], at: usize) -> Option<u64> {
    Some(u64::from_be_bytes(bytes.get(at..at + 8)?.try_into().ok()?))
}

/// The edit list's segment duration (movie timescale) converted to frames at `sample_rate`.
fn elst_frames(bytes: &[u8], sample_rate: u32) -> Option<u64> {
    let mvhd = find(bytes, b"mvhd")? + 4;
    let timescale = match bytes.get(mvhd)? {
        0 => be_u32(bytes, mvhd + 12)?,
        _ => be_u32(bytes, mvhd + 20)?,
    };
    let elst = find(bytes, b"elst")? + 4;
    let version = *bytes.get(elst)?;
    let count = be_u32(bytes, elst + 4)?;
    let entry_len = if version == 0 { 12 } else { 20 };
    (0..usize::try_from(count).ok()?.min(4)).find_map(|i| {
        let at = elst + 8 + i * entry_len;
        let (segment, media_time) = if version == 0 {
            (u64::from(be_u32(bytes, at)?), i64::from(be_u32(bytes, at + 4)?.cast_signed()))
        } else {
            (be_u64(bytes, at)?, be_u64(bytes, at + 8)?.cast_signed())
        };
        // `media_time == -1` is an empty (delay) edit.
        (media_time >= 0 && segment > 0 && timescale > 0).then(|| {
            u64::try_from(u128::from(segment) * u128::from(sample_rate) / u128::from(timescale))
                .unwrap_or(u64::MAX)
        })
    })
}

// ---------------------------------------------------------------------------------------------
// afconvert fallback
// ---------------------------------------------------------------------------------------------

/// Converts `src` to 16-bit little-endian WAV inside `tmp`, returning the WAV path.
async fn afconvert_to_wav(src: &Path, tmp: &TempDirGuard) -> Option<std::path::PathBuf> {
    let out = tmp.dir.join("audio.wav");
    let args = [
        "-f".to_owned(),
        "WAVE".to_owned(),
        "-d".to_owned(),
        "LEI16".to_owned(),
        src.to_str()?.to_owned(),
        out.to_str()?.to_owned(),
    ];
    preview::run_command_with_timeout_for("/usr/bin/afconvert", &args, AFCONVERT_TIMEOUT).await?;
    tokio::fs::metadata(&out)
        .await
        .ok()
        .filter(|m| m.len() > WAV_HEADER_LEN as u64)
        .map(|_| out)
}

/// The source codec as `afinfo` names it (`opus`, `ac-3`, `ulaw`, `lpcm`, …).
async fn afinfo_codec(src: &Path) -> Option<String> {
    let args = [src.to_str()?.to_owned()];
    let out = preview::run_command_with_timeout_for("/usr/bin/afinfo", &args, AFINFO_TIMEOUT)
        .await?;
    parse_afinfo_codec(&String::from_utf8_lossy(&out.stdout))
}

/// `Data format:     2 ch,  48000 Hz, opus (0x00000000) 0 bits/channel, …` → `opus`.
fn parse_afinfo_codec(text: &str) -> Option<String> {
    let line = text.lines().find_map(|l| l.trim().strip_prefix("Data format:"))?;
    let (_, after_rate) = line.split_once("Hz,")?;
    let codec = after_rate
        .trim()
        .split([' ', '(', ','])
        .next()?
        .trim_start_matches('.');
    (!codec.is_empty()).then(|| codec.to_owned())
}

// ---------------------------------------------------------------------------------------------
// /audio/info
// ---------------------------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Engine {
    Symphonia,
    AfconvertSymphonia,
}

impl Engine {
    const fn label(self) -> &'static str {
        match self {
            Self::Symphonia => "symphonia",
            Self::AfconvertSymphonia => "afconvert+symphonia",
        }
    }
}

#[derive(Debug, Serialize)]
struct AudioInfo<'a> {
    format: &'a str,
    codec: &'a str,
    duration: f64,
    sample_rate: u32,
    channels: u16,
    bits_per_sample: Option<u32>,
    bitrate_kbps: Option<u32>,
    file_size: u64,
    title: Option<&'a str>,
    artist: Option<&'a str>,
    album: Option<&'a str>,
    peaks: &'a [[f32; 2]],
    rms: &'a [f32],
    engine: &'static str,
}

struct Analysis {
    decoded: Decoded,
    peaks: Vec<[f32; 2]>,
    rms: Vec<f32>,
}

fn analyze(path: &Path, ext: &str, bins: Bins) -> Result<Analysis, DecodeFailure> {
    let mut binner = Binner::new(bins);
    let decoded = decode_file(path, ext, |samples, channels, _| {
        let ch = usize::from(channels);
        #[allow(clippy::cast_precision_loss, reason = "channel counts are tiny")]
        let scale = 1.0 / ch as f32;
        for frame in samples.chunks_exact(ch) {
            binner.push(frame.iter().sum::<f32>() * scale);
        }
        ControlFlow::Continue(())
    })?;
    let (peaks, rms) = binner.finish(bins);
    Ok(Analysis {
        decoded,
        peaks,
        rms,
    })
}

async fn analyze_blocking(
    path: Arc<Path>,
    ext: Arc<str>,
    bins: Bins,
) -> Result<Analysis, DecodeFailure> {
    tokio::task::spawn_blocking(move || analyze(&path, &ext, bins))
        .await
        .map_err(|_| DecodeFailure::Unsupported)?
}

struct ResolvedFile {
    key: FileKey,
    ext: Arc<str>,
}

async fn resolve_file(target: &AudioTarget) -> Result<ResolvedFile, PreviewError> {
    let canonical: Arc<Path> =
        Arc::from(preview::resolve_and_validate(&target.path, target.dir.as_deref())?);
    let metadata = tokio::fs::metadata(&*canonical)
        .await
        .map_err(|_| PreviewError::NotFound)?;
    if metadata.is_dir() {
        return Err(PreviewError::BadRequest("path is a directory"));
    }
    if metadata.len() > preview::MAX_FILE_BYTES {
        return Err(PreviewError::TooLarge);
    }
    let mtime_nanos = metadata
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map_or(0, |d| d.as_nanos());
    let ext: Arc<str> = Arc::from(preview::extract_extension(&canonical));
    Ok(ResolvedFile {
        key: FileKey {
            path: canonical,
            mtime_nanos,
            size: metadata.len(),
        },
        ext,
    })
}

/// Builds (or fetches from cache) the `/audio/info` JSON document.
///
/// # Errors
/// Path validation failures, oversize files, or audio neither symphonia nor afconvert can read.
pub async fn audio_info(req: &InfoRequest) -> Result<Arc<[u8]>, PreviewError> {
    let file = resolve_file(&req.target).await?;
    let key = InfoKey {
        file: file.key,
        bins: req.bins,
    };
    if let Some(hit) = info_cache()
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .get(&key)
    {
        return Ok(hit);
    }

    let path = Arc::clone(&key.file.path);
    let direct = analyze_blocking(Arc::clone(&path), Arc::clone(&file.ext), req.bins).await;
    let mut source_codec = None;
    let (analysis, engine) = if let Ok(a) = direct {
        (a, Engine::Symphonia)
    } else {
        source_codec = afinfo_codec(&path).await;
        let tmp = TempDirGuard::create()
            .ok_or_else(|| PreviewError::Unsupported("temp dir unavailable".to_owned()))?;
        let wav = afconvert_to_wav(&path, &tmp)
            .await
            .ok_or_else(|| PreviewError::Unsupported("Unable to decode this audio file".to_owned()))?;
        let mut analysis = analyze_blocking(Arc::from(wav), Arc::from("wav"), req.bins)
            .await
            .map_err(|_| PreviewError::Unsupported("Unable to decode this audio file".to_owned()))?;
        // afconvert drops tags; take them from the original container when symphonia can.
        let (src, ext) = (Arc::clone(&path), Arc::clone(&file.ext));
        if let Ok(tags) = tokio::task::spawn_blocking(move || container_tags(&src, &ext)).await {
            analysis.decoded.tags = tags;
        }
        (analysis, Engine::AfconvertSymphonia)
    };

    let d = &analysis.decoded;
    #[allow(clippy::cast_precision_loss, reason = "frame counts are far below 2^52")]
    let duration = d.frames as f64 / f64::from(d.sample_rate);
    #[allow(clippy::cast_precision_loss, reason = "file sizes are far below 2^52")]
    let bits = key.file.size as f64 * 8.0;
    let bitrate_kbps = (duration > 0.0)
        .then(|| (bits / duration / 1000.0).round())
        .filter(|kbps| kbps.is_finite() && *kbps >= 1.0 && *kbps < f64::from(u32::MAX))
        .map(|kbps| {
            #[allow(
                clippy::cast_possible_truncation,
                clippy::cast_sign_loss,
                reason = "checked to be in 1..u32::MAX above"
            )]
            let k = kbps as u32;
            k
        });
    let format = if file.ext.is_empty() {
        "AUDIO".to_owned()
    } else {
        file.ext.to_ascii_uppercase()
    };
    let (codec, bits_per_sample) = match engine {
        Engine::Symphonia => (d.codec, d.bits_per_sample),
        // The WAV's PCM details describe the conversion, not the source file.
        Engine::AfconvertSymphonia => (source_codec.as_deref().unwrap_or(&*file.ext), None),
    };
    let info = AudioInfo {
        format: &format,
        codec,
        duration: (duration * 1000.0).round() / 1000.0,
        sample_rate: d.sample_rate,
        channels: d.channels,
        bits_per_sample,
        bitrate_kbps,
        file_size: key.file.size,
        title: d.tags.title.as_deref(),
        artist: d.tags.artist.as_deref(),
        album: d.tags.album.as_deref(),
        peaks: &analysis.peaks,
        rms: &analysis.rms,
        engine: engine.label(),
    };
    let json: Arc<[u8]> = serde_json::to_vec(&info)
        .map_err(|e| PreviewError::Unsupported(e.to_string()))?
        .into();
    info_cache()
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .insert(key, Arc::clone(&json));
    Ok(json)
}

// ---------------------------------------------------------------------------------------------
// /audio/stream
// ---------------------------------------------------------------------------------------------

/// Container types `AVFoundation` plays directly, by extension.
fn native_content_type(ext: &str) -> Option<&'static str> {
    Some(match ext {
        "mp3" => "audio/mpeg",
        "m4a" | "m4b" | "m4r" | "mp4" => "audio/mp4",
        "aac" | "adts" => "audio/aac",
        "wav" | "wave" => "audio/wav",
        "aif" | "aiff" | "aifc" => "audio/aiff",
        "caf" => "audio/x-caf",
        "flac" => "audio/flac",
        _ => return None,
    })
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StreamSource {
    Original,
    Transcoded,
}

impl StreamSource {
    #[must_use]
    pub const fn header_value(self) -> &'static str {
        match self {
            Self::Original => "original",
            Self::Transcoded => "transcoded-wav",
        }
    }
}

#[derive(Debug)]
pub enum StreamBody {
    /// Served straight from disk, chunk by chunk.
    File(Arc<Path>),
    /// A cached WAV transcode.
    Memory(Arc<[u8]>),
}

#[derive(Debug)]
pub struct AudioStream {
    pub content_type: &'static str,
    pub len: u64,
    pub source: StreamSource,
    pub body: StreamBody,
}

/// Interleaved f32 → 16-bit PCM WAV, capped at [`MAX_TRANSCODE_BYTES`].
struct WavWriter {
    bytes: Vec<u8>,
    channels: u16,
    rate: u32,
}

impl WavWriter {
    fn new() -> Self {
        Self {
            bytes: vec![0; WAV_HEADER_LEN],
            channels: 0,
            rate: 0,
        }
    }

    fn push(&mut self, samples: &[f32], channels: u16, rate: u32) -> ControlFlow<()> {
        if self.channels == 0 {
            self.channels = channels;
            self.rate = rate;
        }
        // A mid-stream format change can't be represented in one WAV; stop there.
        if channels != self.channels || rate != self.rate {
            return ControlFlow::Break(());
        }
        if self.bytes.len() + samples.len() * 2 > MAX_TRANSCODE_BYTES {
            return ControlFlow::Break(());
        }
        self.bytes.reserve(samples.len() * 2);
        for &s in samples {
            let s = if s.is_finite() { s.clamp(-1.0, 1.0) } else { 0.0 };
            #[allow(clippy::cast_possible_truncation, reason = "clamped to the i16 range")]
            let v = (s * 32767.0).round() as i16;
            self.bytes.extend_from_slice(&v.to_le_bytes());
        }
        ControlFlow::Continue(())
    }

    fn finish(mut self) -> Option<Vec<u8>> {
        let data_len = u32::try_from(self.bytes.len().checked_sub(WAV_HEADER_LEN)?).ok()?;
        let riff_len = data_len.checked_add(36)?;
        let block_align = self.channels.checked_mul(2)?;
        let byte_rate = self.rate.checked_mul(u32::from(block_align))?;
        let mut header = Vec::with_capacity(WAV_HEADER_LEN);
        header.extend_from_slice(b"RIFF");
        header.extend_from_slice(&riff_len.to_le_bytes());
        header.extend_from_slice(b"WAVEfmt ");
        header.extend_from_slice(&16u32.to_le_bytes());
        header.extend_from_slice(&1u16.to_le_bytes());
        header.extend_from_slice(&self.channels.to_le_bytes());
        header.extend_from_slice(&self.rate.to_le_bytes());
        header.extend_from_slice(&byte_rate.to_le_bytes());
        header.extend_from_slice(&block_align.to_le_bytes());
        header.extend_from_slice(&16u16.to_le_bytes());
        header.extend_from_slice(b"data");
        header.extend_from_slice(&data_len.to_le_bytes());
        self.bytes.get_mut(..WAV_HEADER_LEN)?.copy_from_slice(&header);
        Some(self.bytes)
    }
}

fn transcode(path: &Path, ext: &str) -> Result<Vec<u8>, DecodeFailure> {
    let mut wav = WavWriter::new();
    decode_file(path, ext, |samples, channels, rate| wav.push(samples, channels, rate))?;
    wav.finish().ok_or(DecodeFailure::Unsupported)
}

async fn transcode_blocking(path: Arc<Path>, ext: Arc<str>) -> Result<Vec<u8>, DecodeFailure> {
    tokio::task::spawn_blocking(move || transcode(&path, &ext))
        .await
        .map_err(|_| DecodeFailure::Unsupported)?
}

/// Resolves what `/audio/stream` serves for a file: the original bytes when the native player
/// understands the container, else a cached 16-bit WAV transcode.
///
/// # Errors
/// Path validation failures, oversize files or overlong transcodes, or undecodable audio.
pub async fn audio_stream(request: &StreamRequest) -> Result<AudioStream, PreviewError> {
    let file = resolve_file(&request.target).await?;
    if request.format == StreamFormat::Native
        && let Some(content_type) = native_content_type(&file.ext)
    {
        return Ok(AudioStream {
            content_type,
            len: file.key.size,
            source: StreamSource::Original,
            body: StreamBody::File(file.key.path),
        });
    }

    let cached = stream_cache()
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .get(&file.key);
    let bytes = if let Some(hit) = cached {
        hit
    } else {
        let path = Arc::clone(&file.key.path);
        let wav = match transcode_blocking(Arc::clone(&path), Arc::clone(&file.ext)).await {
            Ok(wav) => wav,
            Err(DecodeFailure::Aborted) => return Err(PreviewError::TooLarge),
            Err(DecodeFailure::Unsupported) => {
                let tmp = TempDirGuard::create()
                    .ok_or_else(|| PreviewError::Unsupported("temp dir unavailable".to_owned()))?;
                let wav_path = afconvert_to_wav(&path, &tmp).await.ok_or_else(|| {
                    PreviewError::Unsupported("Unable to decode this audio file".to_owned())
                })?;
                let len = tokio::fs::metadata(&wav_path)
                    .await
                    .map_err(|_| PreviewError::NotFound)?
                    .len();
                if len > MAX_TRANSCODE_BYTES as u64 {
                    return Err(PreviewError::TooLarge);
                }
                tokio::fs::read(&wav_path)
                    .await
                    .map_err(|_| PreviewError::NotFound)?
            }
        };
        let wav: Arc<[u8]> = wav.into();
        stream_cache()
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .insert(file.key, Arc::clone(&wav));
        wav
    };
    Ok(AudioStream {
        content_type: "audio/wav",
        len: u64::try_from(bytes.len()).unwrap_or(u64::MAX),
        source: StreamSource::Transcoded,
        body: StreamBody::Memory(bytes),
    })
}

/// Reads `len` bytes of `path` from `start` in chunks into `tx`, until done or the receiver
/// hangs up.
///
/// # Errors
/// The file can't be opened or read.
pub async fn read_file_range(
    path: &Path,
    start: u64,
    len: u64,
    tx: tokio::sync::mpsc::Sender<bytes::Bytes>,
) -> std::io::Result<()> {
    use tokio::io::{AsyncReadExt as _, AsyncSeekExt as _};
    let mut file = tokio::fs::File::open(path).await?;
    file.seek(std::io::SeekFrom::Start(start)).await?;
    let mut remaining = len;
    while remaining > 0 {
        let want = usize::try_from(remaining).map_or(STREAM_CHUNK, |r| r.min(STREAM_CHUNK));
        let mut chunk = vec![0u8; want];
        let got = file.read(&mut chunk).await?;
        if got == 0 {
            break;
        }
        chunk.truncate(got);
        remaining = remaining.saturating_sub(u64::try_from(got).unwrap_or(u64::MAX));
        if tx.send(bytes::Bytes::from(chunk)).await.is_err() {
            break;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn info_query_parsing() {
        let ok = InfoRequest::parse("path=%2Ftmp%2Fa%20b.mp3&dir=%2Ftmp");
        assert!(ok.is_ok(), "{ok:?}");
        let Ok(req) = ok else { return };
        assert_eq!(req.target.path, "/tmp/a b.mp3");
        assert_eq!(req.target.dir.as_deref(), Some("/tmp"));
        assert_eq!(req.bins, Bins(DEFAULT_BINS));

        let custom = InfoRequest::parse("bins=32&path=x.wav&directory=/d");
        assert!(matches!(custom, Ok(InfoRequest { bins: Bins(32), .. })), "{custom:?}");
        assert!(matches!(
            InfoRequest::parse("path=x&bins=4096"),
            Ok(InfoRequest { bins: Bins(4096), .. })
        ));
        for bad in ["path=x&bins=31", "path=x&bins=4097", "path=x&bins=abc", "path=x&bins=-5"] {
            assert_eq!(InfoRequest::parse(bad).err(), Some(AudioQueryError::InvalidBins), "{bad}");
        }
        for missing in ["", "bins=100", "path=", "path=%20%20"] {
            assert_eq!(
                InfoRequest::parse(missing).err(),
                Some(AudioQueryError::MissingPath),
                "{missing}"
            );
        }
        assert!(AudioTarget::parse("path=a.ogg&bins=1").is_ok());
        assert!(StreamRequest::parse("path=a.aiff&format=wav").is_ok_and(|r| r.format == StreamFormat::Wav));
        assert!(StreamRequest::parse("path=a.aiff").is_ok_and(|r| r.format == StreamFormat::Native));
    }

    #[test]
    #[ignore = "manual probe: OCUI_AUDIO_PROBE=a.m4a:b.aac"]
    fn probe_audio_files() {
        let list = std::env::var("OCUI_AUDIO_PROBE").unwrap_or_default();
        for path in list.split(':').filter(|p| !p.is_empty()) {
            let p = Path::new(path);
            let ext = preview::extract_extension(p);
            let r = analyze(p, &ext, Bins(32)).map(|a| (a.decoded.frames, a.decoded.sample_rate));
            eprintln!("{path}: {r:?}");
        }
    }

    #[test]
    fn mp4_gapless_metadata() {
        let smpb = b"----\0\0\0\x1cmean\0\0\0\0com.apple.iTunes\0\0\0\x14name\0\0\0\0iTunSMPB\0\0\0\x84data\0\0\0\x01\0\0\0\0 00000000 00000840 00000060 0000000000018F60 00000000";
        assert_eq!(itunsmpb_frames(smpb), Some(0x18F60));
        assert_eq!(itunsmpb_frames(b"no tag"), None);

        // mvhd v0 (timescale 1000) + elst v0 with one edit: 4636 ms from media time 1024.
        let mut mp4 = Vec::new();
        mp4.extend_from_slice(b"\0\0\0\x6cmvhd\0\0\0\0");
        mp4.extend_from_slice(&[0; 8]);
        mp4.extend_from_slice(&1000u32.to_be_bytes());
        mp4.extend_from_slice(&5000u32.to_be_bytes());
        mp4.extend_from_slice(b"\0\0\0\x1celst\0\0\0\0");
        mp4.extend_from_slice(&1u32.to_be_bytes());
        mp4.extend_from_slice(&4636u32.to_be_bytes());
        mp4.extend_from_slice(&1024u32.to_be_bytes());
        mp4.extend_from_slice(&[0, 1, 0, 0]);
        assert_eq!(elst_frames(&mp4, 22_050), Some(4636 * 22_050 / 1000));
        assert_eq!(elst_frames(b"mvhd only", 22_050), None);
    }

    #[test]
    fn afinfo_codec_line() {
        let text = "File:           a.ogg\nFile type ID:   Oggf\nNum Tracks:     1\n----\nData format:     2 ch,  48000 Hz, opus (0x00000000) 0 bits/channel, 0 bytes/packet\n";
        assert_eq!(parse_afinfo_codec(text).as_deref(), Some("opus"));
        let mp2 = "Data format:     1 ch,  44100 Hz, .mp2 (0x00000000) 0 bits/channel";
        assert_eq!(parse_afinfo_codec(mp2).as_deref(), Some("mp2"));
        let pcm = "Data format:     1 ch,  22050 Hz, lpcm (0x0000000E) 16-bit big-endian signed integer";
        assert_eq!(parse_afinfo_codec(pcm).as_deref(), Some("lpcm"));
        assert_eq!(parse_afinfo_codec("nothing"), None);
    }

    #[test]
    fn range_parsing() {
        let p = |h: &str| ByteRange::parse(Some(h), 1000);
        assert_eq!(ByteRange::parse(None, 1000), Ok(ByteRange::Full));
        assert_eq!(p("bytes=0-"), Ok(ByteRange::Partial { start: 0, end: 999 }));
        assert_eq!(p("bytes=100-199"), Ok(ByteRange::Partial { start: 100, end: 199 }));
        assert_eq!(p("bytes=900-5000"), Ok(ByteRange::Partial { start: 900, end: 999 }));
        assert_eq!(p("bytes=-100"), Ok(ByteRange::Partial { start: 900, end: 999 }));
        assert_eq!(p("bytes=-5000"), Ok(ByteRange::Partial { start: 0, end: 999 }));
        assert_eq!(p("bytes=999-999"), Ok(ByteRange::Partial { start: 999, end: 999 }));
        assert_eq!(p("bytes=1000-"), Err(RangeNotSatisfiable));
        assert_eq!(p("bytes=1000-1001"), Err(RangeNotSatisfiable));
        assert_eq!(p("bytes=-0"), Err(RangeNotSatisfiable));
        // Malformed or multi-range headers are ignored: full body.
        for ignored in ["bytes=", "bytes=-", "bytes=abc-", "bytes=5-2", "items=0-1", "bytes=0-1,5-6", "bytes=+1-2"] {
            assert_eq!(p(ignored), Ok(ByteRange::Full), "{ignored}");
        }
        assert_eq!(ByteRange::Partial { start: 100, end: 199 }.length(1000), 100);
        assert_eq!(ByteRange::Full.length(1000), 1000);
        assert_eq!(ByteRange::parse(Some("bytes=0-"), 0), Err(RangeNotSatisfiable));
    }

    #[test]
    fn sine_binning() {
        let bins = Bins(100);
        let mut binner = Binner::new(bins);
        let rate = 8000.0_f32;
        let total = 80_000u32; // 10 s
        for i in 0..total {
            #[allow(clippy::cast_precision_loss)]
            let t = i as f32 / rate;
            binner.push(0.5 * (std::f32::consts::TAU * 440.0 * t).sin());
        }
        let (peaks, rms) = binner.finish(bins);
        assert_eq!(peaks.len(), 100);
        assert_eq!(rms.len(), 100);
        for ([lo, hi], r) in peaks.iter().zip(&rms) {
            assert!((hi - 0.5).abs() < 0.01 && (lo + 0.5).abs() < 0.01, "{lo} {hi}");
            assert!((r - 0.5 / std::f32::consts::SQRT_2).abs() < 0.01, "{r}");
        }

        // Silence then a full-scale burst lands in the second half only.
        let mut binner = Binner::new(Bins(32));
        for i in 0..64_000u32 {
            binner.push(if i < 32_000 { 0.0 } else { 1.0 });
        }
        let (peaks, _) = binner.finish(Bins(32));
        let near = |p: &[f32; 2], v: f32| (p[0] - v).abs() < 1e-6 && (p[1] - v).abs() < 1e-6;
        assert!(peaks.iter().take(15).all(|p| near(p, 0.0)), "{peaks:?}");
        assert!(peaks.iter().skip(17).all(|p| near(p, 1.0)), "{peaks:?}");

        // Fewer samples than bins still yields one entry per bin.
        let mut tiny = Binner::new(Bins(64));
        for _ in 0..10 {
            tiny.push(0.25);
        }
        let (peaks, rms) = tiny.finish(Bins(64));
        assert_eq!(peaks.len(), 64);
        assert!(peaks.iter().all(|p| near(p, 0.25)), "{peaks:?}");
        assert!(rms.iter().all(|r| (r - 0.25).abs() < 1e-4));
    }

    #[test]
    fn wav_round_trip_through_symphonia() -> Result<(), String> {
        let mut wav = WavWriter::new();
        let samples: Vec<f32> = (0..16_000u16)
            .flat_map(|i| {
                #[allow(clippy::cast_precision_loss)]
                let s = (f32::from(i) / 16_000.0 * std::f32::consts::TAU * 100.0).sin() * 0.8;
                [s, -s]
            })
            .collect();
        assert!(wav.push(&samples, 2, 16_000).is_continue());
        let bytes = wav.finish().ok_or("wav finish")?;
        assert_eq!(bytes.len(), WAV_HEADER_LEN + 16_000 * 2 * 2);
        let dir = std::env::temp_dir().join(format!("ocui-audio-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        let path = dir.join("t.wav");
        std::fs::write(&path, &bytes).map_err(|e| e.to_string())?;
        let analysis = analyze(&path, "wav", Bins(32));
        let _ = std::fs::remove_dir_all(&dir);
        let a = analysis.map_err(|e| format!("{e:?}"))?;
        assert_eq!(a.decoded.sample_rate, 16_000);
        assert_eq!(a.decoded.channels, 2);
        assert_eq!(a.decoded.frames, 16_000);
        // L and R cancel in the mono mixdown.
        assert!(a.peaks.iter().all(|[lo, hi]| lo.abs() < 1e-3 && hi.abs() < 1e-3));
        Ok(())
    }
}
