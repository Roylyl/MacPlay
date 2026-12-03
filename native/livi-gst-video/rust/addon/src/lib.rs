//! N-API surface for the gst_video addon: everything here converts between
//! JavaScript values and the crates the pipeline lives in. The feed the helper
//! streams media into ends here as well on the platforms without a host process.

mod feed;
mod audio_recv;
mod mic_uplink;
mod screen_recv;

use std::sync::Arc;
use std::sync::atomic::Ordering;

use napi::bindgen_prelude::{Buffer, External};
use napi_derive::napi;

use feed::AudioOut;
use livi_audio_player::uplink::SocketTap;
use livi_audio_player::{Config as AudioConfig, Player as AudioPlayer};
use livi_audio_stream::Codec as AudioCodec;
use livi_video_player::Player;

unsafe extern "C" {
    // The window backdrop is platform code in gst_video_mac.mm.
    #[cfg(not(target_os = "linux"))]
    fn livi_set_backdrop(parent: usize, r: f64, g: f64, b: f64);
}

#[napi(object)]
pub struct CodecSupport {
    pub hw: bool,
    pub sw: bool,
}

#[napi(object)]
pub struct CodecProbe {
    pub h264: CodecSupport,
    pub h265: CodecSupport,
    pub vp9: CodecSupport,
    pub av1: CodecSupport,
}

/// A pipeline the main process holds. With a plane id it is also on the feed's map.
pub struct Plane {
    id: Option<u32>,
    player: Arc<Player>,
}

/// An audio stream the main process holds, on the feed's map under its id.
pub struct AudioStream(Arc<AudioOut>);

/// The GStreamer the pipeline runs on.
#[napi]
pub fn version() -> String {
    livi_video_player::version()
}

fn probe(codec: &str) -> CodecSupport {
    let (hw, sw) = livi_video_player::probe(codec);
    CodecSupport { hw, sw }
}

/// Whether a hardware and a software decoder exist, per codec.
#[napi]
pub fn probe_codecs() -> CodecProbe {
    CodecProbe {
        h264: probe("h264"),
        h265: probe("h265"),
        vp9: probe("vp9"),
        av1: probe("av1"),
    }
}

/// The first pointer-sized bytes of the buffer, which carry the window handle.
fn window_handle(buf: &Buffer) -> usize {
    let bytes: &[u8] = buf.as_ref();
    if bytes.len() < core::mem::size_of::<usize>() {
        return 0;
    }
    let mut raw = [0u8; core::mem::size_of::<usize>()];
    raw.copy_from_slice(&bytes[..core::mem::size_of::<usize>()]);
    usize::from_ne_bytes(raw)
}

/// Builds the pipeline for `codec` into the given window. Null when it fails.
#[napi]
pub fn create_player(
    codec: String,
    window_handle_buf: Buffer,
    codec_data: Option<Buffer>,
    plane_id: Option<u32>,
    software: Option<bool>,
) -> Option<External<Plane>> {
    let cd: &[u8] = codec_data.as_ref().map_or(&[], |b| b.as_ref());
    let player = Player::new_with_decoder(&codec, window_handle(&window_handle_buf), cd, software.unwrap_or(false))?;
    Some(External::new(Plane { id: plane_id, player: Arc::new(player) }))
}

/// Starts the pipeline. A plane with an id takes the fed stream from then on.
#[napi]
pub fn start(plane: External<Plane>) {
    plane.player.start();
    if let Some(id) = plane.id {
        feed::register_plane(id, plane.player.clone());
    }
}

/// Feeds one buffer. False when the player cannot take it.
#[napi]
pub fn push_buffer(plane: External<Plane>, buffer: Buffer) -> bool {
    let bytes: &[u8] = buffer.as_ref();
    if bytes.is_empty() {
        return false;
    }
    plane.player.push(bytes)
}

#[napi]
pub fn set_visible(plane: External<Plane>, visible: bool) {
    plane.player.set_visible(visible)
}

#[napi]
pub fn stop(plane: External<Plane>) {
    if let Some(id) = plane.id {
        feed::unregister_plane(id);
    }
    plane.player.stop()
}

#[napi]
#[allow(clippy::too_many_arguments)]
pub fn set_content_region(
    plane: External<Plane>,
    crop_l: f64,
    crop_t: f64,
    vis_w: f64,
    vis_h: f64,
    tier_w: f64,
    tier_h: f64,
) {
    plane.player.set_content_region(crop_l, crop_t, vis_w, vis_h, tier_w, tier_h)
}

