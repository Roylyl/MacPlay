import { addon } from '../media'
/**
 * CpStack — the CarPlay Wi-Fi session engine (skeleton).
 *
 * Owns the RTSP-style control connection on TCP :7000 that the phone opens
 * after joining our AP and finding the Bonjour service. This skeleton stands up
 * the server, frames requests, logs the phone's request sequence, and answers
 * GetInfo (classic displays + per-HW codec). The encrypted handshake
 * (pair-verify, auth-setup) and the media streams land in later milestones.
 */

import { EventEmitter } from 'node:events'
import net from 'node:net'
import { DEBUG } from '../constants'
import {
  closeAudioReceiver,
  closeMicUplink,
  closeScreenReceiver,
  openAudioReceiver,
  openMicUplink,
  openScreenReceiver,
  setAudioReceiverActive,
  setAudioReceiverVolume
} from '../media'
import {
  type CpAudioCodec,
  gstHost,
  VIDEO_PLANE_CLUSTER_RECV,
  VIDEO_PLANE_MAIN
} from '../media'
import { AudioCommand } from '../ProjectionEnums'
import { CP_BT_SOCK_PATH } from '../CpHelperSock'
import { handleAuthSetup } from './authSetup'
import { decodeBplist, encodeBplist, type PlistValue } from './bplist'
import { ControlCipher } from './controlCipher'
import { hkdfSha512 } from './crypto'
import { ALT_UUID, buildInfoPlist, MAIN_UUID } from './getInfo'
import {
  KNOB_HID_UID,
  type KnobState,
  knobReport,
  MEDIA_HID_UID,
  mediaReport,
  TELEPHONY_HID_UID,
  TOUCH_HID_UID,
  telephonyReport,
  touchReport
} from './hid'
import { IapTunnel } from './iapTunnel'
import { KeepAliveServer } from './keepAliveServer'
import type { MfiSigner } from './mfiSigner'
import { ntp64Now } from './ntp'
import { PairSetup } from './pairSetup'
import { PairVerify } from './pairVerify'
import { PeripheralChannel, type PeripheralAction, type PeripheralResult } from './peripheralChannel'
import { buildResponse, parseMessages, type RtspRequest, type RtspResponse } from './rtspMessage'
import { ScreenStream } from './screenStream'
import { TimingSync } from './timingServer'
import type { CpAudioProfile, CpStackConfig, CpStreamProfile } from './types'

const STREAM_TYPE_MAIN_SCREEN = 110
const STREAM_TYPE_ALT_SCREEN = 111
const STREAM_TYPE_MAIN_AUDIO = 100
const STREAM_TYPE_ALT_AUDIO = 101
const STREAM_TYPE_MAIN_HIGH_AUDIO = 102

// The CarPlay URL rendered on the instrument-cluster (alt) screen.
const CLUSTER_MAP_URL = 'maps:/car/instrumentcluster/map'

// AAC-LC audioFormat bits (kAirPlayAudioFormat_*): 44.1k / 48k stereo.
const AAC_LC_44K_STEREO = 0x400000
const AAC_LC_48K_STEREO = 0x800000
// OPUS mono audioFormat bits: 16k / 24k / 48k (low-latency nav/alert/Siri).
const OPUS_MONO = 0x10000000 | 0x20000000 | 0x40000000
// LPCM audioFormat bit -> the rate/channels the phone chose. PCM streams only
// appear over wired CarPlay and pass straight through; the audio output resamples
// them to the configured sink rate.
const PCM_FORMAT: Record<number, { rate: number; channels: number }> = {
  0x4: { rate: 8000, channels: 1 },
  0x8: { rate: 8000, channels: 2 },
  0x10: { rate: 16000, channels: 1 },
  0x20: { rate: 16000, channels: 2 },
  0x40: { rate: 24000, channels: 1 },
  0x80: { rate: 24000, channels: 2 },
  0x100: { rate: 32000, channels: 1 },
  0x200: { rate: 32000, channels: 2 },
  0x400: { rate: 44100, channels: 1 },
  0x800: { rate: 44100, channels: 2 },
  0x4000: { rate: 48000, channels: 1 },
  0x8000: { rate: 48000, channels: 2 }
}

function audioInteger(field: string, value: PlistValue | undefined, max: number): number {
  if (value === undefined) return 0
  if (typeof value === 'number' || typeof value === 'bigint') {
    const number = Number(value)
    if (Number.isSafeInteger(number) && number >= 0 && number <= max) return number
  }
  throw new RangeError(`invalid audio ${field}`)
}

// Generic DataStream (used for the iAP2-over-CarPlay tunnel) and the iAP channel UUID.
const STREAM_TYPE_DATA = 130
const IAP_DATASTREAM_UUID = 'E9459FD0-BCAD-4C45-820F-1E72447EF2F2'

/** Map a CarPlay audioType category onto LIVI's lifecycle + mic uplink decodeType. */
function audioProfile(audioType: string): CpAudioProfile {
  switch (audioType) {
    case 'telephony':
      return {
        decodeType: 5,
        audioType: 2,
        startCmd: AudioCommand.AudioPhonecallStart,
        stopCmd: AudioCommand.AudioPhonecallStop,
        label: 'telephony'
      }
    case 'speechRecognition':
      return {
        decodeType: 5,
        audioType: 1,
        startCmd: AudioCommand.AudioVoiceAssistantStart,
        stopCmd: AudioCommand.AudioVoiceAssistantStop,
        label: 'speech'
      }
    case 'media': // entertainment stream (the music/media type)
      return {
        decodeType: 4,
        audioType: 3,
        startCmd: AudioCommand.AudioMediaStart,
        stopCmd: AudioCommand.AudioMediaStop,
        label: 'media'
      }
    default: // default / alert / compatibility: low-latency nav + alert prompts (Opus)
      return {
        decodeType: 4,
        audioType: 4,
        startCmd: AudioCommand.AudioNaviStart,
        stopCmd: AudioCommand.AudioNaviStop,
        label: audioType || 'nav'
      }
  }
}

const PLIST_CONTENT_TYPE = 'application/x-apple-binary-plist'
const PAIRING_CONTENT_TYPE = 'application/pairing+tlv8'
const OCTET_CONTENT_TYPE = 'application/octet-stream'
const MAX_CONTROL_QUEUE = 8 * 1024 * 1024
const MAX_EVENT_WRITE_BUFFER = 256 * 1024

/** Per-connection handshake + session state. */
interface CpSession {
  pairSetup: PairSetup
  pairVerify: PairVerify
  /** Set once pair-verify succeeds; from then on the connection is framed + encrypted. */
  cipher: ControlCipher | null
  /** Buffer for reassembling encrypted frames before decryption. */
  encBuf: Buffer
  /** The phone's address, used to drive the timing sync and reach its ports. */
  peerHost: string
  /** BT MAC from the session SETUP, sent in the tunnel header for the carkit guard. */
  deviceBtMac: string
  /** Media session servers, created during SETUP, torn down with the connection. */
  timing: TimingSync | null
  keepAlive: KeepAliveServer | null
  screen: ScreenStream | null
  clusterScreen: ScreenStream | null
  screenNativeId: number | null
  clusterScreenNativeId: number | null
  /** The receiver runs in the addon, so the id is a plane id and the host is not involved. */
  screenInProcess: boolean
  clusterScreenInProcess: boolean
  clusterCodecEmitted: boolean
  /** One record per audio stream (media/alt/high), created during SETUP: its media
   *  clock (for /feedback), the UDP stream, and its gst decoder (AAC-LC/OPUS, or null
   *  for raw PCM). Keyed by CarPlay stream type so TEARDOWN can drop just one stream. */
  audioMeta: {
    type: number
    sampleRate: number
    connectionID: PlistValue
    /** The native receiver that owns the ports and playback pipeline. */
    hostStreamId: number
    /** The microphone stream for a bidirectional MainAudio, else null. */
    micStreamId: number | null
    /** Media clock anchor: the first sample the host received, and when. */
    origin: { firstSample: number; originNs: bigint } | null
    /** The phone's negotiated audioLatencyMs for this stream: the decoder jitter buffer and
     *  the /feedback playback-position lag. */
    playoutLatencyMs: number
  }[]
  /** iAP2-over-CarPlay tunnel + its relay connection to the helper's iAP2 stack. */
  iapTunnel: IapTunnel | null
  iapRelay: net.Socket | null
  /** TCP event channel the phone connects to after session SETUP. */
  event: net.Server | null
  /** The live event connection + its cipher, used to send HID (touch) reports. */
  eventSock: net.Socket | null
  eventCipher: ControlCipher | null
  eventCseq: number
  deviceAccepted: boolean
  setupResponse?: RtspResponse
  recordResponseSent: boolean
  pendingIap: Buffer[]
  pendingIapBytes: number
  codecEmitted: boolean
  mainStreamReady: boolean
  ended?: boolean
  lastMediaReadNs?: bigint
  mediaCounts?: number[]
  heartbeatEstablished?: boolean
  lastHeartbeatCheckNs?: bigint
  heartbeatResumedNs?: bigint
  lastCtrlReadNs: bigint
  heartbeat: ReturnType<typeof setInterval> | null
}

