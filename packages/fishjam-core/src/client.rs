use std::collections::HashMap;
use std::sync::{Arc, Mutex, MutexGuard, Weak};
use std::time::Duration;

use prost::Message;

use crate::auth::{auth_error_reason, join_error_reason, normalize_close_reason};
use crate::fishjam::media_events::{
    channel_message, peer, server, ChannelMessage, ChannelMessageBinaryPayload,
};
use crate::fishjam::{peer_message, PeerMessage};
use crate::local_sources::{self, LocalSource};
use crate::negotiation::{self, LocalTrack, RemotePeer};
use crate::platform_log;
use crate::reconnect::{
    classify_network_change, NetworkChange, ReconnectConfig, ReconnectManager, ReconnectOutcome,
};
use crate::sdk::{
    BandwidthErrorReason, ClientConfig, CoreError, IceServer, JoinErrorReason, NegotiationStatus,
    PeerState, PeerStatus, ReconnectionStatus, RoomState, SdkEvent, SdpType, TrackKind,
    TrackMetadata, TrackState, TrackType, VadStatus, Variant,
};
use crate::signaling::{
    Scheduler, SignalingSocket, SocketConnector, SocketListener, TokioScheduler,
    TungsteniteConnector,
};
use crate::url::websocket_url;

/// `authRequest.sdk_version`, same shape as `${clientType}-${packageVersion}` in ts-client.
/// Android sends `android-<version>`. iOS sends `ios-<version>`.
/// An empty client type uses the build target (`android`, `ios`, or `mobile` on the host).
pub fn sdk_version(client_type: &str) -> String {
    let client_type = if client_type.is_empty() {
        default_client_type()
    } else {
        client_type
    };
    format!("{client_type}-{}", env!("CARGO_PKG_VERSION"))
}

fn default_client_type() -> &'static str {
    #[cfg(target_os = "android")]
    {
        "android"
    }
    #[cfg(target_os = "ios")]
    {
        "ios"
    }
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        "mobile"
    }
}

type EventCallback = Box<dyn Fn(SdkEvent) + Send + Sync>;

pub struct FishjamClient {
    inner: Arc<Inner>,
}

struct Inner {
    /// Held while events are delivered, so `on_event` sees them in the order they happened.
    emit_lock: Mutex<()>,
    state: Mutex<State>,
    connector: Box<dyn SocketConnector>,
    /// Runs reconnection backoff/offline timers; swapped for a fake in tests.
    scheduler: Box<dyn Scheduler>,
    on_event: EventCallback,
}

struct State {
    config: ClientConfig,
    peer_status: PeerStatus,
    socket: Option<Box<dyn SignalingSocket>>,
    /// The socket of the session that a retry replaced. It stays open until the
    /// new session connects, so other peers do not see this peer leave and join
    /// again. Closed on `Connected`, on `disconnect`, on `end_session`, and on drop.
    /// Its callbacks are ignored because their generation is stale.
    previous_socket: Option<Box<dyn SignalingSocket>>,
    socket_open: bool,
    /// Incremented for every socket, so callbacks from an old socket are ignored.
    generation: u64,
    peer_token: String,
    peer_metadata_json: String,
    local_endpoint_id: Option<String>,
    local_metadata_json: String,
    is_audio_only: bool,
    ice_servers: Vec<IceServer>,
    peer_connection_open: bool,
    ongoing_renegotiation: bool,
    /// Data channels were requested after this cycle's offer may already have
    /// been created, so they need one more offer once the answer arrives.
    renegotiate_after_answer: bool,
    recv_video: i32,
    recv_audio: i32,
    recv_video_mids: Vec<String>,
    recv_audio_mids: Vec<String>,
    local_tracks: Vec<LocalTrack>,
    /// What the app wants published. Survives leave and reconnects.
    local_sources: Vec<LocalSource>,
    remote_peers: Vec<RemotePeer>,
    mid_to_track_id: HashMap<String, String>,
    pending_offer_sdp: String,
    reconnect: ReconnectManager,
    /// The OS's last-reported default network, as seen through
    /// `network_status_changed`. Used to classify the next report (lost,
    /// available, or changed to a different network).
    network_online: bool,
    network_id: String,
    /// Set by a reconnect decision for `Inner::apply_pending_schedule` to
    /// act on once the state lock is released.
    pending_schedule: Option<PendingSchedule>,
}

/// What `Inner::apply_pending_schedule` should do once a `State` method
/// (run while the lock was held) decided a reconnect attempt or offline
/// timeout needs to be scheduled.
enum PendingSchedule {
    /// Open a new socket, after an optional delay (`None` = immediately).
    /// `fresh_network` is passed through to
    /// `ReconnectManager::note_attempt_started` once it actually opens.
    Attempt {
        delay: Option<Duration>,
        fresh_network: bool,
    },
    /// If still offline after this long, give up.
    OfflineTimeout(Duration),
}

impl FishjamClient {
    pub fn new(config: ClientConfig, on_event: impl Fn(SdkEvent) + Send + Sync + 'static) -> Self {
        Self::with_connector(config, Box::new(TungsteniteConnector), on_event)
    }

    pub fn with_connector(
        config: ClientConfig,
        connector: Box<dyn SocketConnector>,
        on_event: impl Fn(SdkEvent) + Send + Sync + 'static,
    ) -> Self {
        Self::with_connector_and_scheduler(config, connector, Box::new(TokioScheduler), on_event)
    }

    /// Same as [`Self::with_connector`], with the scheduler used for
    /// reconnection backoff/offline timers also overridable — mainly for
    /// tests, so a fake scheduler can fire attempts on demand instead of
    /// waiting for real delays.
    pub fn with_connector_and_scheduler(
        config: ClientConfig,
        connector: Box<dyn SocketConnector>,
        scheduler: Box<dyn Scheduler>,
        on_event: impl Fn(SdkEvent) + Send + Sync + 'static,
    ) -> Self {
        platform_log::install(config.debug);
        let reconnect =
            ReconnectManager::new(ReconnectConfig::resolve(config.reconnect_config.as_ref()));
        Self {
            inner: Arc::new(Inner {
                emit_lock: Mutex::new(()),
                state: Mutex::new(State {
                    config,
                    peer_status: PeerStatus::Idle,
                    socket: None,
                    previous_socket: None,
                    socket_open: false,
                    generation: 0,
                    peer_token: String::new(),
                    peer_metadata_json: String::new(),
                    local_endpoint_id: None,
                    local_metadata_json: String::new(),
                    is_audio_only: false,
                    ice_servers: Vec::new(),
                    peer_connection_open: false,
                    ongoing_renegotiation: false,
                    renegotiate_after_answer: false,
                    recv_video: 0,
                    recv_audio: 0,
                    recv_video_mids: Vec::new(),
                    recv_audio_mids: Vec::new(),
                    local_tracks: Vec::new(),
                    local_sources: Vec::new(),
                    remote_peers: Vec::new(),
                    mid_to_track_id: HashMap::new(),
                    pending_offer_sdp: String::new(),
                    reconnect,
                    network_online: true,
                    network_id: String::new(),
                    pending_schedule: None,
                }),
                connector,
                scheduler,
                on_event: Box::new(on_event),
            }),
        }
    }

    pub fn join_room(&self, peer_token: &str, peer_metadata_json: &str) -> Result<(), CoreError> {
        log::debug!("Connecting");
        let fishjam_id = self.inner.lock_state().config.fishjam_id.clone();
        let url = websocket_url(&fishjam_id).map_err(failed)?;

        let weak = Arc::downgrade(&self.inner);
        self.inner.process(|state, events| {
            if state.socket.is_some() {
                state.disconnect(events);
            }
            state.generation += 1;
            state.reset_reconnection(events);
            state.peer_token = peer_token.to_owned();
            state.peer_metadata_json = peer_metadata_json.to_owned();
            state.set_status(PeerStatus::Connecting, None, events);

            let listener = Arc::new(Listener {
                inner: weak,
                generation: state.generation,
            });
            state.socket = Some(self.inner.connector.connect(&url, listener));
        });
        Ok(())
    }

    pub fn leave_room(&self) {
        self.inner.process(|state, events| state.disconnect(events));
    }

    /// Replaces the peer part of the local metadata and tells the server.
    /// The server part from the last `connected` event stays in the room
    /// snapshot. Fails until the server has accepted this peer.
    pub fn update_peer_metadata(&self, peer_metadata_json: &str) -> Result<(), CoreError> {
        let mut result = Err(error("update peer metadata failed"));
        self.inner.process(|state, events| {
            result = state.update_peer_metadata(peer_metadata_json, events);
        });
        result
    }

    pub fn peer_status(&self) -> PeerStatus {
        self.inner.lock_state().peer_status
    }

    pub fn room_state(&self) -> RoomState {
        let state = self.inner.lock_state();
        state.room_snapshot()
    }

    pub fn add_track(&self, kind: TrackKind, metadata: TrackMetadata) -> Result<String, CoreError> {
        let mut result = Err(error("add track failed"));
        self.inner.process(|state, events| {
            result = state.add_track(kind, metadata.clone(), events);
        });
        result
    }

    pub fn remove_track(&self, track_id: &str) -> Result<(), CoreError> {
        let mut result = Err(error("remove track failed"));
        self.inner.process(|state, events| {
            result = state.remove_track(track_id, events);
        });
        result
    }

