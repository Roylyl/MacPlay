// SPDX-License-Identifier: GPL-3.0-or-later
import type { CpStack } from './protocol/cpStack'
import type { PeripheralAction, PeripheralResult } from './protocol/peripheralChannel'

type Source = 'main' | 'video'
type Owner = { source: Source; pressId: string }
type Snapshot = ReturnType<CpStack['peripheralState']>
type PeripheralEvent =
  | { type: 'peripheral-state'; workerEpoch: number; ready: boolean; speechActive?: boolean; selectOwner?: Owner }
  | { type: 'peripheral-result'; workerEpoch: number; token: string; source: Source; command?: string; action?: string; steps?: number; down?: boolean; pressId?: string } & PeripheralResult

/** The CarPlay window and the settings window share one physical select button. */
export function createWorkerPeripheral(send: (message: PeripheralEvent) => void) {
  let active: CpStack | undefined
  let snapshot: Snapshot = { epoch: 0, ready: false, speechActive: undefined }
  let workerEpoch = 0
  let selectOwner: Owner | undefined

  function emit(message: PeripheralEvent) {
    try { send(message) } catch { /* Receiver stdout may already have closed. */ }
  }

  function publish() {
    emit({ type: 'peripheral-state', workerEpoch, ready: snapshot.ready,
      speechActive: snapshot.speechActive, selectOwner })
  }

  function update(next: Snapshot) {
    if (next.epoch === snapshot.epoch &&
        next.ready === snapshot.ready && next.speechActive === snapshot.speechActive) return
    if (next.epoch !== snapshot.epoch || !next.ready) {
      workerEpoch++
      selectOwner = undefined
    }
    snapshot = next
    publish()
  }

  function select(stack?: CpStack) {
    if (stack === active) return
    active?.removeListener('peripheral-state', update)
    active = stack
    active?.on('peripheral-state', update)
    snapshot = active?.peripheralState() ?? { epoch: 0, ready: false, speechActive: undefined }
    workerEpoch++
    selectOwner = undefined
    publish()
  }

  function releaseOwner(reply: (result: PeripheralResult) => void) {
    selectOwner = undefined
    publish()
    if (active && snapshot.ready) {
      active.dispatchPeripheral({ command: 'knob', action: 'press', down: false }, snapshot.epoch, undefined, reply)
    } else reply({ status: 'rejected', reason: 'not-ready' })
  }

  function releaseSource(source: Source, pressId?: string) {
    if (selectOwner?.source !== source || (pressId !== undefined && selectOwner.pressId !== pressId)) return false
    releaseOwner(() => {})
    return true
  }

  function handle(message: unknown): boolean {
    if (!message || typeof message !== 'object' || !('type' in message) || message.type !== 'peripheral-action') return false
    const input = message as Record<string, unknown>
    const { token, source, pressId, expiresAt, down, steps } = input
    if (typeof token !== 'string' || !token.length || token.length > 128 ||
        (source !== 'main' && source !== 'video')) return true
    const epoch = input.workerEpoch
    if (typeof epoch !== 'number' || !Number.isSafeInteger(epoch)) return true
    const reply = (result: PeripheralResult) => emit({ type: 'peripheral-result', token, workerEpoch: epoch, source,
      command: typeof input.command === 'string' ? input.command : undefined,
      action: typeof input.action === 'string' ? input.action : undefined,
      steps: typeof steps === 'number' ? steps : undefined,
      down: typeof down === 'boolean' ? down : undefined,
      pressId: typeof pressId === 'string' && pressId.length <= 128 ? pressId : undefined, ...result })
    const reject = (reason: string) => reply({ status: 'rejected', reason })
    if (!active || !snapshot.ready) { reject('not-ready'); return true }
    if (epoch !== workerEpoch) { reject('channel-changed'); return true }
    const press = input.command === 'knob' && input.action === 'press'
    if (press && (typeof down !== 'boolean' || typeof pressId !== 'string' || !pressId || pressId.length > 128)) {
      reject('invalid-action')
      return true
    }
    // A matching release has reserved capacity and does not inherit the press's expiry.
    if (press && down === false) {
      if (selectOwner?.source !== source || selectOwner.pressId !== pressId) reject('stale-press')
      else releaseOwner(reply)
      return true
    }
    if (expiresAt !== undefined && (typeof expiresAt !== 'number' || !Number.isFinite(expiresAt) || expiresAt <= Date.now())) {
      reject('expired'); return true
    }
    let action: PeripheralAction
    if (input.command === 'siri') action = { command: 'siri' }
    else if (press) action = { command: 'knob', action: 'press', down: true }
    else if (input.command === 'knob' && input.action === 'back') action = { command: 'knob', action: 'back' }
    else if (input.command === 'knob' && input.action === 'rotate' && typeof steps === 'number' &&
      Number.isSafeInteger(steps) && steps !== 0 && Math.abs(steps) <= 12) {
      action = { command: 'knob', action: 'rotate', steps }
    } else { reject('invalid-action'); return true }

    if (press && selectOwner?.source === source && selectOwner.pressId === pressId) {
      reject('stale-press'); return true
    }
    if (selectOwner && action.command === 'knob') releaseOwner(() => {})
    if (!snapshot.ready) { reject('not-ready'); return true }
    const nextOwner: Owner | undefined = press ? { source, pressId: pressId as string } : undefined
    if (nextOwner) { selectOwner = nextOwner; publish() }
    active.dispatchPeripheral(action, snapshot.epoch, expiresAt as number | undefined, result => {
      if (nextOwner && selectOwner === nextOwner && result.status !== 'written') {
        selectOwner = undefined
        publish()
      }
      reply(result)
    })
    return true
  }

  async function release() {
    if (selectOwner && snapshot.ready) await new Promise<PeripheralResult>(resolve => releaseOwner(resolve))
    select()
  }

  return { select, handle, publish, releaseSource, release }
}
