use crate::error::{Error, Result};
use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

const WINDOW_PEAKS_CACHE_CAP: usize = 64;
type WindowPeaksCacheKey = (String, u128, i64, i64, usize);

fn window_peaks_cache() -> &'static Mutex<VecDeque<(WindowPeaksCacheKey, Vec<f32>)>> {
    static CACHE: OnceLock<Mutex<VecDeque<(WindowPeaksCacheKey, Vec<f32>)>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(VecDeque::with_capacity(WINDOW_PEAKS_CACHE_CAP)))
}

fn file_mtime_ns(path: &str) -> u128 {
    std::fs::metadata(path)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_nanos())
        .unwrap_or(0)
}

/// Extract `num_peaks` amplitude peaks (0.0–1.0) from a WAV file.
///
/// Peaks are computed once per (file, resolution) pair and cached to
/// `<wav_path>.peaks.<num_peaks>.json` next to the audio file. Subsequent
/// calls with the same arguments read the cache directly instead of re-
/// streaming millions of samples through hound. The cache is invalidated
/// when the WAV's mtime is newer than the cache's mtime, which covers the
/// rare case of an asset being overwritten in place.
///
/// Cost profile:
///   first call (cold):  ~30–100ms per second of audio (hound stream)
///   later calls (warm): sub-millisecond JSON read
#[tauri::command]
pub async fn get_waveform_peaks(path: String, num_peaks: usize) -> Result<Vec<f32>> {
    if num_peaks == 0 {
        return Ok(vec![]);
    }
    tokio::task::spawn_blocking(move || {
        let cache_path = peaks_cache_path(&path, num_peaks);
        if let Some(cached) = read_cached_peaks(&cache_path, &path) {
            return Ok(cached);
        }
        let peaks = compute_waveform_peaks(&path, num_peaks)?;
        // Best-effort cache write — failures are non-fatal (e.g. read-only fs)
        let _ = write_cached_peaks(&cache_path, &peaks);
        Ok(peaks)
    })
    .await
    .map_err(|e| Error::Other(e.to_string()))?
}

/// Extract `num_peaks` amplitude peaks for a sub-range of a WAV file.
///
/// `start_ms` / `end_ms` are clamped to [0, duration]. Useful for high-zoom
/// waveform display where you need more detail than the full-file peaks cache
/// provides. Results are cached in a bounded in-memory LRU cache (64 entries)
/// keyed by `(path, mtime_ns, start_key, end_key, num_peaks)` rather than
/// writing transient cache files to disk.
#[tauri::command]
pub async fn get_window_peaks(
    path: String,
    start_ms: f64,
    end_ms: f64,
    num_peaks: usize,
) -> Result<Vec<f32>> {
    if num_peaks == 0 {
        return Ok(vec![]);
    }
    tokio::task::spawn_blocking(move || {
        // Round to nearest 10ms for cache key stability during smooth panning.
        let start_key = ((start_ms / 10.0).round() as i64).max(0);
        let end_key = ((end_ms / 10.0).round() as i64).max(0);
        let mtime_ns = file_mtime_ns(&path);
        let key: WindowPeaksCacheKey = (path.clone(), mtime_ns, start_key, end_key, num_peaks);

        if let Ok(mut cache) = window_peaks_cache().lock() {
            if let Some(pos) = cache.iter().position(|(k, _)| *k == key) {
                if let Some(entry) = cache.remove(pos) {
                    let peaks = entry.1.clone();
                    cache.push_back(entry);
                    return Ok(peaks);
                }
            }
        }

        let peaks = compute_window_peaks(&path, start_ms, end_ms, num_peaks)?;

        if let Ok(mut cache) = window_peaks_cache().lock() {
            if let Some(pos) = cache.iter().position(|(k, _)| *k == key) {
                cache.remove(pos);
            } else if cache.len() >= WINDOW_PEAKS_CACHE_CAP {
                cache.pop_front();
            }
            cache.push_back((key, peaks.clone()));
        }

        Ok(peaks)
    })
    .await
    .map_err(|e| Error::Other(e.to_string()))?
}