    /// Sets what is published for `source_id`. Publishes now when connected,
    /// otherwise on the next connect. On a live source this keeps the track
    /// id and emits `LocalSourceReplaced`.
    pub fn set_local_source(
        &self,
        source_id: &str,
        media_id: &str,
        kind: TrackKind,
        track_type: TrackType,
    ) -> Result<(), CoreError> {
        let mut result = Err(error("set local source failed"));
        self.inner.process(|state, events| {
            result = state.set_local_source(source_id, media_id, kind, track_type, events);
        });
        result
    }

    /// Stops publishing `source_id` and forgets it. Unknown ids are ignored.
    pub fn remove_local_source(&self, source_id: &str) {
        self.inner.process(|state, events| {
            state.remove_local_source(source_id, events);
        });
    }

    /// Mutes `source_id`. Unknown ids and sources with no track are forgotten
    /// or ignored; a live track stays in the room with `paused` set.
    pub fn mute_local_source(&self, source_id: &str) {
        self.inner.process(|state, events| {
            state.mute_local_source(source_id, events);
        });
    }

    /// One number, or one kbps value per simulcast layer. Video limits are
    /// clamped to the caps. A layer list on audio or on a single-encoding
    /// track is an error.
    pub fn set_track_bandwidth(
        &self,
        track_id: &str,
        single_kbps: Option<u32>,
        layers: Vec<(Variant, u32)>,
    ) -> Result<(), CoreError> {
        let mut result = Err(error("set track bandwidth failed"));
        self.inner.process(|state, events| {
            result = state.set_track_bandwidth(track_id, single_kbps, &layers, events);
        });
        result
    }

    /// One simulcast layer, in kbps. `0` means that layer's cap.
    pub fn set_encoding_bandwidth(
        &self,
        track_id: &str,
        variant: Variant,
        kbps: u32,
    ) -> Result<(), CoreError> {
        let mut result = Err(error("set encoding bandwidth failed"));
        self.inner.process(|state, events| {
            result = state.set_encoding_bandwidth(track_id, variant, kbps, events);
        });
        result
    }

    /// Asks the server to send this remote track at `variant`. Does not change
    /// the current encoding until the server reports the switch.
    pub fn set_target_track_variant(
        &self,
        track_id: &str,
        variant: Variant,
    ) -> Result<(), CoreError> {
        let mut result = Err(error("set target track variant failed"));
        self.inner.process(|state, _events| {
            result = state.set_target_track_variant(track_id, variant);
        });
        result
    }

    /// Asks the server for a new offer/answer cycle so the SDK can add its
    /// data channels to the peer connection before the offer is created.
    /// Fails until the server has accepted this peer.
    pub fn create_data_channels(&self) -> Result<(), CoreError> {
        let mut result = Err(error("create data channels failed"));
        self.inner.process(|state, _events| {
            result = state.create_data_channels();
        });
        result
    }

    /// Wraps `data` in a `ChannelMessage` sent from this peer to every peer.
    pub fn encode_data_message(&self, data: Vec<u8>) -> Vec<u8> {
        let source = self.inner.lock_state().local_id();
        ChannelMessage {
            source,
            destinations: vec!["*".to_owned()],
            payload: Some(channel_message::Payload::Binary(
                ChannelMessageBinaryPayload { data },
            )),
        }
        .encode_to_vec()
    }

    pub fn create_offer_result(&self, sdp: &str) {
        let sdp = sdp.to_owned();
        self.inner
            .process(|state, events| state.create_offer_result(sdp.clone(), events));
    }

    pub fn set_local_description_result(&self, mid_to_track_id: HashMap<String, String>) {
        self.inner.process(|state, events| {
            state.set_local_description_result(mid_to_track_id.clone(), events)
        });
    }

    pub fn set_remote_description_result(&self) {}

    pub fn set_remote_description_failed(&self, error_message: &str) {
        let message = error_message.to_owned();
        self.inner.process(|state, events| {
            state.fail_terminally(error(&message), events);
        });
        self.inner.apply_pending_schedule();
    }

    pub fn add_ice_candidate_result(&self) {}

    pub fn local_ice_candidate(
        &self,
        candidate: &str,
        sdp_mid: &str,
        sdp_m_line_index: i32,
        username_fragment: &str,
    ) {
        if candidate.is_empty() {
            return;
        }
        let candidate = candidate.to_owned();
        let sdp_mid = sdp_mid.to_owned();
        let username_fragment = username_fragment.to_owned();
        self.inner.process(|state, _events| {
            state.send_media_event(peer::media_event::Content::Candidate(
                crate::fishjam::media_events::Candidate {
                    candidate,
                    sdp_m_line_index,
                    sdp_mid,
                    username_fragment,
                },
            ));
        });
    }

    pub fn remote_track_ready(&self, mid: &str) {
        let mid = mid.to_owned();
        self.inner
            .process(|state, events| state.remote_track_ready(&mid, events));
    }

    pub fn peer_connection_state_changed(
        &self,
        connection_state: &str,
        ice_connection_state: &str,
    ) {
        let connection_state = connection_state.to_owned();
        let ice_connection_state = ice_connection_state.to_owned();
        self.inner.process(|state, events| {
            state.peer_connection_state_changed(&connection_state, &ice_connection_state, events);
        });
        self.inner.apply_pending_schedule();
    }

    /// Reported by the native layer when the OS's default network path
    /// changes. `network_id` identifies which network is current (opaque,
    /// e.g. interface type); empty when offline.
    pub fn network_status_changed(&self, online: bool, network_id: &str) {
        let network_id = network_id.to_owned();
        self.inner.process(|state, events| {
            state.network_status_changed(online, &network_id, events);
        });
        self.inner.apply_pending_schedule();
    }
}

/// The binary payload of a `ChannelMessage`, or `None` when `bytes` is not one
/// or carries no binary payload.
pub fn decode_data_message(bytes: &[u8]) -> Option<Vec<u8>> {
    match ChannelMessage::decode(bytes).ok()?.payload? {
        channel_message::Payload::Binary(binary) => Some(binary.data),
    }
}

/// `current` is the server's `{"peer": …, "server": …}` object. The new
/// value replaces `peer` and leaves `server` in place. Anything that is
/// not that object is replaced, so a later read still splits the same way.
fn with_peer_metadata(current: &str, peer_json: &str) -> String {
    let peer_value = serde_json::from_str(peer_json).unwrap_or(serde_json::Value::Null);
    let mut object = match serde_json::from_str::<serde_json::Value>(current) {
        Ok(serde_json::Value::Object(map))
            if map.keys().all(|key| key == "peer" || key == "server") =>
        {
            map
        }
        _ => serde_json::Map::new(),
    };
    object.insert("peer".to_owned(), peer_value);
    serde_json::Value::Object(object).to_string()
}

const TRACK_TYPE_ERROR_MESSAGE: &str = "Attempted to add video track to audio-only room. Please refer to the docs at https://docs.fishjam.io/how-to/backend/audio-only-calls";

fn track_type_error() -> CoreError {
    CoreError::TrackType {
        detail: TRACK_TYPE_ERROR_MESSAGE.to_owned(),
    }
}

fn failed(detail: String) -> CoreError {
    CoreError::Failed {
        detail,
        auth_reason: None,
        join_reason: None,
    }
}

fn error(message: &str) -> CoreError {
    let normalized = normalize_close_reason(message);
    let auth_reason = auth_error_reason(&normalized);
    let join_reason = join_error_reason(&normalized);
    if auth_reason.is_none() && join_reason.is_none() {
        return failed(message.to_owned());
    }
    CoreError::Failed {
        detail: normalized,
        auth_reason,
        join_reason,
    }
}

fn bandwidth_error(reason: BandwidthErrorReason, message: impl Into<String>) -> CoreError {
    CoreError::Bandwidth {
        detail: message.into(),
        reason,
    }
}

impl Drop for FishjamClient {
    fn drop(&mut self) {
        // Hold the event lock so a callback cannot run after this returns.
        self.inner.process(|state, _events| {
            if let Some(socket) = state.socket.take() {
                socket.close();
            }
            state.close_previous_socket();
            state.socket_open = false;
            state.generation += 1;
        });
    }
}

impl Inner {
    fn lock_state(&self) -> MutexGuard<'_, State> {
        self.state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn process(&self, f: impl FnOnce(&mut State, &mut Vec<SdkEvent>)) {
        let _emit = self
            .emit_lock
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let mut events = Vec::new();
        {
            let mut state = self.lock_state();
            f(&mut state, &mut events);
        }
        for event in events {
            (self.on_event)(event);
        }
    }

    fn process_socket(&self, generation: u64, f: impl FnOnce(&mut State, &mut Vec<SdkEvent>)) {
        self.process(|state, events| {
            if state.generation == generation && state.socket.is_some() {
                f(state, events);
            }
        });
    }

