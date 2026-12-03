//! Capture for the CarPlay microphone stream.
//!
//! One pipeline captures, converts and, for a wireless phone, encodes to Opus.
//! Every buffer that reaches the appsink is sealed and sent to the phone.

use gstreamer as gst;
use gstreamer_app as gst_app;

use gst::prelude::*;
use livi_audio_uplink::{seal_packet, to_wire_pcm, Counters, UplinkCodec, RTP_HEADER_LEN};
use std::net::{SocketAddr, UdpSocket};
use std::sync::{Arc,Mutex,atomic::{AtomicBool,AtomicU64,Ordering}};

/// What the phone negotiated for its microphone stream.
pub struct UplinkConfig {
    pub codec: UplinkCodec,
    pub payload_type: u8,
    pub sample_rate: u32,
    pub channels: u8,
    /// Opus target bitrate, tiered by sample rate.
    pub bitrate: u32,
    /// Exact number of samples per channel in a packet and its RTP timestamp step.
    pub samples: u32,
    pub key: [u8; 32],
    pub device: Option<String>,
    /// Where the sealed packets go.
    pub target: SocketAddr,
    pub bind: Option<SocketAddr>,
    pub label: String,
}

const MAX_FRAME_BYTES: usize = 65_507 - RTP_HEADER_LEN - 16 - 8;

impl UplinkConfig {
    fn valid(&self) -> bool {
        if self.target.port() == 0 || self.payload_type > 127 ||
            !(1..=2).contains(&self.channels) || !(1..=9600).contains(&self.samples) {
            return false;
        }
        match self.codec {
            UplinkCodec::Opus => {
                matches!(self.sample_rate, 8_000 | 12_000 | 16_000 | 24_000 | 48_000)
                    && opus_frame_ms(self.sample_rate, self.samples).is_some()
                    && (6_000..=510_000).contains(&self.bitrate)
            }
            UplinkCodec::Pcm => {
                matches!(self.sample_rate, 8_000 | 16_000 | 24_000 | 32_000 | 44_100 | 48_000)
                    && self.frame_bytes() <= MAX_FRAME_BYTES
            }
        }
    }

    fn frame_bytes(&self) -> usize {
        self.samples as usize * usize::from(self.channels) * 2
    }
}

fn opus_frame_ms(rate: u32, samples: u32) -> Option<&'static str> {
    [(25, "2.5"), (50, "5"), (100, "10"), (200, "20"), (400, "40"), (600, "60")]
        .into_iter()
        .find_map(|(tenths, text)| (u64::from(samples) * 10_000 == u64::from(rate) * tenths).then_some(text))
}

pub(crate) const SOURCE_NAME: &str = "audio-source";

pub(crate) fn source_device_property() -> &'static str {
    if cfg!(target_os = "macos") { "unique-id" } else { "device" }
}

/// The capture chain. Opus is encoded here, PCM leaves as raw samples.
pub fn pipeline_desc(cfg: &UplinkConfig) -> String {
    let source = if cfg!(target_os = "macos") {
        format!("osxaudiosrc name={SOURCE_NAME}")
    } else {
        format!("pulsesrc name={SOURCE_NAME}")
    };

    let rate = cfg.sample_rate;
    let channels = cfg.channels;
    match cfg.codec {
        // rtpopuspay gives the frame CarPlay expects and drops the OpusHead and
        // OpusTags buffers opusenc emits first. The 12-byte RTP header is
        // stripped in the callback.
        UplinkCodec::Opus => format!(
            "{source} ! audioconvert ! audioresample ! \
             audio/x-raw,rate={rate},channels={channels} ! \
             opusenc bitrate={bitrate} frame-size={frame} ! rtpopuspay ! \
             appsink name=out sync=false",
            bitrate = cfg.bitrate,
            frame = opus_frame_ms(rate, cfg.samples).unwrap_or("20"),
        ),
        UplinkCodec::Pcm => format!(
            "{source} ! audioconvert ! audioresample ! \
             audio/x-raw,format=S16LE,layout=interleaved,rate={rate},channels={channels} ! \
             appsink name=out sync=false"
        ),
    }
}

pub struct Uplink {
    live: Arc<AtomicBool>,
    pipeline: gst::Pipeline,
    generation: Arc<AtomicU64>,
    transition: Arc<Mutex<()>>,
    state: Arc<Mutex<SendState>>,
    label: String,
}

#[derive(Default)]
struct SendState {
    counters: Counters,
    pending: Vec<u8>,
    packets: u64,
    rejected: u64,
    send_errors: u64,
}

