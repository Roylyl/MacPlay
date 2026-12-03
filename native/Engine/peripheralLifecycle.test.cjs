const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { test } = require('node:test')
const { createWorkerPeripheral } = require('../../build/engine/workerPeripheral.js')
const { PeripheralChannel } = require('../../build/engine/protocol/peripheralChannel.js')

class Socket extends EventEmitter {
  writable = true
  writes = []
  write(data, done) { this.writes.push({ data: data.toString(), done }); return true }
}

test('grouped inputs are written once, and replacements discard old queued operations', () => {
  const first = new Socket()
  const next = new Socket()
  const channel = new PeripheralChannel(() => {}, (_socket, bodies) => Buffer.concat(bodies))
  const results = []

  channel.setChannel(first, Buffer.from('neutral'))
  assert.equal(channel.ready, false)
  first.writes[0].done()
  assert.equal(channel.ready, true)
  channel.submit(['rotate', 'neutral'].map(value => Buffer.from(value)), undefined, false, false, value => results.push(value.status))
  channel.submit([Buffer.from('queued')], undefined, false, false, value => results.push(value.status))
  assert.deepEqual(first.writes.map(write => write.data), ['neutral', 'rotateneutral'])

  channel.setChannel(next, Buffer.from('neutral'))
  first.writes[1].done()
  next.writes[0].done()
  assert.equal(channel.ready, true)
  assert.deepEqual(results, ['unknown', 'rejected'])
  assert.deepEqual(next.writes.map(write => write.data), ['neutral'])
})

test('select stays ordered across rapid presses and a stale release cannot clear the other window', () => {
  const writes = [], events = []
  const stack = new EventEmitter()
  stack.peripheralState = () => ({ epoch: 3, ready: true })
  stack.dispatchPeripheral = (action, epoch, _expires, reply) => {
    assert.equal(epoch, 3)
    writes.push(action.down)
    reply({ status: 'written' })
  }
  const worker = createWorkerPeripheral(value => events.push(value))
  worker.select(stack)
  const { workerEpoch } = events.at(-1)
  const press = (source, pressId, down) => worker.handle({
    type: 'peripheral-action', token: `${pressId}-${down}`, workerEpoch, source, pressId, down,
    command: 'knob', action: 'press'
  })

  press('main', 'a', true)
  press('video', 'b', true)
  press('main', 'a', false)
  assert.equal(events.at(-1).reason, 'stale-press')
  assert.deepEqual(writes, [true, false, true])
  worker.releaseSource('video', 'b')
  assert.deepEqual(writes, [true, false, true, false])
  assert.equal(events.at(-1).selectOwner, undefined)
})