    /// Runs whatever `State` asked for after a reconnect decision: opening a
    /// new socket (now or after a delay) or arming the offline timeout.
    /// Called after `process`/`process_socket` returns, never from inside
    /// it, so it never runs while the state lock is held.
    fn apply_pending_schedule(self: &Arc<Self>) {
        let pending = {
            let mut state = self.lock_state();
            state
                .pending_schedule
                .take()
                .map(|pending| (pending, state.reconnect.generation()))
        };
        let Some((pending, generation)) = pending else {
            return;
        };
        match pending {
            PendingSchedule::Attempt {
                delay: None,
                fresh_network,
            } => self.fire_attempt(generation, fresh_network),
            PendingSchedule::Attempt {
                delay: Some(delay),
                fresh_network,
            } => {
                let weak = Arc::downgrade(self);
                self.scheduler.schedule(
                    delay,
                    Box::new(move || {
                        if let Some(inner) = weak.upgrade() {
                            inner.fire_attempt(generation, fresh_network);
                        }
                    }),
                );
            }
            PendingSchedule::OfflineTimeout(timeout) => {
                let weak = Arc::downgrade(self);
                self.scheduler.schedule(
                    timeout,
                    Box::new(move || {
                        if let Some(inner) = weak.upgrade() {
                            inner.fire_offline_timeout(generation);
                        }
                    }),
                );
            }
        }
    }

    /// Opens a new socket for a reconnect attempt, reusing the stored
    /// `peer_token` (so the rejoin reuses the same auth) and
    /// `peer_metadata_json` (the last peer metadata). No-ops if
    /// `reconnect_generation` no longer matches — a `reset`, terminal
    /// close, or newer decision superseded this one in the meantime.
    fn fire_attempt(self: &Arc<Self>, reconnect_generation: u64, fresh_network: bool) {
        let weak = Arc::downgrade(self);
        self.process(|state, events| {
            if state.reconnect.generation() != reconnect_generation {
                return;
            }
            let url = match websocket_url(&state.config.fishjam_id) {
                Ok(url) => url,
                Err(message) => {
                    // Extremely unlikely: the same URL already worked for
                    // the original join. Treat it like another retryable
                    // loss of this attempt.
                    let outcome = state.reconnect.on_retryable_loss();
                    state.apply_reconnect_outcome(outcome, error(&message), events);
                    return;
                }
            };
            state.reconnect.note_attempt_started(fresh_network);
            log::debug!("Reconnecting");
            state.generation += 1;
            let listener = Arc::new(Listener {
                inner: weak.clone(),
                generation: state.generation,
            });
            state.socket = Some(self.connector.connect(&url, listener));
        });
        self.apply_pending_schedule();
    }

    /// The device stayed offline past `offline_timeout`: give up.
    fn fire_offline_timeout(self: &Arc<Self>, reconnect_generation: u64) {
        self.process(|state, events| {
            if state.reconnect.generation() != reconnect_generation {
                return;
            }
            let outcome = state.reconnect.on_offline_timeout();
            state.apply_reconnect_outcome(
                outcome,
                error("Offline for too long while reconnecting"),
                events,
            );
        });
        self.apply_pending_schedule();
    }
}

struct Listener {
    inner: Weak<Inner>,
    generation: u64,
}

impl SocketListener for Listener {
    fn on_open(&self) {
        if let Some(inner) = self.inner.upgrade() {
            inner.process_socket(self.generation, |state, _| state.on_socket_open());
        }
    }

    fn on_message(&self, data: Vec<u8>) {
        if let Some(inner) = self.inner.upgrade() {
            inner.process_socket(self.generation, |state, events| {
                state.on_socket_message(&data, events)
            });
        }
    }

    fn on_close(&self, reason: String) {
        if let Some(inner) = self.inner.upgrade() {
            inner.process_socket(self.generation, |state, events| {
                state.on_socket_close(&reason, events)
            });
            inner.apply_pending_schedule();
        }
    }
}

impl State {
    fn set_status(
        &mut self,
        status: PeerStatus,
        error: Option<CoreError>,
        events: &mut Vec<SdkEvent>,
    ) {
        if self.peer_status == status && error.is_none() {
            return;
        }
        if status == PeerStatus::Connected {
            log::debug!("Connected");
        }
        self.peer_status = status;
        events.push(SdkEvent::PeerStatusChanged {
            peer_status: status,
            error,
        });
    }

    fn send(&self, content: peer_message::Content) {
        if let Some(socket) = &self.socket {
            socket.send(
                PeerMessage {
                    content: Some(content),
                }
                .encode_to_vec(),
            );
        }
    }

    fn send_media_event(&self, content: peer::media_event::Content) {
        self.send(peer_message::Content::PeerMediaEvent(peer::MediaEvent {
            content: Some(content),
        }));
    }

    /// Same as `client.disconnect()`: send `disconnect` when the socket is open, then close it.
    fn disconnect(&mut self, events: &mut Vec<SdkEvent>) {
        log::debug!("Disconnecting");
        if self.socket_open {
            self.send_media_event(peer::media_event::Content::Disconnect(
                peer::media_event::Disconnect {},
            ));
        }
        if let Some(socket) = self.socket.take() {
            socket.close();
        }
        self.close_previous_socket();
        self.socket_open = false;
        self.generation += 1;
        self.reset_reconnection(events);
        let had_session = self.local_endpoint_id.is_some() || self.peer_connection_open;
        self.reset_media(false, events);
        if had_session {
            self.emit_room(events);
        }
        self.set_status(PeerStatus::Idle, None, events);
    }

    /// Explicit `join_room`/`leave_room`: cancels any in-flight
    /// reconnection. Emits `ReconnectionStatusChanged(Idle)` if it wasn't
    /// already idle.
    fn reset_reconnection(&mut self, events: &mut Vec<SdkEvent>) {
        if self.reconnect.reset() {
            self.emit_reconnection_status(ReconnectionStatus::Idle, events);
        }
    }

    fn emit_reconnection_status(&self, status: ReconnectionStatus, events: &mut Vec<SdkEvent>) {
        self.emit(SdkEvent::ReconnectionStatusChanged { status }, events);
    }

    /// Applies what `ReconnectManager` decided after a retryable loss
    /// (socket close/error other than auth/join, an ICE/RTCPeerConnection
    /// failure, or the network dying/changing while connected): either
    /// ends the session for good, or tears the current one down and
    /// arranges the next attempt.
    fn apply_reconnect_outcome(
        &mut self,
        outcome: ReconnectOutcome,
        error: CoreError,
        events: &mut Vec<SdkEvent>,
    ) {
        match outcome {
            ReconnectOutcome::None => {}
            ReconnectOutcome::Disabled => self.end_session(Some(error), events),
            ReconnectOutcome::GiveUp => {
                self.emit_reconnection_status(ReconnectionStatus::Error, events);
                self.end_session(Some(error), events);
            }
            ReconnectOutcome::ScheduleAttempt {
                emit_started,
                delay,
            } => {
                self.teardown_for_retry(emit_started, events);
                self.pending_schedule = Some(PendingSchedule::Attempt {
                    delay: Some(delay),
                    fresh_network: false,
                });
            }
            ReconnectOutcome::StartAttemptNow { emit_started } => {
                // No `teardown_for_retry` here: a network change either (a)
                // arrives while already `Reconnecting` — the loss that
                // started it already tore things down — or (b) is reported
                // alongside a loss noted moments earlier in the same call
                // (see `network_status_changed`), which tears down itself.
                if emit_started {
                    self.emit_reconnection_status(ReconnectionStatus::Reconnecting, events);
                }
                self.pending_schedule = Some(PendingSchedule::Attempt {
                    delay: None,
                    fresh_network: true,
                });
            }
            ReconnectOutcome::WaitForNetwork { emit_started } => {
                self.teardown_for_retry(emit_started, events);
                self.pending_schedule = Some(PendingSchedule::OfflineTimeout(
                    self.reconnect.offline_timeout(),
                ));
            }
        }
    }

    /// The room was joined, or a reconnection is running. The peer status
    /// stays `Connecting` during a retry, but the session still counts as
    /// joined for the loss and network decisions.
    fn joined_or_reconnecting(&self) -> bool {
        self.peer_status == PeerStatus::Connected || self.reconnect.is_reconnecting()
    }

    fn close_previous_socket(&mut self) {
        if let Some(socket) = self.previous_socket.take() {
            socket.close();
        }
    }

    /// Tears the current session down for a retry: closes the socket and
    /// peer connection (if any), keeps `local_tracks` pending re-publish
    /// when `add_tracks_on_reconnect` is set (otherwise clears them like a
    /// normal disconnect), and emits `ReconnectionStatusChanged(Reconnecting)`
    /// before the cleared room the first time this reconnection enters that
    /// state.
    fn teardown_for_retry(&mut self, emit_started: bool, events: &mut Vec<SdkEvent>) {
        // Keep a live socket open until the retry connects (see `previous_socket`).
        if let Some(socket) = self.socket.take() {
            self.close_previous_socket();
            self.previous_socket = Some(socket);
        }
        self.socket_open = false;
        let had_session = self.local_endpoint_id.is_some() || self.peer_connection_open;
        let keep_tracks = self.reconnect.add_tracks_on_reconnect();
        // Announce the retry before the room is cleared, so the app sees
        // reconnection started and then a peer left for everyone.
        if emit_started {
            self.emit_reconnection_status(ReconnectionStatus::Reconnecting, events);
        }
        self.reset_media(keep_tracks, events);
        if had_session {
            self.emit_room(events);
        }
        // The endpoint is gone, so the peer is not connected. Reporting
        // Connected here would let the apps add tracks that the server
        // has not accepted yet.
        self.set_status(PeerStatus::Connecting, None, events);
    }