fn peaks_cache_path(audio_path: &str, num_peaks: usize) -> PathBuf {
    PathBuf::from(format!("{}.peaks.{}.json", audio_path, num_peaks))
}

fn read_cached_peaks(cache_path: &Path, audio_path: &str) -> Option<Vec<f32>> {
    let cache_meta = std::fs::metadata(cache_path).ok()?;
    let audio_meta = std::fs::metadata(audio_path).ok()?;
    let cache_mtime = cache_meta.modified().ok()?;
    let audio_mtime = audio_meta.modified().ok()?;
    if cache_mtime < audio_mtime {
        return None; // stale — WAV was modified after cache was written
    }
    let bytes = std::fs::read(cache_path).ok()?;
    serde_json::from_slice::<Vec<f32>>(&bytes).ok()
}

fn write_cached_peaks(cache_path: &Path, peaks: &[f32]) -> Result<()> {
    let bytes = serde_json::to_vec(peaks)?;
    std::fs::write(cache_path, bytes).map_err(Error::Io)
}

fn compute_waveform_peaks(path: &str, num_peaks: usize) -> Result<Vec<f32>> {
    if crate::app_support::is_flac(path) {
        let frames = crate::app_support::wav_info(path)?.frames as usize;
        let mut peaks = vec![0.0_f32; num_peaks];
        if frames == 0 {
            return Ok(peaks);
        }
        let per = (frames / num_peaks).max(1);
        crate::app_support::for_each_flac_sample(path, 0, |f, _, v| {
            let k = (f as usize / per).min(num_peaks - 1);
            peaks[k] = peaks[k].max(v.abs().min(1.0));
            true
        })?;
        return Ok(peaks);
    }
    let mut reader = hound::WavReader::open(path)
        .map_err(|e| Error::Other(format!("cannot open WAV: {}", e)))?;
    let spec = reader.spec();
    let total_samples = reader.duration() as usize;
    if total_samples == 0 {
        return Ok(vec![0.0; num_peaks]);
    }

    // `duration()` counts frames, but `samples()` below yields every
    // interleaved value (frames × channels). Bucket by frame index so a stereo
    // file spans the full waveform instead of doubling up in the first half.
    let channels = spec.channels.max(1) as usize;
    let frames_per_peak = (total_samples / num_peaks).max(1);
    let max_val = match spec.bits_per_sample {
        8  => i32::from(i8::MAX) as f32,
        16 => i32::from(i16::MAX) as f32,
        24 => (1i32 << 23) as f32,
        32 => i32::MAX as f32,
        _  => i16::MAX as f32,
    };

    let mut peaks = vec![0.0_f32; num_peaks];
    let samples_per_peak = frames_per_peak * channels;
    match spec.sample_format {
        hound::SampleFormat::Int => {
            let mut max_ints = vec![0_u32; num_peaks];
            for (i, sample) in reader.samples::<i32>().filter_map(|s| s.ok()).enumerate() {
                let peak_index = (i / samples_per_peak).min(num_peaks - 1);
                let mag = sample.unsigned_abs();
                if mag > max_ints[peak_index] {
                    max_ints[peak_index] = mag;
                }
            }
            for (peak, max_int) in peaks.iter_mut().zip(max_ints.iter()) {
                *peak = (*max_int as f32 / max_val).min(1.0);
            }
        }
        hound::SampleFormat::Float => {
            for (i, sample) in reader.samples::<f32>().filter_map(|s| s.ok()).enumerate() {
                let peak_index = (i / samples_per_peak).min(num_peaks - 1);
                peaks[peak_index] = peaks[peak_index].max(sample.abs());
            }
            for peak in &mut peaks {
                *peak = peak.min(1.0);
            }
        }
    }
    Ok(peaks)
}