#[napi]
pub fn set_backdrop(window_handle_buf: Buffer, r: f64, g: f64, b: f64) {
    let handle = window_handle(&window_handle_buf);
    if handle == 0 {
        return;
    }
    #[cfg(not(target_os = "linux"))]
    unsafe {
        livi_set_backdrop(handle, r, g, b)
    };
    #[cfg(target_os = "linux")]
    let _ = (r, g, b);
}

#[napi]
pub fn set_gamma(plane: External<Plane>, gamma: f64, contrast: f64, r: f64, g: f64, b: f64) {
    plane.player.set_gamma(gamma, contrast, r, g, b)
}

/// A running microphone tap, its samples go to the socket for as long as it is held.
pub struct MicTap(SocketTap);

/// Captures the microphone in the given format and streams it into the socket at `path`.
#[napi]
pub fn open_mic_tap(
    path: String,
    sample_rate: u32,
    channels: u32,
    device: Option<String>,
) -> Option<External<MicTap>> {
    SocketTap::open(&path, sample_rate, channels as u8, device.as_deref(), "tap")
        .map(|tap| External::new(MicTap(tap)))
}

#[napi]
pub fn close_mic_tap(tap: External<MicTap>) {
    tap.0.stop()
}

/// Binds the socket the helper streams media into. False when it cannot.
#[napi]
pub fn open_feed(path: String) -> bool {
    match feed::open(&path) {
        Ok(()) => true,
        Err(e) => {
            eprintln!("[feed] cannot bind {path}: {e}");
            false
        }
    }
}

/// Opens a raw PCM stream to the default or the named output. Null when it fails.
#[napi]
pub fn open_audio(
    sample_rate: u32,
    channels: u32,
    device: Option<String>,
    realtime: Option<bool>,
) -> Option<External<AudioStream>> {
    let cfg = AudioConfig {
        codec: AudioCodec::PcmLe,
        payload_type: 0,
        clock_rate: sample_rate,
        channels: channels as u8,
        latency_ms: 0,
        realtime: realtime.unwrap_or(false),
        device,
        label: "fed".into(),
    };
    let player = AudioPlayer::new(&cfg)?;
    player.start();
    Some(External::new(AudioStream(feed::register_audio(player))))
}

/// The id the helper addresses this stream by in the feed.
#[napi]
pub fn audio_stream_id(stream: External<AudioStream>) -> u32 {
    stream.0.id
}

/// Feeds samples from the main process. False when the source no longer takes them.
#[napi]
pub fn push_audio(stream: External<AudioStream>, buffer: Buffer) -> bool {
    stream.0.player.push_samples(buffer.as_ref())
}

/// Whether fed samples reach the sink. A held session keeps its stream silent.
#[napi]
pub fn set_audio_active(stream: External<AudioStream>, active: bool) {
    stream.0.active.store(active, Ordering::Relaxed)
}

#[napi]
pub fn set_audio_volume(stream: External<AudioStream>, level: f64, ramp_ms: u32) {
    stream.0.player.set_volume(level, u64::from(ramp_ms))
}

#[napi]
pub fn close_audio(stream: External<AudioStream>) {
    feed::unregister_audio(stream.0.id);
    stream.0.active.store(false, Ordering::Relaxed);
    stream.0.player.stop()
}

/// Binds a port for the phone's CarPlay screen stream and feeds the decrypted frames into the
/// plane. `on_config` reports the stream's codec and configuration record.
#[napi]
pub fn open_video_receiver(
    plane_id: u32,
    key: Buffer,
    on_config: napi::JsFunction,
    bind_host: Option<String>,
    peer_host: Option<String>,
) -> napi::Result<u32> {
    let key: [u8; 32] = key
        .as_ref()
        .try_into()
        .map_err(|_| napi::Error::from_reason("screen key must be 32 bytes"))?;

    let tsfn: napi::threadsafe_function::ThreadsafeFunction<
        (u32, Vec<u8>),
        napi::threadsafe_function::ErrorStrategy::Fatal,
    > = on_config.create_threadsafe_function(0, |ctx| {
        let (codec, atom): (u32, Vec<u8>) = ctx.value;
        let codec = ctx.env.create_uint32(codec)?;
        let atom = ctx.env.create_buffer_with_data(atom)?.into_raw();
        Ok(vec![codec.into_unknown(), atom.into_unknown()])
    })?;

    let port = screen_recv::open(
        plane_id,
        key,
        bind_host.as_deref(),
        peer_host.as_deref(),
        Box::new(move |codec, atom| {
            tsfn.call(
                (codec as u32, atom),
                napi::threadsafe_function::ThreadsafeFunctionCallMode::NonBlocking,
            );
        }),
    )
    .map_err(|e| napi::Error::from_reason(format!("screen receiver: {e}")))?;
    Ok(u32::from(port))
}