impl SendState {
    fn send(&mut self, cfg: &UplinkConfig, socket: &UdpSocket, frame: &[u8]) {
        if frame.is_empty() || frame.len() > MAX_FRAME_BYTES {
            self.rejected += 1;
            return;
        }
        let Some(packet) =
            seal_packet(&cfg.key, cfg.payload_type, &mut self.counters, frame, cfg.samples)
        else {
            self.rejected += 1;
            return;
        };
        match socket.send(&packet) {
            Ok(_) => {
                self.packets += 1;
                if self.packets == 1 {
                    eprintln!("[cp_mic:{}] first packet sent bytes={}", cfg.label, packet.len());
                }
            }
            Err(error) => {
                self.send_errors += 1;
                if self.send_errors == 1 || self.send_errors % 256 == 0 {
                    eprintln!("[cp_mic:{}] UDP send error count={} reason={error}", cfg.label, self.send_errors);
                }
            }
        }
    }
}

impl Uplink {
    pub fn new(cfg: UplinkConfig) -> Option<Self> {
        if !cfg.valid() {
            eprintln!("[cp_mic:{}] invalid negotiated audio parameters", cfg.label);
            return None;
        }
        let bind = cfg.bind.unwrap_or_else(|| if cfg.target.is_ipv4() {
            SocketAddr::from(([0; 4], 0))
        } else {
            SocketAddr::from(([0u16; 8], 0))
        });
        let socket = match UdpSocket::bind(bind) {
            Ok(socket) => socket,
            Err(error) => {
                eprintln!("[cp_mic:{}] UDP bind error: {error}", cfg.label);
                return None;
            }
        };
        if let Err(error) = socket.connect(cfg.target).and_then(|()| socket.set_nonblocking(true)) {
            eprintln!("[cp_mic:{}] UDP setup error: {error}", cfg.label);
            return None;
        }
        super::ensure_init();

        let label = cfg.label.clone();
        let desc = pipeline_desc(&cfg);
        let pipeline = match gst::parse::launch(&desc) {
            Ok(p) => p.downcast::<gst::Pipeline>().ok()?,
            Err(e) => {
                eprintln!("[cp_mic:{}] pipeline failed: {e}", cfg.label);
                return None;
            }
        };

        if let Some(device) = &cfg.device {
            let source = pipeline.by_name(SOURCE_NAME)?;
            source.set_property(source_device_property(), device.as_str());
        }

        let sink = pipeline.by_name("out")?.downcast::<gst_app::AppSink>().ok()?;
        let frame_bytes = cfg.frame_bytes();
        let state = Arc::new(Mutex::new(SendState::default()));
        let capture_state = state.clone();
        let generation = Arc::new(AtomicU64::new(0));
        let transition = Arc::new(Mutex::new(()));

        let live=Arc::new(AtomicBool::new(true));
        let callback_live=live.clone();
        sink.set_callbacks(
            gst_app::AppSinkCallbacks::builder()
                .new_sample(move |sink| {
                    if !callback_live.load(Ordering::Acquire){return Err(gst::FlowError::Flushing)}
                    let Ok(sample) = sink.pull_sample() else {
                        return Err(gst::FlowError::Eos);
                    };
                    let Some(buffer) = sample.buffer() else {
                        return Ok(gst::FlowSuccess::Ok);
                    };
                    let Ok(map) = buffer.map_readable() else {
                        return Ok(gst::FlowSuccess::Ok);
                    };
                    let Ok(mut guard) = capture_state.lock() else {
                        return Ok(gst::FlowSuccess::Ok);
                    };
                    if !callback_live.load(Ordering::Acquire){return Err(gst::FlowError::Flushing)}
                    match cfg.codec {
                        UplinkCodec::Opus => {
                            let frame = map.get(RTP_HEADER_LEN..).unwrap_or_default();
                            guard.send(&cfg, &socket, frame);
                        }
                        UplinkCodec::Pcm => {
                            guard.pending.extend_from_slice(&map);
                            let mut complete = 0;
                            while complete + frame_bytes <= guard.pending.len() {
                                let frame = to_wire_pcm(&guard.pending[complete..complete + frame_bytes]);
                                guard.send(&cfg, &socket, &frame);
                                complete += frame_bytes;
                            }
                            guard.pending.drain(..complete);
                        }
                    }
                    Ok(gst::FlowSuccess::Ok)
                })
                .build(),
        );

        if let Some(bus)=pipeline.bus() {
            let weak=pipeline.downgrade();
            let failed=live.clone();
            let error_generation=generation.clone();
            let error_transition=transition.clone();
            let error_label=label.clone();
            bus.set_sync_handler(move |_,message| {
                if let gst::MessageView::Error(error)=message.view() {
                    failed.store(false,Ordering::Release);
                    eprintln!("[cp_mic:{error_label}] capture/encoder failed: {}",error.error());
                    let revision=error_generation.load(Ordering::Acquire);
                    let current=error_generation.clone();
                    let transition=error_transition.clone();
                    if let Some(p)=weak.upgrade(){p.call_async(move |p|{
                        let _guard=transition.lock().unwrap_or_else(|e|e.into_inner());
                        if current.load(Ordering::Acquire)==revision {let _=p.set_state(gst::State::Null);}
                    });}
                }
                gst::BusSyncReply::Drop
            });
        }
        Some(Self { pipeline,live,generation,transition,state,label })
    }

