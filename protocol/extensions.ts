import type { Network } from './network.ts'
import type { Body } from './events.ts'

/** Applications register their own parser. Incoming data never supplies code. */
export function extension<T>(namespace: string, parse: (input: unknown) => T) {
  if (!/^[a-z][a-z0-9.-]{1,79}$/.test(namespace)) throw Error('Invalid extension namespace.')
  return {
    event(payload: T): Body {
      const data = JSON.stringify(parse(payload))
      if (!data || data.length > 4096) throw Error('Extension data is too large.')
      return { type: 'app', namespace, data }
    },
    read(net: Network, viewer: string) {
      const paths = net.paths(viewer)
      const result: { author: string; id: string; time: number; value: T }[] = []
      for (const { body, author, id, time } of net.events.values()) {
        if (!paths.has(author) || body.type !== 'app' || body.namespace !== namespace) continue
        try {
          result.push({ author, id, time, value: parse(JSON.parse(body.data)) })
        } catch {
          /* Unknown version or invalid payload is not an application record. */
        }
      }
      return result
    },
  }
}