export class CpStack extends EventEmitter {
  deviceFilter: ((id: string) => boolean) | null = null
  /** The wired receiver's interface-scoped address. Wireless keeps dual-stack listeners. */
  networkHost?: string
  private readonly peripheral = new PeripheralChannel(
    () => this.emit('peripheral-state', this.peripheralState()),
    (s, actions) => {
      const session = this._liveSession
      if (!session || session.eventSock !== s || !session.eventCipher) throw new Error('Event channel changed')
      return Buffer.concat(actions.map(body => session.eventCipher!.encrypt(this._eventCommandMessage(session, body))))
    }
  )
  private readonly _conns = new Set<net.Socket>()
  private _configRefresh: (() => void) | null = null
  /** The session whose event connection is live, used to route outgoing touch. */
  private _active: CpSession | null = null
  /** The session that reached RECORD, so its control-connection close ends the session. */
  private _liveSession: CpSession | null = null
  /** Control socket per session, so a WiFi-drop can destroy the hung one. */
  private readonly _sessionSock = new Map<CpSession, net.Socket>()
  /** Set while stop() tears the connection down, so our own socket destroys don't self-signal. */
  private _closing = false
  private readonly _mfi: MfiSigner
  /** Throttle counter for the /feedback diagnostics log. */
  private _fbN = 0
  private _clusterWantActive = false
  private _videoActive = false
  /** Whether the phone reports a call, which it flags as a speech session too. */
  private _callActive = false
  /** Last Siri speech-mode state, so we emit 'speech-active' only on transitions. */
  private _speechActive = false
  /** True while this phone is the one whose audio reaches the sink. */
  private _audioActive = false
  private _audioDeviceRevision = 0
  /** The host's audio streams, so its start report finds the right stream. */
  private readonly _audioById = new Map<
    number,
    {
      prof: CpAudioProfile
      started: (firstSample: number) => void
      activate: () => void
      refreshMicrophone: () => Promise<void>
    }
  >()

  constructor(private readonly cfg: CpStackConfig) {
    super()
    this._mfi = cfg.mfi
  }

  private _audioStarted(id: number, firstSample: number): void {
    if (this._closing) return
    const entry = this._audioById.get(id)
    if (!entry) return
    entry.started(firstSample)
  }

  /** The first RTP packet can arrive before the phone's RECORD is acknowledged. */
  private _activateAudioOrigins(session: CpSession): void {
    for (const stream of session.audioMeta) {
      this._audioById.get(stream.hostStreamId)?.activate()
    }
  }

  stop(): void {
    if (this._closing) return
    this._closing = true
    // The caller may close the native window as soon as stop returns. Socket
    // close events run later, so stop every decoder before destroying sockets.
    for (const session of this._sessionSock.keys()) this._teardown(session)
    this._active = null
    this._liveSession = null
    for (const sock of [...this._conns]) sock.destroy()
    this._conns.clear()
    this._sessionSock.clear()
  }

  /** Adopt an already-accepted control connection (CpManager owns the :7000 listener). */
  attachSocket(sock: net.Socket): void {
    const peer = `${sock.remoteAddress}:${sock.remotePort}`
    console.log(`[cpStack] control connection from ${peer}`)
    sock.setKeepAlive(true,5000)
    this._conns.add(sock)
    const session: CpSession = {
      pairSetup: new PairSetup(),
      pairVerify: new PairVerify(),
      cipher: null,
      encBuf: Buffer.alloc(0),
      peerHost: this._scopedPeerHost(sock.remoteAddress ?? ''),
      deviceBtMac: '',
      timing: null,
      keepAlive: null,
      screen: null,
      clusterScreen: null,
      screenNativeId: null,
      clusterScreenNativeId: null,
      screenInProcess: false,
      clusterScreenInProcess: false,
      clusterCodecEmitted: false,
      audioMeta: [],
      iapTunnel: null,
      iapRelay: null,
      event: null,
      eventSock: null,
      eventCipher: null,
      eventCseq: 0,
      deviceAccepted: false,
      recordResponseSent: false,
      pendingIap: [],
      pendingIapBytes: 0,
      codecEmitted: false,
      mainStreamReady: false,
      lastCtrlReadNs: process.hrtime.bigint(),
      heartbeat: null
    }
    this._sessionSock.set(session, sock)
    // Requests of one connection are processed one after another.
    let acc = Buffer.alloc(0)
    let chain: Promise<void> = Promise.resolve()
    let queuedBytes = 0

    sock.on('data', (chunk: Buffer) => {
      queuedBytes += chunk.length
      if (queuedBytes > MAX_CONTROL_QUEUE) { sock.destroy(); return }
      chain = chain.then(async () => {
        if(this._closing || session.ended || sock.destroyed)return
        // Once verified, incoming bytes are encrypted frames; decrypt to plaintext RTSP.
        if (session.cipher) {
          session.encBuf = Buffer.concat([session.encBuf, chunk])
          const { data, rest } = session.cipher.decrypt(session.encBuf)
          session.encBuf = rest
          acc = Buffer.concat([acc, data])
        } else {
          acc = Buffer.concat([acc, chunk])
        }

        const { messages, rest } = parseMessages(acc)
        acc = Buffer.concat([rest])
        for (const [index, req] of messages.entries()) {
          if (this._closing || session.ended || sock.destroyed) return
          session.lastCtrlReadNs = process.hrtime.bigint()
          let response: RtspResponse
          try {
            response = await this._handle(req, session)
          } catch (e) {
            console.warn(`[cpStack] handler error for ${req.method} ${req.path}:`, e)
            response = { status: 500 }
          }
          if(this._closing || session.ended && req.method !== 'TEARDOWN' || sock.destroyed)return
          const out = buildResponse(req, response)
          const wire = session.cipher ? session.cipher.encrypt(out) : out
          if (sock.writableLength > MAX_CONTROL_QUEUE) { sock.destroy(); return }
          if (req.method === 'RECORD' && response.status === 200) {
            sock.write(wire, error => {
              if (!error && !sock.destroyed) this._recordResponseWritten(session)
            })
          } else if (req.method === 'TEARDOWN' && session.ended) {
            sock.write(wire, () => {
              this._finishSession(session)
              if (!sock.destroyed) sock.end()
            })
          } else sock.write(wire)
          // pair-verify M4 is answered in plaintext; encryption starts on the next message.
          if (!session.cipher && session.pairVerify.controlKeys) {
            const k = session.pairVerify.controlKeys
            session.cipher = new ControlCipher(k.readKey, k.writeKey)
            console.log('[cpStack] control channel encrypted')
            if (index + 1 !== messages.length || acc.length) {
              throw new Error('Unexpected plaintext after pair verification')
            }
          }
        }
      }).catch((error)=>{console.warn('[cpStack] request failed',String(error));sock.destroy()})
        .finally(() => { queuedBytes -= chunk.length })
    })
    sock.on('error', (err) => console.warn(`[cpStack] socket error ${peer}: ${err.message}`))
    sock.on('close', () => {
      console.log(`[cpStack] control connection closed ${peer}`)
      this._conns.delete(sock)
      this._sessionSock.delete(session)
      this._teardown(session)
      this._finishSession(session)
      this.emit('connection-closed')
    })
  }

  private _finishSession(session: CpSession): void {
    if (this._closing || this._liveSession !== session) return
    this._liveSession = null
    this.emit('session-ended')
  }

