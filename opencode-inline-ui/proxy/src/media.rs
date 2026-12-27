//! Videos in cards: `/_inline-ui/media/<name>?path=…` streams one from this machine's disk, and
//! `/_inline-ui/open-file?path=…` opens a file in its own app. A plugin's player and opener reach
//! only the files of the session's own folder.

use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use crate::audio::{AudioStream, AudioTarget, StreamBody, StreamSource};
use crate::preview::{self, PreviewError};

/// The name in the path is for players that go by a file's extension; `path` says which file.
pub const STREAM_PREFIX: &str = "/_inline-ui/media/";
pub const OPEN_PATH: &str = "/_inline-ui/open-file";

const OPEN_TIMEOUT: Duration = Duration::from_secs(10);

fn video_type(ext: &str) -> Option<&'static str> {
    Some(match ext {
        "mp4" | "m4v" => "video/mp4",
        "mov" | "qt" => "video/quicktime",
        "webm" => "video/webm",
        "ogv" => "video/ogg",
        "mkv" => "video/x-matroska",
        _ => return None,
    })
}

/// Files that only ever show or play something. Anything else (a script, an app, an installer) is
/// shown in its folder instead of being opened.
fn opens_safely(ext: &str) -> bool {
    video_type(ext).is_some()
        || matches!(
            ext,
            "avi" | "mp3" | "m4a" | "m4b" | "aac" | "wav" | "aif" | "aiff" | "caf" | "flac" | "ogg" | "opus"
                | "png" | "jpg" | "jpeg" | "gif" | "webp" | "bmp" | "tif" | "tiff" | "heic" | "heif" | "avif" | "ico"
                | "pdf" | "txt" | "md" | "csv" | "tsv" | "log" | "json" | "rtf"
                | "docx" | "xlsx" | "pptx" | "pages" | "numbers" | "key" | "epub" | "stl" | "3mf" | "obj" | "usdz" | "step" | "stp"
        )
}

/// A video as it is on disk, to be read in ranges: these run to gigabytes.
///
/// # Errors
/// The path isn't a file that may be read, or isn't a video.
pub async fn video_stream(target: &AudioTarget) -> Result<AudioStream, PreviewError> {
    let path: Arc<Path> = Arc::from(preview::resolve_and_validate(&target.path, target.dir.as_deref())?);
    let content_type = video_type(&preview::extract_extension(&path))
        .ok_or_else(|| PreviewError::Unsupported("Not a video this can play".to_owned()))?;
    let metadata = tokio::fs::metadata(&*path).await.map_err(|_| PreviewError::NotFound)?;
    if !metadata.is_file() {
        return Err(PreviewError::BadRequest("path is not a file"));
    }
    Ok(AudioStream { content_type, len: metadata.len(), source: StreamSource::Original, body: StreamBody::File(path) })
}

/// Opens the file in its default app on this machine, or shows it in its folder.
///
/// # Errors
/// The path isn't a file that may be read, or this machine can't open it.
pub async fn open_file(target: &AudioTarget) -> Result<(), PreviewError> {
    let path = preview::resolve_and_validate(&target.path, target.dir.as_deref())?;
    let mut args = Vec::with_capacity(2);
    if !path.is_file() || !opens_safely(&preview::extract_extension(&path)) {
        args.push("-R".to_owned());
    }
    args.push(path.to_str().ok_or(PreviewError::BadRequest("path is not UTF-8"))?.to_owned());
    preview::run_command_with_timeout_for("/usr/bin/open", &args, OPEN_TIMEOUT)
        .await
        .map(drop)
        .ok_or_else(|| PreviewError::Unsupported("No app on this machine opens this file".to_owned()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_files_that_show_something_open() {
        for ext in ["mp4", "mov", "mp3", "pdf", "png"] {
            assert!(opens_safely(ext), "{ext}");
        }
        for ext in ["app", "command", "sh", "pkg", "dmg", "terminal", "workflow", "html", "svg", "webloc", ""] {
            assert!(!opens_safely(ext), "{ext}");
        }
    }

    #[tokio::test]
    async fn videos_stream_from_disk_and_nothing_else_does() -> Result<(), std::io::Error> {
        let dir = Path::new("/tmp").join(format!("ocui-media-test-{}", std::process::id()));
        tokio::fs::create_dir_all(&dir).await?;
        tokio::fs::write(dir.join("a.mp4"), b"0123456789").await?;
        tokio::fs::write(dir.join("a.sh"), b"echo").await?;
        let target = |name: &str| AudioTarget { path: dir.join(name).to_string_lossy().into_owned(), dir: None };
        let video = video_stream(&target("a.mp4")).await;
        let script = video_stream(&target("a.sh")).await;
        let missing = video_stream(&target("b.mp4")).await;
        tokio::fs::remove_dir_all(&dir).await?;
        assert!(video.is_ok_and(|v| v.len == 10 && v.content_type == "video/mp4"));
        assert!(matches!(script, Err(PreviewError::Unsupported(_))));
        assert!(matches!(missing, Err(PreviewError::NotFound)));
        Ok(())
    }
}
