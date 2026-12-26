# Link first, load public photos later

If two people have only a minute together, a missing photo should leave a blank space beside a name. They should still be able to compare words, finish linking and message each other.

[Public content references](../protocol/content.js) are an experimental convention for **new public application records**. The [first meeting test](../tests/encounter.test.js) exercises the whole link with the bytes absent. Storage, distribution and display belong to the application. 302.social uses this for larger new public photo posts on browser-only profiles. A small preview travels in the ordinary post. Existing records, hosted posts, restricted photos and profile pictures retain their previous formats.

## What goes in a record

An application can use LLAP’s existing signed `app` event. The example below uses `example.avatar.v1` as its namespace and the following JSON object as its entire extension payload. This vector describes the three ASCII bytes of `abc`.

```json
{"v":1,"bytes":3,"sha256":"ungWv48Bz-pBQUDeXa4iI7ADYaOWF3qctBD_YfIAFa0"}
```

The three fields are required and closed. Version 1 accepts an integer length of 1 through 512,000 bytes inclusive. Hash the exact binary bytes with SHA-256. Encode the 32-byte digest as canonical unpadded base64url. The digest carries no location, file name, content type, permission or lifetime. It reveals when two references name identical content. Use this only for material intended to be public. Keep restricted pictures and private attachments inside their own encrypted sharing systems.

## Try it

Run `node --test tests/content.test.js tests/encounter.test.js` from the repository root. Here is the application pattern with a temporary cache. Use a durable store before publishing real files.

```js
import { extension } from './protocol/extensions.js'
import { describePublicContent, publicReference, readPublicContent } from './protocol/content.js'

const photos = extension('example.avatar.v1', publicReference)
const cache = new Map()

async function publish(net, me, imageBytes) {
  const copy = new Uint8Array(imageBytes)
  const ref = await describePublicContent(copy)
  cache.set(ref.sha256, copy)
  return net.ingest(await net.make(me, photos.event(ref)))
}

async function load(record) {
  return readPublicContent(record.value, key => cache.get(key))
}
```

Choose a record from `photos.read(net, viewer)` after normal signature, device and graph verification. Check the author and current visibility. Readers without this extension can retain the signed event without loading anything.

A lookup receives the digest and expected byte count. It may return a Uint8Array, a readable byte stream, or undefined for a miss. Async lookups work too. The reader checks length and digest before returning a copy. An oversized stream is cancelled. Treat missing or invalid content as unavailable and keep the link usable. A successful check says only that the bytes match. Apply file type, decoded image size and rendering limits separately.

## Optional delivery over an authenticated data channel

[content-channel.js](../protocol/content-channel.js) works alongside an established LLAP connection. Each direction may open one reliable, ordered WebRTC data channel labelled `llap-public/1` with an empty protocol string, negotiated in band. Open it only after both participants have agreed to share. On a meeting, wait for confirmation that the link has been saved. Clients without support can close it without affecting the main exchange.

Use the ordinary LLAP frame format without gzip. The opener sends `get` with exactly one 43-byte signed event ID. Wait for one response before asking again. A `miss` frame repeats the ID. A `file` frame contains that ID followed immediately by nonempty UTF-8 content of at most 682,668 bytes. Bind each response to the one outstanding ID. The opener may ask for up to eight distinct records, once each, over this connection. Close the optional channel on unexpected, duplicate, compressed or oversized requests. Recheck access and current record visibility at request and delivery. The application must define the encoding, serving policy and local limits, then verify the content bytes before use. A digest by itself never authorizes a lookup.

### 302.social photo posts

A public `post` can immediately follow a signed `social.302.photo.v1` application record with the payload above. Both must have the same author and device grant. The reference covers the re-encoded JPEG, excluding the data URL prefix. A preview of at most 32,000 characters stays in the post's ordinary image field. Request by the **post ID**, so an orphaned reference serves nothing. The response after the ID uses standard padded base64. 302.social accepts JPEG files between 48,001 and 314,982 bytes. A device only serves its own current public posts to an authorized peer. Cached copies from friends are never redistributed this way. A missing file leaves the preview intact.

## Before adopting this in another app

- [ ] Define how replacement, removal, revoked devices and concurrent edits select the current reference. Show initials or post text when offline. Discard late responses for a replaced photo.
- [ ] Save the original before signing. Distinguish irreplaceable originals from evictable copies. Test out-of-space handling, export, backup, restore and syncing to a second device with the first one powered off.
- [ ] Request files only through an already chosen service or peer. Check access again on both ends. Serve only references in records the requester may receive. Avoid arbitrary lookups by digest, which could reveal what else a device holds. Bound total bytes, concurrency and retries. Warn that requesting a file can reveal interest in it.
- [ ] Finish the signed link before optional transfers. A saved link acknowledges the graph alone. Support later retries without meeting again. Exercise offline hotspots, an interrupted download, older clients and a relay with no content store.

## Limits of existing histories

Removing a photo from an old inline event would change its ID, signature input and the chain that follows. Preserve it. [Meeting history reuse](protocol.md#reusing-meeting-history) avoids sending that event again when both sides already have it. At a first meeting between strangers, the entire signed history still goes across, including every old inline image. A reference only helps when the original event was written that way.

This convention separates file bytes from a record. It does not hide which records exist, omit unrelated posts from a meeting or make the signed log smaller retroactively. Further separation of identity and social history needs explicit rules for proving current grants, withdrawals, blocks and chain continuity when records are omitted.