  private _checkHeartbeat(session:CpSession):void {
    if(this._closing || session!==this._liveSession)return
    const now=process.hrtime.bigint(), counts:number[]=addon.mediaActivity()
    const previousCheck=session.lastHeartbeatCheckNs
    session.lastHeartbeatCheckNs=now
    // AppKit live resize can hold the JS event loop while UDP packets wait in
    // the socket. A delayed timer must allow those callbacks to run first.
    if(previousCheck!==undefined && now-previousCheck>5_000_000_000n)session.heartbeatResumedNs=now
    if(counts.some((value,index)=>value!==session.mediaCounts?.[index]))session.lastMediaReadNs=now
    session.mediaCounts=counts
    const timing=session.timing?.lastActivityNs||0n,keepAlive=session.keepAlive?.lastActivityNs||0n
    if(!timing&&!keepAlive)return // A static screen without negotiated heartbeats is not a disconnect.
    if(!session.heartbeatEstablished){session.heartbeatEstablished=true;console.log('[connection] heartbeat established')}
    const latest=[timing,keepAlive,session.lastCtrlReadNs,session.lastMediaReadNs||0n,session.heartbeatResumedNs||0n].reduce((a,b)=>a>b?a:b)
    if(now-latest<15_000_000_000n)return
    console.log('[connection] heartbeat timeout idleMs='+Number((now-latest)/1_000_000n))
    this.emit('disconnect-reason','iPhone网络连接已断开')
    this._sessionSock.get(session)?.destroy()
    this._teardown(session)
    this._finishSession(session)
  }

  private _ensureOpen(session:CpSession,cleanup:()=>void):void {
    if(!this._closing && !session.ended)return
    cleanup();throw new Error('Session ended during setup')
  }

  private _teardown(session: CpSession): void {
    if(session.ended)return
    session.ended=true
    if(this._active===session)this._active=null
    session.eventSock?.destroy();session.eventSock=null;session.eventCipher=null
    this._syncPeripheralChannel()
    session.pendingIap = []
    session.pendingIapBytes = 0
    if (session.heartbeat) {
      clearInterval(session.heartbeat)
      session.heartbeat = null
    }
    session.timing?.stop()
    session.keepAlive?.stop()
    session.screen?.stop()
    session.clusterScreen?.stop()
    // The id is the host's receiver handle, or the plane id where the addon received.
    if (session.screenNativeId != null) {
      if (session.screenInProcess) closeScreenReceiver(session.screenNativeId)
      else gstHost.closeVideoReceiver(session.screenNativeId)
      session.screenNativeId = null
    }
    if (session.clusterScreenNativeId != null) {
      if (session.clusterScreenInProcess) closeScreenReceiver(session.clusterScreenNativeId)
      else gstHost.closeVideoReceiver(session.clusterScreenNativeId)
      session.clusterScreenNativeId = null
    }
    for (const m of session.audioMeta) {
      this._closeAudio(m)
    }
    session.iapTunnel?.stop()
    session.iapRelay?.destroy()
    session.audioMeta = []
    session.iapTunnel = null
    session.iapRelay = null
    session.event?.close()
    session.timing = null
    session.keepAlive = null
    session.screen = null
    session.clusterScreen = null
    session.event = null
  }

  /** The connection's stable pair-verify controller id (the CP device identity). */
  get activeControllerId(): string | null {
    return this._liveSession?.pairVerify.controllerId ?? null
  }

  /** A recorded session that passed authentication and the selected-device filter. */
  get hasVerifiedSession(): boolean {
    const session = this._liveSession
    return !this._closing && !!session && !session.ended && session.recordResponseSent &&
      !!session.setupResponse && session.pairVerify.verified && session.deviceAccepted
  }

  /** Sets the level of every stream of this audioType in the host. */
  setStreamVolume(audioType: number, level: number, rampMs: number): void {
    for (const [id, entry] of this._audioById) {
      if (entry.prof.audioType === audioType) {
        setAudioReceiverVolume(id, level, rampMs)
      }
    }
  }

  /** Apply device changes without replacing the CarPlay session or its RTP keys. */
  setAudioDevices(inputChanged = true, outputChanged = true): void {
    if (this._closing) return
    if (inputChanged) this._audioDeviceRevision++
    for (const [id, entry] of this._audioById) {
      if (outputChanged) {
        const ok = addon.setAudioReceiverDevice(id, this.cfg.audioDevice?.() || undefined)
        console.log(`[cp_audio] output route ${ok ? 'reopened' : 'failed'} id=${id}`)
      }
      if (inputChanged) void entry.refreshMicrophone()
    }
  }

  /** Closes one stream's ports, pipeline and microphone in the host. */
  private _closeAudio(m: {
    hostStreamId: number
    micStreamId: number | null
  }): void {
    const entry = this._audioById.get(m.hostStreamId)
    this._audioById.delete(m.hostStreamId)
    closeAudioReceiver(m.hostStreamId)
    if (entry) this.emit('audio-active', entry.prof, false)
    if (entry?.prof.label === 'telephony') this._callActive = false
    if (m.micStreamId != null) {
      closeMicUplink(m.micStreamId)
      m.micStreamId = null
      this.emit('mic-active', false, 0, 0)
    }
  }

  private _normHost(h: string): string {
    return h ? h.replace(/%.*$/, '').replace(/^::ffff:/i, '').toLowerCase() : ''
  }

  private _scopedPeerHost(host: string): string {
    const scope = this.networkHost?.split('%')[1]
    return scope && /^fe[89ab][0-9a-f]:/i.test(host) && !host.includes('%') ? `${host}%${scope}` : host
  }

  /** TEARDOWN names the streams to drop (e.g. only music when a track ends); tear down
   *  just those and leave the rest (nav, screen, timing) running. A TEARDOWN with no
   *  stream list is a session-level teardown and takes the whole session down. */
  private _handleTeardown(req: RtspRequest, session: CpSession): RtspResponse {
    let types: number[] = []
    let closeReason: string | undefined
    try {
      const body = decodeBplist(req.body) as Record<string, PlistValue>
      for (const key of ['reason', 'reasonCode', 'errorCode', 'status']) {
        if (typeof body?.[key] === 'number' || typeof body?.[key] === 'bigint') {
          const reason = `${key}=${body[key]}`
          closeReason ??= reason
          console.log(`[cpStack] TEARDOWN ${reason}`)
        }
      }
      const streams = body?.streams
      if (Array.isArray(streams)) {
        types = streams.map((s) => Number((s as Record<string, PlistValue>).type))
      }
    } catch {
      /* no/invalid body -> fall through to a full session teardown */
    }
    if (types.length === 0) {
      console.log('[cpStack] TEARDOWN (session)')
      this._teardown(session)
      return { status: 200 }
    }
    console.log(`[cpStack] TEARDOWN streams ${types.join(',')}`)
    for (const type of types) {
      if (type === STREAM_TYPE_MAIN_SCREEN) {
        session.screen?.stop()
        session.screen = null
        continue
      }
      const idx = session.audioMeta.findIndex((m) => m.type === type)
      if (idx < 0) continue
      const [m] = session.audioMeta.splice(idx, 1)
      console.log(`[cp_audio] phone closed stream id=${m.hostStreamId} type=${type} profile=${this._audioById.get(m.hostStreamId)?.prof.label ?? 'unknown'}${closeReason ? ' ' + closeReason : ''}`)
      this._closeAudio(m)
    }
    return { status: 200 }
  }