    /// Final teardown, used both when reconnection is disabled/exhausted
    /// and for an auth/join error: closes the socket if any, tears media
    /// down for good (never keeps tracks pending), and sets
    /// `PeerStatus::Error`.
    fn end_session(&mut self, error: Option<CoreError>, events: &mut Vec<SdkEvent>) {
        if let Some(socket) = self.socket.take() {
            socket.close();
        }
        self.close_previous_socket();
        self.socket_open = false;
        let had_session = self.local_endpoint_id.is_some() || self.peer_connection_open;
        self.reset_media(false, events);
        if had_session {
            self.emit_room(events);
        }
        self.set_status(PeerStatus::Error, error, events);
    }

    fn on_socket_open(&mut self) {
        self.socket_open = true;
        self.send(peer_message::Content::AuthRequest(
            peer_message::AuthRequest {
                token: self.peer_token.clone(),
                sdk_version: sdk_version(&self.config.client_type),
            },
        ));
    }

    fn on_socket_message(&mut self, data: &[u8], events: &mut Vec<SdkEvent>) {
        let message = match PeerMessage::decode(data) {
            Ok(message) => message,
            Err(error) => {
                log::warn!("Received invalid control message, error: {error}");
                return;
            }
        };
        match message.content {
            Some(peer_message::Content::Authenticated(authenticated)) => {
                self.on_authenticated(authenticated, events)
            }
            Some(peer_message::Content::AuthRequest(_)) => {
                log::warn!("Received unexpected control message: authRequest");
            }
            Some(peer_message::Content::ServerMediaEvent(event)) => {
                if let Some(content) = event.content {
                    self.on_server_event(content, events);
                }
            }
            _ => {}
        }
    }

    fn on_authenticated(
        &mut self,
        authenticated: peer_message::Authenticated,
        events: &mut Vec<SdkEvent>,
    ) {
        self.is_audio_only = authenticated.room_type() == peer_message::RoomType::AudioOnly;
        self.emit(
            SdkEvent::Authenticated {
                audio_only: self.is_audio_only,
            },
            events,
        );
        if let Some(deprecation) = &authenticated.sdk_deprecation {
            match deprecation.status() {
                peer_message::sdk_deprecation::Status::Unsupported => {
                    log::error!("{}", deprecation.message)
                }
                peer_message::sdk_deprecation::Status::Deprecated => {
                    log::warn!("{}", deprecation.message)
                }
                _ => {}
            }
        }
        self.send_media_event(peer::media_event::Content::Connect(
            peer::media_event::Connect {
                metadata_json: self.peer_metadata_json.clone(),
            },
        ));
    }

    fn on_server_event(
        &mut self,
        content: server::media_event::Content,
        events: &mut Vec<SdkEvent>,
    ) {
        if self.local_endpoint_id.is_none() {
            match content {
                server::media_event::Content::Connected(connected) => {
                    self.on_connected(connected, events)
                }
                server::media_event::Content::Error(server_error) => {
                    self.set_status(
                        PeerStatus::Error,
                        Some(error(&server_error.message)),
                        events,
                    );
                }
                _ => {}
            }
            return;
        }
        match content {
            server::media_event::Content::Connected(connected) => {
                self.on_connected(connected, events)
            }
            server::media_event::Content::OfferData(offer) => self.on_offer_data(offer, events),
            server::media_event::Content::SdpAnswer(answer) => self.on_sdp_answer(answer, events),
            server::media_event::Content::Candidate(candidate) => {
                self.emit(
                    SdkEvent::AddIceCandidate {
                        candidate: candidate.candidate,
                        sdp_mid: candidate.sdp_mid,
                        sdp_m_line_index: candidate.sdp_m_line_index,
                        username_fragment: candidate.username_fragment,
                    },
                    events,
                );
            }
            server::media_event::Content::EndpointAdded(added) => {
                if added.endpoint_id == self.local_id() {
                    return;
                }
                let endpoint_id = added.endpoint_id.clone();
                let existed = self.remote_peers.iter().any(|peer| peer.id == endpoint_id);
                self.upsert_remote_peer(added.endpoint_id, added.metadata_json);
                if let Some(peer) = self
                    .remote_peers
                    .iter()
                    .find(|peer| peer.id == endpoint_id)
                    .map(negotiation::remote_peer_state)
                {
                    if existed {
                        self.emit(SdkEvent::PeerUpdated { peer }, events);
                    } else {
                        self.emit(SdkEvent::PeerJoined { peer }, events);
                    }
                }
                self.emit_room(events);
            }
            server::media_event::Content::EndpointRemoved(removed) => {
                self.on_endpoint_removed(&removed.endpoint_id, events);
            }
            server::media_event::Content::EndpointUpdated(updated) => {
                if updated.endpoint_id == self.local_id() {
                    return;
                }
                let endpoint_id = updated.endpoint_id.clone();
                if let Some(peer) = self
                    .remote_peers
                    .iter_mut()
                    .find(|peer| peer.id == updated.endpoint_id)
                {
                    peer.metadata_json = updated.metadata_json;
                } else {
                    return;
                }
                if let Some(peer) = self
                    .remote_peers
                    .iter()
                    .find(|peer| peer.id == endpoint_id)
                    .map(negotiation::remote_peer_state)
                {
                    self.emit(SdkEvent::PeerUpdated { peer }, events);
                }
                self.emit_room(events);
            }
            server::media_event::Content::TracksAdded(added) => {
                self.ongoing_renegotiation = true;
                if added.endpoint_id == self.local_id() {
                    return;
                }
                self.add_remote_tracks(added.endpoint_id, added.track_id_to_track, events);
                self.emit_room(events);
            }
            server::media_event::Content::TracksRemoved(removed) => {
                if removed.endpoint_id == self.local_id() {
                    return;
                }
                for (peer_id, track) in self.take_remote_tracks(&removed.track_ids) {
                    self.emit_track_removed(&peer_id, track, events);
                }
                self.emit_room(events);
            }
            server::media_event::Content::TrackUpdated(updated) => {
                if updated.endpoint_id == self.local_id() {
                    return;
                }
                if let Some((peer_id, track)) =
                    self.update_remote_track(&updated.track_id, updated.metadata_json)
                {
                    let paused_while_speaking =
                        track.metadata.paused && track.vad_status == VadStatus::Speech;
                    let track = if paused_while_speaking {
                        self.set_remote_vad(&updated.track_id, VadStatus::Silence)
                            .map(|(_, silenced)| silenced)
                            .unwrap_or(track)
                    } else {
                        track
                    };
                    self.emit_track_updated(peer_id.clone(), track, events);
                    if paused_while_speaking {
                        self.emit(
                            SdkEvent::VoiceActivityChanged {
                                peer_id,
                                track_id: updated.track_id,
                                vad_status: VadStatus::Silence,
                            },
                            events,
                        );
                    }
                }
                self.emit_room(events);
            }
            server::media_event::Content::TrackVariantSwitched(switched) => {
                if let Some((peer_id, track)) = self
                    .set_remote_encoding(&switched.track_id, Variant::from_media(switched.variant))
                {
                    self.emit_track_updated(peer_id, track, events);
                }
                self.emit_room(events);
            }
            server::media_event::Content::TrackVariantDisabled(disabled) => {
                if let Some((peer_id, track)) = self.set_remote_variant(
                    &disabled.track_id,
                    Variant::from_media(disabled.variant),
                    false,
                ) {
                    self.emit_track_updated(peer_id, track, events);
                }
                self.emit_room(events);
            }
            server::media_event::Content::TrackVariantEnabled(enabled) => {
                if let Some((peer_id, track)) = self.set_remote_variant(
                    &enabled.track_id,
                    Variant::from_media(enabled.variant),
                    true,
                ) {
                    self.emit_track_updated(peer_id, track, events);
                }
                self.emit_room(events);
            }
            server::media_event::Content::VadNotification(notification) => {
                self.on_vad_notification(notification, events);
            }
            server::media_event::Content::Error(server_error) => {
                self.set_status(
                    PeerStatus::Error,
                    Some(error(&server_error.message)),
                    events,
                );
            }
        }
    }

    fn on_socket_close(&mut self, reason: &str, events: &mut Vec<SdkEvent>) {
        log::warn!("Socket closed with reason: {reason}");
        self.socket = None;
        self.socket_open = false;
        let joined = self.joined_or_reconnecting();

        let normalized = normalize_close_reason(reason);
        if auth_error_reason(&normalized).is_some() || join_error_reason(&normalized).is_some() {
            self.fail_terminally(error(&normalized), events);
            return;
        }

        let error = CoreError::Failed {
            detail: format!("Socket closed: {reason}"),
            auth_reason: None,
            // A close before the peer connects gets its own join reason.
            join_reason: (!joined).then_some(JoinErrorReason::SocketClosed),
        };
        let outcome = self.reconnect.on_retryable_loss();
        self.apply_reconnect_outcome(outcome, error, events);
    }