    /// Reopen the capture device without replacing the encrypted RTP sender.
    /// Sequence/timestamp/nonce counters deliberately survive this restart.
    pub fn set_device(&self, device: Option<&str>) -> bool {
        let _guard=self.transition.lock().unwrap_or_else(|e|e.into_inner());
        self.live.store(false,Ordering::Release);
        self.generation.fetch_add(1,Ordering::AcqRel);
        if self.pipeline.set_state(gst::State::Null).is_err(){return false}
        // An old bus error may have arrived while Null was shutting down.
        self.generation.fetch_add(1,Ordering::AcqRel);
        if let Ok(mut state)=self.state.lock(){state.pending.clear();}
        let Some(source)=self.pipeline.by_name(SOURCE_NAME) else{return false};
        source.set_property(source_device_property(),device.filter(|d|!d.is_empty()));
        self.live.store(true,Ordering::Release);
        self.start()
    }

    pub fn start(&self) -> bool {
        if self.pipeline.set_state(gst::State::Playing).is_err() {
            self.live.store(false,Ordering::Release);
            let _=self.pipeline.set_state(gst::State::Null);
            eprintln!("[cp_mic:{}] capture could not start", self.label);
            return false;
        }
        true
    }
}

impl Drop for Uplink {
    fn drop(&mut self) {
        self.live.store(false,Ordering::Release);
        let _ = self.pipeline.set_state(gst::State::Null);
        if let Ok(state) = self.state.lock() {
            eprintln!("[cp_mic:{}] closed packets={} rejected={} sendErrors={}",
                self.label, state.packets, state.rejected, state.send_errors);
        }
    }
}

/// The capture chain alone: raw samples in the given format, to a callback.
pub fn capture_desc(sample_rate: u32, channels: u8) -> String {
    // See pipeline_desc(): device is set post-parse by PcmCapture::new, not embedded here.
    let source = if cfg!(target_os = "macos") {
        format!("osxaudiosrc name={SOURCE_NAME}")
    } else {
        format!("pulsesrc name={SOURCE_NAME}")
    };
    format!(
        "{source} ! audioconvert ! audioresample ! \
         audio/x-raw,format=S16LE,layout=interleaved,rate={sample_rate},channels={channels} ! \
         appsink name=out sync=false"
    )
}

/// A microphone tap: every captured buffer goes to the callback as raw S16LE samples.
pub struct PcmCapture {
    pipeline: gst::Pipeline,
}

impl PcmCapture {
    pub fn new(
        sample_rate: u32,
        channels: u8,
        device: Option<&str>,
        label: &str,
        mut on_pcm: impl FnMut(&[u8]) + Send + 'static,
    ) -> Option<Self> {
        super::ensure_init();
        let desc = capture_desc(sample_rate, channels);
        let pipeline = match gst::parse::launch(&desc) {
            Ok(p) => p.downcast::<gst::Pipeline>().ok()?,
            Err(e) => {
                eprintln!("[mic:{label}] pipeline failed: {e}");
                return None;
            }
        };
        if let Some(device) = device {
            let source = pipeline.by_name(SOURCE_NAME)?;
            source.set_property(source_device_property(), device);
        }
        let sink = pipeline.by_name("out")?.downcast::<gst_app::AppSink>().ok()?;
        sink.set_callbacks(
            gst_app::AppSinkCallbacks::builder()
                .new_sample(move |sink| {
                    let Ok(sample) = sink.pull_sample() else {
                        return Err(gst::FlowError::Eos);
                    };
                    if let Some(buffer) = sample.buffer()
                        && let Ok(map) = buffer.map_readable()
                    {
                        on_pcm(&map);
                    }
                    Ok(gst::FlowSuccess::Ok)
                })
                .build(),
        );
        Some(Self { pipeline })
    }

