//! Real-time pacing for one custom audio track.
//!
//! The app pushes PCM in chunks of any size, whenever it has them. The
//! platform audio source (WebRTC's external audio source) wants exactly one
//! 10 ms frame per call, in real time. This scheduler sits between the two: a
//! queue takes the pushes, and a thread hands one 10 ms frame to the platform
//! every 10 ms, or silence when less than a whole frame is queued. The track
//! behaves like a live microphone that never stops.
//!
//! Port of `FJAudioFrameScheduler.cpp` from `react-native-webrtc`. It imports
//! nothing from the connection code.

use std::collections::VecDeque;
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle, ThreadId};
use std::time::{Duration, Instant};

use super::validate::{core_audio_validate_track_config, CoreAudioError, FRAME_MS};
use super::{f32le_samples, s16le_samples};

const FRAME_INTERVAL: Duration = Duration::from_millis(FRAME_MS as u64);

/// Receives one 10 ms frame at a time. Called on the scheduler thread, never
/// while the scheduler holds a lock.
#[uniffi::export(with_foreign)]
pub trait CoreAudioFrameSink: Send + Sync {
    /// `bytes` holds `frames * channels` little-endian 16-bit samples,
    /// interleaved. `frames` is `sample_rate_hz / 100`.
    fn on_frame(&self, bytes: Vec<u8>, frames: u32);
}

struct Shared {
    queue: Mutex<VecDeque<i16>>,
    running: AtomicBool,
    /// Set by `stop`. Pushes after that are dropped and `start` does nothing.
    stopped: AtomicBool,
}

#[derive(uniffi::Object)]
pub struct CoreAudioFrameScheduler {
    channels: usize,
    /// One 10 ms frame, in samples (frames times channels).
    samples_per_frame: usize,
    max_buffered_samples: usize,
    sink: Arc<dyn CoreAudioFrameSink>,
    shared: Arc<Shared>,
    thread: Mutex<Option<(JoinHandle<()>, ThreadId)>>,
}

#[uniffi::export]
impl CoreAudioFrameScheduler {
    /// Does not start the thread. Call `start`. Pushes before `start` are
    /// queued.
    #[uniffi::constructor]
    pub fn new(
        sample_rate_hz: u32,
        channel_count: u32,
        max_buffered_duration_ms: u32,
        sink: Arc<dyn CoreAudioFrameSink>,
    ) -> Result<Arc<Self>, CoreAudioError> {
        core_audio_validate_track_config(sample_rate_hz, channel_count, max_buffered_duration_ms)?;
        let channels = channel_count as usize;
        let samples_per_frame = (sample_rate_hz / 100) as usize * channels;
        // A capacity below one frame would cut every push back under a whole
        // frame, and the track would play silence forever.
        let max_buffered_samples =
            (sample_rate_hz as u64 * channels as u64 * max_buffered_duration_ms as u64 / 1000)
                as usize;
        Ok(Arc::new(Self {
            channels,
            samples_per_frame,
            max_buffered_samples: max_buffered_samples.max(samples_per_frame),
            sink,
            shared: Arc::new(Shared {
                queue: Mutex::new(VecDeque::new()),
                running: AtomicBool::new(false),
                stopped: AtomicBool::new(false),
            }),
            thread: Mutex::new(None),
        }))
    }

    /// Starts the thread. Does nothing when already started or stopped.
    pub fn start(&self) {
        if self.shared.stopped.load(Ordering::SeqCst)
            || self.shared.running.swap(true, Ordering::SeqCst)
        {
            return;
        }
        let shared = self.shared.clone();
        let sink = self.sink.clone();
        let samples_per_frame = self.samples_per_frame;
        let frames = (samples_per_frame / self.channels) as u32;
        let handle = thread::Builder::new()
            .name("fishjam-audio-frames".to_owned())
            .spawn(move || run(&shared, &*sink, samples_per_frame, frames))
            .expect("failed to spawn the audio frame thread");
        let id = handle.thread().id();
        *self.thread.lock().unwrap() = Some((handle, id));
    }