    /// An auth/join error: never retried, matching the user requirement
    /// that these two never trigger a reconnect attempt.
    fn fail_terminally(&mut self, error: CoreError, events: &mut Vec<SdkEvent>) {
        if self.reconnect.on_terminal_close() == ReconnectOutcome::GiveUp {
            self.emit_reconnection_status(ReconnectionStatus::Error, events);
        }
        self.end_session(Some(error), events);
    }

    fn local_id(&self) -> String {
        self.local_endpoint_id.clone().unwrap_or_default()
    }

    fn room_snapshot(&self) -> RoomState {
        negotiation::room_snapshot(
            self.local_endpoint_id.as_deref(),
            &self.local_metadata_json,
            &self.local_tracks,
            &self.remote_peers,
        )
    }

    fn emit(&self, event: SdkEvent, events: &mut Vec<SdkEvent>) {
        events.push(event);
    }

    fn emit_room(&self, events: &mut Vec<SdkEvent>) {
        self.emit(
            SdkEvent::RoomStateChanged {
                room_state: self.room_snapshot(),
            },
            events,
        );
    }

    /// When `keep_local_tracks` is set, tracks are kept (marked pending
    /// re-publish on the next offer) instead of cleared — used for a
    /// retryable loss when `add_tracks_on_reconnect` is on. Every other
    /// caller (explicit disconnect, an auth/join error, or the final
    /// give-up) passes `false`.
    fn reset_media(&mut self, keep_local_tracks: bool, events: &mut Vec<SdkEvent>) {
        if self.peer_connection_open {
            self.peer_connection_open = false;
            self.emit(SdkEvent::ClosePeerConnection, events);
        }
        self.local_endpoint_id = None;
        self.local_metadata_json.clear();
        self.is_audio_only = false;
        if keep_local_tracks {
            self.drop_muted_tracks(events);
            for track in &mut self.local_tracks {
                track.sent_to_connection = false;
                track.negotiation = NegotiationStatus::Awaiting;
                track.pending_metadata_update = false;
            }
        } else {
            self.local_tracks.clear();
            self.unpublish_all_sources(events);
        }
        self.remote_peers.clear();
        self.ice_servers.clear();
        self.ongoing_renegotiation = false;
        self.renegotiate_after_answer = false;
        self.recv_video = 0;
        self.recv_audio = 0;
        self.recv_video_mids.clear();
        self.recv_audio_mids.clear();
        self.mid_to_track_id.clear();
        self.pending_offer_sdp.clear();
    }

    fn on_connected(
        &mut self,
        connected: server::media_event::Connected,
        events: &mut Vec<SdkEvent>,
    ) {
        let endpoint_id = connected.endpoint_id.clone();
        self.close_previous_socket();
        self.local_endpoint_id = Some(endpoint_id.clone());
        self.ice_servers = connected
            .ice_servers
            .into_iter()
            .map(|server| IceServer {
                credential: server.credential,
                urls: server.urls,
                username: server.username,
            })
            .collect();
        self.remote_peers.clear();
        self.local_metadata_json.clear();
        for (id, endpoint) in connected.endpoint_id_to_endpoint {
            if id == endpoint_id {
                self.local_metadata_json = endpoint.metadata_json;
            } else if negotiation::is_peer_type(&endpoint.endpoint_type) {
                self.remote_peers.push(negotiation::remote_peer(
                    id,
                    endpoint.metadata_json,
                    endpoint.track_id_to_track,
                ));
            }
        }
        self.remote_peers
            .sort_by(|left, right| left.id.cmp(&right.id));
        let peers: Vec<_> = self
            .remote_peers
            .iter()
            .map(negotiation::remote_peer_state)
            .collect();
        for peer in peers {
            let peer_id = peer.id.clone();
            for track in peer.tracks.clone() {
                self.emit(
                    SdkEvent::TrackAdded {
                        peer_id: peer_id.clone(),
                        track,
                    },
                    events,
                );
            }
            self.emit(SdkEvent::PeerJoined { peer }, events);
        }
        self.emit_room(events);
        if self.reconnect.on_session_joined() {
            self.emit_reconnection_status(ReconnectionStatus::Idle, events);
        }
        self.publish_waiting_sources(events);
        self.set_status(PeerStatus::Connected, None, events);
        // Tracks kept through a retry were never sent to the server's new session.
        // Nothing else asks for an offer, so request one now, or they stay unpublished
        // until the app adds another track.
        if self
            .local_tracks
            .iter()
            .any(|track| !track.sent_to_connection)
            && !self.ongoing_renegotiation
        {
            self.ongoing_renegotiation = true;
            self.send_media_event(peer::media_event::Content::RenegotiateTracks(
                peer::media_event::RenegotiateTracks {},
            ));
        }
    }

    fn on_offer_data(&mut self, offer: server::media_event::OfferData, events: &mut Vec<SdkEvent>) {
        if !self.peer_connection_open {
            self.peer_connection_open = true;
            self.emit(
                SdkEvent::CreatePeerConnection {
                    ice_servers: self.ice_servers.clone(),
                },
                events,
            );
        }
        if let Some(tracks) = offer.tracks_types {
            let video_stop = self.take_recv_mids(TrackKind::Video, tracks.video);
            let audio_stop = self.take_recv_mids(TrackKind::Audio, tracks.audio);
            let video_to_add = (tracks.video - self.recv_video).max(0);
            let audio_to_add = (tracks.audio - self.recv_audio).max(0);
            self.recv_video += video_to_add;
            self.recv_audio += audio_to_add;
            let mut mids_to_stop = video_stop;
            mids_to_stop.extend(audio_stop);
            self.emit(
                SdkEvent::UpdateRecvonlyTransceivers {
                    video_to_add,
                    audio_to_add,
                    mids_to_stop,
                },
                events,
            );
        }
        let queued: Vec<_> = self
            .local_tracks
            .iter_mut()
            .filter(|track| !track.sent_to_connection)
            .map(|track| {
                track.sent_to_connection = true;
                (
                    track.id.clone(),
                    track.kind,
                    negotiation::send_encodings(track),
                )
            })
            .collect();
        for (track_id, kind, send_encodings) in queued {
            self.emit(
                SdkEvent::AddSendonlyTransceiver {
                    track_id,
                    kind,
                    send_encodings,
                },
                events,
            );
        }
        self.emit(SdkEvent::CreateOffer, events);
    }

    fn on_sdp_answer(
        &mut self,
        answer: server::media_event::SdpAnswer,
        events: &mut Vec<SdkEvent>,
    ) {
        self.ongoing_renegotiation = false;
        for (mid, track_id) in &answer.mid_to_track_id {
            self.mid_to_track_id.insert(mid.clone(), track_id.clone());
        }
        self.remember_recv_mids();
        let mut pending_updates = Vec::new();
        for track in &mut self.local_tracks {
            if answer.mid_to_track_id.values().any(|id| id == &track.id) {
                track.negotiation = NegotiationStatus::Done;
                if std::mem::take(&mut track.pending_metadata_update) {
                    pending_updates.push(peer::media_event::UpdateTrackMetadata {
                        track_id: track.id.clone(),
                        metadata_json: negotiation::metadata_json(&track.metadata),
                    });
                }
            }
        }
        for update in pending_updates {
            self.send_media_event(peer::media_event::Content::UpdateTrackMetadata(update));
        }
        self.emit(
            SdkEvent::SetRemoteDescription {
                sdp_type: SdpType::Answer,
                sdp: answer.sdp,
                mid_to_track_id: answer.mid_to_track_id,
            },
            events,
        );
        self.emit_room(events);
        // A track added after this cycle's offer was created is not in the answer, so it needs
        // its own offer/answer cycle. Without this it would wait for a renegotiation nobody asks for.
        let renegotiate_after_answer = std::mem::take(&mut self.renegotiate_after_answer);
        if renegotiate_after_answer
            || self
                .local_tracks
                .iter()
                .any(|track| !track.sent_to_connection)
        {
            self.ongoing_renegotiation = true;
            self.send_media_event(peer::media_event::Content::RenegotiateTracks(
                peer::media_event::RenegotiateTracks {},
            ));
        }
    }

    fn update_peer_metadata(
        &mut self,
        peer_metadata_json: &str,
        events: &mut Vec<SdkEvent>,
    ) -> Result<(), CoreError> {
        if self.local_endpoint_id.is_none() {
            return Err(error(
                "Cannot update peer metadata before being accepted by the server",
            ));
        }
        self.peer_metadata_json = peer_metadata_json.to_owned();
        self.local_metadata_json =
            with_peer_metadata(&self.local_metadata_json, peer_metadata_json);
        self.send_media_event(peer::media_event::Content::UpdateEndpointMetadata(
            peer::media_event::UpdateEndpointMetadata {
                metadata_json: peer_metadata_json.to_owned(),
            },
        ));
        // The server does not echo this peer's own endpointUpdated, so the
        // room snapshot has to change here.
        self.emit_room(events);
        Ok(())
    }