  private async _handle(req: RtspRequest, session: CpSession): Promise<RtspResponse> {
    // /feedback and OPTIONS are keepalive chatter (once a second); suppressed
    // from the log too. Everything else is worth a line.
    const chatty = req.method === 'OPTIONS' || req.path.toLowerCase().endsWith('/feedback')
    if (!chatty) {
      console.log(`[cpStack] < ${req.method} ${req.path} (body ${req.body.length}B)`)
      if (DEBUG && req.body.length > 0) {
        try {
          const decoded = decodeBplist(req.body)
          console.log(
            '[cpStack]   body:',
            JSON.stringify(decoded, (_k, v) => (typeof v === 'bigint' ? Number(v) : v))
          )
        } catch {
          console.log(`[cpStack]   body: not a plist (${req.body.length}B)`)
        }
      }
    }

    if (req.method === 'SETUP') {
      return await this._handleSetup(req, session)
    }
    if (req.method === 'RECORD') {
      if (!session.pairVerify.verified || !session.setupResponse || !session.deviceAccepted ||
          (this._liveSession && this._liveSession !== session) ||
          (this.deviceFilter && !this.deviceFilter(session.deviceBtMac))) return { status: 403 }
      return { status: 200 }
    }
    if (req.method === 'TEARDOWN') {
      if (!session.pairVerify.verified) return { status: 403 }
      return this._handleTeardown(req, session)
    }

    const path = req.path.toLowerCase()

    if (path.endsWith('/pair-setup')) {
      const body = session.pairSetup.handle(req.body)
      return { headers: { 'Content-Type': PAIRING_CONTENT_TYPE }, body }
    }

    if (path.endsWith('/pair-verify')) {
      const body = session.pairVerify.handle(req.body)
      return { headers: { 'Content-Type': PAIRING_CONTENT_TYPE }, body }
    }

    if (path.endsWith('/auth-setup')) {
      const body = await handleAuthSetup(req.body, this._mfi)
      if (!body) return { status: 400 }
      return { headers: { 'Content-Type': OCTET_CONTENT_TYPE }, body }
    }

    if (path.endsWith('/info')) {
      this._configRefresh?.()
      // The phone sends its own dictionary with the request; log what it tells us about itself.
      if (req.body.length > 0) {
        try {
          const ask = decodeBplist(req.body)
          console.log(
            `[cpStack] /info request from phone: ${JSON.stringify(ask, (_k, v) =>
              typeof v === 'bigint' ? Number(v) : v
            )}`
          )
        } catch {
          console.log(`[cpStack] /info request body not a plist (${req.body.length}B)`)
        }
      }
      const info = buildInfoPlist(this.cfg)
      const i = info as Record<string, unknown>
      console.log(
        `[cpStack] /info audio: disableAudioOutput=${this.cfg.disableAudioOutput} audioFormats=${Array.isArray(i.audioFormats) ? i.audioFormats.length : 'MISSING'} audioLatencies=${Array.isArray(i.audioLatencies) ? i.audioLatencies.length : 'MISSING'}`
      )
      const body = encodeBplist(info)
      return { headers: { 'Content-Type': PLIST_CONTENT_TYPE }, body }
    }

    if (req.method === 'POST' && path.endsWith('/command')) {
      if (!session.pairVerify.verified || !session.deviceAccepted) return { status: 403 }
      return this._handleCommand(req, session)
    }

    if (req.method === 'POST' && path.endsWith('/feedback')) {
      return this._buildFeedback(session)
    }

    // Unrouted request: acknowledged with a bare 200, and always logged so nothing
    // the phone sends stays invisible.
    console.log(`[cpStack] unhandled request ${req.method} ${req.path} (ack 200)`)
    return { status: 200 }
  }

  /** Control-channel commands from the phone (POST /command). */
  /** Track the Siri speech mode from modesChanged appStates (appStateID 1). speechMode
   *  is Recognizing(2)/Speaking(1) while Siri is active and None(-1) once it is done  */
  private _handleModesChanged(body: Record<string, PlistValue>): void {
    const params = (body.params ?? {}) as Record<string, PlistValue>
    const appStates = params.appStates
    if (!Array.isArray(appStates)) return
    let inCall = this._callActive
    for (const s of appStates) {
      const st = s as Record<string, PlistValue>
      if (Number(st.appStateID) === 2 && st.entity !== undefined) inCall = Number(st.entity) === 1
    }
    this._callActive = inCall

    let active = this._speechActive
    for (const s of appStates) {
      const st = s as Record<string, PlistValue>
      if (Number(st.appStateID) !== 1 || st.speechMode === undefined) continue
      const mode = Number(st.speechMode)
      active = !inCall && (mode === 1 || mode === 2)
    }
    if (inCall) active = false
    if (active !== this._speechActive) {
      this._speechActive = active
      console.log(`[cpStack] Siri speech ${active ? 'active' : 'done'}`)
      this.emit('speech-active', active)
      this.emit('peripheral-state', this.peripheralState())
    }
  }

  private _handleCommand(req: RtspRequest, session: CpSession): RtspResponse {
    let body: Record<string, PlistValue> = {}
    try {
      body = decodeBplist(req.body) as Record<string, PlistValue>
    } catch {
      /* empty or non-plist body: nothing to route */
    }
    const type = String(body.type ?? '')
    // The car/home button in the CarPlay dock sends requestUI (no url), asking us
    // to bring up the head-unit's own UI. Mirror AA's host-ui-requested path.
    if (type === 'requestUI') {
      console.log('[cpStack] requestUI → host UI requested')
      this.emit('host-ui-requested')
    } else if (type === 'disableBluetooth') {
      const params = (body.params ?? {}) as Record<string, PlistValue>
      const deviceID = String(params.deviceID ?? '')
      console.log(`[cpStack] disableBluetooth (deviceID=${deviceID}) — disconnecting BT`)
      this.emit('disable-bluetooth', deviceID)
    } else if (type === 'modesChanged') {
      this._handleModesChanged(body)
      if (DEBUG) {
        // Logs who owns each resource (resourceID 2 = main audio; entity 1 = phone, 2 = accessory).
        const j = JSON.stringify(body.params ?? body, (_k, v) =>
          typeof v === 'bigint' ? Number(v) : v
        )
        console.log(`[cpStack] modesChanged ${j}`)
      }
    } else if (type === 'suggestUI') {
      // The phone offers URLs the head unit may show; LIVI shows its own UI instead.
      const params = (body.params ?? {}) as Record<string, PlistValue>
      const urls = Array.isArray(params.urls) ? params.urls : []
      console.log(`[cpStack] suggestUI (${urls.length} urls, not shown)`)
    } else if (type === 'iAPSendMessage') {
      const p = (body.params ?? {}) as Record<string, PlistValue>
      const d = p.data
      if (Buffer.isBuffer(d)) {
        session.iapRelay?.write(d)
      }
    } else if (type === 'duckAudio') {
      const params = (body.params ?? {}) as Record<string, PlistValue>
      const durationMs = Number(params.durationMs ?? 0)
      const volumeDb = Number(params.volume ?? 0)
      const level = Math.max(0, Math.min(1, 10 ** (volumeDb / 20)))
      console.log(
        `[cpStack] duckAudio volume=${volumeDb}dB (level=${level.toFixed(3)}) durationMs=${durationMs}`
      )
      this.emit('duck', level, durationMs)
    } else if (type === 'unduckAudio') {
      const params = (body.params ?? {}) as Record<string, PlistValue>
      const durationMs = Number(params.durationMs ?? 0)
      console.log(`[cpStack] unduckAudio durationMs=${durationMs}`)
      this.emit('duck', 1, durationMs)
    } else if (type) {
      // Unrouted command: log the whole body so a new message type can be identified.
      const j = JSON.stringify(body, (_k, v) => (typeof v === 'bigint' ? Number(v) : v))
      console.log(`[cpStack] unhandled command '${type}' (ack 200) ${j}`)
    }
    return { status: 200 }
  }

  /**
   * Answer POST /feedback with the media-clock stream list. The buffered media
   * stream (type 102) is clock-driven: an empty response makes the phone
   * treat the stream as dead and tear it down every few seconds. We report
   * {type, sampleRate} per active audio stream here (the full timestamp anchor is
   * only added once a playback-rate estimate exists, which we do not track yet).
   */
  private _buildFeedback(session: CpSession): RtspResponse {
    if (session.audioMeta.length === 0) return { status: 200 }
    const streams = session.audioMeta.map((m) => {
      const s: Record<string, PlistValue> = { type: m.type, sampleRate: m.sampleRate }
      // Reports the playback position extrapolated at real time: origin sample + elapsed × rate.
      const o = m.origin
      if (o) {
        const nowNs = process.hrtime.bigint()
        // The reported lag is this stream's negotiated audioLatencyMs (buffered stream: 1000 ms).
        const PLAYOUT_LATENCY_SEC = m.playoutLatencyMs / 1000
        const elapsedSec = Math.max(0, Number(nowNs - o.originNs) / 1e9 - PLAYOUT_LATENCY_SEC)
        const play = (o.firstSample + Math.round(elapsedSec * m.sampleRate)) >>> 0
        s.streamConnectionID = m.connectionID
        // hostTime is in the phone's synchronized clock domain (TimingSync); hostTimeRaw stays raw.
        s.timestamp = session.timing ? session.timing.syncedNtp() : ntp64Now()
        s.timestampRawNs = nowNs
        s.sampleTime = play
        if (DEBUG) {
          this._fbN++
          if (this._fbN % 3 === 0) {
            console.log(`[cpStack fb] type=${m.type} play=${play}`)
          }
        }
      }
      return s
    })
    return { headers: { 'Content-Type': PLIST_CONTENT_TYPE }, body: encodeBplist({ streams }) }
  }