    pub fn start(&self) {
        let _ = self.pipeline.set_state(gst::State::Playing);
    }

    pub fn stop(&self) {
        let _ = self.pipeline.set_state(gst::State::Null);
    }
}

impl Drop for PcmCapture {
    fn drop(&mut self) {
        let _ = self.pipeline.set_state(gst::State::Null);
    }
}

/// A microphone tap that streams its samples as feed records into a unix socket
/// someone listens on: the helper, for the phone's mic channel or a call.
pub struct SocketTap {
    capture: PcmCapture,
    sock: std::os::unix::net::UnixStream,
}

impl SocketTap {
    /// Ends the capture and closes the socket.
    pub fn stop(&self) {
        self.hang_up();
        self.capture.stop()
    }

    fn hang_up(&self) {
        let _ = self.sock.shutdown(std::net::Shutdown::Both);
    }

    pub fn open(
        path: &str,
        sample_rate: u32,
        channels: u8,
        device: Option<&str>,
        label: &str,
    ) -> Option<Self> {
        let mut sock = match std::os::unix::net::UnixStream::connect(path) {
            Ok(s) => s,
            Err(e) => {
                eprintln!("[mic:{label}] cannot reach {path}: {e}");
                return None;
            }
        };
        let closer = match sock.try_clone() {
            Ok(s) => s,
            Err(e) => {
                eprintln!("[mic:{label}] socket clone: {e}");
                return None;
            }
        };
        let tag = label.to_owned();
        let mut broken = false;
        let capture = PcmCapture::new(sample_rate, channels, device, label, move |pcm| {
            if broken {
                return;
            }
            let ts = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos() as u64)
                .unwrap_or(0);
            let record = livi_host_proto::feed::encode(livi_host_proto::feed::KIND_MIC, 0, ts, pcm);
            if std::io::Write::write_all(&mut sock, &record).is_err() {
                eprintln!("[mic:{tag}] the listener is gone");
                broken = true;
            }
        })?;
        capture.start();
        Some(Self { capture, sock: closer })
    }
}

impl Drop for SocketTap {
    fn drop(&mut self) {
        self.hang_up();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use livi_audio_uplink::UplinkCodec;

    // A real macOS unique-id built from a class-compliant USB descriptor.
    const NASTY: &str =
        "AppleUSBAudioEngine:Unknown Manufacturer:USB PnP Audio Device:131200:1";

    fn cfg(codec: UplinkCodec, device: Option<String>) -> UplinkConfig {
        UplinkConfig {
            codec,
            payload_type: 0,
            sample_rate: 48_000,
            channels: 1,
            bitrate: 96_000,
            samples: 960,
            key: [0; 32],
            device,
            target: SocketAddr::from(([127, 0, 0, 1], 9000)),
            bind: None,
            label: "test".into(),
        }
    }

    fn desc_carries_no_device(desc: &str) {
        assert!(desc.contains(&format!("name={SOURCE_NAME}")), "desc = {desc}");
        assert!(!desc.contains("unique-id="), "desc = {desc}");
        assert!(!desc.contains(" device="), "desc = {desc}");
        assert!(!desc.contains(NASTY), "device string leaked into desc: {desc}");
    }

    #[test]
    fn pipeline_desc_never_carries_the_device_string() {
        // Any device value would be at risk of being split by gst_parse_launch (spaces,
        // quotes, backslashes). It goes through set_property in Uplink::new instead.
        desc_carries_no_device(&pipeline_desc(&cfg(UplinkCodec::Pcm, Some(NASTY.into()))));
        desc_carries_no_device(&pipeline_desc(&cfg(UplinkCodec::Opus, Some(NASTY.into()))));
    }

    #[test]
    fn capture_desc_never_carries_the_device_string() {
        desc_carries_no_device(&capture_desc(48_000, 1));
    }

    #[test]
    fn packetization_requires_nonzero_exact_samples_and_a_supported_opus_duration() {
        let mut format = cfg(UplinkCodec::Opus, None);
        assert!(format.valid());
        format.samples = 120;
        assert!(format.valid());
        assert!(pipeline_desc(&format).contains("frame-size=2.5"));
        format.samples = 121;
        assert!(!format.valid());
        format.codec = UplinkCodec::Pcm;
        assert!(format.valid());
        format.samples = 0;
        assert!(!format.valid());
        format.samples = u32::MAX;
        assert!(!format.valid());
    }
}