    fn add_track(
        &mut self,
        kind: TrackKind,
        metadata: TrackMetadata,
        events: &mut Vec<SdkEvent>,
    ) -> Result<String, CoreError> {
        let Some(endpoint_id) = self.local_endpoint_id.clone() else {
            return Err(error(
                "Cannot add tracks before being accepted by the server",
            ));
        };
        if self.is_audio_only && kind == TrackKind::Video {
            return Err(track_type_error());
        }
        let pending = self.ongoing_renegotiation;
        self.ongoing_renegotiation = true;
        let id = format!("{endpoint_id}:{}", uuid::Uuid::new_v4());
        log::debug!("Adding track {id}");
        let limits = self.config.bandwidth_limits.unwrap_or_default();
        let video = self.config.video_config.clone().unwrap_or_default();
        self.local_tracks.push(negotiation::new_local_track(
            id.clone(),
            kind,
            metadata,
            &limits,
            &video,
        ));
        self.emit_room(events);
        if !pending {
            self.send_media_event(peer::media_event::Content::RenegotiateTracks(
                peer::media_event::RenegotiateTracks {},
            ));
        }
        Ok(id)
    }

    fn create_data_channels(&mut self) -> Result<(), CoreError> {
        if self.local_endpoint_id.is_none() {
            return Err(error(
                "Cannot create data channels before being accepted by the server",
            ));
        }
        if self.ongoing_renegotiation {
            self.renegotiate_after_answer = true;
            return Ok(());
        }
        self.ongoing_renegotiation = true;
        self.send_media_event(peer::media_event::Content::RenegotiateTracks(
            peer::media_event::RenegotiateTracks {},
        ));
        Ok(())
    }

    fn remove_track(
        &mut self,
        track_id: &str,
        events: &mut Vec<SdkEvent>,
    ) -> Result<(), CoreError> {
        self.drop_local_track(track_id, events)?;
        log::debug!("Removing track {track_id}");
        // A source that owned this track no longer has one.
        if let Some(index) = self
            .local_sources
            .iter()
            .position(|source| source.track_id.as_deref() == Some(track_id))
        {
            self.local_sources[index].track_id = None;
            let source = self.local_sources[index].clone();
            self.emit_unpublished(&source, track_id, events);
        }
        Ok(())
    }

    /// Takes a track out of the room and tells the server. Does not touch
    /// the source list.
    fn drop_local_track(
        &mut self,
        track_id: &str,
        events: &mut Vec<SdkEvent>,
    ) -> Result<(), CoreError> {
        let Some(index) = self
            .local_tracks
            .iter()
            .position(|track| track.id == track_id)
        else {
            return Err(error("Cannot find track"));
        };
        let track = self.local_tracks.remove(index);
        // During reconnect the endpoint is gone but kept tracks are still here.
        // Drop the track so the next offer does not publish a device the user
        // already turned off. Renegotiate only while a session is open.
        let session_open = self.local_endpoint_id.is_some() || self.peer_connection_open;
        if session_open {
            self.ongoing_renegotiation = true;
            if track.sent_to_connection {
                self.emit(SdkEvent::RemoveSendTrack { track_id: track.id }, events);
            }
            self.send_media_event(peer::media_event::Content::RenegotiateTracks(
                peer::media_event::RenegotiateTracks {},
            ));
        }
        self.emit_room(events);
        Ok(())
    }

    fn set_local_source(
        &mut self,
        source_id: &str,
        media_id: &str,
        kind: TrackKind,
        track_type: TrackType,
        events: &mut Vec<SdkEvent>,
    ) -> Result<(), CoreError> {
        local_sources::validate(kind, track_type).map_err(failed)?;
        let existing = self
            .local_sources
            .iter()
            .position(|source| source.source_id == source_id);

        if let Some(index) = existing {
            if let Some(track_id) = self.local_sources[index].track_id.clone() {
                // Live or muted: the same track id gets the new media.
                let source = self.local_sources[index].clone();
                if source.kind != kind || source.track_type != track_type {
                    return Err(failed(
                        "A live source keeps its type. Remove it before setting another type."
                            .to_owned(),
                    ));
                }
                self.local_sources[index].media_id = media_id.to_owned();
                self.local_sources[index].muted = false;
                if source.muted {
                    self.set_track_paused(&track_id, false, events);
                    if self.local_endpoint_id.is_some() {
                        self.send_media_event(peer::media_event::Content::UnmuteTrack(
                            peer::media_event::UnmuteTrack {
                                track_id: track_id.clone(),
                            },
                        ));
                    }
                }
                self.emit(
                    SdkEvent::LocalSourceReplaced {
                        source_id: source_id.to_owned(),
                        media_id: media_id.to_owned(),
                        track_id,
                    },
                    events,
                );
                return Ok(());
            }
        }

        // Waiting: a video source in an audio-only room is refused while connected.
        if self.local_endpoint_id.is_some() && self.is_audio_only && kind == TrackKind::Video {
            return Err(track_type_error());
        }
        match existing {
            Some(index) => {
                self.local_sources[index].media_id = media_id.to_owned();
                self.local_sources[index].kind = kind;
                self.local_sources[index].track_type = track_type;
                self.local_sources[index].muted = false;
            }
            None => self.local_sources.push(LocalSource {
                source_id: source_id.to_owned(),
                media_id: media_id.to_owned(),
                kind,
                track_type,
                track_id: None,
                muted: false,
            }),
        }
        self.publish_waiting_sources(events);
        Ok(())
    }

    fn remove_local_source(&mut self, source_id: &str, events: &mut Vec<SdkEvent>) {
        let Some(index) = self
            .local_sources
            .iter()
            .position(|source| source.source_id == source_id)
        else {
            return;
        };
        let source = self.local_sources.remove(index);
        if let Some(track_id) = source.track_id.clone() {
            // The track can already be gone during a reconnect; the source
            // is forgotten either way.
            let _ = self.drop_local_track(&track_id, events);
            self.emit_unpublished(&source, &track_id, events);
        }
    }

    /// Mutes a source. A live track stays in the room with `paused` set. A
    /// source with no track is forgotten, because it should not be published
    /// later. A source that is already muted stays as it is.
    fn mute_local_source(&mut self, source_id: &str, events: &mut Vec<SdkEvent>) {
        let Some(index) = self
            .local_sources
            .iter()
            .position(|source| source.source_id == source_id)
        else {
            return;
        };
        let source = self.local_sources[index].clone();
        if source.muted {
            return;
        }
        let Some(track_id) = source.track_id.clone() else {
            self.local_sources.remove(index);
            return;
        };
        self.local_sources[index].muted = true;
        self.set_track_paused(&track_id, true, events);
        self.emit(
            SdkEvent::LocalSourceMuted {
                source_id: source.source_id,
                media_id: source.media_id,
                track_id,
            },
            events,
        );
    }

    /// Sets `paused` on a local track and tells the server. The update is sent
    /// at once when the track has been answered. Otherwise it waits for the
    /// answer. A track that is not offered yet sends it with its next offer.
    fn set_track_paused(&mut self, track_id: &str, paused: bool, events: &mut Vec<SdkEvent>) {
        let Some(index) = self
            .local_tracks
            .iter()
            .position(|track| track.id == track_id)
        else {
            return;
        };
        let track = &mut self.local_tracks[index];
        if track.metadata.paused == paused {
            return;
        }
        track.metadata.paused = paused;
        let status = track.negotiation;
        let metadata_json = negotiation::metadata_json(&track.metadata);
        match status {
            NegotiationStatus::Done => {
                self.send_media_event(peer::media_event::Content::UpdateTrackMetadata(
                    peer::media_event::UpdateTrackMetadata {
                        track_id: track_id.to_owned(),
                        metadata_json,
                    },
                ));
            }
            NegotiationStatus::Offered => {
                self.local_tracks[index].pending_metadata_update = true;
            }
            NegotiationStatus::Awaiting => {}
        }
        self.emit_room(events);
    }

    /// A muted track is not kept across a reconnect or a leave. Its source
    /// stays muted, so it is published again only when it is set again.
    fn drop_muted_tracks(&mut self, events: &mut Vec<SdkEvent>) {
        let mut dropped = Vec::new();
        for source in &mut self.local_sources {
            if !source.muted {
                continue;
            }
            if let Some(track_id) = source.track_id.take() {
                dropped.push((source.clone(), track_id));
            }
        }
        for (source, track_id) in dropped {
            self.local_tracks.retain(|track| track.id != track_id);
            self.emit_unpublished(&source, &track_id, events);
        }
    }

    /// Adds a track for every source that is waiting and connected. A video
    /// source in an audio-only room is reported as rejected and stays waiting.
    /// A muted source is skipped. `set_local_source` clears its flag before it
    /// calls this, so a source that is set again is published.
    fn publish_waiting_sources(&mut self, events: &mut Vec<SdkEvent>) {
        if self.local_endpoint_id.is_none() {
            return;
        }
        let display_name = local_sources::display_name(&self.peer_metadata_json);
        for index in 0..self.local_sources.len() {
            let source = self.local_sources[index].clone();
            if source.track_id.is_some() || source.muted {
                continue;
            }
            if self.is_audio_only && source.kind == TrackKind::Video {
                self.emit(
                    SdkEvent::LocalSourceRejected {
                        source_id: source.source_id.clone(),
                        media_id: source.media_id.clone(),
                    },
                    events,
                );
                continue;
            }
            let metadata = TrackMetadata {
                track_type: source.track_type,
                paused: false,
                display_name: display_name.clone(),
            };
            let Ok(track_id) = self.add_track(source.kind, metadata, events) else {
                continue;
            };
            self.local_sources[index].track_id = Some(track_id.clone());
            self.emit(
                SdkEvent::LocalSourcePublished {
                    source_id: source.source_id,
                    media_id: source.media_id,
                    track_id,
                },
                events,
            );
        }
    }