#[napi]
pub fn close_video_receiver(plane_id: u32) {
    screen_recv::close(plane_id)
}

#[napi(object)]
pub struct AudioReceiverPorts {
    pub stream_id: u32,
    pub data_port: u32,
    pub control_port: u32,
}

/// Binds the two ports of one CarPlay audio stream and plays it here. Codec names match the
/// wire: "aac-lc" and "opus" over Wi-Fi, "pcm" for the wired LPCM stream.
#[napi]
#[allow(clippy::too_many_arguments)]
pub fn open_audio_receiver(
    key: Buffer,
    codec: String,
    payload_type: u32,
    clock_rate: u32,
    channels: u32,
    latency_ms: u32,
    realtime: bool,
    device: Option<String>,
    bind_address: Option<String>,
    peer_address: Option<String>,
    on_started: napi::JsFunction,
) -> napi::Result<AudioReceiverPorts> {
    let key: [u8; 32] = key
        .as_ref()
        .try_into()
        .map_err(|_| napi::Error::from_reason("audio key must be 32 bytes"))?;
    let codec = match codec.as_str() {
        "aac-lc" => AudioCodec::AacLc,
        "opus" => AudioCodec::Opus,
        "pcm" => AudioCodec::Lpcm,
        "pcm-le" => AudioCodec::PcmLe,
        other => return Err(napi::Error::from_reason(format!("unknown audio codec {other}"))),
    };
    if payload_type > 127 || !(1..=2).contains(&channels) ||
        !(8000..=48000).contains(&clock_rate) || latency_ms > 60_000 {
        return Err(napi::Error::from_reason("invalid audio RTP format or latency"));
    }
    use livi_audio_stream::socket_address::scoped_address;
    let parse_address = |address: Option<String>| {
        address.as_deref().map(|host| scoped_address(host, 0)).transpose()
            .map_err(|e| napi::Error::from_reason(format!("audio UDP address: {e}")))
    };
    let address = parse_address(bind_address)?;
    let peer = parse_address(peer_address)?;

    let tsfn: napi::threadsafe_function::ThreadsafeFunction<
        (u32, u32),
        napi::threadsafe_function::ErrorStrategy::Fatal,
    > = on_started.create_threadsafe_function(0, |ctx| {
        let (id, first_sample): (u32, u32) = ctx.value;
        Ok(vec![ctx.env.create_uint32(id)?, ctx.env.create_uint32(first_sample)?])
    })?;

    let cfg = AudioConfig {
        codec,
        payload_type: payload_type as u8,
        clock_rate,
        channels: channels as u8,
        latency_ms,
        realtime,
        device,
        label: format!("{codec:?}"),
    };
    audio_recv::open(
        &cfg,
        key,
        address,
        peer,
        Box::new(move |id, first_sample| {
            tsfn.call(
                (id, first_sample),
                napi::threadsafe_function::ThreadsafeFunctionCallMode::NonBlocking,
            );
        }),
    )
    .map(|(stream_id, data_port, control_port)| AudioReceiverPorts {
        stream_id,
        data_port: u32::from(data_port),
        control_port: u32::from(control_port),
    })
    .map_err(napi::Error::from_reason)
}

/// A held session keeps its stream, but its samples stop at the sink.
#[napi]
pub fn set_audio_receiver_active(stream_id: u32, active: bool) {
    audio_recv::set_active(stream_id, active)
}

#[napi]
pub fn set_audio_receiver_volume(stream_id: u32, level: f64, ramp_ms: u32) {
    audio_recv::set_volume(stream_id, level, ramp_ms)
}

#[napi]
pub fn set_audio_receiver_device(stream_id:u32,device:Option<String>)->bool {
    audio_recv::set_device(stream_id,device.as_deref())
}

#[napi]
pub fn close_audio_receiver(stream_id: u32) {
    audio_recv::close(stream_id)
}

