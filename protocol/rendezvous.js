// SPDX-License-Identifier: MPL-2.0
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. See https://mozilla.org/MPL/2.0/ for a copy.

// Optional WebRTC transport for a compatible room server. Applications
// choose the service, user consent, ICE servers, limits and reconnection policy.
import { handshake, permitted, roomFor, slotOf } from './live.js'
import { encounterHandshake, offerHistoryReuse } from './encounter.js'
import { id } from './fields.js'
const game = 'llap-v1'
const chunkSize = 3400,
  maxSignal = 124000
export function fragments(packet) {
  if (typeof packet !== 'string' || packet.length > maxSignal || !/^[-\w]+$/.test(packet))
    throw Error('Invalid signal.')
  const count = Math.ceil(packet.length / chunkSize)
  return Array.from(
    { length: count },
    (_, i) => i + '.' + count + '.' + packet.slice(i * chunkSize, (i + 1) * chunkSize),
  )
}
export function assemble() {
  let parts = [],
    count = 0
  return (frame) => {
    const match = /^(\d{1,2})\.(\d{1,2})\.([-\w]{1,3400})$/.exec(frame)
    if (
      !match ||
      Number(match[1]) !== parts.length ||
      Number(match[2]) < 1 ||
      Number(match[2]) > Math.ceil(maxSignal / chunkSize) ||
      (count && count !== Number(match[2]))
    )
      throw Error('Out-of-order or oversized signal.')
    count = Number(match[2])
    if (parts.length + 1 < count && match[3].length !== chunkSize)
      throw Error('Short signal fragment.')
    parts.push(match[3])
    if (parts.length < count) return null
    const value = parts.join('')
    parts = []
    count = 0
    if (value.length > maxSignal) throw Error('Oversized signal.')
    return value
  }
}
function service(address) {
  const url = new URL(address)
  if (
    (url.protocol !== 'wss:' &&
      !(url.protocol === 'ws:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    throw Error('Choose a secure matchmaking address.')
  return url.href
}
// Never follow a relay destination supplied by the network. The application
// must select a specific TURN endpoint on the same secure room service.
export function roomRelay(url, pinned, line) {
  if (!pinned || !url.startsWith('wss://') || line.length > 1024) return
  const [kind, target, username, credential, ...extra] = line.split(' ')
  if (
    kind !== 'turn' ||
    extra.length ||
    target !== pinned ||
    pinned !== 'turn:' + new URL(url).hostname + ':3478' ||
    !username ||
    !credential ||
    !/^[!-~]{1,128}$/.test(username) ||
    !/^[!-~]{1,256}$/.test(credential)
  )
    return
  return { urls: [target, target + '?transport=tcp'], username, credential }
}
function socket(url, hello, receive, ended, pinned) {
  let relay
  const ws = new WebSocket(service(url))
  let active = true
  const send = (line) => {
    if (!active || ws.readyState !== 1 || line.length >= 4096)
      throw Error('Matchmaking unavailable.')
    ws.send(line)
  }
  const expire = setTimeout(() => close('timeout'), 12000)
  const heartbeat = setInterval(() => {
    if (ws.readyState === 1 && active) ws.send('ping')
  }, 20000)
  function close(reason) {
    if (!active) return
    active = false
    clearTimeout(expire)
    clearInterval(heartbeat)
    ws.close()
    if (reason) ended(reason)
  }
  ws.onopen = () => {
    if (active) send(hello)
  }
  ws.onmessage = ({ data }) => {
    if (!active) return
    if (typeof data !== 'string' || data.length > 4096) return close('invalid')
    if (data === 'pong') return
    if (data.startsWith('turn ')) {
      relay ??= roomRelay(url, pinned, data)
      return
    }
    clearTimeout(expire)
    const [type, ...parts] = data.split(' ')
    if (type === 'error') return close(/full|too many|can keep/.test(data) ? 'busy' : 'unavailable')
    if (['replaced', 'taken'].includes(type)) return close(type)
    try {
      receive(type, parts)
    } catch {
      close('invalid')
    }
  }
  ws.onerror = ws.onclose = () => close('unavailable')
  return { send, close, relay: () => relay }
}
async function describe(pc, reuse) {
  await pc.setLocalDescription()
  if (pc.iceGatheringState !== 'complete')
    await new Promise((resolve) => {
      const stop = () => {
        clearTimeout(timer)
        pc.removeEventListener('icegatheringstatechange', change)
        resolve()
      }
      const timer = setTimeout(stop, 6000)
      const change = () => {
        if (pc.iceGatheringState === 'complete' || pc.signalingState === 'closed') stop()
      }
      pc.addEventListener('icegatheringstatechange', change)
      change()
    })
  return reuse ? offerHistoryReuse(pc.localDescription.sdp) : pc.localDescription.sdp
}
function exchange(auth, guest, options, relay, send, finish, connected) {
  let pc,
    channel,
    active = true,
    busy = false,
    descriptions = false,
    waiting = false,
    confirmed = !guest
  const reassemble = assemble()
  let deadline = setTimeout(() => stop('timeout'), 30000)
  const valid = () => active && auth.allowed() && options.allow(auth.peer)
  function stop(reason) {
    if (!active) return
    active = false
    clearTimeout(deadline)
    if (reason) {
      channel?.close()
      pc?.close()
    }
    finish(reason)
  }
  function check() {
    if (!valid()) throw Error('No current path.')
  }
  async function review(peer) {
    try {
      if ((await options.waitForCode(peer)) !== true) return stop('unavailable')
      confirmed = true
      opened()
    } catch {
      stop('unavailable')
    }
  }
  function opened() {
    if (!active || !descriptions || channel.readyState !== 'open') return
    if (!valid()) return stop('unavailable')
    // Only a fully authenticated meeting may wait for the second screen.
    // Keep the normal setup deadlines until the data channel actually opens.
    if (auth.meeting && !waiting && (guest || options.waitForCode)) {
      waiting = true
      connected?.()
      clearTimeout(deadline)
      const { self, peer } = auth.meeting
      const left = Math.min(self.expires, peer.expires) - Date.now()
      if (left <= 0) return stop('timeout')
      deadline = setTimeout(() => stop('timeout'), Math.min(300000, left))
      if (!guest) {
        confirmed = false
        channel.onmessage = () => stop('invalid')
        void review(peer)
      } else if (!confirmed) {
        // A phone opened from a link might not host its own room. Only
        // expose its return code once the host knows this exact ticket.
        try {
          options.readyForCode?.()
        } catch {
          return stop('unavailable')
        }
      }
    }
    if (!confirmed) return
    // The guest keeps its join open until the host has finished the exchange.
    // Otherwise "gone" could race the answer on the signaling connection.
    if (!guest) channel.send('llap-ready')
    const connection = { pc, channel, peer: auth.peer, outgoing: guest }
    if (auth.meeting) connection.meeting = auth.meeting
    pc.onconnectionstatechange =
      channel.onopen =
      channel.onmessage =
      channel.onclose =
      channel.onerror =
        null
    stop()
    try {
      options.opened(connection)
    } catch {
      pc.close()
    }
  }
  function connect() {
    check()
    const iceServers = [...(options.iceServers ?? [])]
    if (relay && options.useRelay?.(auth.peer)) iceServers.push(relay)
    options.connecting?.(auth.peer)
    pc = new RTCPeerConnection({ iceServers })
    channel = pc.createDataChannel(
      auth.channelLabel ?? (auth.dataOnly ? 'llap-meet/1' : 'llap/1'),
      {
        negotiated: true,
        id: 0,
        ordered: true,
      },
    )
    channel.binaryType = 'arraybuffer'
    channel.onopen = opened
    if (guest)
      channel.onmessage = ({ data }) => {
        if (data !== 'llap-ready' || confirmed) return stop('invalid')
        confirmed = true
        opened()
      }
    channel.onclose = channel.onerror = () => stop('unavailable')
    pc.onconnectionstatechange = () => {
      if (['failed', 'closed'].includes(pc.connectionState)) stop('unavailable')
    }
  }
  const output = (packet) => {
    check()
    for (const frame of fragments(packet)) send(frame)
  }
  async function step(packet) {
    if (busy || descriptions) throw Error('Unexpected signaling step.')
    busy = true
    try {
      const sdp = await auth.read(packet)
      check()
      if (guest) {
        connect()
        await pc.setRemoteDescription({ type: 'offer', sdp })
        if (auth.dataOnly && pc.getTransceivers().length) throw Error('Expected data only.')
        for (const x of pc.getTransceivers()) x.direction = 'sendrecv'
        output(await auth.write(await describe(pc, auth.encounter && options.reuseHistory)))
      } else if (!pc) {
        connect()
        if (!auth.dataOnly)
          for (const kind of ['audio', 'video']) pc.addTransceiver(kind, { direction: 'sendrecv' })
        output(await auth.write(await describe(pc, auth.encounter && options.reuseHistory)))
        return
      } else await pc.setRemoteDescription({ type: 'answer', sdp })
      check()
      descriptions = auth.complete
      opened()
    } finally {
      busy = false
    }
  }
  return {
    stop,
    start() {
      if (guest)
        void auth
          .write()
          .then(output)
          .catch(() => stop('invalid'))
      else send('hello.' + auth.challenge)
    },
    accept(frame) {
      if (!active) return
      try {
        const packet = reassemble(frame)
        if (packet) void step(packet).catch(() => stop('invalid'))
      } catch {
        stop('invalid')
      }
    },
  }
}
function checkOptions(options) {
  if (typeof options.allow !== 'function' || typeof options.opened !== 'function')
    throw Error('Choose a connection policy.')
  if (options.signal?.aborted) throw Error('Connection cancelled.')
}
export async function listen(net, me, key, options) {
  const room = await roomFor(slotOf(me))
  return hostRoom(game, room, key, () => handshake(net, me), options)
}
export async function hostMeeting(net, me, ticket, key, options) {
  const room = await roomFor(ticket.room)
  return hostRoom('llap-meet', room, key, () => encounterHandshake(net, me, ticket), options)
}
export async function hostDeviceReturn(receiver, key, options) {
  return hostRoom('llap-device', await roomFor(receiver.hash), key, receiver.start, options)
}
export async function joinDeviceReturn(sender, options) {
  return joinRoom('llap-device', await roomFor(sender.hash), sender.start, options)
}
export async function listenDiagnostics(viewer, key, options) {
  if (viewer.sending || !viewer.valid()) throw Error('Open a new troubleshooting viewer.')
  return hostRoom('llap-diagnostic', await roomFor(viewer.hash), key, viewer.start, options)
}
export async function sendDiagnostics(source, options) {
  if (!source.sending || !source.valid()) throw Error('Choose a current troubleshooting viewer.')
  return joinRoom('llap-diagnostic', await roomFor(source.hash), source.start, options)
}
function hostRoom(game, room, key, authenticate, options) {
  if (!id(key)) throw Error('Create a local room key first.')
  checkOptions(options)
  const pending = new Map()
  const finish = (guest, reason, peer) => {
    if (!pending.delete(guest)) return
    try {
      ws.send('done ' + guest)
    } catch {}
    if (reason) options.failed?.(reason, peer)
  }
  function close(reason) {
    options.signal?.removeEventListener('abort', cancel)
    ws.close()
    for (const entry of pending.values()) entry.stop('closed')
    if (reason) options.ended?.(reason)
  }
  const cancel = () => close()
  const ws = socket(
    options.url,
    'host ' + game + ' ' + room + ' ' + key,
    (type, parts) => {
      const [g, data] = parts
      if (type === 'hosting' && g === room) return options.ready?.()
      if (!/^[0-9]{1,16}$/.test(g)) return
      if (type === 'guest') {
        if (pending.has(g)) return
        if (pending.size >= (game === 'llap-v1' ? 12 : 2)) {
          ws.send('done ' + g)
          options.failed?.('busy')
          return
        }
        const auth = authenticate()
        const entry = exchange(
          auth,
          false,
          options,
          ws.relay(),
          (packet) => ws.send('invite ' + g + ' ' + packet),
          (reason) => finish(g, reason, auth.peer),
        )
        pending.set(g, entry)
        entry.start()
      }
      if (type === 'reply') pending.get(g)?.accept(data)
      if (type === 'gone') pending.get(g)?.stop('gone')
    },
    close,
    game === 'llap-v1' ? options.turnURL : undefined,
  )
  options.signal?.addEventListener('abort', cancel, { once: true })
  return cancel
}
export async function dial(net, me, slot, options) {
  if (!permitted(net, me, slot)) throw Error('No current path to this device.')
  const room = await roomFor(slot)
  return joinRoom(game, room, (challenge) => handshake(net, me, slot, challenge), options)
}
export async function joinMeeting(net, me, ticket, other, options) {
  const room = await roomFor(other.room)
  return joinRoom(
    'llap-meet',
    room,
    (challenge) => encounterHandshake(net, me, ticket, other, challenge),
    options,
  )
}
function joinRoom(game, room, authenticate, options) {
  checkOptions(options)
  let entry,
    closed = false
  function finish(reason) {
    if (closed) return
    closed = true
    options.signal?.removeEventListener('abort', cancel)
    clearTimeout(timeout)
    ws.close()
    if (reason) entry?.stop(reason)
    options.ended?.(reason)
  }
  const cancel = () => finish('closed')
  const ws = socket(
    options.url,
    'join ' + game + ' ' + room,
    (type, [data]) => {
      if (type === 'wait') return finish(data === 'busy' ? 'busy' : 'away')
      if (type !== 'invite') return
      if (!entry) {
        if (!data?.startsWith('hello.')) return finish('invalid')
        const auth = authenticate(data.slice(6))
        entry = exchange(
          auth,
          true,
          options,
          ws.relay(),
          (packet) => ws.send('reply ' + packet),
          finish,
          () => clearTimeout(timeout),
        )
        entry.start()
      } else entry.accept(data)
    },
    finish,
    game === 'llap-v1' ? options.turnURL : undefined,
  )
  const timeout = setTimeout(() => finish('timeout'), 35000)
  options.signal?.addEventListener('abort', cancel, { once: true })
  return cancel
}