    /// Stops the thread and waits for it. No frame reaches the sink after this
    /// returns. Safe to call twice and from the sink itself.
    pub fn stop(&self) {
        self.shared.stopped.store(true, Ordering::SeqCst);
        self.shared.running.store(false, Ordering::SeqCst);
        let taken = self.thread.lock().unwrap().take();
        if let Some((handle, id)) = taken {
            // A stop from inside the sink would wait for itself.
            if thread::current().id() != id {
                let _ = handle.join();
            }
        }
        self.shared.queue.lock().unwrap().clear();
    }

    /// Adds little-endian 16-bit samples, interleaved. A trailing partial
    /// sample is dropped. So is a trailing partial stereo frame, so left and
    /// right never swap.
    pub fn push_s16le(&self, bytes: Vec<u8>) {
        self.push(s16le_samples(&bytes));
    }

    /// Adds little-endian 32-bit float samples in -1 to 1 (clamped),
    /// interleaved. Dropping rules are the same as `push_s16le`.
    pub fn push_f32le(&self, bytes: Vec<u8>) {
        // Converted here, not under the queue lock: a push can hold a minute
        // of audio, and holding the lock that long would delay a frame.
        let samples = f32le_samples(&bytes)
            .into_iter()
            .map(float_to_s16)
            .collect();
        self.push(samples);
    }
}

impl CoreAudioFrameScheduler {
    fn push(&self, mut samples: Vec<i16>) {
        samples.truncate(samples.len() - samples.len() % self.channels);
        if samples.is_empty() || self.shared.stopped.load(Ordering::SeqCst) {
            return;
        }
        let mut queue = self.shared.queue.lock().unwrap();
        queue.extend(samples);
        if queue.len() > self.max_buffered_samples {
            // Whole frames, oldest first, so what is left stays frame-aligned.
            let excess = queue.len() - self.max_buffered_samples;
            let frames_to_drop = excess.div_ceil(self.samples_per_frame);
            let samples_to_drop = (frames_to_drop * self.samples_per_frame).min(queue.len());
            queue.drain(..samples_to_drop);
        }
    }
}

impl Drop for CoreAudioFrameScheduler {
    fn drop(&mut self) {
        self.stop();
    }
}

fn float_to_s16(sample: f32) -> i16 {
    (sample.clamp(-1.0, 1.0) * 32767.0).round() as i16
}

