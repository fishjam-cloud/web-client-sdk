//! The input checks for custom audio. Both platforms call these, so the rules
//! and the messages are the same on Android and iOS.

/// Why a custom audio setting was refused. The text is in `detail`: Kotlin's
/// generated exception already uses `message`.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Error)]
pub enum CoreAudioError {
    InvalidConfig { detail: String },
}

impl CoreAudioError {
    pub fn detail(&self) -> &str {
        match self {
            CoreAudioError::InvalidConfig { detail } => detail,
        }
    }

    fn invalid(detail: &str) -> Self {
        CoreAudioError::InvalidConfig {
            detail: detail.to_owned(),
        }
    }
}

impl std::fmt::Display for CoreAudioError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.detail())
    }
}

impl std::error::Error for CoreAudioError {}

/// The length of one frame the platform audio source takes, in milliseconds.
pub(crate) const FRAME_MS: u32 = 10;

/// Checks the settings of a custom audio track: the sample rate is a positive
/// multiple of 100, there are 1 or 2 channels, and the buffer holds at least
/// one 10 ms frame.
#[uniffi::export]
pub fn core_audio_validate_track_config(
    sample_rate_hz: u32,
    channel_count: u32,
    max_buffered_duration_ms: u32,
) -> Result<(), CoreAudioError> {
    if sample_rate_hz == 0 || !sample_rate_hz.is_multiple_of(100) {
        return Err(CoreAudioError::invalid(
            "createCustomAudioTrack: sampleRateHz must be a positive multiple of 100.",
        ));
    }
    if channel_count != 1 && channel_count != 2 {
        return Err(CoreAudioError::invalid(
            "createCustomAudioTrack: channelCount must be 1 or 2.",
        ));
    }
    if max_buffered_duration_ms < FRAME_MS {
        return Err(CoreAudioError::invalid(
            "createCustomAudioTrack: maxBufferedDurationMs must be an integer of at least 10 (one 10 ms frame).",
        ));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn default_settings_are_accepted() {
        assert!(core_audio_validate_track_config(48_000, 1, 60_000).is_ok());
        assert!(core_audio_validate_track_config(16_000, 2, 10).is_ok());
    }

    #[test]
    fn sample_rate_must_be_a_positive_multiple_of_100() {
        for rate in [0, 44_150, 48_001, 1] {
            let error = core_audio_validate_track_config(rate, 1, 100).unwrap_err();
            assert!(error.detail().contains("sampleRateHz"), "{rate}");
        }
    }

    #[test]
    fn channels_must_be_one_or_two() {
        for channels in [0, 3, 8] {
            let error = core_audio_validate_track_config(48_000, channels, 100).unwrap_err();
            assert!(error.detail().contains("channelCount"));
        }
    }

    #[test]
    fn buffer_must_hold_one_frame() {
        let error = core_audio_validate_track_config(48_000, 1, 9).unwrap_err();
        assert!(error.detail().contains("maxBufferedDurationMs"));
        assert!(core_audio_validate_track_config(48_000, 1, 10).is_ok());
    }
}