    /// Clears the track of every live source, for a leave or a final
    /// failure. The sources stay in the list.
    fn unpublish_all_sources(&mut self, events: &mut Vec<SdkEvent>) {
        let mut unpublished = Vec::new();
        for source in &mut self.local_sources {
            if let Some(track_id) = source.track_id.take() {
                unpublished.push((source.clone(), track_id));
            }
        }
        for (source, track_id) in unpublished {
            self.emit_unpublished(&source, &track_id, events);
        }
    }

    fn emit_unpublished(&self, source: &LocalSource, track_id: &str, events: &mut Vec<SdkEvent>) {
        self.emit(
            SdkEvent::LocalSourceUnpublished {
                source_id: source.source_id.clone(),
                media_id: source.media_id.clone(),
                track_id: track_id.to_owned(),
            },
            events,
        );
    }

    fn create_offer_result(&mut self, sdp: String, events: &mut Vec<SdkEvent>) {
        self.pending_offer_sdp = sdp.clone();
        self.emit(
            SdkEvent::SetLocalDescription {
                sdp_type: SdpType::Offer,
                sdp,
            },
            events,
        );
    }

    fn set_local_description_result(
        &mut self,
        mid_to_track_id: HashMap<String, String>,
        events: &mut Vec<SdkEvent>,
    ) {
        self.mid_to_track_id.extend(mid_to_track_id.clone());
        self.remember_recv_mids();
        let mut track_id_to_metadata_json = HashMap::new();
        let mut track_id_to_bitrates = HashMap::new();
        for track in &mut self.local_tracks {
            track.negotiation = NegotiationStatus::Offered;
            track_id_to_metadata_json.insert(
                track.id.clone(),
                negotiation::metadata_json(&track.metadata),
            );
            track_id_to_bitrates.insert(track.id.clone(), negotiation::variant_bitrates(track));
        }
        self.send_media_event(peer::media_event::Content::SdpOffer(
            peer::media_event::SdpOffer {
                sdp: self.pending_offer_sdp.clone(),
                track_id_to_metadata_json,
                track_id_to_bitrates,
                mid_to_track_id,
            },
        ));
        self.emit_room(events);
    }

    fn remote_track_ready(&mut self, mid: &str, events: &mut Vec<SdkEvent>) {
        let Some(track_id) = self.mid_to_track_id.get(mid).cloned() else {
            return;
        };
        let mut ready = None;
        for peer in &mut self.remote_peers {
            if let Some(track) = peer.tracks.iter_mut().find(|track| track.id == track_id) {
                if !track.ready {
                    track.ready = true;
                    ready = Some((peer.id.clone(), negotiation::remote_track_state(track)));
                }
                break;
            }
        }
        if let Some((peer_id, track)) = ready {
            self.emit(SdkEvent::TrackReady { peer_id, track }, events);
            self.emit_room(events);
        }
    }

    fn peer_connection_state_changed(
        &mut self,
        connection_state: &str,
        ice_connection_state: &str,
        events: &mut Vec<SdkEvent>,
    ) {
        if connection_state == "failed" {
            let outcome = self.reconnect.on_retryable_loss();
            self.apply_reconnect_outcome(outcome, error("RTCPeerConnection failed"), events);
        } else if ice_connection_state == "failed" {
            let outcome = self.reconnect.on_retryable_loss();
            self.apply_reconnect_outcome(outcome, error("ICE connection failed"), events);
        }
        if ice_connection_state == "disconnected" {
            self.ongoing_renegotiation = true;
            self.send_media_event(peer::media_event::Content::RenegotiateTracks(
                peer::media_event::RenegotiateTracks {},
            ));
        }
    }

    /// Reported by the native layer when the OS's default network path
    /// changes. Classifies it against the previous report (see
    /// `classify_network_change`), then reacts: while connected,
    /// losing or changing the network proactively starts a reconnect
    /// instead of waiting for the socket to notice; while reconnecting, it
    /// drives the offline wait / per-network attempt budget.
    fn network_status_changed(
        &mut self,
        online: bool,
        network_id: &str,
        events: &mut Vec<SdkEvent>,
    ) {
        let previous_online = self.network_online;
        let previous_id = std::mem::replace(&mut self.network_id, network_id.to_owned());
        self.network_online = online;
        let Some(change) =
            classify_network_change(previous_online, &previous_id, online, network_id)
        else {
            return;
        };

        match change {
            NetworkChange::Lost => {
                // Mark the device offline before starting a reconnection.
                // Otherwise the loss opens a socket immediately and the
                // retries are spent with nowhere to connect.
                let outcome = self.reconnect.on_network_lost();
                self.apply_reconnect_outcome(outcome, error("network lost"), events);
                if self.joined_or_reconnecting() {
                    let outcome = self.reconnect.on_retryable_loss();
                    self.apply_reconnect_outcome(outcome, error("network lost"), events);
                }
            }
            NetworkChange::Available => {
                let outcome = self.reconnect.on_network_available();
                self.apply_reconnect_outcome(
                    outcome,
                    error("Reconnection attempts exhausted after a network change"),
                    events,
                );
            }
            NetworkChange::Changed => {
                if self.joined_or_reconnecting() {
                    let outcome = self.reconnect.on_retryable_loss();
                    self.apply_reconnect_outcome(outcome, error("network changed"), events);
                }
                let outcome = self.reconnect.on_network_available();
                self.apply_reconnect_outcome(
                    outcome,
                    error("Reconnection attempts exhausted after a network change"),
                    events,
                );
            }
        }
    }

    fn remember_recv_mids(&mut self) {
        let local: std::collections::HashSet<_> = self
            .local_tracks
            .iter()
            .map(|track| track.id.clone())
            .collect();
        for (mid, track_id) in &self.mid_to_track_id {
            if local.contains(track_id) {
                continue;
            }
            let Some(kind) = self.remote_kind(track_id) else {
                continue;
            };
            let mids = match kind {
                TrackKind::Video => &mut self.recv_video_mids,
                TrackKind::Audio => &mut self.recv_audio_mids,
            };
            if !mids.iter().any(|known| known == mid) {
                mids.push(mid.clone());
            }
        }
    }

    fn remote_kind(&self, track_id: &str) -> Option<TrackKind> {
        self.remote_peers.iter().find_map(|peer| {
            peer.tracks
                .iter()
                .find(|track| track.id == track_id)
                .and_then(|track| negotiation::media_kind(&track.metadata_json))
        })
    }

    /// The web client stops receive transceivers when the server asks for fewer of them.
    /// Without that, a peer who leaves and rejoins is put back on the old transceiver,
    /// and the platform never gets a new track to render.
    fn take_recv_mids(&mut self, kind: TrackKind, wanted: i32) -> Vec<String> {
        let (count, mids) = match kind {
            TrackKind::Video => (&mut self.recv_video, &mut self.recv_video_mids),
            TrackKind::Audio => (&mut self.recv_audio, &mut self.recv_audio_mids),
        };
        let excess = (*count - wanted).max(0) as usize;
        if excess == 0 {
            return Vec::new();
        }
        let present: std::collections::HashSet<_> = self
            .remote_peers
            .iter()
            .flat_map(|peer| peer.tracks.iter().map(|track| track.id.clone()))
            .collect();
        let mut stop = Vec::new();
        let mut index = 0;
        while index < mids.len() && stop.len() < excess {
            let track_id = self.mid_to_track_id.get(&mids[index]).cloned();
            let gone = track_id.as_ref().is_none_or(|id| !present.contains(id));
            if gone {
                stop.push(mids.remove(index));
            } else {
                index += 1;
            }
        }
        while stop.len() < excess && !mids.is_empty() {
            stop.push(mids.pop().expect("mid list is not empty"));
        }
        for mid in &stop {
            self.mid_to_track_id.remove(mid);
        }
        *count -= stop.len() as i32;
        stop
    }

    fn on_endpoint_removed(&mut self, endpoint_id: &str, events: &mut Vec<SdkEvent>) {
        if self.local_endpoint_id.as_deref() == Some(endpoint_id) {
            self.reset_media(false, events);
            self.emit_room(events);
            self.set_status(PeerStatus::Idle, None, events);
            return;
        }
        let Some(index) = self
            .remote_peers
            .iter()
            .position(|peer| peer.id == endpoint_id)
        else {
            return;
        };
        let peer = self.remote_peers.remove(index);
        let peer_id = peer.id.clone();
        let removed: Vec<TrackState> = peer
            .tracks
            .iter()
            .map(negotiation::remote_track_state)
            .collect();
        for track in removed {
            self.emit_track_removed(&peer_id, track, events);
        }
        self.emit(
            SdkEvent::PeerLeft {
                peer: PeerState {
                    id: peer.id,
                    metadata_json: peer.metadata_json,
                    ..Default::default()
                },
            },
            events,
        );
        self.emit_room(events);
    }