  private async _handleSetup(req: RtspRequest, session: CpSession): Promise<RtspResponse> {
    if (!session.pairVerify.verified) return { status: 403 }
    let body: PlistValue
    try {
      body = decodeBplist(req.body)
    } catch (e) {
      console.warn('[cpStack] SETUP body is not a plist:', (e as Error).message)
      return { status: 400 }
    }
    if (!body || typeof body !== 'object' || Buffer.isBuffer(body) || Array.isArray(body)) return { status: 400 }
    const dict = body as Record<string, PlistValue>
    const streams = dict.streams

    if (Array.isArray(streams)) {
      if (!session.setupResponse || !session.deviceAccepted || (this.deviceFilter && !this.deviceFilter(session.deviceBtMac))) {
        return { status: 403 }
      }
      const respStreams: PlistValue[] = []
      for (const s of streams) {
        const sd = s as Record<string, PlistValue>
        const type = Number(sd.type)
        if (type === STREAM_TYPE_MAIN_SCREEN) {
          respStreams.push({ type, dataPort: await this._setupScreen(sd, session) })
        } else if (type === STREAM_TYPE_ALT_SCREEN) {
          respStreams.push({ type, dataPort: await this._setupScreen(sd, session, true) })
        } else if (
          type === STREAM_TYPE_MAIN_AUDIO ||
          type === STREAM_TYPE_ALT_AUDIO ||
          type === STREAM_TYPE_MAIN_HIGH_AUDIO
        ) {
          console.log(`[cpStack] SETUP audio stream type ${type}`)
          respStreams.push(await this._setupAudio(sd, session, type))
        } else if (type === STREAM_TYPE_DATA) {
          const resp = await this._setupDataStream(sd, session)
          if (resp) respStreams.push(resp)
        } else {
          console.log(`[cpStack]   SETUP stream type ${type} not handled yet`)
        }
      }
      return {
        headers: { 'Content-Type': PLIST_CONTENT_TYPE },
        body: encodeBplist({ streams: respStreams })
      }
    }

    // Session-level SETUP carries the phone's identity, authoritative over any
    // transport: deviceID = its BT MAC, macAddress = its WiFi MAC on our AP, plus
    // the friendly name and model.
    const idName = typeof dict.name === 'string' ? dict.name : ''
    const idDevice = typeof dict.deviceID === 'string' ? dict.deviceID : ''
    const idWifi = typeof dict.macAddress === 'string' ? dict.macAddress.toLowerCase() : ''
    const idModel = typeof dict.model === 'string' ? dict.model : ''
    if (this.deviceFilter && (!idDevice || !this.deviceFilter(idDevice))) return { status: 403 }
    if (session.setupResponse) return idDevice === session.deviceBtMac ? session.setupResponse : { status: 403 }
    session.deviceBtMac = idDevice

    // Session-level SETUP: advertise our timing and event ports. The phone opens
    // a TCP connection to the event port before it sends the stream-level SETUP.
    const timing = new TimingSync()
    const timingPort = await timing.listen(this.networkHost)
    this._ensureOpen(session,()=>timing.stop())
    session.timing = timing
    // Drive the NTP clock sync against the phone's timing port, or the phone
    // tears the session down after a few seconds.
    const peerTimingPort = Number(dict.timingPort) || 0
    if (Number.isInteger(peerTimingPort) && peerTimingPort > 0 && peerTimingPort <= 65535) {
      timing.start(session.peerHost, peerTimingPort)
    }
    const eventPort = await this._openEventChannel(session)
    let keepAlivePort = 0
    if (dict.keepAliveLowPower) {
      const keepAlive = new KeepAliveServer(session.peerHost)
      session.keepAlive = keepAlive
      keepAlivePort = await keepAlive.listen(this.networkHost)
      this._ensureOpen(session,()=>keepAlive.stop())
    }
    console.log(
      `[cpStack] SETUP session (timingPort=${timingPort}, eventPort=${eventPort}, keepAlivePort=${keepAlivePort})`
    )
    const resp: { [k: string]: PlistValue } = { timingPort, eventPort }
    if (keepAlivePort) resp.keepAlivePort = keepAlivePort
    const feats: PlistValue[] = this.cfg.hevc ? ['hevc', 'iAPChannel'] : ['iAPChannel']
    feats.push('viewAreas')
    if (this.cfg.cluster) feats.push('altScreen')
    resp.enabledFeatures = feats
    if (this.deviceFilter && !this.deviceFilter(idDevice)) {
      this._teardown(session)
      this._sessionSock.get(session)?.destroy()
      return { status: 403 }
    }
    session.deviceAccepted = true
    session.setupResponse = { headers: { 'Content-Type': PLIST_CONTENT_TYPE }, body: encodeBplist(resp) }
    this.emit('device-info', { name: idName, deviceId: idDevice, wifiMac: idWifi, model: idModel })
    return session.setupResponse
  }

  private _openEventChannel(session: CpSession): Promise<number> {
    return new Promise((resolve, reject) => {
      const server = net.createServer((s) => {
        // The event connection is encrypted from the first byte with Events keys
        // derived from the pair-verify secret. We use it to push HID (touch) reports.
        const shared = session.pairVerify.sharedSecret
        if (this._closing || session.ended || !session.pairVerify.verified || !shared ||
            this._normHost(s.remoteAddress ?? '') !== this._normHost(session.peerHost)) {
          s.destroy()
          return
        }
        console.log('[cpStack] event channel connected')
        const writeKey = hkdfSha512(shared, 'Events-Salt', 'Events-Write-Encryption-Key', 32)
        const readKey = hkdfSha512(shared, 'Events-Salt', 'Events-Read-Encryption-Key', 32)
        const cipher = new ControlCipher(readKey, writeKey)
        const previous = session.eventSock
        session.eventSock = s
        session.eventCipher = cipher
        this._active = session
        previous?.destroy()
        this._syncPeripheralChannel()
        this._flushPendingIap(session)
        let enc: Buffer = Buffer.alloc(0)
        let plain: Buffer = Buffer.alloc(0)
        s.on('data', (chunk: Buffer) => {
          if (session.ended || session.eventSock !== s || s.destroyed) return
          try {
            const { data, rest } = cipher.decrypt(Buffer.concat([enc, chunk]))
            enc = rest
            const parsed = parseMessages(data.length ? Buffer.concat([plain, data]) : plain)
            plain = parsed.rest
            for (const msg of parsed.messages) this._onEventMessage(session, msg)
          } catch (err) {
            console.warn(`[cpStack] invalid event channel message, waiting for replacement: ${(err as Error).message}`)
            s.destroy()
            this._syncPeripheralChannel()
          }
        })
        s.on('error', () => {})
        s.on('close', () => {
          console.log('[cpStack] event channel closed')
          if(session.eventSock!==s)return
          session.eventSock = null
          session.eventCipher = null
          if (this._active === session) this._active = null
          this._syncPeripheralChannel()
        })
      })
      server.on('error', reject)
      server.listen({ port: 0, host: this.networkHost || '::', ipv6Only: !!this.networkHost }, () => {
        if(this._closing || session.ended){server.close();reject(new Error('Session ended during event setup'));return}
        session.event = server
        const addr = server.address()
        resolve(typeof addr === 'object' && addr ? addr.port : 0)
      })
    })
  }

  /** Send touch contacts (normalised 0..1) to the phone as a multitouch HID report. */
  sendTouches(contacts: { x: number; y: number; down: boolean; id: number }[]): void {
    const s = this._active
    if (!s) return
    const report = touchReport(
      contacts.map((c) => ({
        id: c.id,
        x: c.x * this.cfg.main.widthPixels,
        y: c.y * this.cfg.main.heightPixels,
        down: c.down
      }))
    )
    this._sendEventCommand(
      s,
      encodeBplist({ type: 'hidSendReport', uuid: TOUCH_HID_UID.toString(16), hidReport: report })
    )
  }

