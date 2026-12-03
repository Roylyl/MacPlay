// SPDX-License-Identifier: GPL-3.0-or-later
import type { Socket } from 'node:net'

export type PeripheralAction =
  | { command: 'siri' }
  | { command: 'knob'; action: 'rotate'; steps: number }
  | { command: 'knob'; action: 'back' }
  | { command: 'knob'; action: 'press'; down: boolean }

export interface PeripheralResult {
  status: 'written' | 'rejected' | 'unknown'
  reason?: string
}

interface Write {
  bodies: Buffer[]
  reply: (result: PeripheralResult) => void
  timer: ReturnType<typeof setTimeout>
  deadline: number
  started: boolean
  siri: boolean
  essential: boolean
  detachDrain?: () => void
}

const CAPACITY = 12
const NORMAL_TIMEOUT = 200
const RELEASE_TIMEOUT = 450

/** Serializes compound actions on one event socket. Queue entries never cross sockets. */
export class PeripheralChannel {
  private socket?: Socket
  private queue: Write[] = []
  private flight?: Write
  private initialized = false
  epoch = 0

  constructor(
    private readonly changed: () => void,
    private readonly encode: (socket: Socket, bodies: Buffer[]) => Buffer
  ) {}

  get ready(): boolean {
    return this.initialized && !!this.socket?.writable && !this.socket.destroyed && !this.socket.writableEnded
  }

  setChannel(socket: Socket | undefined, neutral?: Buffer, reason = 'channel-changed'): void {
    if (socket === this.socket) return
    this.socket = socket
    this.epoch++
    this.initialized = false
    const old = this.queue.splice(0)
    if (this.flight) old.unshift(this.flight)
    this.flight = undefined
    for (const item of old) {
      this.finish(item, { status: item.started ? 'unknown' : 'rejected', reason })
    }
    this.changed()
    if (socket && neutral) {
      this.enqueue([neutral], Date.now() + RELEASE_TIMEOUT, false, result => {
        if (socket !== this.socket || result.status !== 'written') return
        this.initialized = true
        this.changed()
      }, true)
    }
  }

  submit(
    bodies: Buffer[], expiresAt: number | undefined, release: boolean, siri: boolean,
    reply: (result: PeripheralResult) => void
  ): void {
    if (!this.ready) { reply({ status: 'rejected', reason: 'not-ready' }); return }
    const deadline = Math.min(expiresAt ?? Infinity, Date.now() + (release ? RELEASE_TIMEOUT : NORMAL_TIMEOUT))
    if (!Number.isFinite(deadline) || deadline <= Date.now()) {
      reply({ status: 'rejected', reason: 'expired' }); return
    }
    if (!release && (this.queue.length >= CAPACITY || this.socket?.writableNeedDrain ||
      (siri && (this.flight?.siri || this.queue.some(item => item.siri))))) {
      reply({ status: 'rejected', reason: 'busy' }); return
    }
    if (release && this.queue.length >= CAPACITY + 1) {
      this.failChannel('busy')
      reply({ status: 'unknown', reason: 'busy' })
      return
    }
    this.enqueue(bodies, deadline, siri, reply, release)
  }

  private enqueue(
    bodies: Buffer[], deadline: number, siri: boolean, reply: Write['reply'], essential: boolean
  ): void {
    const timer = setTimeout(() => {
      if (this.flight === item || essential) {
        this.failChannel('expired')
      } else {
        const index = this.queue.indexOf(item)
        if (index < 0) return
        this.queue.splice(index, 1)
        this.finish(item, { status: 'rejected', reason: 'expired' })
      }
    }, Math.max(1, deadline - Date.now()))
    timer.unref?.()
    const item: Write = { bodies, timer, deadline, reply, siri, essential, started: false }
    this.queue.push(item)
    this.pump()
  }

  private finish(item: Write, result: PeripheralResult): void {
    clearTimeout(item.timer)
    item.detachDrain?.()
    item.reply(result)
  }

  private failChannel(reason: string): void {
    const socket = this.socket
    this.setChannel(undefined, undefined, reason)
    socket?.destroy()
  }

  private pump(): void {
    if (this.flight || !this.queue.length) return
    const socket = this.socket
    if (!socket || socket.destroyed || socket.writableEnded || !socket.writable) {
      this.failChannel('not-ready')
      return
    }
    const item = this.queue.shift()!
    this.flight = item
    const write = () => {
      if (this.flight !== item || this.socket !== socket) return
      if (item.deadline <= Date.now()) {
        if (item.essential) this.failChannel('expired')
        else {
          this.flight = undefined
          this.finish(item, { status: 'rejected', reason: 'expired' })
          this.pump()
        }
        return
      }
      try {
        const data = this.encode(socket, item.bodies)
        item.started = true
        socket.write(data, error => {
          if (this.flight !== item) return
          if (error || socket.destroyed) { this.failChannel('write-failed'); return }
          this.flight = undefined
          this.finish(item, { status: 'written' })
          this.pump()
        })
      } catch {
        this.failChannel('write-failed')
      }
    }
    if (socket.writableNeedDrain) {
      socket.once('drain', write)
      item.detachDrain = () => socket.removeListener('drain', write)
    } else write()
  }
}