/// Stream only the samples between `start_ms` and `end_ms` to get `num_peaks`
/// peaks at full resolution for that window.
fn compute_window_peaks(
    path: &str,
    start_ms: f64,
    end_ms: f64,
    num_peaks: usize,
) -> Result<Vec<f32>> {
    if crate::app_support::is_flac(path) {
        let info = crate::app_support::wav_info(path)?;
        let sr = f64::from(info.sample_rate.max(1));
        let duration_ms = info.frames as f64 / sr * 1000.0;
        let start_ms = start_ms.clamp(0.0, duration_ms);
        let end_ms = end_ms.clamp(start_ms, duration_ms);
        let window = ((end_ms - start_ms) / 1000.0 * sr) as u64;
        let mut peaks = vec![0.0_f32; num_peaks];
        if window == 0 {
            return Ok(peaks);
        }
        let per = (window / num_peaks as u64).max(1);
        crate::app_support::for_each_flac_sample(path, (start_ms / 1000.0 * sr) as u64, |f, _, v| {
            if f >= window {
                return false;
            }
            let k = ((f / per) as usize).min(num_peaks - 1);
            peaks[k] = peaks[k].max(v.abs().min(1.0));
            true
        })?;
        return Ok(peaks);
    }
    let mut reader = hound::WavReader::open(path)
        .map_err(|e| Error::Other(format!("cannot open WAV: {}", e)))?;
    let spec = reader.spec();
    let sample_rate = spec.sample_rate as f64;
    let channels = spec.channels as usize;
    let total_samples = reader.duration() as usize; // frames (not samples per channel)
    if total_samples == 0 {
        return Ok(vec![0.0; num_peaks]);
    }

    let duration_ms = total_samples as f64 / sample_rate * 1000.0;
    let start_ms = start_ms.clamp(0.0, duration_ms);
    let end_ms = end_ms.clamp(start_ms, duration_ms);
    let window_frames = ((end_ms - start_ms) / 1000.0 * sample_rate) as usize;
    if window_frames == 0 {
        return Ok(vec![0.0; num_peaks]);
    }

    let start_frame = (start_ms / 1000.0 * sample_rate) as u32;
    // seek() positions to a sample frame (all channels)
    reader
        .seek(start_frame)
        .map_err(|e| Error::Other(format!("waveform seek failed: {}", e)))?;

    let max_val = match spec.bits_per_sample {
        8  => i32::from(i8::MAX) as f32,
        16 => i32::from(i16::MAX) as f32,
        24 => (1i32 << 23) as f32,
        32 => i32::MAX as f32,
        _  => i16::MAX as f32,
    };

    let frames_per_peak = (window_frames / num_peaks).max(1);
    // Each "frame" is channels samples; read frames_per_peak × channels per bucket.
    let samples_per_peak = frames_per_peak * channels;
    let total_window_samples = window_frames * channels;

    let mut peaks = vec![0.0_f32; num_peaks];
    match spec.sample_format {
        hound::SampleFormat::Int => {
            let mut max_ints = vec![0_u32; num_peaks];
            for (i, sample) in reader
                .samples::<i32>()
                .filter_map(|s| s.ok())
                .take(total_window_samples)
                .enumerate()
            {
                let peak_index = (i / samples_per_peak).min(num_peaks - 1);
                let mag = sample.unsigned_abs();
                if mag > max_ints[peak_index] {
                    max_ints[peak_index] = mag;
                }
            }
            for (peak, max_int) in peaks.iter_mut().zip(max_ints.iter()) {
                *peak = (*max_int as f32 / max_val).min(1.0);
            }
        }
        hound::SampleFormat::Float => {
            for (i, sample) in reader
                .samples::<f32>()
                .filter_map(|s| s.ok())
                .take(total_window_samples)
                .enumerate()
            {
                let peak_index = (i / samples_per_peak).min(num_peaks - 1);
                peaks[peak_index] = peaks[peak_index].max(sample.abs());
            }
            for peak in &mut peaks {
                *peak = peak.min(1.0);
            }
        }
    }
    Ok(peaks)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    fn write_test_wav(path: &Path, seconds: u32) {
        let spec = hound::WavSpec {
            channels: 1,
            sample_rate: 48_000,
            bits_per_sample: 16,
            sample_format: hound::SampleFormat::Int,
        };
        let mut writer = hound::WavWriter::create(path, spec).unwrap();
        let total = (spec.sample_rate * seconds) as usize;
        for i in 0..total {
            // Simple ramp so peaks vary over time
            let v = ((i as f32 / total as f32) * (i16::MAX as f32 * 0.5)) as i16;
            writer.write_sample(v).unwrap();
        }
        writer.finalize().unwrap();
    }

    /// A stereo WAV whose second half is loud and first half silent, so a
    /// channel-count mistake in the bucketing is visible in the peaks.
    fn write_stereo_wav(path: &Path, seconds: u32) {
        let spec = hound::WavSpec {
            channels: 2,
            sample_rate: 48_000,
            bits_per_sample: 16,
            sample_format: hound::SampleFormat::Int,
        };
        let mut writer = hound::WavWriter::create(path, spec).unwrap();
        let frames = (spec.sample_rate * seconds) as usize;
        for i in 0..frames {
            let v = if i * 2 >= frames { (i16::MAX as f32 * 0.8) as i16 } else { 0 };
            writer.write_sample(v).unwrap(); // L
            writer.write_sample(v).unwrap(); // R
        }
        writer.finalize().unwrap();
    }

    #[test]
    fn stereo_duration_is_not_halved() {
        let dir = std::env::temp_dir().join(format!("pharaoh_stereo_dur_{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let wav = dir.join("stereo.wav");
        write_stereo_wav(&wav, 2);

        // hound's duration() is already frames-per-channel; dividing by the
        // channel count again reported 1000ms for this 2s file.
        let ms = get_duration_ms(wav.to_string_lossy().to_string()).unwrap();
        assert_eq!(ms, 2000, "2s stereo file must report 2000ms, not {}", ms);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn stereo_peaks_span_the_whole_file() {
        let dir = std::env::temp_dir().join(format!("pharaoh_stereo_peaks_{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let wav = dir.join("stereo.wav");
        write_stereo_wav(&wav, 2);

        let peaks = compute_waveform_peaks(&wav.to_string_lossy(), 100).unwrap();
        assert_eq!(peaks.len(), 100);
        // Silent first half, loud second half. Bucketing by interleaved sample
        // index instead of frame index squeezed the whole file into the first
        // half of the waveform, which put the loud part around index 25.
        assert!(peaks[10] < 0.01, "first quarter should be silent, got {}", peaks[10]);
        assert!(peaks[40] < 0.01, "second quarter should be silent, got {}", peaks[40]);
        assert!(peaks[60] > 0.5, "third quarter should be loud, got {}", peaks[60]);
        assert!(peaks[90] > 0.5, "fourth quarter should be loud, got {}", peaks[90]);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn cache_roundtrip() {
        let dir = std::env::temp_dir().join(format!("pharaoh_peaks_test_{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let wav = dir.join("clip.wav");
        write_test_wav(&wav, 2);

        // Cold call: cache should be missing, computes from WAV, writes cache
        let p1 = get_waveform_peaks(wav.to_string_lossy().to_string(), 60).await.unwrap();
        let cache = peaks_cache_path(&wav.to_string_lossy(), 60);
        assert!(cache.exists(), "cache file should exist after first call");
        assert_eq!(p1.len(), 60);

        // Warm call: should read cache and produce identical peaks
        let p2 = get_waveform_peaks(wav.to_string_lossy().to_string(), 60).await.unwrap();
        assert_eq!(p1, p2, "warm read should return identical peaks");

        // Different num_peaks → separate cache file
        let _p3 = get_waveform_peaks(wav.to_string_lossy().to_string(), 120).await.unwrap();
        let cache_120 = peaks_cache_path(&wav.to_string_lossy(), 120);
        assert!(cache_120.exists() && cache.exists(), "different resolutions cache separately");

        // Stale cache: bump WAV mtime and verify cache is rebuilt
        // (re-write cache with bogus content so we can detect a refresh)
        let mut f = std::fs::File::create(&cache).unwrap();
        f.write_all(b"[0.0, 0.0, 0.0]").unwrap();
        drop(f);
        // Touch the WAV so its mtime > cache's mtime
        std::thread::sleep(std::time::Duration::from_millis(1100));
        // Re-write the WAV to force a newer mtime
        write_test_wav(&wav, 2);
        let p4 = get_waveform_peaks(wav.to_string_lossy().to_string(), 60).await.unwrap();
        assert_eq!(p4.len(), 60, "stale cache must be rebuilt at requested resolution");
        assert_ne!(p4, vec![0.0, 0.0, 0.0], "stale cache should be ignored");

        std::fs::remove_dir_all(&dir).ok();
    }
}

/// Get the duration of a WAV file in milliseconds.
#[tauri::command]
pub fn get_duration_ms(path: String) -> Result<u64> {
    let info = crate::app_support::wav_info(&path)?;
    info.duration_ms()
        .ok_or_else(|| Error::Other(format!("WAV has an invalid sample rate: {}", path)))
}

/// Find the nearest zero-crossing in a WAV file, searching ±200ms around `near_ms`.
#[tauri::command]
pub async fn find_zero_crossings(path: String, near_ms: u64) -> Result<Vec<u64>> {
    tokio::task::spawn_blocking(move || {
        if crate::app_support::is_flac(&path) {
            let sr = u64::from(crate::app_support::wav_info(&path)?.sample_rate.max(1));
            let near = near_ms * sr / 1000;
            let window = 200 * sr / 1000;
            let start = near.saturating_sub(window);
            // First channel only, frames [start, near + window].
            let mut xs: Vec<f32> = Vec::new();
            crate::app_support::for_each_flac_sample(&path, start, |f, c, v| {
                if c == 0 {
                    xs.push(v);
                }
                f < near + window - start
            })?;
            return Ok(xs
                .windows(2)
                .enumerate()
                .filter(|(_, w)| w[0] * w[1] <= 0.0)
                .map(|(i, _)| ((start + i as u64) * 1000) / sr)
                .collect());
        }
        let mut reader = hound::WavReader::open(&path)
            .map_err(|e| Error::Other(format!("cannot open WAV: {}", e)))?;
        let spec = reader.spec();
        let sr = spec.sample_rate as u64;
        let channels = spec.channels.max(1) as usize;
        let total_frames = reader.duration() as usize;
        if sr == 0 || total_frames == 0 {
            return Ok(vec![]);
        }

        let near_frame = (near_ms * sr / 1000) as usize;
        let window = (200 * sr / 1000) as usize; // ±200ms
        let start_frame = near_frame.saturating_sub(window);
        if start_frame >= total_frames {
            return Ok(vec![]);
        }
        let end_frame = (near_frame + window).min(total_frames);
        let window_frames = end_frame.saturating_sub(start_frame);
        if window_frames < 2 {
            return Ok(vec![]);
        }

        reader
            .seek(start_frame as u32)
            .map_err(|e| Error::Other(format!("WAV seek failed: {}", e)))?;

        let total_window_samples = window_frames * channels;
        let ch0_samples: Vec<f32> = match spec.sample_format {
            hound::SampleFormat::Int => reader
                .samples::<i32>()
                .take(total_window_samples)
                .step_by(channels)
                .filter_map(|s| s.ok())
                .map(|s| s as f32)
                .collect(),
            hound::SampleFormat::Float => reader
                .samples::<f32>()
                .take(total_window_samples)
                .step_by(channels)
                .filter_map(|s| s.ok())
                .collect(),
        };

        let mut crossings = vec![];
        for i in 0..ch0_samples.len().saturating_sub(1) {
            if ch0_samples[i] * ch0_samples[i + 1] <= 0.0 {
                crossings.push(((start_frame + i) as u64 * 1000) / sr);
            }
        }
        Ok(crossings)
    })
    .await
    .map_err(|e| Error::Other(e.to_string()))?
}