  private _sendHidReport(uid: number, report: Buffer): void {
    const s = this._active
    if (!s) return
    this._sendEventCommand(
      s,
      encodeBplist({ type: 'hidSendReport', uuid: uid.toString(16), hidReport: report })
    )
  }

  peripheralState() {
    return {
      epoch: this.peripheral.epoch,
      ready: this.peripheral.ready,
      speechActive: this.hasVerifiedSession ? this._speechActive : undefined
    }
  }

  private _knobMessage(state: KnobState): Buffer {
    return encodeBplist({ type: 'hidSendReport', uuid: KNOB_HID_UID.toString(16), hidReport: knobReport(state) })
  }

  private _syncPeripheralChannel(): void {
    const s = this._liveSession
    const socket = this.hasVerifiedSession && s === this._active && s?.eventCipher ? s.eventSock : null
    const next = socket?.writable && !socket.destroyed && !socket.writableEnded ? socket : undefined
    this.peripheral.setChannel(next, next ? this._knobMessage({}) : undefined)
  }

  dispatchPeripheral(
    action: PeripheralAction, epoch: number, expiresAt: number | undefined, reply: (result: PeripheralResult) => void
  ): void {
    if (epoch !== this.peripheral.epoch) { reply({ status: 'rejected', reason: 'channel-changed' }); return }
    let bodies: Buffer[]
    let release = false
    if (action.command === 'siri') {
      bodies = [2, 3].map(siriAction => encodeBplist({ type: 'requestSiri', params: { siriAction } }))
    } else if (action.action === 'press') {
      release = !action.down
      bodies = [this._knobMessage({ select: action.down })]
    } else {
      bodies = [this._knobMessage(action.action === 'back' ? { back: true } : { wheel: action.steps }), this._knobMessage({})]
    }
    this.peripheral.submit(bodies, expiresAt, release, action.command === 'siri', reply)
  }

  /** Momentary media key: send the index, then release (0). */
  sendMedia(index: number): void {
    this._sendHidReport(MEDIA_HID_UID, mediaReport(index))
    this._sendHidReport(MEDIA_HID_UID, mediaReport(0))
  }

  /** Momentary telephony key: send the index, then release (0). */
  sendTelephony(index: number): void {
    this._sendHidReport(TELEPHONY_HID_UID, telephonyReport(index))
    this._sendHidReport(TELEPHONY_HID_UID, telephonyReport(0))
  }

  /** The event channel is bidirectional reverse-HTTP: the phone answers our commands and
   *  sends its own requests, each of which gets a response. */
  private _onEventMessage(session: CpSession, msg: RtspRequest): void {
    session.lastCtrlReadNs=process.hrtime.bigint()
    if (msg.method.startsWith('RTSP/') || msg.method.startsWith('HTTP/')) {
      if (msg.path !== '200')
        console.warn(`[cpStack] event response ${msg.path} ${msg.protocol ?? ''}`)
      return
    }
    let decoded = ''
    if (msg.body.length) {
      try {
        decoded = ` ${JSON.stringify(decodeBplist(msg.body))}`
      } catch {
        decoded = ` (${msg.body.length}B non-plist body)`
      }
    }
    console.log(`[cpStack] event < ${msg.method} ${msg.path}${decoded}`)
    this._writeEvent(session, buildResponse(msg, { status: 200 }))
  }

  private _recordResponseWritten(session: CpSession): void {
    if (this._closing || session.ended || session.recordResponseSent || !session.pairVerify.verified ||
        !session.setupResponse || !session.deviceAccepted || (this._liveSession && this._liveSession !== session)) return
    if (this.deviceFilter && !this.deviceFilter(session.deviceBtMac)) {
      this._sessionSock.get(session)?.destroy()
      return
    }
    session.recordResponseSent = true
    this._liveSession = session
    session.mediaCounts = addon.mediaActivity()
    session.lastCtrlReadNs = session.lastHeartbeatCheckNs = process.hrtime.bigint()
    session.heartbeat = setInterval(() => this._checkHeartbeat(session), 1000)
    session.heartbeat.unref?.()
    console.log('[cpStack] RECORD response sent (session started)')
    this.emit('session-active', this._normHost(session.peerHost))
    if (!this.hasVerifiedSession) return
    this._activateAudioOrigins(session)
    this._syncPeripheralChannel()
    this._openIapMessageRelay(session)
  }

  private _eventCommandMessage(s: CpSession, body: Buffer): Buffer {
    s.eventCseq++
    const head =
      `POST /command RTSP/1.0\r\n` +
      `Content-Type: ${PLIST_CONTENT_TYPE}\r\n` +
      `Content-Length: ${body.length}\r\n` +
      `CSeq: ${s.eventCseq}\r\n\r\n`
    return Buffer.concat([Buffer.from(head, 'utf8'), body])
  }

  private _writeEvent(s: CpSession, plaintext: Buffer): boolean {
    const socket = s.eventSock
    if (this._closing || s.ended || !socket?.writable || socket.destroyed || socket.writableEnded || !s.eventCipher) return false
    if (socket.writableLength + plaintext.length > MAX_EVENT_WRITE_BUFFER) {
      socket.destroy()
      this._syncPeripheralChannel()
      return false
    }
    socket.write(s.eventCipher.encrypt(plaintext))
    return true
  }

  private _sendEventCommand(s: CpSession, body: Buffer): boolean {
    if (!s.recordResponseSent) return false
    return this._writeEvent(s, this._eventCommandMessage(s, body))
  }

