/**
 * rtspMessage — RTSP/HTTP-style request framing for the CarPlay control channel.
 *
 * The control connection on TCP :7000 speaks a text request line + headers +
 * optional binary-plist body, same framing as RTSP and HTTP share. This parses
 * incoming requests incrementally and builds responses. Encryption (once the
 * handshake completes) wraps this framing in a separate layer.
 */

export interface RtspRequest {
  method: string
  path: string
  protocol: string
  /** Header names lower-cased. */
  headers: Record<string, string>
  body: Buffer
}

export interface RtspResponse {
  protocol?: string
  status?: number
  statusText?: string
  headers?: Record<string, string>
  body?: Buffer
}

const HEADER_END = Buffer.from('\r\n\r\n')
const MAX_HEADER_BYTES = 64 * 1024
const MAX_BODY_BYTES = 8 * 1024 * 1024
const MAX_REQUESTS_PER_BATCH = 512

/**
 * Parse as many complete messages as are buffered. Returns the parsed messages
 * and the unconsumed remainder (a partial message still being received).
 */
export function parseMessages(buf: Buffer): { messages: RtspRequest[]; rest: Buffer } {
  const messages: RtspRequest[] = []
  let offset = 0

  while (offset < buf.length) {
    const headerEnd = buf.indexOf(HEADER_END, offset)
    if ((headerEnd < 0 ? buf.length : headerEnd) - offset > MAX_HEADER_BYTES) {
      throw new Error('RTSP header exceeds size limit')
    }
    if (headerEnd < 0) break

    const headerText = buf.toString('ascii', offset, headerEnd)
    const lines = headerText.split('\r\n')
    const requestLine = lines.shift() as string
    const [method, path, protocol] = requestLine.split(' ')

    const headers: Record<string, string> = Object.create(null)
    for (const line of lines) {
      const idx = line.indexOf(':')
      if (idx === -1) continue
      const key = line.slice(0, idx).trim().toLowerCase()
      const value = line.slice(idx + 1).trim()
      if (key === 'content-length' && headers[key] !== undefined && headers[key] !== value) {
        throw new Error('Conflicting RTSP content lengths')
      }
      headers[key] = value
    }

    const bodyStart = headerEnd + HEADER_END.length
    const rawLength = headers['content-length'] ?? '0'
    if (!/^\d+$/.test(rawLength)) throw new Error('Invalid RTSP content length')
    const contentLength = Number(rawLength)
    if (!Number.isSafeInteger(contentLength) || contentLength > MAX_BODY_BYTES) {
      throw new Error('RTSP body exceeds size limit')
    }
    const bodyEnd = bodyStart + contentLength
    if (bodyEnd > buf.length) break // body not fully received yet
    if (messages.length >= MAX_REQUESTS_PER_BATCH) throw new Error('Too many RTSP messages in one batch')

    messages.push({
      method,
      path: path ?? '',
      protocol: protocol ?? 'RTSP/1.0',
      headers,
      body: Buffer.from(buf.subarray(bodyStart, bodyEnd))
    })
    offset = bodyEnd
  }

  return { messages, rest: Buffer.from(buf.subarray(offset)) }
}

const STATUS_TEXT: Record<number, string> = {
  200: 'OK',
  400: 'Bad Request',
  403: 'Forbidden',
  404: 'Not Found',
  500: 'Internal Server Error'
}

/** Build a response, echoing the request protocol and its CSeq. */
export function buildResponse(req: RtspRequest, res: RtspResponse): Buffer {
  const protocol = res.protocol ?? req.protocol
  const status = res.status ?? 200
  const statusText = res.statusText ?? STATUS_TEXT[status] ?? 'OK'
  const body = res.body ?? Buffer.alloc(0)

  const headers: Record<string, string> = { ...res.headers }
  if (req.headers.cseq != null) headers.CSeq = req.headers.cseq
  headers['Content-Length'] = String(body.length)

  const head =
    `${protocol} ${status} ${statusText}\r\n` +
    Object.entries(headers)
      .map(([k, v]) => `${k}: ${v}\r\n`)
      .join('') +
    '\r\n'

  return Buffer.concat([Buffer.from(head, 'ascii'), body])
}