fn run(shared: &Shared, sink: &dyn CoreAudioFrameSink, samples_per_frame: usize, frames: u32) {
    let mut next_deadline = Instant::now() + FRAME_INTERVAL;
    while shared.running.load(Ordering::SeqCst) {
        let samples: Vec<i16> = {
            let mut queue = shared.queue.lock().unwrap();
            if queue.len() >= samples_per_frame {
                queue.drain(..samples_per_frame).collect()
            } else {
                // Less than a whole frame: play silence and keep the partial
                // data for the next tick, so the stream never has a gap.
                vec![0; samples_per_frame]
            }
        };
        let bytes: Vec<u8> = samples
            .iter()
            .flat_map(|sample| sample.to_le_bytes())
            .collect();
        // The sink is platform code. If it throws, drop this frame and keep
        // the thread: a panic would end the thread and the track would go
        // quiet for good.
        let _ = catch_unwind(AssertUnwindSafe(|| sink.on_frame(bytes, frames)));

        let now = Instant::now();
        if next_deadline > now {
            thread::sleep(next_deadline - now);
        }
        next_deadline += FRAME_INTERVAL;
        // After a long stall (the device slept, a debugger paused us) start
        // again from now. Sending the missed frames at once would burst into
        // the encoder.
        let now = Instant::now();
        if next_deadline + FRAME_INTERVAL < now {
            next_deadline = now + FRAME_INTERVAL;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicUsize;

    #[derive(Default)]
    struct Recorder {
        frames: Mutex<Vec<(Vec<i16>, u32)>>,
    }

    impl CoreAudioFrameSink for Recorder {
        fn on_frame(&self, bytes: Vec<u8>, frames: u32) {
            let samples = s16le_samples(&bytes);
            self.frames.lock().unwrap().push((samples, frames));
        }
    }

    impl Recorder {
        fn frames(&self) -> Vec<Vec<i16>> {
            self.frames
                .lock()
                .unwrap()
                .iter()
                .map(|(samples, _)| samples.clone())
                .collect()
        }

        fn count(&self) -> usize {
            self.frames.lock().unwrap().len()
        }
    }

    fn s16_bytes(samples: &[i16]) -> Vec<u8> {
        samples.iter().flat_map(|s| s.to_le_bytes()).collect()
    }

    fn f32_bytes(samples: &[f32]) -> Vec<u8> {
        samples.iter().flat_map(|s| s.to_le_bytes()).collect()
    }

    fn scheduler(
        rate: u32,
        channels: u32,
        buffer_ms: u32,
    ) -> (Arc<CoreAudioFrameScheduler>, Arc<Recorder>) {
        let recorder = Arc::new(Recorder::default());
        let scheduler =
            CoreAudioFrameScheduler::new(rate, channels, buffer_ms, recorder.clone()).unwrap();
        (scheduler, recorder)
    }

    fn sleep_ms(ms: u64) {
        thread::sleep(Duration::from_millis(ms));
    }

    fn is_silence(frame: &[i16]) -> bool {
        frame.iter().all(|sample| *sample == 0)
    }

    #[test]
    fn an_empty_queue_plays_silence_of_the_right_size() {
        let (scheduler, recorder) = scheduler(48_000, 1, 1000);
        scheduler.start();
        sleep_ms(100);
        scheduler.stop();

        let frames = recorder.frames();
        assert!(frames.len() >= 2);
        for frame in frames {
            assert_eq!(frame.len(), 480);
            assert!(is_silence(&frame));
        }
        assert!(recorder
            .frames
            .lock()
            .unwrap()
            .iter()
            .all(|(_, n)| *n == 480));
    }

    #[test]
    fn queued_data_plays_in_order_and_then_silence_resumes() {
        let (scheduler, recorder) = scheduler(48_000, 1, 1000);
        scheduler.push_s16le(s16_bytes(&vec![1000; 480 * 3]));
        scheduler.start();
        sleep_ms(100);
        scheduler.stop();

        let frames = recorder.frames();
        assert!(frames.len() >= 4);
        for (index, frame) in frames.iter().enumerate() {
            if index < 3 {
                assert!(frame.iter().all(|sample| *sample == 1000));
            } else {
                assert!(is_silence(frame));
            }
        }
    }

    #[test]
    fn a_stereo_push_with_an_odd_sample_count_keeps_the_channels_apart() {
        let (scheduler, recorder) = scheduler(48_000, 2, 1000);
        // One stereo frame is 960 samples. Push 961 twice: the extra sample
        // of each push is dropped and exactly two frames remain.
        let pcm: Vec<i16> = (0..961)
            .map(|i| if i % 2 == 0 { 111 } else { 222 })
            .collect();
        scheduler.push_s16le(s16_bytes(&pcm));
        scheduler.push_s16le(s16_bytes(&pcm));
        scheduler.start();
        sleep_ms(60);
        scheduler.stop();

        let data: Vec<Vec<i16>> = recorder
            .frames()
            .into_iter()
            .filter(|frame| !is_silence(frame))
            .collect();
        assert_eq!(data.len(), 2);
        for frame in data {
            assert_eq!(frame.len(), 960);
            for (index, sample) in frame.iter().enumerate() {
                assert_eq!(*sample, if index % 2 == 0 { 111 } else { 222 });
            }
        }
    }

    #[test]
    fn floats_are_converted_and_clamped() {
        let (scheduler, recorder) = scheduler(48_000, 1, 1000);
        let pcm: Vec<f32> = (0..480).map(|i| [0.5, -0.5, 2.0, -2.0][i % 4]).collect();
        scheduler.push_f32le(f32_bytes(&pcm));
        scheduler.start();
        sleep_ms(40);
        scheduler.stop();

        let frames = recorder.frames();
        let first = frames.first().unwrap();
        assert!(!is_silence(first));
        for quad in first.as_chunks::<4>().0 {
            assert!((quad[0] as i32 - 16384).abs() <= 1);
            assert!((quad[1] as i32 + 16384).abs() <= 1);
            assert_eq!(quad[2], 32767);
            assert_eq!(quad[3], -32767);
        }
    }

    #[test]
    fn a_partial_sample_at_the_end_of_the_bytes_is_dropped() {
        let (scheduler, recorder) = scheduler(48_000, 1, 1000);
        let mut bytes = s16_bytes(&vec![7; 480]);
        bytes.push(0xFF);
        scheduler.push_s16le(bytes);
        scheduler.start();
        sleep_ms(40);
        scheduler.stop();

        let data = recorder
            .frames()
            .into_iter()
            .filter(|frame| !is_silence(frame))
            .count();
        assert_eq!(data, 1);
    }

    #[test]
    fn overflow_drops_the_oldest_whole_frames() {
        // 20 ms of buffer at 48 kHz mono holds two frames.
        let (scheduler, recorder) = scheduler(48_000, 1, 20);
        let pcm: Vec<i16> = (0..480 * 5).map(|i| (i / 480) as i16).collect();
        scheduler.push_s16le(s16_bytes(&pcm));
        scheduler.start();
        sleep_ms(60);
        scheduler.stop();

        let values: Vec<i16> = recorder
            .frames()
            .into_iter()
            .filter(|frame| !is_silence(frame))
            .map(|frame| {
                assert!(frame.iter().all(|sample| *sample == frame[0]));
                frame[0]
            })
            .collect();
        // Frame 0 is all zeros, so it reads as silence; only 3 and 4 remain.
        assert_eq!(values, vec![3, 4]);
    }

    #[test]
    fn a_buffer_of_one_frame_still_plays() {
        // 10 ms is the smallest buffer the checks accept: one frame.
        let (scheduler, recorder) = scheduler(48_000, 1, 10);
        scheduler.push_s16le(s16_bytes(&vec![1000; 480 * 3]));
        scheduler.start();
        sleep_ms(60);
        scheduler.stop();

        let data = recorder
            .frames()
            .into_iter()
            .filter(|frame| !is_silence(frame))
            .count();
        assert_eq!(data, 1);
    }

    #[test]
    fn invalid_settings_are_refused() {
        let recorder = Arc::new(Recorder::default());
        assert!(CoreAudioFrameScheduler::new(44_150, 1, 100, recorder.clone()).is_err());
        assert!(CoreAudioFrameScheduler::new(48_000, 3, 100, recorder.clone()).is_err());
        assert!(CoreAudioFrameScheduler::new(48_000, 1, 5, recorder).is_err());
    }

    struct Failing {
        calls: AtomicUsize,
        after_failures: AtomicUsize,
    }

    impl CoreAudioFrameSink for Failing {
        fn on_frame(&self, _bytes: Vec<u8>, _frames: u32) {
            if self.calls.fetch_add(1, Ordering::SeqCst) < 2 {
                panic!("sink failed");
            }
            self.after_failures.fetch_add(1, Ordering::SeqCst);
        }
    }

    #[test]
    fn a_failing_sink_loses_that_frame_and_the_thread_keeps_going() {
        let sink = Arc::new(Failing {
            calls: AtomicUsize::new(0),
            after_failures: AtomicUsize::new(0),
        });
        let scheduler = CoreAudioFrameScheduler::new(48_000, 1, 1000, sink.clone()).unwrap();
        scheduler.start();
        sleep_ms(100);
        scheduler.stop();
        assert!(sink.after_failures.load(Ordering::SeqCst) >= 1);
    }

    #[test]
    fn stop_is_final_and_can_be_repeated() {
        let (scheduler, recorder) = scheduler(48_000, 1, 1000);
        scheduler.start();
        sleep_ms(30);
        scheduler.stop();
        let count = recorder.count();
        sleep_ms(50);
        assert_eq!(recorder.count(), count);
        scheduler.stop();
        scheduler.start();
        sleep_ms(30);
        assert_eq!(recorder.count(), count, "start after stop does nothing");
        drop(scheduler);
        assert_eq!(recorder.count(), count);
    }

    #[test]
    fn frames_come_about_every_10_ms() {
        let (scheduler, recorder) = scheduler(48_000, 1, 1000);
        scheduler.start();
        sleep_ms(200);
        scheduler.stop();
        // 20 expected. The wide range keeps a slow CI machine from failing.
        let count = recorder.count();
        assert!((10..=40).contains(&count), "{count}");
    }
}