/// Captures the microphone and sends it to the phone as sealed RTP. Codec names match the
/// wire: "opus" over Wi-Fi, "pcm" for a wired phone. Returns the uplink's id.
#[napi]
#[allow(clippy::too_many_arguments)]
pub fn open_mic_uplink(
    key: Buffer,
    codec: String,
    payload_type: u32,
    sample_rate: u32,
    channels: u32,
    bitrate: u32,
    samples: u32,
    port: u32,
    phone: String,
    device: Option<String>,
    bind_address: Option<String>,
) -> napi::Result<Option<u32>> {
    let key: [u8; 32] = key
        .as_ref()
        .try_into()
        .map_err(|_| napi::Error::from_reason("mic key must be 32 bytes"))?;
    let codec = match codec.as_str() {
        "opus" => livi_audio_uplink::UplinkCodec::Opus,
        "pcm" => livi_audio_uplink::UplinkCodec::Pcm,
        other => return Err(napi::Error::from_reason(format!("unknown mic codec {other}"))),
    };
    if payload_type > 127 || !(1..=2).contains(&channels) || !(1..=65535).contains(&port) {
        return Err(napi::Error::from_reason("invalid microphone RTP format or destination port"));
    }
    use livi_audio_stream::socket_address::scoped_address;
    let mut target = scoped_address(&phone, port as u16)
        .map_err(|e| napi::Error::from_reason(format!("microphone destination: {e}")))?;
    let bind = bind_address.as_deref().map(|host| scoped_address(host, 0)).transpose()
        .map_err(|e| napi::Error::from_reason(format!("microphone source address: {e}")))?;
    if let (Some(std::net::SocketAddr::V6(local)), std::net::SocketAddr::V6(remote)) =
        (bind, &mut target) {
        if remote.ip().is_unicast_link_local() && remote.scope_id() == 0 {
            remote.set_scope_id(local.scope_id());
        }
    }
    Ok(mic_uplink::open(livi_audio_player::uplink::UplinkConfig {
        codec,
        payload_type: payload_type as u8,
        sample_rate,
        channels: channels as u8,
        bitrate,
        samples,
        key,
        device: device.filter(|d| !d.is_empty()),
        target,
        bind,
        label: String::from("mic"),
    }))
}

#[napi]
pub fn set_mic_uplink_device(id:u32,device:Option<String>)->bool {
    mic_uplink::set_device(id,device.as_deref())
}

#[napi]
pub fn close_mic_uplink(id: u32) {
    mic_uplink::close(id)
}

/// Turns the visualizer tap on or off and takes the callback the samples go to.
#[napi]
pub fn set_audio_visualizer_tap(
    on: bool,
    on_samples: Option<napi::JsFunction>,
) -> napi::Result<()> {
    let cb: Option<feed::VizCb> = match on_samples {
        Some(f) => {
            let tsfn: napi::threadsafe_function::ThreadsafeFunction<
                (Vec<u8>, u32),
                napi::threadsafe_function::ErrorStrategy::Fatal,
            > = f.create_threadsafe_function(0, |ctx| {
                let (samples, rate): (Vec<u8>, u32) = ctx.value;
                let samples = ctx.env.create_buffer_with_data(samples)?.into_raw();
                Ok(vec![samples.into_unknown(), ctx.env.create_uint32(rate)?.into_unknown()])
            })?;
            Some(Box::new(move |samples, rate| {
                tsfn.call(
                    (samples, rate),
                    napi::threadsafe_function::ThreadsafeFunctionCallMode::NonBlocking,
                );
            }))
        }
        None => None,
    };
    feed::set_visualizer(on, cb);
    Ok(())
}

#[cfg(target_os="macos")]
unsafe extern "C" {
 fn macplay_microphone_permission() -> i32;
 fn macplay_prepare_window(aspect:f64) -> usize;
 fn macplay_window(aspect: f64) -> usize;
 fn macplay_configure_window(width: f64,height: f64,panel_width: f64,panel_height: f64,fullscreen: bool,strict: bool);
 fn macplay_pump();
 fn macplay_select_display(id:u32);
 fn macplay_close_window();
 fn macplay_set_language(language: *const std::ffi::c_char);
 #[link_name="macplay_take_window_action"]
 fn macplay_window_action() -> i32;
 fn macplay_input(x: *mut f64,y: *mut f64,down: *mut i32) -> i32;
 fn macplay_set_simulation_settings(enabled: bool, reverse_vertical: bool, reverse_horizontal: bool, back_enabled: bool);
 fn macplay_set_peripheral_state(ready: bool, epoch: u32, video_press: u32);
 fn macplay_set_video_input_ready(ready: bool);
 fn macplay_reject_video_press(press: u32, epoch: u32);
 fn macplay_take_peripheral_input(kind: *mut i32, value: *mut i32, press: *mut u32, epoch: *mut u32) -> bool;
}
#[cfg(target_os="macos")]
#[napi]
pub fn macplay_configure_window_options(width: f64,height: f64,panel_width: f64,panel_height: f64,fullscreen: bool,strict: Option<bool>) {
 unsafe { macplay_configure_window(width,height,panel_width,panel_height,fullscreen,strict.unwrap_or(false)); }
}
#[cfg(target_os="macos")]
#[napi]
pub fn macplay_window_handle(aspect: f64) -> Buffer {
 unsafe { macplay_window(aspect).to_ne_bytes().to_vec().into() }
}
#[cfg(target_os="macos")]
#[napi]
pub fn macplay_pump_events() -> Vec<f64> {
 unsafe {
  macplay_pump(); let mut out=Vec::new(); let(mut x,mut y,mut down)=(0.0,0.0,0);
  while macplay_input(&mut x,&mut y,&mut down)!=0 {out.extend([x,y,down as f64]);}
  out
 }
}

