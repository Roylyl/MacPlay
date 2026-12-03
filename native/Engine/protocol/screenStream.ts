/**
 * screenStream — receives the CarPlay main-screen video on its data port.
 *
 * After SETUP the phone opens a TCP connection to the port we advertised. Each
 * message is a 128-byte AirPlayScreenHeader followed by a body: VideoConfig
 * (avcC/hvcC) or VideoFrame (length-prefixed NALUs), ChaCha20-Poly1305 encrypted
 * with the header as AAD. The config is emitted as codec_data and each frame is
 * decrypted and emitted verbatim (length-prefixed); the pipeline parser handles the
 * framing, so no frame data is decoded or rewritten here.
 */

import { EventEmitter } from 'node:events'
import net from 'node:net'
import { chachaOpen, nonce64 } from './crypto'
import { configToCodecData } from './nalu'

const HEADER_LEN = 128
const OP_VIDEO_FRAME = 0
const OP_VIDEO_CONFIG = 1
const MAX_BODY = 8 * 1024 * 1024

export class ScreenStream extends EventEmitter {
  private _server: net.Server | null = null
  private _socket: net.Socket | null = null
  private _counter = 0n

  constructor(private readonly key: Buffer, private readonly peerHost?: string) {
    super()
  }

  /** Listen on an ephemeral port and return it once bound. */
  listen(host?: string): Promise<number> {
    return new Promise((resolve, reject) => {
      const server = net.createServer((sock) => this._onConnection(sock))
      server.on('error', reject)
      server.listen({ port: 0, host: host || '::', ipv6Only: !!host }, () => {
        const addr = server.address()
        this._server = server
        resolve(typeof addr === 'object' && addr ? addr.port : 0)
      })
    })
  }

  stop(): void {
    this._server?.close()
    this._server = null
    this._socket?.destroy()
    this._socket = null
  }

  private _onConnection(sock: net.Socket): void {
    const normalize = (host: string) => host.split('%')[0].replace(/^::ffff:/i, '').toLowerCase()
    if (this.peerHost && normalize(sock.remoteAddress || '') !== normalize(this.peerHost)) { sock.destroy(); return }
    this._socket?.destroy()
    this._socket = sock
    console.log(`[cpScreen] video data connection from ${sock.remoteAddress}:${sock.remotePort}`)
    let acc = Buffer.alloc(0)
    sock.on('data', (chunk: Buffer) => {
      if (this._socket !== sock) return
      acc = Buffer.concat([acc, chunk])
      for (;;) {
        if (acc.length < HEADER_LEN) break
        const bodySize = acc.readUInt32LE(0)
        if (bodySize > MAX_BODY) {
          console.warn(`[cpScreen] implausible bodySize ${bodySize}, dropping connection`)
          sock.destroy()
          return
        }
        if (acc.length < HEADER_LEN + bodySize) break
        const header = acc.subarray(0, HEADER_LEN)
        const body = acc.subarray(HEADER_LEN, HEADER_LEN + bodySize)
        acc = acc.subarray(HEADER_LEN + bodySize)
        try {
          this._onMessage(header, body)
        } catch (e) {
          console.warn('[cpScreen] frame error:', (e as Error).message)
        }
      }
    })
    sock.on('error', (err) => console.warn(`[cpScreen] socket error: ${err.message}`))
    sock.on('close', () => {
      if (this._socket === sock) this._socket = null
      console.log('[cpScreen] video data connection closed')
    })
  }

  private _onMessage(header: Buffer, body: Buffer): void {
    const opcode = header[4]

    if (opcode === OP_VIDEO_CONFIG) {
      // VideoConfig is sent in the clear (the avcC/hvcC atom); detect the real codec from
      // it (the phone may pick H.264 even when H.265 is offered) and hand the record on as
      // codec_data for the pipeline parser.
      const { codec, codecData } = configToCodecData(body)
      this.emit('codec', codec)
      console.log(`[cpScreen] video config (${codec}, ${codecData.length}B codec_data)`)
      this.emit('config', codecData)
    } else if (opcode === OP_VIDEO_FRAME) {
      // VideoFrame is ChaCha20-Poly1305 sealed with the 128-byte header as AAD; the nonce
      // is an 8-byte LE counter that advances only on decoded frames. Emit the decrypted
      // length-prefixed NALs verbatim; the parser reframes them.
      if (body.length >= 16) {
        const payload = chachaOpen(this.key, nonce64(this._counter), body, header)
        this._counter++
        this.emit('frame', payload)
      } else {
        this.emit('frame', body)
      }
    }
    // KeepAlive / ForceKeyFrame / Ignore carry no displayable payload.
  }
}