  private async _setupAudio(
    sd: Record<string, PlistValue>,
    session: CpSession,
    type: number
  ): Promise<PlistValue> {
    const shared = session.pairVerify.sharedSecret
    if (!shared) throw new Error('audio SETUP arrived before pair-verify')
    const streamId = sd.streamConnectionID
    // The jitter buffer is sized to the phone's audioLatencyMs and /feedback reports the same
    // lag; absent, 1000 for a buffered and 0 for a low-latency stream.
    const audioLatencyMs = audioInteger('latency', sd.audioLatencyMs, 60_000)
    // Same DataStream key derivation as the screen: HKDF-SHA512(pair-verify shared,
    // "DataStream-Salt"<id>, "DataStream-Output-Encryption-Key"). Audio output streams
    // (phone -> us) are sealed with the output key.
    const key = hkdfSha512(
      shared,
      `DataStream-Salt${streamId}`,
      'DataStream-Output-Encryption-Key',
      32
    )
    const prof = audioProfile(String(sd.audioType ?? 'media'))
    // The phone echoes the single chosen format. AAC-LC (0x400000 44.1k / 0x800000
    // 48k stereo) is decoded to PCM by a gst child; PCM formats pass straight through.
    const fmt = audioInteger('format', sd.audioFormat, 0xffffffff)
    const isOpus = (fmt & OPUS_MONO) !== 0
    const isAacLc = !isOpus && (fmt & (AAC_LC_44K_STEREO | AAC_LC_48K_STEREO)) !== 0
    const aacIs48k = (fmt & AAC_LC_48K_STEREO) !== 0
    // OPUS decodes to 48k mono, AAC-LC to 44.1k/48k stereo, PCM passes through at
    // whatever rate/channels the phone chose. The audio output resamples any of
    // these to our configured output rate (44.1k or 48k).
    const pcm = PCM_FORMAT[fmt]
    let sampleRate: number
    let channels: number
    if (isOpus) {
      sampleRate = 48000
      channels = 1
    } else if (isAacLc) {
      sampleRate = aacIs48k ? 48000 : 44100
      channels = 2
    } else if (pcm) {
      sampleRate = pcm.rate
      channels = pcm.channels
    } else if (fmt === 0) {
      sampleRate = 44100
      channels = 2
    } else {
      throw new RangeError('unsupported audio format')
    }
    const codec: CpAudioCodec = isAacLc ? 'aac-lc' : isOpus ? 'opus' : 'pcm'
    const meta = {
      type,
      sampleRate,
      connectionID: streamId as PlistValue,
      playoutLatencyMs: audioLatencyMs,
      hostStreamId: 0,
      micStreamId: null as number | null,
      origin: null as { firstSample: number; originNs: bigint } | null
    }

    const audioOpts = {
      codec,
      payloadType: type,
      // OPUS always clocks at 48k, AAC at its negotiated rate
      clockRate: isOpus ? 48000 : sampleRate,
      channels,
      latencyMs: audioLatencyMs > 0 ? audioLatencyMs : 1000,
      // audioType 3 is the buffered media stream, the others take the short path
      realtime: prof.audioType !== 3,
      device: this.cfg.audioDevice?.() || undefined,
      bindAddress: this.networkHost,
      peerAddress: this.networkHost ? session.peerHost : undefined
    }

    // MainAudio is bidirectional: a send port in the phone's request means it wants
    // mic. The input key is the mirror of the output key. Over wireless the phone
    // picks OPUS for the mic (PCM is USB-only); the encode rate is the negotiated
    // OPUS rate (16k/24k/48k), independent of the downlink 48k.
    const opusRate =
      fmt & 0x40000000 ? 48000 : fmt & 0x20000000 ? 24000 : fmt & 0x10000000 ? 16000 : 24000
    const micRate = isOpus ? opusRate : sampleRate
    const micChannels = isOpus ? 1 : channels
    let phoneMicPort = 0
    let samples = micRate / 50
    try {
      if (type === STREAM_TYPE_MAIN_AUDIO) {
        phoneMicPort = audioInteger('microphone port', sd.dataPort, 65535)
        if (phoneMicPort) {
          samples = audioInteger('microphone samples', sd.framesPerPacket, 9600) || samples
          if (isOpus && ![25, 50, 100, 200, 400, 600].some(duration =>
            samples * 10_000 === micRate * duration
          )) throw new RangeError('unsupported Opus microphone frame duration')
        }
      }
    } catch (error) {
      // A bad optional uplink must not disable valid downlink audio or video.
      console.warn(`[cp_mic] microphone negotiation rejected: ${(error as Error).message}`)
      phoneMicPort = 0
    }
    // OPUS low-latency bitrate tiers (R6): 48k ≤24kHz, 64k ≤32kHz, 96k at 48kHz.
    const bitrate = micRate <= 24000 ? 48000 : micRate <= 32000 ? 64000 : 96000
    const inputKey =
      phoneMicPort > 0
        ? hkdfSha512(shared, `DataStream-Salt${streamId}`, 'DataStream-Input-Encryption-Key', 32)
        : null

    // The host reports the first packet it received. That anchors the media clock for
    // /feedback and brackets the mic, which runs while audio flows.
    const streamOpen = () => !this._closing && !session.ended && session.audioMeta.includes(meta)
    const sessionCurrent = () => streamOpen() && session.recordResponseSent && this._liveSession === session
    const refreshMicrophone = async () => {
      if (!sessionCurrent() || !inputKey || !meta.origin) return
      const revision = this._audioDeviceRevision
      const current = () => sessionCurrent() && revision === this._audioDeviceRevision
      const device = this.cfg.audioInputDevice?.() || undefined
      if (meta.micStreamId != null) {
        // Reuse the encrypted sender: recreating it with the same key would
        // reset its nonce/sequence counters. The native capture alone restarts.
        const ok = addon.setMicUplinkDevice(meta.micStreamId, device)
        console.log(`[cp_mic] input route ${ok ? 'reopened' : 'failed'}`)
        this.emit('mic-active', ok, ok ? micRate : 0, ok ? micChannels : 0)
        return
      }
      const micOpts = {
        codec: isOpus ? ('opus' as const) : ('pcm' as const),
        payloadType: type, sampleRate: micRate, channels: micChannels,
        bitrate, samples, port: phoneMicPort, phone: session.peerHost, device,
        bindAddress: this.networkHost
      }
      try {
        const id = await openMicUplink(inputKey, micOpts, current)
        if (!current()) { if (id != null) closeMicUplink(id); return }
        if (id == null) {
          console.warn('[cpStack] mic uplink failed to open')
          this.emit('mic-active', false, 0, 0)
          return
        }
        meta.micStreamId = id
        this.emit('mic-active', true, micRate, micChannels)
      } catch (error) {
        if (!current()) return
        console.warn(`[cp_mic] microphone startup failed: ${(error as Error).message}`)
        this.emit('mic-active', false, 0, 0)
      }
    }
    const receiver = openAudioReceiver(key, audioOpts, (id, firstSample) => {
      if (streamOpen()) this._audioStarted(id, firstSample)
    })
    if (!receiver) throw new Error('audio receiver could not open its playback pipeline and UDP ports')
    const { streamId: hostStreamId, dataPort, controlPort } = receiver
    meta.hostStreamId = hostStreamId
    let originActivated = false
    const activate = () => {
      if (!sessionCurrent() || !meta.origin || originActivated) return
      originActivated = true
      this.emit('audio-active', prof, true)
      void refreshMicrophone()
    }
    this._audioById.set(hostStreamId, {
      prof,
      activate,
      refreshMicrophone,
      started: (firstSample: number) => {
        // A hardware route change must not move the phone's media clock.
        if (meta.origin) return
        meta.origin = { firstSample, originNs: process.hrtime.bigint() }
        activate()
      }
    })

    // /feedback reports this stream's live media-clock anchor.
    session.audioMeta.push(meta)
    setAudioReceiverVolume(hostStreamId, this.cfg.audioVolume?.(prof.audioType) ?? 1, 0)
    if (this._audioActive) setAudioReceiverActive(hostStreamId, true)
    console.log(
      `[cpStack] SETUP audio (type ${type}, audioType=${sd.audioType}, format=0x${fmt.toString(16)}, codec=${codec}, audioLatencyMs=${audioLatencyMs}, dataPort=${dataPort}, controlPort=${controlPort}, id=${streamId})`
    )
    // Echo the phone's streamConnectionID back: without it the phone
    // can't correlate our response to its request and tears the stream back down.
    return { type, dataPort, controlPort, streamConnectionID: streamId as PlistValue }
  }

  private async _setupDataStream(
    sd: Record<string, PlistValue>,
    session: CpSession
  ): Promise<PlistValue | null> {
    const uuid = String(sd.clientTypeUUID ?? '').toUpperCase()
    if (uuid !== IAP_DATASTREAM_UUID) {
      console.log(`[cpStack]   DataStream ${uuid || '(no uuid)'} not handled yet`)
      return null
    }
    const shared = session.pairVerify.sharedSecret
    if (!shared) throw new Error('iAP DataStream SETUP arrived before pair-verify')
    const seed = sd.seed as bigint | number
    session.iapTunnel?.stop()
    const tunnel = new IapTunnel(shared, seed, session.peerHost)
    tunnel.on('iap', (iap: Buffer) => session.iapRelay?.write(iap))
    const dataPort = await tunnel.listen(this.networkHost)
    this._ensureOpen(session,()=>tunnel.stop())
    session.iapTunnel = tunnel
    console.log(`[cpStack] SETUP iAP tunnel (type 130, dataPort=${dataPort}, seed=${seed})`)
    return { type: STREAM_TYPE_DATA, streamID: 1, dataPort }
  }

  private _openIapMessageRelay(session: CpSession): void {
    if (session.iapRelay) return
    const sock = net.createConnection(CP_BT_SOCK_PATH)
    session.iapRelay = sock
    const mac = session.deviceBtMac || this.cfg.phoneBtMac?.() || ''
    const cid = session.pairVerify.controllerId ?? ''
    console.log(`[cpStack] opening iAP relay (cid=${cid}, btMac=${mac || 'unknown'})`)
    sock.write(`tunnel ${cid} ${mac}`.trimEnd() + '\n')
    sock.on('data', (d: Buffer) => this._sendIapMessage(session, d))
    sock.on('error', (e) => console.warn(`[cpStack] iAP relay error: ${e.message}`))
    sock.on('close', () => {
      if (session.iapRelay !== sock) return
      session.iapRelay = null
      session.pendingIap = []
      session.pendingIapBytes = 0
    })
  }

  private _sendIapMessage(session: CpSession, data: Buffer): void {
    if (this._closing || session.ended) return
    const body = encodeBplist({ type: 'iAPSendMessage', params: { data } })
    if (session.eventSock && !session.eventSock.destroyed && this._sendEventCommand(session, body)) return
    if (session.pendingIapBytes + body.length > MAX_EVENT_WRITE_BUFFER || session.pendingIap.length >= 64) {
      console.warn('[cpStack] iAP relay backlog exceeded limit')
      session.iapRelay?.destroy()
      return
    }
    session.pendingIap.push(body)
    session.pendingIapBytes += body.length
  }