#[cfg(target_os="macos")]
#[napi(js_name = "macplaySetSimulationSettings")]
pub fn set_simulation_settings(enabled: bool, reverse_vertical: bool, reverse_horizontal: bool, back_enabled: bool) {
 unsafe { macplay_set_simulation_settings(enabled, reverse_vertical, reverse_horizontal, back_enabled); }
}

#[cfg(target_os="macos")]
#[napi(js_name = "macplaySetPeripheralState")]
pub fn set_peripheral_state(ready: bool, epoch: u32, video_press: u32) {
 unsafe { macplay_set_peripheral_state(ready, epoch, video_press); }
}

#[cfg(target_os="macos")]
#[napi(js_name = "macplaySetVideoInputReady")]
pub fn set_video_input_ready(ready: bool) {
 unsafe { macplay_set_video_input_ready(ready); }
}

#[cfg(target_os="macos")]
#[napi(js_name = "macplayRejectVideoPress")]
pub fn reject_video_press(press: u32, epoch: u32) {
 unsafe { macplay_reject_video_press(press, epoch); }
}

#[cfg(target_os="macos")]
#[napi]
pub fn macplay_take_peripheral_events() -> Vec<f64> {
 let mut events = Vec::new();
 let (mut kind, mut value, mut press, mut epoch) = (0, 0, 0, 0);
 while unsafe { macplay_take_peripheral_input(&mut kind, &mut value, &mut press, &mut epoch) } {
  events.extend([kind as f64, value as f64, press as f64, epoch as f64]);
 }
 events
}

#[cfg(target_os="macos")]
#[napi]
pub fn macplay_select_display_options(id:u32) {unsafe {macplay_select_display(id);}}
#[cfg(target_os="macos")]
#[napi]
pub fn macplay_close_video_window() {unsafe {macplay_close_window();}}
#[cfg(target_os="macos")]
#[napi]
pub fn macplay_set_window_language(language:String) {
 if let Ok(value)=std::ffi::CString::new(language) {unsafe {macplay_set_language(value.as_ptr());}}
}
#[cfg(target_os="macos")]
#[napi]
pub fn macplay_take_window_action() -> i32 {unsafe {macplay_window_action()}}

// Counters advance only for decrypted media, not for playback or repeated display frames.
static VIDEO_ACTIVITY: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);
static AUDIO_ACTIVITY: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);
#[napi]
pub fn media_activity() -> Vec<u32> {
    vec![VIDEO_ACTIVITY.load(std::sync::atomic::Ordering::Relaxed), AUDIO_ACTIVITY.load(std::sync::atomic::Ordering::Relaxed)]
}

#[napi]
pub fn decoded_video_size(plane: External<Plane>) -> Vec<u32> {
    let (width, height) = plane.player.decoded_size();
    vec![width, height]
}

#[napi(object)]
pub struct VideoStatistics {
    pub decoded_frames: f64,
    pub errors: f64,
    pub decoder: String,
    pub software: bool,
    pub width: u32,
    pub height: u32,
}

#[napi]
pub fn decoded_video_statistics(plane: External<Plane>) -> VideoStatistics {
    let (frames, errors, decoder, software) = plane.player.statistics();
    let (width, height) = plane.player.decoded_size();
    VideoStatistics { decoded_frames: frames as f64, errors: errors as f64, decoder: decoder.to_owned(), software, width, height }
}

#[napi]
pub fn video_receiver_statistics(id: u32) -> Vec<f64> { screen_recv::statistics(id) }

#[napi]
pub fn restart_video_feed(id: u32) { feed::restart_video(id); }
#[cfg(target_os="macos")]
#[napi]
pub fn macplay_prepare_video_window(aspect:f64) -> Buffer {
    unsafe { macplay_prepare_window(aspect).to_ne_bytes().to_vec().into() }
}

#[napi]
pub fn audio_statistics() -> String {audio_recv::statistics()}

#[cfg(target_os="macos")]
#[napi]
pub fn microphone_permission() -> i32 {unsafe {macplay_microphone_permission()}}
