//! Custom audio: pushing audio into a track.
//!
//! This module does not import anything from the connection code (`client.rs`,
//! `negotiation.rs`, signaling). Its public names start with `CoreAudio`. It
//! can move into its own crate without changing the platform code.
//!
//! Samples cross the Kotlin and Swift boundary as bytes. UniFFI turns
//! `Vec<i16>` and `Vec<f32>` into boxed lists in Kotlin, which is slow.

mod frame_scheduler;
mod validate;

pub use frame_scheduler::{CoreAudioFrameScheduler, CoreAudioFrameSink};
pub use validate::{core_audio_validate_track_config, CoreAudioError};

/// Little-endian 16-bit samples from bytes. A trailing partial sample is
/// dropped.
pub(crate) fn s16le_samples(bytes: &[u8]) -> Vec<i16> {
    bytes
        .as_chunks::<2>()
        .0
        .iter()
        .map(|pair| i16::from_le_bytes(*pair))
        .collect()
}

/// Little-endian 32-bit float samples from bytes. A trailing partial sample is
/// dropped.
pub(crate) fn f32le_samples(bytes: &[u8]) -> Vec<f32> {
    bytes
        .as_chunks::<4>()
        .0
        .iter()
        .map(|quad| f32::from_le_bytes(*quad))
        .collect()
}