    fn upsert_remote_peer(&mut self, id: String, metadata_json: String) {
        if let Some(peer) = self.remote_peers.iter_mut().find(|peer| peer.id == id) {
            peer.metadata_json = metadata_json;
            return;
        }
        self.remote_peers.push(RemotePeer {
            id,
            metadata_json,
            tracks: Vec::new(),
        });
    }

    fn add_remote_tracks(
        &mut self,
        endpoint_id: String,
        tracks: HashMap<String, server::media_event::Track>,
        events: &mut Vec<SdkEvent>,
    ) {
        let created = self.remote_peers.iter().all(|peer| peer.id != endpoint_id);
        if created {
            self.remote_peers.push(RemotePeer {
                id: endpoint_id.clone(),
                metadata_json: String::new(),
                tracks: Vec::new(),
            });
            let joined = negotiation::remote_peer_state(
                self.remote_peers
                    .last()
                    .expect("remote peer was just inserted"),
            );
            self.emit(SdkEvent::PeerJoined { peer: joined }, events);
        }
        let incoming = negotiation::remote_peer(endpoint_id.clone(), String::new(), tracks);
        let mut added = Vec::new();
        let mut updated = Vec::new();
        if let Some(peer) = self
            .remote_peers
            .iter_mut()
            .find(|peer| peer.id == endpoint_id)
        {
            for track in incoming.tracks {
                if let Some(existing) = peer
                    .tracks
                    .iter_mut()
                    .find(|current| current.id == track.id)
                {
                    *existing = track;
                    updated.push(negotiation::remote_track_state(existing));
                } else {
                    added.push(negotiation::remote_track_state(&track));
                    peer.tracks.push(track);
                }
            }
        }
        for track in added {
            self.emit(
                SdkEvent::TrackAdded {
                    peer_id: endpoint_id.clone(),
                    track,
                },
                events,
            );
        }
        for track in updated {
            self.emit_track_updated(endpoint_id.clone(), track, events);
        }
    }

    fn take_remote_tracks(&mut self, track_ids: &[String]) -> Vec<(String, TrackState)> {
        let mut removed = Vec::new();
        for peer in &mut self.remote_peers {
            let mut kept = Vec::new();
            for track in peer.tracks.drain(..) {
                if track_ids.iter().any(|id| id == &track.id) {
                    removed.push((peer.id.clone(), negotiation::remote_track_state(&track)));
                } else {
                    kept.push(track);
                }
            }
            peer.tracks = kept;
        }
        removed
    }

    fn emit_track_removed(&self, peer_id: &str, track: TrackState, events: &mut Vec<SdkEvent>) {
        self.emit(
            SdkEvent::TrackRemoved {
                peer_id: peer_id.to_owned(),
                track,
            },
            events,
        );
    }

    fn update_remote_track(
        &mut self,
        track_id: &str,
        metadata_json: String,
    ) -> Option<(String, TrackState)> {
        for peer in &mut self.remote_peers {
            if let Some(track) = peer.tracks.iter_mut().find(|track| track.id == track_id) {
                track.metadata_json = metadata_json;
                return Some((peer.id.clone(), negotiation::remote_track_state(track)));
            }
        }
        None
    }

    fn set_remote_encoding(
        &mut self,
        track_id: &str,
        variant: Variant,
    ) -> Option<(String, TrackState)> {
        for peer in &mut self.remote_peers {
            if let Some(track) = peer.tracks.iter_mut().find(|track| track.id == track_id) {
                track.encoding = variant;
                return Some((peer.id.clone(), negotiation::remote_track_state(track)));
            }
        }
        None
    }

    fn set_remote_variant(
        &mut self,
        track_id: &str,
        variant: Variant,
        enabled: bool,
    ) -> Option<(String, TrackState)> {
        for peer in &mut self.remote_peers {
            if let Some(track) = peer.tracks.iter_mut().find(|track| track.id == track_id) {
                negotiation::set_variant_enabled(&mut track.simulcast, variant, enabled);
                return Some((peer.id.clone(), negotiation::remote_track_state(track)));
            }
        }
        None
    }

    /// Remote tracks only. The local peer's speaking flag is computed on the device.
    /// A repeated status emits nothing. These events are frequent, so this does not
    /// send a full room snapshot.
    fn on_vad_notification(
        &mut self,
        notification: server::media_event::VadNotification,
        events: &mut Vec<SdkEvent>,
    ) {
        use server::media_event::vad_notification::Status;

        let vad_status = match notification.status() {
            Status::Silence => VadStatus::Silence,
            Status::Speech => VadStatus::Speech,
            Status::Unspecified => {
                log::warn!(
                    "Ignoring unspecified voice activity status for track {}",
                    notification.track_id
                );
                return;
            }
        };
        if self
            .local_tracks
            .iter()
            .any(|track| track.id == notification.track_id)
        {
            return;
        }
        let Some((peer_id, _track)) = self.set_remote_vad(&notification.track_id, vad_status)
        else {
            return;
        };
        self.emit(
            SdkEvent::VoiceActivityChanged {
                peer_id,
                track_id: notification.track_id,
                vad_status,
            },
            events,
        );
    }

    fn set_remote_vad(
        &mut self,
        track_id: &str,
        vad_status: VadStatus,
    ) -> Option<(String, TrackState)> {
        for peer in &mut self.remote_peers {
            if let Some(track) = peer.tracks.iter_mut().find(|track| track.id == track_id) {
                if track.vad_status == vad_status {
                    return None;
                }
                let paused = negotiation::metadata_from_json(&track.metadata_json).paused;
                if paused && vad_status == VadStatus::Speech {
                    return None;
                }
                track.vad_status = vad_status;
                return Some((peer.id.clone(), negotiation::remote_track_state(track)));
            }
        }
        None
    }

    fn emit_track_updated(&self, peer_id: String, track: TrackState, events: &mut Vec<SdkEvent>) {
        self.emit(SdkEvent::TrackUpdated { peer_id, track }, events);
    }

    fn set_track_bandwidth(
        &mut self,
        track_id: &str,
        single_kbps: Option<u32>,
        layers: &[(Variant, u32)],
        events: &mut Vec<SdkEvent>,
    ) -> Result<(), CoreError> {
        let Some(index) = self
            .local_tracks
            .iter()
            .position(|track| track.id == track_id)
        else {
            return Err(bandwidth_error(
                BandwidthErrorReason::TrackNotFound,
                "Cannot find track",
            ));
        };
        if let Err(failure) =
            negotiation::apply_track_bandwidth(&mut self.local_tracks[index], single_kbps, layers)
        {
            return Err(bandwidth_error(failure.reason, failure.message));
        }
        self.publish_bandwidth(index, events);
        Ok(())
    }

    fn set_encoding_bandwidth(
        &mut self,
        track_id: &str,
        variant: Variant,
        kbps: u32,
        events: &mut Vec<SdkEvent>,
    ) -> Result<(), CoreError> {
        let Some(index) = self
            .local_tracks
            .iter()
            .position(|track| track.id == track_id)
        else {
            return Err(bandwidth_error(
                BandwidthErrorReason::TrackNotFound,
                "Cannot find track",
            ));
        };
        if let Err(failure) =
            negotiation::apply_encoding_bandwidth(&mut self.local_tracks[index], variant, kbps)
        {
            return Err(bandwidth_error(failure.reason, failure.message));
        }
        self.publish_bandwidth(index, events);
        Ok(())
    }

    fn publish_bandwidth(&mut self, index: usize, events: &mut Vec<SdkEvent>) {
        let track = &self.local_tracks[index];
        let sent = track.sent_to_connection;
        let bitrates = negotiation::variant_bitrates(track);
        let encodings = negotiation::send_encodings(track);
        let track_id = track.id.clone();
        self.send_media_event(peer::media_event::Content::TrackBitrates(bitrates));
        if sent {
            self.emit(
                SdkEvent::UpdateSendEncodings {
                    track_id,
                    send_encodings: encodings,
                },
                events,
            );
        }
    }

    fn set_target_track_variant(
        &mut self,
        track_id: &str,
        variant: Variant,
    ) -> Result<(), CoreError> {
        if !matches!(variant, Variant::Low | Variant::Medium | Variant::High) {
            return Err(error(&format!(
                "{} is not a simulcast variant",
                variant_label(variant)
            )));
        }
        let found = self
            .remote_peers
            .iter()
            .flat_map(|peer| peer.tracks.iter())
            .find(|track| track.id == track_id)
            .map(|track| {
                (
                    track.simulcast.enabled,
                    track.simulcast.enabled_variants.contains(&variant),
                )
            });
        let Some((simulcast, variant_enabled)) = found else {
            return Err(error("Cannot find track"));
        };
        if !simulcast {
            return Err(error("track is not simulcast"));
        }
        if !variant_enabled {
            return Err(error("variant is not enabled"));
        }
        self.send_media_event(peer::media_event::Content::SetTargetTrackVariant(
            peer::media_event::SetTargetTrackVariant {
                track_id: track_id.to_owned(),
                variant: variant.to_media(),
            },
        ));
        Ok(())
    }
}

fn variant_label(variant: Variant) -> &'static str {
    match variant {
        Variant::Low => "VARIANT_LOW",
        Variant::Medium => "VARIANT_MEDIUM",
        Variant::High => "VARIANT_HIGH",
        Variant::Unspecified => "VARIANT_UNSPECIFIED",
    }
}