  private _flushPendingIap(session: CpSession): void {
    for (const body of session.pendingIap.splice(0)) {
      if (!this._sendEventCommand(session, body)) { session.iapRelay?.destroy(); break }
    }
    session.pendingIapBytes = 0
  }

  private async _setupScreen(
    sd: Record<string, PlistValue>,
    session: CpSession,
    isCluster = false
  ): Promise<number> {
    const shared = session.pairVerify.sharedSecret
    if (!shared) throw new Error('screen SETUP arrived before pair-verify')
    const streamId = sd.streamConnectionID
    // key = HKDF-SHA512(pair-verify shared, "DataStream-Salt"<id>, "DataStream-Output-Encryption-Key").
    const key = hkdfSha512(
      shared,
      `DataStream-Salt${streamId}`,
      'DataStream-Output-Encryption-Key',
      32
    )
    if (process.platform === 'linux') {
      // The config atom is parsed in gst-host; the codec reported here is the advertised one.
      const nativeCodec = this.cfg.hevc ? 'h265' : 'h264'
      if (isCluster) {
        const { port, receiverId } = await gstHost.openVideoReceiver(
          VIDEO_PLANE_CLUSTER_RECV,
          key,
          true
        )
        session.clusterScreenNativeId = receiverId
        if (this._videoActive) gstHost.setActiveFeeder(receiverId, true)
        if (!session.clusterCodecEmitted) {
          this.emit('cluster-video-codec', nativeCodec)
          session.clusterCodecEmitted = true
        }
        console.log(
          `[cpStack] SETUP screen NATIVE (cluster, dataPort=${port}, id=${streamId}, codec=${nativeCodec})`
        )
        return port
      }
      const { port, receiverId } = await gstHost.openVideoReceiver(VIDEO_PLANE_MAIN, key)
      session.screenNativeId = receiverId
      if (this._videoActive) gstHost.setActiveFeeder(receiverId, true)
      if (!session.codecEmitted) {
        this.emit('video-codec', nativeCodec)
        session.codecEmitted = true
      }
      if (!session.mainStreamReady) {
        session.mainStreamReady = true
        if (this._clusterWantActive) this._activateClusterStream(session)
      }
      this.emit('main-screen-ready')
      console.log(
        `[cpStack] SETUP screen NATIVE (main, dataPort=${port}, id=${streamId}, codec=${nativeCodec})`
      )
      return port
    }
    // Without a host process the addon binds the port and feeds the plane directly; the config
    // comes back through onNativeVideoConfig.
    {
      const planeId = isCluster ? VIDEO_PLANE_CLUSTER_RECV : VIDEO_PLANE_MAIN
      const inProcPort = openScreenReceiver(planeId, key, this.networkHost, this.networkHost ? session.peerHost : undefined)
      if (inProcPort > 0) {
        const nativeCodec = this.cfg.hevc ? 'h265' : 'h264'
        if (isCluster) {
          session.clusterScreenNativeId = planeId
          session.clusterScreenInProcess = true
          if (!session.clusterCodecEmitted) {
            this.emit('cluster-video-codec', nativeCodec)
            session.clusterCodecEmitted = true
          }
        } else {
          session.screenNativeId = planeId
          session.screenInProcess = true
          if (!session.codecEmitted) {
            this.emit('video-codec', nativeCodec)
            session.codecEmitted = true
          }
          if (!session.mainStreamReady) {
            session.mainStreamReady = true
            if (this._clusterWantActive) this._activateClusterStream(session)
          }
          this.emit('main-screen-ready')
        }
        console.log(
          `[cpStack] SETUP screen NATIVE in-process (${isCluster ? 'cluster' : 'main'}, dataPort=${inProcPort}, id=${streamId}, codec=${nativeCodec})`
        )
        return inProcPort
      }
    }
    const codec = this.cfg.hevc ? 'h265' : 'h264'
    const screen = new ScreenStream(key, session.peerHost)
    const codecEvent = isCluster ? 'cluster-video-codec' : 'video-codec'
    const configEvent = isCluster ? 'cluster-video-config' : 'video-config'
    const frameEvent = isCluster ? 'cluster-video-frame' : 'video-frame'
    let firstFrame = true
    // The stream announces its real codec from the config atom; emit it once, before any
    // frame, so gst-host builds the matching pipeline.
    screen.on('codec', (c: 'h264' | 'h265') => {
      if (isCluster) {
        if (!session.clusterCodecEmitted) {
          this.emit(codecEvent, c)
          session.clusterCodecEmitted = true
        }
      } else if (!session.codecEmitted) {
        this.emit(codecEvent, c)
        session.codecEmitted = true
      }
    })
    // config carries the codec_data record; frames carry the decrypted length-prefixed NALs.
    screen.on('config', (codecData: Buffer) => this.emit(configEvent, codecData))
    screen.on('frame', (raw: Buffer): void => {
      if (firstFrame) {
        firstFrame = false
        if (!isCluster && !session.mainStreamReady) {
          session.mainStreamReady = true
          if (this._clusterWantActive) this._activateClusterStream(session)
        }
      }
      this.emit(frameEvent, raw)
    })
    const port = await screen.listen(this.networkHost)
    if (isCluster) session.clusterScreen = screen
    else session.screen = screen
    console.log(
      `[cpStack] SETUP screen (type ${isCluster ? 111 : 110}, dataPort=${port}, codec=${codec}, id=${streamId})`
    )
    return port
  }

  /** Let this phone's audio streams reach the sink, or hold them back. */
  setAudioActive(active: boolean): void {
    this._audioActive = active
    for (const session of this._sessionSock.keys()) {
      for (const m of session.audioMeta) {
        setAudioReceiverActive(m.hostStreamId, active)
      }
    }
  }

  /** Mark this phone's native video receivers as the active feeders (or not) of the shared planes. */
  setVideoActive(active: boolean): void {
    this._videoActive = active
    // An in-process receiver has no feeder switch; only the host's receivers are told.
    for (const session of this._sessionSock.keys()) {
      if (session.screenNativeId != null && !session.screenInProcess) {
        gstHost.setActiveFeeder(session.screenNativeId, active)
      }
      if (session.clusterScreenNativeId != null && !session.clusterScreenInProcess) {
        gstHost.setActiveFeeder(session.clusterScreenNativeId, active)
      }
    }
  }

  forceMainKeyframe(): void {
    const s = this._active
    if (!s || !s.mainStreamReady) {
      console.log('[cpStack] forceMainKeyframe skipped (stream not ready)')
      return
    }
    console.log('[cpStack] forceKeyFrame -> main')
    this._sendEventCommand(s, encodeBplist({ type: 'forceKeyFrame', params: { uuid: MAIN_UUID } }))
  }

  forceClusterKeyframe(): void {
    const s = this._active
    if (!s || !s.mainStreamReady || !this._clusterWantActive) {
      console.log(
        `[cpStack] forceClusterKeyframe skipped (ready=${!!s?.mainStreamReady} wantActive=${this._clusterWantActive})`
      )
      return
    }
    console.log('[cpStack] forceKeyFrame -> cluster')
    this._sendEventCommand(s, encodeBplist({ type: 'forceKeyFrame', params: { uuid: ALT_UUID } }))
  }

  applyDisplayConfig(next: CpStackConfig): void {
    Object.assign(this.cfg, next)
  }

  setConfigRefresh(fn: () => void): void {
    this._configRefresh = fn
  }

  /** Ask the phone to render / stop the instrument-cluster map on the alt screen. */
  setClusterStreamActive(active: boolean): void {
    if (!this.cfg.cluster) return
    this._clusterWantActive = active
    const s = this._active
    if (!s || !s.mainStreamReady) return
    if (active) this._activateClusterStream(s)
    else this._sendEventCommand(s, encodeBplist({ type: 'stopUI', params: { uuid: ALT_UUID } }))
  }

  private _activateClusterStream(s: CpSession): void {
    this._sendEventCommand(
      s,
      encodeBplist({ type: 'showUI', params: { uuid: ALT_UUID, url: CLUSTER_MAP_URL } })
    )
    this._sendEventCommand(s, encodeBplist({ type: 'forceKeyFrame', params: { uuid: ALT_UUID } }))
  }
}
