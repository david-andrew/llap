# 🖖 Local Link Attestation Protocol (LLAP)

Draft 1. This document specifies the experimental interoperability profile used by the reference relay. It has no registry of people, global trust score or privileged root.

## Link ceremony

1. Create independent Ed25519 signing and X25519 message key pairs locally. Publish a signed profile. The ID is the raw 32-byte signing public key in canonical unpadded base64url. The profile binds that ID to the raw message public key, which is immutable.
2. Exchange profiles in either order. Display a QR encoding the ASCII string `llap:1:` followed by the full ID if a shared directory is available. Alternatively exchange complete signed records as described below. A typed personal code must identify exactly one known profile. Reject self-links.
3. Once both screens know both keys, compare the same eight numbered words in order, or the shared hexadecimal fallback. Stop on any difference. Check the person is present, ask whether this is their current device, and explicitly confirm. Never auto-confirm an incoming request. These public comparisons cannot establish proximity or recover an account.
4. Each party publishes a meet naming the other. Either may go first. The epoch is the sorted list of the latest cut event ID in each direction, omitting absent directions. A half-link grants no rights. When matching statements in both directions are less than 600,000 ms apart, consume them, add the edge and mark the later time as last confirmed. A new pair refreshes it. A partial refresh leaves the existing edge alone.
5. Either party can publish a cut. Remove the edge, discard pending confirmations and advance the epoch. A block also prevents new meets until the blocking party sends a non-blocking cut. Unblocking never restores an old link. Reports and blocks are public. Unlinking may leave alternate paths.

Relays reject new meets ten minutes old or older. Events over two minutes in the future fail validation. Historical replay compares signed times. A signer can lie about time. A remote ceremony, shared code, coerced signature, dishonest introducer or copied key can defeat the social check. Check both devices again after loss or a suspicious change.

### Unfinished meetings and check-ins

For each unordered pair, process only active meets in the current epoch. Sort by increasing signed time, breaking ties by ascending ASCII event ID. Keep one unpaired record for each direction. Each input replaces the previous unpaired record from that side. If both are present and their signed times differ by less than 600,000 ms, save both IDs and the later time as the latest completed comparison, then clear both unpaired records. Record whether a second pair ever completed in this epoch. Recompute when a late record arrives or a device loses signing authority for an earlier record.

Show an unfinished confirmation only while its signed time is within the ten-minute window of the local clock. Indicate who has signed, who still has to act and when the window closes. If a link already exists, label this as a check-in. Use both event IDs to distinguish two completed comparisons with the same timestamp. Expiry removes the prompt.

A signed time cannot show when a signature was really made, so an unanswered first confirmation must not stay open for the other side to complete at any later date. A half has lapsed when its pair has no completed comparison in this epoch and its signed time is ten minutes or more behind the local clock. The original device then signs an ordinary non-blocking cut for that pair, which advances the epoch. The reference helpers are `lapsedConfirmations` and `lapseConfirmation`.

* Check when the window closes, when the client starts and around every import, refresh or device update. List the lapsed halves in the copy held before accepting anything. Then sign each reset on the result, whether that half is still open or an answer has just completed it.
* Reset only a half from this device’s own signing stream. Never reset a check-in. The cut would sever the existing link, and a late answer to a check-in only refreshes a link that already exists.
* Show a lapsed confirmation as expired and offer to start again. Share the reset like any other update. A copy that paired the late answer drops that link when the reset arrives.

An answer that reaches the first signer after their window has closed therefore no longer completes a first link, even if it was signed in time. Both people confirm again. No record format changes, and links completed earlier are unaffected because their pair already has a completed comparison. A linked device can sign a meet and cannot sign a cut. Show its lapsed half as expired on that device. The original device cannot tell whether the other device received an answer in time, so it resets such a half only when the person asks.

To withdraw an outgoing first confirmation before it lapses, the original device signs an ordinary non-blocking cut. Immediately before signing, check that the exact same half is still outstanding, the other side is empty, the pair is available and no direct link exists. Otherwise stop and review the new state. Never apply this shortcut to a check-in. A cut would sever the existing link. Share the signed update for other copies to observe the reset. Records in the old epoch stay public and cannot reconnect the pair.

#### Meeting examples

[meetings.txt](meetings.txt) gives small, language-independent examples for projecting already verified active records. Each case starts with a name and the viewer’s clock in milliseconds. The remaining input is a list of pairs of decimal integers giving signer side (0 or 1) and signed time. Their positions in the list start at 1 and stand for IDs ranked in ASCII order. These are unsigned examples. Never accept them as evidence that a meeting occurred.

The seven numbers after `|` give the completed IDs for sides 0 and 1, last completed time, a 1 for a repeat check-in or 0 otherwise, the currently pending IDs for sides 0 and 1 and the earliest pending expiry. ID zero means absent. With no pending half, expiry is zero. The clock-skew example has one older and one slightly future signature that appear recent together but are too far apart to complete. Explain the time difference and ask both people to compare again when the older one expires.

### Human-readable comparison

These displays use different inputs. Label them distinctly. Neither changes the signed event.

* A **personal code** for looking up one profile uses SHA-256 of UTF-8 `llap.meet.v1/` followed by its ID. Each person has their own code. When reading a hexadecimal personal code, ignore spaces and hyphens.
* A **shared comparison** for consenting to a link uses SHA-256 of UTF-8 `llap.compare.v1`, one LF, then the canonical JSON object `{"epoch":[],"keys":[A,B]}` with both full IDs in ascending ASCII order and the current sorted epoch from step 4. If the epoch changes, discard the comparison and start again. Both screens show the same result. The words are stable until an ID or the epoch changes, including when someone confirms first.

Read the first 88 bits of the digest, most significant bit first, as eight consecutive unsigned 11-bit indexes. Use the two participants’ chosen language from the [ordered BIP-0039 word lists](../words/) at [revision 0920e60](https://github.com/bitcoin/bips/tree/0920e60638546bbb982dd5f2b7ad21a9f4617ea6/bip-0039). Each file has 2,048 lines, numbered from zero. Display the words numbered **1** through **8**. Keep duplicates. Changing languages keeps the indexes and clears comparison marks. For manual word input, use Unicode NFKD, lowercase, collapse whitespace and match all eight in order. Never translate words individually. The lists are used only as dictionaries. There is no mnemonic seed or checksum.

For the fallback, show the first 10 digest bytes as 20 uppercase hexadecimal digits grouped in fours. Compare the same display on both screens. This is a truncated public identifier and alone gives no authority. See the [interoperability example](comparison.json).

## Wire format

Send a single UTF-8 JSON object with exactly the following fields. All IDs, public keys, hashes, IVs, signatures and ciphertexts use unpadded base64url unless specified otherwise.

| Field | Meaning |
| --- | --- |
| v | Integer 1 |
| author | Signing public key |
| prev | Author's last accepted event ID, or null for their first profile |
| time | Nonnegative safe integer, milliseconds since Unix epoch |
| body | One strict object from the table below |
| sig | 64-byte Ed25519 signature that passes the [validity rule](#signature-validity) |

Canonicalize recursively. Sort object keys in ascending UTF-16 code unit order. Use JSON.stringify escaping and number spelling. Preserve array order. No whitespace. Do not normalize strings. Version 1 allows only fixed ASCII field names, integers, strings, booleans, null and the specified array. Extension data is an opaque string. Reject extra fields, lone UTF-16 surrogates in signed text and negative zero. Reject duplicate keys, including keys spelled with JSON escapes. The relay and transfer reader reject malformed UTF-8 and nesting beyond twelve levels.

Sign the bytes of the ASCII prefix `llap.event.v1` plus one LF byte followed by the canonical UTF-8 object without sig. The event ID is SHA-256 of the canonical signed wire object including sig. Never include the computed ID in the wire object. Verify signatures by the [rule below](#signature-validity) and all transitions on the reading client as well as the relay. The [signed examples](vectors.json) are public test records with no private material.

### Signature validity

Every reader must give the same answer for the same key, signature and message. Libraries differ on unusual inputs, so apply this rule before calling one, and to every signature in this document: events, transfers, service requests, proofs and other signed statements.

1. The public key and the first 32 signature bytes R are each a 32-byte little-endian encoding of y with the sign of x in the top bit. Reject either one when y, with the top bit cleared, is 2^255 − 19 or more, or when the 32 bytes equal one of the ten encodings below. Eight are the points whose order divides 8. Two spell x = 0 with the sign bit set.
2. Read the last 32 signature bytes as a little-endian integer S. Reject S greater than or equal to L = 2^252 + 27742317777372353535851937790883648493.
3. Let k be SHA-512 of R, the key and the message, read as a little-endian integer and reduced modulo L. Accept only if the encoding of [S]B − [k]A equals the bytes of R, where A is the decoded key and B the standard base point. Do not multiply by the cofactor. A key that is not a valid curve point fails.

```
0000000000000000000000000000000000000000000000000000000000000000
0000000000000000000000000000000000000000000000000000000000000080
0100000000000000000000000000000000000000000000000000000000000000
0100000000000000000000000000000000000000000000000000000000000080
26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05
26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc85
c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a
c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac03fa
ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f
ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff
```

Steps 1 and 2 are byte comparisons. With them in place, Chromium, Firefox, Node and OpenSSL agree on step 3 for every case in `signatures` of the [signed examples](vectors.json). Each case is a whole profile record with `name`, `valid` and `wire`. A reader passes when it accepts exactly the cases marked valid. Two cases use a key with a small-order component, which no honest key generator produces. They fix the answer where a library that multiplies by the cofactor, or that skips the reduction of k, would differ. Such a library needs its own check of the equation in step 3.

A key and signature made by an ordinary Ed25519 implementation always pass steps 1 and 2, so this rule leaves every honestly signed record valid. A new device grant must name a key that passes step 1. A stored grant of a key that fails it stays in history and can never authorize a record.

Fields below are required unless marked optional. Text lengths count UTF-16 code units. Targets are profile IDs and cannot be the author. Parent values are event IDs. The first accepted profile establishes an author. An exact duplicate event is a no-op. Each other event must extend that author's current tip.

| body.type | Other fields | Semantics |
| --- | --- | --- |
| profile | name 1–48, bio 0–240, box, kind | The only kind is person. Early records omit kind and mean person. No organization accounts. This self-declaration cannot prove who controls the key. Latest name and biography, same X25519 key |
| meet | to, epoch array of 0–2 IDs | Attest in either order |
| cut | to, block boolean | Unlink and set own block state |
| report | to, reason | Suspected bot, Spam, Harassment, Impersonation, or null to withdraw. One current report per author/subject. Require a path for new reports |
| app | namespace, data 1–4096 | Namespace matches `^[a-z][a-z0-9.-]{1,79}$`. Parse only recognized schemas and never execute downloaded code |
| device | action, grant fields or checkpoint | Primary key only. See additional signing devices below |
| mail | members, box | A direct or group message or letter. All participants must have mutual reachability when it is sent and whenever it is opened |
| dm | to, iv, cipher | Require current reachability in both directions. Reject reused IV for this sender and recipient |
| post | text 1–4000, topic 0–40, place 0–80, optional image and alt | Optional JPEG data URL ≤420,000 characters. Alt text ≤200 |
| reply | parent, text 1–2000 | All ancestors must be visible and mutually reachable when it is sent and whenever it is shown |
| vote | parent, value | Replace previous vote with −1, 0 or 1 on an available post or reply. Count it under the same condition as a reply |
| remove | parent | Original author marks a post or reply as hidden. It remains in history |

Social records are a reference application vocabulary. A graph-only client must still verify, advance and retain author heads for all event types. A signed extension namespace does not authenticate a publisher as an official representative of a domain.

### Signed replay cases

[replay.json](replay.json) is a portable test fixture, **llap-replay/1**. It contains synthetic public data. Keep each case isolated from other cases and from any real profile. Several records intentionally represent different choices by copies of the same key.

* `records` maps short names to `{id,wire}`. Compute each ID and verify each signature from the wire alone. Only the wire is a protocol record. The names A, B, C and D identify the four initial profiles and stand for their respective authors below.
* Start each case with an empty log. Replay each named wire in the given order as a historical record. The list can repeat a record. Extend the local checkpoint only on its first insertion. Use the fixture's `now` in milliseconds for the display window. If the case includes `refuse`, try that additional record. Its dependencies are missing. Reject it without changing the view or checkpoint.
* Compare the result to `expect`. This projection is specific to these examples. Represent references to records by their short names. Omit optional fields for empty sets, empty maps and false flags. Sort arrays by ASCII name except where specified below.

| Field | Meaning |
| --- | --- |
| tip | Local log checkpoint as defined under [transport](#transport), including archived and withdrawn records |
| heads | Last primary record name by profile, excluding frozen profiles |
| pair | Current A–B link, or an empty object. Optional `match` and `pending` are lists of event names in A then B order, skipping missing halves. `renewed` means a second pair completed in this epoch. `blocked` includes profile suspension. Sort `epoch` by actual event ID before substituting names |
| messages | Eligible unordered pairs of profiles for a new direct message, smaller name first, such as AB. Always include this list, even when empty |
| grants | Each device grant on an unfrozen primary stream maps to its state (`active`, `conflict` or `revoked`) and current device head in that order. The head can be the grant itself |
| frozen | Profiles suspended after a primary conflict |
| archived | Signed primary conflicts, meets for an earlier cut epoch or a blocked pair, and repeats of an envelope key |
| withdrawn | Device records outside the accepted prefix, including those on an archived grant |
| concerns | A's visible reporters about C, mapped to their individual weights. Include zero when A needs C to reach the reporter. Omit unreachable reporters and withdrawn reports |
| refused | The name of the rejected extra record, present only if `refuse` was supplied and rejected |

For a test runner, the input object has the same `format` and `now`, with each entry in `records` replaced by its wire and each case's `expect` removed. Return one JSON object with `ids` mapping record names to computed event IDs and `cases` mapping case names to the observed projections. Object property order is insignificant in these results. The wire still uses canonical JSON for signing and hashing.

## Additional signing devices

Version 1 keeps the profile signing key as the only authority for editing the profile, cutting links, blocking, account-control proofs and administering devices. Add each extra device with its own fresh Ed25519 signing key and X25519 message key. Never copy the primary private keys for enrollment. Only a v1 record can carry a device control body.

* `{type:"device",action:"grant",key,box}` binds both new public keys to this account. Neither key can be the corresponding primary key or a previously granted key on this account. Keep at most eight additional non-revoked devices. Identify the grant by its event ID.
* `{type:"device",action:"revoke",grant,keep}` stops the grant. The primary chooses an exact previously received device event ID for keep, or the grant ID to retain no events. The record and its ancestry must belong to that grant. This checkpoint, independent of wall clock, determines the accepted prefix. Discard effects of all other device events, even ones seen before the revocation. A revoked key cannot be reactivated.

A delegated wire record includes the same fields as v1 plus device (the signing public key) and grant (the grant ID). Set v to 2. Keep author equal to the profile ID. Set prev to the grant ID on first use and the device stream's last record thereafter. The signature covers `llap.event.v2`, LF and the canonical unsigned object. The ID is the digest of the complete signed wire record as before. Each device has a separate head. Never advance the primary stream for a delegated record. Version 2 permits meet, report, post, reply, vote, remove, mail and app. A well-formed signature alone proves no permission. Check the matching author, live grant, device key, operation, predecessor and body in the current graph.

If a replay shows two valid successors in one device stream, suspend that grant and remove its effects pending a primary checkpoint. Keep unrelated streams active. Once revoked, only the exact primary-selected prefix may have effects. Apply the same body validation when replaying each branch. Retain the evidence in history. A conflict on the primary still freezes the entire profile. For a vote or report on the same subject from several devices, use the greatest pair (time, event ID) in ascending numeric time and ASCII ID order, including withdrawals.

If an original key forks, identify both conflicting records on the primary stream. A first delegated record also names the grant as its predecessor and is never evidence of a primary fork. Exclude all effects of the suspended author from active indexes. A grant preserved only on the archived branch can explain historical device signatures and message recipient slots. Check the actual signed grant, author, delegated key, allowed operation and predecessor in that stream. Retain these device records without effects and never derive active permissions from the archived grant. This lets unrelated signers continue their own chains in either replay order.

When a secondary signs a transfer, use `llap/2`, include device and grant in the header, and use `llap.transfer.v2` for the signature prefix. Check the signer against the verified history and the receiver's local view. Older clients that cannot check the new shapes must stop and request an upgrade. A revocation must reach other devices before they can enforce it. It cannot retract delivered content or wipe a device.

### Pair a new device

This optional exchange works over QR, copy and paste, a file or a private channel. Keep both screens present. Someone who tricks you into approving their device can act as you. Never send a device request to a contact for ordinary linking.

1. On the new device generate fresh signing and message keys. Keep their private halves locally. Produce a request `{v:1,key,box,nonce,until,sig}` with the two public keys, a fresh random 32-byte nonce and an expiry 10 minutes from now in Unix milliseconds. Sign UTF-8 of `llap.device.v1`, LF and the canonical request without sig. Send `llap:device:1:` followed by base64url of the canonical signed request in UTF-8. Limit the complete code to 2,048 characters.
2. The original device checks the signature, fields and expiry. Reject expired requests and those over 11 minutes in the future. Both screens display the comparison of SHA-256 over UTF-8 of `llap.device.compare.v1`, LF and the canonical **signed** request. The base64url digest is the request ID. Compare the eight words on the two devices before signing a grant. Only approve a request made on a device you own.
3. Transfer a private update addressed to that exact grant from the primary, with the request ID in the header. The new device verifies it as below, checks the exact request, the primary signature and the live grant for its two keys. Both display a second comparison over `llap.device.confirm.v1`, LF and the canonical header, hashed as before. Confirm that the words match on the original screen before adopting the profile. Check expiry again and consume the request exactly once. Discard the pending secrets on cancellation. Revoke any unfinished grant on the original device.

### Direct approval return

This optional transport replaces the file handoff in step 3. Obtain explicit permission on both devices. Keep the device request, both comparisons, grant, approval bytes and confirmation rules unchanged. Never offer this as a way to link people. Closing the transport cannot revoke a grant. Display any grant that still needs removal if the user abandons setup.

1. The pending device hosts a room using the [room adapter](#room-adapter), game `llap-device`, the usual room derivation applied to the request ID and a fresh random hosting key for this request. The original checks the request, the approval’s signature and address and the current matching grant before joining. Use a secure service. It can see IP addresses, room activity and timing. Only use additional ICE services with consent.
2. Use the [live setup](#connection-setup) challenge, three ordered signals, limits and envelope rules. Use the signing prefix `llap.device.return.v1`, transcript prefix `llap.device.return.transcript.v1` and envelope context `{purpose:"device-return",v:1,request}`. Add exactly two fields to each signed signal. The field `request` is the request ID and `box` is the sender’s public message key. Use signing public keys for from, to and the signal envelope recipient. The new device uses the keys in its request. The original uses the primary keys. Check these, both nonces, prior and each signature before using a description. Pin the same peer across the exchange. The new device learns provisional primary keys from the initial knock and must check them against the verified approval and second comparison.
3. Open only negotiated data channel 0 with label `llap-device/1` and the usual readiness exchange. Never attach media, meeting, graph or live sync handlers. The original sends one uncompressed `approval` frame containing the exact private enrollment file. Use [ordered framing](#ordered-updates). The receiver verifies the file as in step 3 above and checks the primary signing and message keys against the connection. Only then may it return one uncompressed `receipt` frame with the 43-byte request ID. Disconnect on completion, error, expiry or cancellation. Reject additional frames. A receipt confirms delivery only. Wait for local confirmation of the second comparison before installing.
4. Offer the same encrypted file as a fallback until the request expires. A peer or service can delay or interrupt transfer. Anyone with the request may attempt a connection. A device that receives a file can keep it. Revocation only becomes effective as others receive the change.

### Private device updates

Use the prefix `llap:private:1:` and a canonical JSON object comprising the header fields plus box and sig. The complete file is limited to 36 MiB. Header fields are `{v:1,owner,signer,from,to,request}`. Owner is the profile key, signer is the sender’s actual signing key. From and to are distinct slots on that profile. A slot is the primary profile ID or the ID of a grant. Request is null outside enrollment. Encrypt UTF-8 JSON `{history,applicationData}` of at most 24 MiB with the envelope rules below. The context is the header with `purpose:"device"` added. Use exactly one key slot, to. History is a signed text transfer from the same profile and slot. ApplicationData is a well-formed string opaque to LLAP. Never include the vault, passphrase or long-term private keys. Only share selected app data with your own active devices.

Sign UTF-8 of `llap.private.v1`, LF and the canonical header with box added, excluding sig. Verify the outer signature, destination, envelope, inner transfer and both grants before accepting any state. For ongoing sync, check both slots in the local, incoming and reconciled histories. Reject enrollment approvals during sync. Validate private data separately in the receiving app. Apply history and app data together. The sender may omit records. Exchange an update each way for two-way sync. A device that hasn’t received a revocation can still send to the old key.

### Asynchronous device inboxes

This optional transport lets two devices on the **same profile** exchange updates at different times. Each direction holds one cumulative update. The carrier is untrusted. Neither access to the carrier nor an HTTP success grants authority. There is no enrollment through this channel. See [device-inbox.js](../protocol/device-inbox.js).

1. Check that the local keys can sign and the peer is a different active slot of the same unforked profile. Derive each directional address from X25519 between their message keys using [Web Crypto](https://www.w3.org/TR/webcrypto-2/#x25519). Apply HKDF-SHA-256 to the 32 shared bytes with salt UTF-8 `llap.device.inbox.v1` and info UTF-8 `llap.device.inbox.address.v1`, LF, canonical JSON `{owner,from,to,service}`. Use 32 output bytes in unpadded base64url as a bearer capability over HTTPS. Service is the exact configured endpoint string (1–512 UTF-16 units). Keep addresses out of URLs, logs and network records. A carrier can correlate timing, addresses and sizes. A compromised long-term message key can expose previous updates.
2. Encode `{base,events,applicationData}` as UTF-8 JSON, at most 24 MiB, then gzip it to at most 25 MiB. ApplicationData is an opaque string governed by the same restrictions as private device updates. Use an empty base or up to 128 sorted, unique signed record IDs from a previously acknowledged copy. Omit only the base and its signed predecessor chains. Include all remaining records in replay order, at most 25,000. An empty list can carry private changes alone. Before acknowledgment, a replacement must still cover all outstanding changes.
3. Use envelope context `{v:1,purpose:"device-inbox",owner,from,to}`. Create an independent random 32-byte receipt. Sign UTF-8 `llap.device.inbox.v1`, LF, and the canonical context with fields `receipt` and `digest` added. Digest is SHA-256 of the gzip bytes. Both fields use unpadded base64url. Use the sending slot's signing key. Seal the concatenated raw receipt (32 bytes), signature (64 bytes) and gzip bytes with the ordinary single-recipient envelope for slot `to`. Store only raw ephemeral key (32), salt (32), IV (12), wrapped key (40) and ciphertext including tag, in that order. Recheck authority before sending.
4. Reconstruct the context and recipient slot from local state. Check size, open the envelope and verify the signature **before** bounded decompression. Require every base record and predecessor locally or request a new full update. Replay and validate each event on a copy, reject repetitions within the claimed set and check both slots again after merging. Preserve local concurrent changes. Validate application data and commit both histories together. Only then return the receipt for that exact upload. The sender can use a matching receipt to reduce later transfers. It cannot prove honest storage on a compromised peer. Unconfirmed uploads, expired copies, missing bases and repeated deliveries must remain recoverable. Never use a carrier's order or timestamp to resolve a fork.
5. After revoking a grant, only the original may replace its outstanding upload to that retired slot with a stop notice. Use precisely the same address, signature and envelope, with gzip input limited to `{"retire":<retired slot>}` and no history or application data. An active receiving client honors this local stop only from its primary, addressed to its own current grant. Stop automated signing and unlock locally. Other participants still require a verified revocation in their own histories. An offline device may miss the notice, and neither revocation nor a notice erases copies.

### Asynchronous conversation delivery

Two people with a current message path can use the same opaque storage transport for encrypted conversation updates. Use a separate box for each ordered pair of active slots belonging to **different** people. A mailbox cannot establish a first path. Check permission in both directions before deriving an address, before sending, before opening and again on the merged copy. The sender and recipient must already know each other's slots.

Use the device inbox framing, size bounds, compression, signature checks, random receipt and conditional replacement above with these changes.

* Use salt `llap.mail.inbox.v1`, address label `llap.mail.inbox.address.v1` and fields `{from,to,service}`. Use envelope context `{v:1,purpose:"mail-inbox",from,to}` and signature label `llap.mail.inbox.v1`. The labels include the usual LF before canonical JSON.
* The closed payload is `{base,events,message}`. Include the signed public history through the selected message in replay order, omitting only known base ancestry. The last included record must be the named mail event. Keep earlier unconfirmed sends in each replacement. Never include private device state, retirement commands, drafts or historical decryption keys.
* Require the exact author and signer slot, actual recipient membership and an envelope for the exact recipient slot. Verify current paths among the entire group. Replay on a copy, check both endpoints again and open the named message before committing. A valid message may supply missing signed group links between other members. On missing base request a full prefix. Return the matching receipt only after durable storage. This confirms pickup by that device, never reading.
* Explain before use that the recipient gets a network update, including earlier public records and message metadata. The carrier sees sizes, timing, network addresses and repeat visits. Let people decline, bound polling and retries, and make queued, picked up and expired states distinct. Disabling future transfers cannot recall copies.

### One-use device locks

The optional [lock extension](../protocol/locks.js) uses signed `app` records under `llap.locks.v1`. Apply the usual unambiguous JSON and 4,096 code unit limit. Ignore unknown fields, unknown shapes and malformed records in the application view. These notices are public, including the chosen helper, target device and request. Obtain explicit consent. Never include device nicknames, login names, provider IDs, biometric data or secrets.

| Closed payload | Meaning |
| --- | --- |
| `{type:"allow",helper,epoch}` | The signing device chooses one directly linked profile for one request. Its slot is the signed device grant or the author ID for an original. The event ID is the permission. |
| `{type:"cancel",permission}` | The same slot or the owner's original signing key withdraws the permission. |
| `{type:"lock",permission}` | The chosen helper requests that the authorizing device lock and forget all quick unlock methods. |
| `{type:"lock-device",device}` | An original key asks its own active linked device to lock and forget all quick unlock methods. |
| `{type:"lock-device",device,method}` | The same original key asks for a lock and removal of one matching method only. Generate a fresh random 32-byte method ID per enrollment. Share it only in an encrypted device update before removal. |

All references encode 32 bytes as unpadded base64url. The device field is a grant event ID. The epoch is the current sorted list of zero to two cut IDs for this pair, as in a meeting. Evaluate the entire verified active history without using wall time or cross-author arrival order. Exclude withdrawn, archived and forked records. Require a current direct unblocked link, distinct owner and helper, matching cut epoch and active target. A helper's secondary signature must still have an active grant. A valid cancellation wins regardless of order. A later cut permanently expires an old permission. An unrelated account, another linked device of the owner or a mere path cannot substitute for a chosen helper. A new permission needs a new signed record.

Use the permission ID as a durable local receipt for all matching helper requests, and the request ID for each original-key instruction. Apply each once, including across restarts. Ignore a method already gone. Before showing the next state, close unlocked sessions, remove matching local wrappers and retain a passphrase recovery path. Never undo a lock when a later cancellation or cut arrives. A client may miss a request entirely if cancelled before delivery. Avoid relying on these records for urgent delivery. Offline clients, full relays and clients without this extension can miss requests.

A private device update can show that its sender knew of a request. Check the sender’s independently verified history before merging (`source` from `receiveDeviceFile`). A locally known request added during the merge gives no such evidence. Inclusion alone cannot establish that the device locked or that anyone removed the saved login.

This feature cannot establish who is holding a device, grant access, reset credentials, erase remote copies, change links or revoke keys. For a lost linked device, sign a device revocation and distribute it. A stolen original key can still impersonate its owner.

## Transport

* GET /v1/events?after=0 returns {events, next, more, previous, tip}. Use the returned integer next with the same relay only. Repeat while more is true. Replay entries in order. Keep cursors synchronized with validated state. Start at zero with a new client. A page holds at most 100 events. Start with a null checkpoint. To extend it compute base64url(SHA-256(UTF-8(“llap.log.v1” + LF + prior + LF + event ID))), substituting an empty string for null prior. The previous and tip fields must match the local checkpoint before and after this page. A mismatch indicates an inconsistent prefix and requires review. This local consistency check cannot demonstrate completeness. The reader validates a whole refresh before replacing its view. The reference reader caps each response at 1,600,000 bytes and each refresh at 25,000 records. A refresh defaults to 24 MiB across all decoded response bodies including their page envelopes. A caller may configure a positive byte budget using `sync(net, base, cursor, onEvent, {maxBytes})`. Check limits as bytes arrive and discard the staged view on failure.
* POST /v1/events accepts one wire object as application/json up to 500 KiB and returns {id}. A 400 indicates invalid input or incompatible state. Refresh and review the action before re-signing. The reference rate limit is 90 submissions per remote IP per minute. A 429 means retry later. A 409 is a stale author tip. A 413 means the request was too large. A 415 means the media type or content encoding was unsupported. A 503 means a write failed or the relay was busy. New events reach memory and subscribers only after durable storage succeeds.
* An optional CORS-exposed `LLAP-Series: 1` header on GET /v1/events advertises atomic multi-record publication. POST /v1/events?series=1 accepts a closed JSON object `{tip,events}` of at most 1,500,000 UTF-8 bytes. Tip is the exact current relay checkpoint. Events are 2–256 consecutive, fresh, independently signed wire objects from one existing signing stream (one author and one grant or its original device). Each is at most 500 KiB and has type `app`, `post`, `profile` or `remove`. Check permission for every record, validate the entire series on an isolated copy, recheck the checkpoint, access, pressure and history budget, then commit all or none. Return `{id}` for the final record. A stale tip is a 409. A missing receipt requires refreshing the verified history before deciding whether anything changed. Clients requiring atomicity must stop if support is absent. Replicas still download ordinary signed events and can observe a prefix on an incomplete transfer.
* GET /v1/updates is an event stream carrying the current log size as decimal text. Treat it as a hint and fetch the missing signed events. Public relays require no bearer token.
* A 503 with code `history-capacity` means the proposed record would exceed the operator’s current history allowance. Keep the local copy and contact the operator. Replaying a stored record can still return its receipt. The reference relay budgets 20 MiB of stored UTF-8 event JSON and 25,000 records by default. It holds back the last 5% of each, rounded down, for cut, device revoke, remove and report withdrawal. Each profile known to the relay may use an equal part of that held space and no more: the held record count divided by the number of profiles, at least one record, and the held bytes divided the same way, at least 1,024 bytes. One profile’s cuts therefore cannot use up the space another profile needs to revoke a device. These ceilings are local to the operator. They never remove an existing event or override signature checks.
* A 403 with code `author-capacity` means this profile reached its own allowance while the relay still has room. Tell the person which it is. On a public relay, a profile with no completed link to anyone in that relay’s history may store 64 records and 512 KiB by default, enough to publish a profile, confirm a meeting and share one photo. A meet may use as much again, so a profile at its allowance can still link. Cut, device revoke, remove and report withdrawal never count against an allowance. An invitation-only relay admits its members and sets no allowance unless the operator configures one. An operator can also limit every profile’s share. Allowances apply to records a client submits. Records pulled from a configured peer or loaded from the operator’s own file count against the relay’s ceilings alone. Many keys can still fill a public relay between them, so the boundary note on untrusted public traffic stands.
* Configured repeaters pull, verify and deduplicate. A relay may withhold records, serve conflicting views or fall behind. Replicas may order different authors differently. Recheck merges, revocations and conflicting keys as specified below. Use one writer per signing key, choose relay peers deliberately, and verify against more than one source for important decisions.
* Remember each upstream’s exact cursor, checkpoint and ordered record IDs, including records already received from another source. Store peer progress and newly accepted records in one transaction. On restart reconstruct the upstream view from those signed records and check the cursor and checkpoint before fetching more. Never substitute the local replica’s order for a peer’s. If a position is missing or a prefix changes, leave both histories intact and pause that source for review. A new address starts without a known prefix.
* Signed bytes may be carried by other transports, but a receiver still needs history and current policy checks. This implementation ships HTTP and server-sent events. An SMS address is neither a credential nor evidence of a path.

### Invitation-only service access

An optional service-local policy controls who can read this relay and submit signed records. All original event, visibility and graph checks still apply. An admission is neither an attestation nor a chat invitation. A service must never infer edges or identity quality from its own admission list. Treat all signed public data as redistributable by recipients. The reference implementation disables peer pulls in this mode.

Use a dedicated HTTPS origin. Plain HTTP is limited to literal loopback hosts for local tests. Require exact canonical origins, including any non-default port. Use unpadded base64url and the same closed JSON shapes, signature types and canonicalization as events. Keep invitations, sessions and operator metadata outside the signed log.

1. An operator issues an organizer invitation privately. An active organizer’s original device may issue an ordinary invitation with an authenticated `POST /v1/invitations` containing `{}`. The result is `{origin,code,until}`. The code is 32 random bytes. The reference service keeps its SHA-256 digest and a 24-hour expiry in milliseconds. At most 32 outstanding invitations are allowed per relay. A client can encode the invitation in the [fragment](https://developer.mozilla.org/en-US/docs/Web/URI/Reference/Fragment) of a trusted app URL as `llap:join:1:<base64url(UTF8(origin))>:<code>:<decimal until>`. Clear the fragment promptly. Anyone with this link can claim the invitation first. Clipboard history, the carrying app and browser history may retain copies. Show the address and sharing terms before any contact. Never put the code in query parameters, paths or logs.
2. `POST /v1/access/challenge` with `{}` returns a fresh `request={origin,nonce,until}` with a random 32-byte nonce, retained on that service for two minutes. Check the chosen origin and expiry. The client signs UTF-8 of `llap.relay.access.v1`, one LF and the canonical JSON of `{request,owner,grant,code}` using its Ed25519 signing key. The original device uses `grant:null`. A paired device uses its existing active grant ID. The invitation code is supplied only for initial admission by the original device and is otherwise null.
3. `POST /v1/access/session` sends those four fields plus `sig` as JSON. Consume the exact locally retained request once. Verify with the owner key or the signing key of that owner’s current grant. Reject inactive or conflicting credentials. Atomically redeem the unexpired code for exactly one profile. A retry for that same profile can use the same code. Refuse access on removal, including outstanding invitations issued by a removed organizer. These small control messages are limited to 4096 bytes.
4. Return `{token,until,canInvite}`. The token is a fresh 32-byte random session credential, valid for at most 15 minutes in the reference service. Follow the [Bearer header convention](https://www.rfc-editor.org/rfc/rfc6750.html#section-2.1) with TLS. Keep the credential in memory. Omit cookies and referrers. Reject redirects. Recheck the admission and the device grant on every operation, including writes at commit and active subscriptions. Reject records from another author or grant. A 401 needs a fresh login. A 403 indicates the chosen session or invitation cannot complete that operation. Do not retry as a public relay.
5. Send the header on history reads, writes and the count stream. The reference client reads the count stream with fetch to avoid putting credentials in URLs. It renews access before a scheduled expiry, opening a new stream with a fresh count. Reconnect on interruption and recheck the whole missed prefix before enabling conversation. Treat server consent, service access, an in-person meeting, a message address and a copy confirmation as separate decisions.

An invitation-only service can include an optional `LLAP-Space` response header on authenticated `GET /v1/events` and expose the header to browser readers with `Access-Control-Expose-Headers`. The value is a JSON object `{bytes,byteLimit,records,recordLimit}` within 512 UTF-8 bytes. All fields are nonnegative safe integers and limits are positive. Usage counts all stored records and the sum of their UTF-8 JSON sizes. The two limits are for ordinary writes, exclusive of space reserved for safety actions. Usage can exceed these thresholds. Numbers may be stale or incorrect. Treat an absent or malformed report as unknown and do not use it to decide whether to accept data or authorize operations.

### Service status and help

An invitation-only service can send an optional `LLAP-Service` response header on authenticated reads of `/v1/events` and `/v1/updates`. Expose it to browser readers. To announce changes without requiring another read, send a comment line beginning with the exact ASCII prefix `: llap-service ` followed by the same compact JSON and two LF bytes on the authenticated count stream. Old clients ignore comments. This does not change the log, cursor or count.

The JSON must fit in 224 UTF-8 bytes. The version 1 fields are closed.

| Field | Meaning |
| --- | --- |
| `v` | Integer 1 |
| `level` | `normal`, `busy` for paced downloads, `light` for smaller writes without new uploads or invitations, `chat` for messages and connection changes, or `safety` for safety changes alone |
| `reason` | Null for normal operation. Otherwise `disk`, `memory`, `slow`, `traffic`, `history` or `storage` |
| `lasting`, `recovering` | Booleans. Both false during normal operation. The reference marks trouble lasting after two minutes, and flags recovery while easing restrictions. |
| `days` | Null or an integer from zero to 30 estimating remaining days of ordinary history writes at the recent pace. Never a deletion date. |
| `contact` | Null or the public profile key of a volunteer on this service |
| `incident`, `seen` | Optional pair, only with a contact. A 16-digit lowercase hexadecimal reference for the current issue and a boolean acknowledgment. Neither conveys authority. |

An active organizer can use their original device and authenticated `POST /v1/contact` with `{listed:true}` to name themselves as the single volunteer. Use `{listed:false}` to withdraw. Return `{contact}`. Do not replace someone else's active listing. Only the listed volunteer's original device can post `{seen:incident}` at that same endpoint after reviewing that exact issue. Return `{seen:true}`. Include the current status header on success. Drop acknowledgments after two hours, a restart, recovery, a change of contact or cause, or increased severity. No action sends a message or creates a link. Keep all of this outside signed history.

Treat the service's account of available space, problems, volunteers and acknowledgment as advisory. A relay can lie. Ignore malformed and unsupported reports. Resolve any volunteer name locally and still require ordinary contact permissions to message anyone. Never use a status report to establish identity, alter signature checks, select a new service, share data with another host or make a payment.

The reference service uses HTTP 503 with code `relay-busy` when deferring work. Respect `Retry-After` where present. The reference reader retries a paced history GET up to twice with jitter when the interval is one second. Cancel pending reads on lock. Keep drafts and reconcile missing write receipts against verified history before retrying. Safety changes have priority but cannot be guaranteed when the host has no space, is unreachable or is refusing service.

### Optional group scan checks

An invitation-only service can advertise `LLAP-Scans: 1` on authenticated reads of `/v1/events`. Expose this header to browser clients. It lets two people already using that service see when the other screen reads their code. The service learns which devices are meeting and when. No signed record is created. Without support, keep a manual comparison available.

1. Show `llap:scan:1:SLOT:NONCE`. SLOT is the profile key or the active grant ID for this device. NONCE is a fresh random 32-byte value for this screen. Both are canonical unpadded base64url. Listen only while this code is on screen, for at most five minutes. Discard the nonce on exit.
2. After a local scan, check that the scanned slot belongs to another available, unblocked person in this group. Send an authenticated `POST /v1/scans` with exactly `{slot,nonce,tag}` as JSON, at most 4,096 bytes. Use the **scanned** slot and nonce. The tag is unpadded base64url of SHA-256 over the UTF-8 text `llap.scan.v1`, LF and the **sender’s own** displayed nonce.
3. The service derives FROM from the active session. To open authenticated update streams for the scanned device only, send the comment `: llap-scan NONCE FROM TAG` followed by two LF bytes. Skip blocked pairs, the same profile and inactive devices. Return 204 for a valid submission even if there is no recipient. Never queue, persist, count as a log entry or replay a check.
4. Ignore checks for unknown nonces. To advance automatically, require a local scan whose slot equals FROM and whose nonce gives TAG. A check is an advisory hint that can be lost or forged. Never use it to choose a person, accept a meeting or grant access. Compare words in person and require both ordinary signed meeting records.

### Optional chat alerts

An invitation-only service can offer [Web Push](https://www.rfc-editor.org/rfc/rfc8030.html) for individual conversations. Alerts are an operator and device preference. They contribute nothing to graph access, signed history or private device sync.

An authenticated `GET /v1/events` can expose a CORS-readable `LLAP-Alerts` header of at most 2,048 UTF-8 bytes. It holds JSON `{key,device,watches}`. Key is the uncompressed 65-byte P-256 public application server key. Device is null for no choices or SHA-256 of UTF-8 of the exact subscription endpoint for **this** profile and grant. Encode both using unpadded base64url. Watches is an array of at most 16 distinct `{event,until}` records. Each event is the ID of a verified mail in a selected conversation. Until is the expiry in Unix milliseconds. Ignore a malformed or absent header.

Wait for explicit per-device consent. Explain the operator can learn the device endpoint, chosen conversations and activity. Ask the browser for a [user-visible subscription](https://developer.mozilla.org/en-US/docs/Web/API/PushManager/subscribe) restricted to this application server key. Never send browser subscription encryption keys. Use an authenticated `POST /v1/alerts` with a JSON body of at most 4,096 bytes and a response in the header’s JSON format.

* `{action:"watch",event,endpoint,key}` selects the exact sorted roster of an existing active mail including this profile. Check the key, service admission, device and current paths. Keep the first event as the reference for this roster. A second selection of the same roster never extends its 90-day term. A different endpoint requires clearing earlier choices first.
* `{action:"stop",event}` removes the selected reference for this signing device. `{action:"clear"}` removes all choices for the device. Stop the browser subscription after the last choice. Locking a profile can leave explicitly selected alerts active.

Only a newly committed mail from a different profile to that exact audience can trigger an attempt. Recheck membership, devices, paths, expiry and service access before dispatch. End choices on revoked access, a lost path or expiry. Never replay alerts during a refresh, retry of an existing record or restart. A changed roster requires a fresh choice. The browser should recheck its own network and require an unlock before revealing any content.

Use [VAPID](https://www.rfc-editor.org/rfc/rfc8292.html) with an independent operator key. Send an empty HTTPS POST to a supported push service with no redirects or cookies. Include no conversation ID, message, sender, link or group name. The reference sender uses a one-hour TTL, a common inbox topic, a per-device five-minute minimum interval and no automatic retries. It drops invalid endpoints on 404 or 410. In-flight alerts can still arrive. A service could withhold an alert or send a misleading one. The device displays fixed local text and opens its own inbox only.

### Moving a network to a relay

An operator can start a new, empty, offline relay from a signed public transfer. Use locally selected settings `{root,tip}`. The root must equal the transfer’s profile sender. Verify and replay the whole transfer, check the exact ordered log checkpoint and enforce local capacity limits. Commit the ordered records together or leave the destination empty. Other relay cursors start at zero. The reference implementation exposes no HTTP operation for initializing history.

Only choose a service that is allowed to learn and serve all these records. Changing addresses never grants the new operator authority to rewrite a prefix. In an explicit first check, download and verify the chosen relay from position zero and require it to contain every local record ID. Never silently publish a local log to fill a gap. If one record is missing, stop. A longer log is insufficient. A server may still withhold later changes.

* Keep both verified orders. Replay missing records into a copy of the original local view. Check the new records and any changes to the device’s own authority. Show the address and whether the ordering differs. Recheck the local and relay checkpoints at confirmation. Save the selection, both positions and merged local history atomically.
* A common ordered prefix needs no additional state. Otherwise the reference reader stores a local position `{source,local,tip,order}`. Source is the independently selected address. Local and tip are the exact local and relay checkpoints after merging, with equal record counts. At index i, order holds the zero-based local index of the relay’s record i. Omit the trailing run of unchanged positions. The stored prefix must be a permutation of indices from zero to its length minus one.
* On restart, validate the local checkpoint and address, replay the original records in the relay’s order and verify its checkpoint too. Fetch new records only as an extension of that verified relay prefix. Append each new record to both views and advance both checkpoints together. An invalid position or rewritten source must pause synchronization. Never retry it automatically as a first visit, even if the same records are present in another order. Reconciliation can preserve different visibility for concurrent interactions.

Before resuming a disconnected copy, check the latest signed actions in its own stream and make sure no other writer holds that key. Review pending submissions, old links and device revocations. A service change cannot recall earlier copies, change other devices’ addresses or establish a global order.

## Optional live transport

Implementations can exchange history and establish calls without a shared event relay. Use an authenticated, ordered WebRTC data channel. The signaling service routes connection setup only. It can delay, deny, correlate or record requests. It sees network addresses and room traffic. An observer with a copy of the graph can calculate room codes. A peer can learn your network address. Ask before enabling this transport. Keep media capture off until a separate, explicit call action.

### Connection setup

Each endpoint is a primary ID or a device grant ID (a slot). Check both slots locally at each step. A granted slot uses its grant's signing and message keys. Require distinct active endpoints of the same owner or a current path in both directions between the owners. Never let the remote party supply the graph or an unrecognized identity for this check. Close the connection when the condition fails.

1. Host supplies a fresh random 32-byte challenge, first. Guest supplies its own independent random 32-byte nonce, second. Encode both as base64url. Use one state machine per attempt and expire it within 60 seconds. The guest knows the intended host slot in advance.
2. Exchange three signed objects, guest knock, host offer, then guest answer. Each has `{v:1,kind,from,to,first,second,prior,sdp,sig}`. Use lowercase kinds `knock`, `offer`, `answer`. From and to are slot IDs. Prior is null for the knock. Otherwise it is base64url of SHA-256 over UTF-8 of `llap.live.transcript.v1`, LF and the canonical preceding signed object. SDP is the empty string for a knock. For an offer or answer it is the complete session description including the DTLS certificate fingerprint, bounded to 49,152 code units. Sign the UTF-8 bytes of `llap.live.v1`, LF and the canonical object excluding sig.
3. Encode each canonical signed object in UTF-8 (at most 65,536 bytes). Encrypt with the envelope rules, one recipient at to and context `{purpose:"live",v:1}`. For transfer only, replace keys with its only entry's wrapped field at top level. The recipient restores the keys array with its own slot before opening. Send the base64url of the canonical resulting envelope in UTF-8. Verify every field, both nonces, sequence, prior digest, authorization and signature before proceeding. Consume each step once. Submit only the authenticated SDP to WebRTC.
4. Use an ordered reliable channel labeled `llap/1` with negotiated ID 0. Negotiate empty audio and video transceivers for later use. Once both descriptions are set and the channel opens, the host sends the text `llap-ready`. The guest waits for that confirmation before closing its signaling connection. No camera or microphone is needed for a data exchange. See the [WebRTC security architecture](https://www.rfc-editor.org/rfc/rfc8827.html) and [WebRTC specification](https://www.w3.org/TR/webrtc/).

### Room adapter

The reference adapter uses the game namespace `llap-v1`. Encode the first 60 bits of SHA-256 over UTF-8 of `llap.room.v1`, LF and the slot ID in uppercase RFC 4648 base32 without padding. This is the 12-character room address. Keep a separate fresh 32-byte base64url hosting key per device, local to the chosen service. This key only reserves the room. It has no identity authority. Use a secure WebSocket outside loopback tests.

Host sends `host llap-v1 ROOM KEY`, receives `hosting ROOM` and later `guest ID`. Guest sends `join llap-v1 ROOM` and receives `asking` or `wait REASON`. Route host packets by `invite ID PACKET` (delivered as `invite PACKET`) and guest packets by `reply PACKET` (delivered as `reply ID PACKET`). Host sends the initial challenge as `hello.FIRST`. Split each encrypted signal, at most 124,000 characters, into ordered 3,400-character pieces with a possibly shorter last piece. Each packet is `INDEX.COUNT.PIECE`, with zero-based decimal indices. Reject a size, count or order mismatch. Keep lines below 4,096 bytes. Host sends `done ID` when finished. Handle disconnects, room conflicts, capacity failures and expiry. Use ping and pong every 20 seconds on an idle socket. The adapter ignores optional service credentials by default.

For calls the application may pin a TURN endpoint on the same secure room host. The optional room greeting is `turn URL USERNAME CREDENTIAL`. The reference adapter accepts the exact configured `turn:HOST:3478` only on a secure WebSocket for that host. Require authentication and permission for the specific peer before adding it to the browser’s ICE servers. Keep temporary credentials in memory on that socket, out of logs, storage and peer messages. The relay can carry encrypted packets over UDP or TCP when a direct route fails. It sees network addresses, traffic volumes and timing. A missing greeting leaves direct connections available.

### Temporary troubleshooting channel

An optional data-only connection lets an application send a narrow diagnostic report to a helper without granting profile access. Use independent temporary identity keys at each end. Never use account or device signing keys here. A receiver shares its public address `{v:1,key,box,until}` with the sender over a channel the sender trusts. Both keys are 32 bytes. The receiver chooses an expiry at most one hour ahead. Check the clock at both ends and close on expiry, withdrawal or clock uncertainty. A browser may allow up to 60 seconds of initial clock skew, with a one-hour local cap.

Use the device return handshake with the following substitutions. The request ID is the base64url SHA-256 of UTF-8 `llap.diagnostic.address.v1`, LF and the canonical address. Use game `llap-diagnostic`, signing domain `diagnostic`, transcript domain `diagnostic.transcript`, envelope purpose `diagnostic` and negotiated data channel 0 labeled `llap-diagnostic/1`. Keep the request ID and sender box in each signal. The receiver hosts, and the sender verifies the receiver against both advertised keys. This proves control of temporary keys only. It makes no assertion about the reporter or helper’s identity.

After the normal readiness exchange, accept only application-defined, bounded diagnostic records from sender to viewer. Never attach a network history, meeting, call, command or device approval handler. Ask the sender for explicit permission, display the scope and duration, and provide an immediate stop control. The room service can see addresses and connection timing. The helper can see the information sent and may keep copies.

### Ordered updates

After connection confirmation, each packet starts with one text frame containing JSON `{v:1,type,bytes,gzip}` of at most 192 bytes. Type matches `[a-z][a-z0-9.-]{0,31}`. Bytes is the positive encoded payload size. Gzip is a boolean indicating gzip compression. Follow with contiguous binary frames of 12,000 bytes except for a potentially shorter final frame. Cap both compressed and decompressed payloads at 36 MiB. Decode fatal UTF-8. Apply stricter per-type limits. Bound queued input, apply backpressure and close on framing errors.

* `inventory` is a JSON array of up to 25,000 distinct event IDs the peer already has. This list is only a hint. Send missing events in local log order.
* `events` is a JSON array of up to 25,000 signed wire records within 24 MiB. Replay against a copy, validating each record and its dependencies. Commit atomically. Duplicates are harmless. Never assume a peer's log is complete.
* `private` carries an encrypted private device update. Only accept it between different active devices of the same profile. Applications may define other types for mutually supported features.

### Optional live save confirmations

The receiver may choose to tell a sender when this device saves a message. Default to off on every device. This is an ephemeral claim by the receiving device. It cannot establish that anyone decrypted, opened, read or kept the message. A missing confirmation says nothing about delivery. Do not publish these hints, forward them or use them to establish trust.

1. Use only the authenticated peer connection between the signing slot and a different profile's receiving slot during an ordinary live history exchange. Exclude meetings, device approvals, calls without history exchange and same-profile sync. Never combine this with the invitation or signaling service.
2. Wait until new `mail` events from this connection have been checked and stored durably. Consider only active, available mail signed by this exact peer slot. Require the receiving profile in the roster and its actual slot in the envelope. Check both slots are current, every member can still converse and the receiver has opted in. Repeat these checks immediately before sending.
3. On demand the receiver opens one additional in-band WebRTC data channel labeled `llap-saved/1` with empty protocol, ordered and reliable. Each direction uses its own channel. A message on this channel consists of only the 43 ASCII characters of one canonical event ID in a text frame. Omit other fields and framing. Never send opening, reading or playback activity. Keep at most the latest 64 eligible IDs pending and skip hints if 2,752 bytes are already buffered.
4. The original sender accepts at most one such incoming channel. Only recognize a matching ID among the last 64 addressed mail records actually offered to that slot on this connection. Consume each at most once. Check both current slots, the author's actual signing key, envelope address, membership, active record and current group paths again. Attribute a confirmation to the peer owner from the authenticated connection. Count a profile once even if multiple devices reply.
5. Clear connection state on disconnect. Close an unexpected or malformed optional channel independently of the normal exchange. Unsupported peers can close this channel. Never send a public fallback or hold up messages waiting for a confirmation.

### In-person meetings

This optional flow introduces two people without a prior path. Each uses an original device or a currently authorized linked device. It has a separate signaling domain and a single data-only channel. Never attach the normal synchronization, private-device, media or messaging handlers to a meeting. Use a separate local random 32-byte hosting key. Keep it private to the device and selected service. A stable room can be correlated by that service.

1. Create an invitation `{v:1,slot,box,name,room,nonce,expires,sig}`. Slot is the original profile key. Box and name come from the current profile. Room is base64url of SHA-256 of UTF-8 of `llap.encounter.room.v1`, LF and the base64url hosting key. Nonce is a fresh 32-byte random value. Expires is five minutes from creation in Unix milliseconds. Sign the canonical object without sig using the original key and the prefix `llap.encounter.invite.v1` followed by LF. Use `llap:meet:1:` plus base64url of canonical signed UTF-8 JSON. Check the signature, closed shape, name, local block status, known public keys and expiry. Reject a ticket over 1,400 decoded bytes or expiring more than seven minutes in the future.
2. Each device can host while waiting for a scan. Use game `llap-meet` and the usual room derivation on the ticket’s room field. The scanner joins. For simultaneous scans of the same pair, prefer the connection dialed by the lower slot in bytewise ASCII order. Freeze the chosen peer and close all other attempts. A participant can see the other’s public name, keys and network address before comparison.
3. Use the live challenge and knock/offer/answer order with closed records `{v:1,kind,first,second,prior,invite,to,cut,sdp,sig}`. Invite is the complete sender ticket, to is the recipient’s invitation nonce, and cut is the sender’s latest cut ID toward this peer or null. Pin each ticket and cut for all steps. Use the signing prefix `llap.encounter.signal.v1` and transcript prefix `llap.encounter.transcript.v1`, each followed by LF. Encrypt each signal for the recipient slot and box with envelope context `{purpose:"encounter",v:1}`. Check each signature and transcript as for live setup. The session ID is the final transcript digest. Use negotiated ID 0, label `llap-meet/1` and the same readiness exchange. Omit all media transceivers.
4. Epoch is the sorted list of non-null cut IDs from the two sides. Compare the standard eight word positions from SHA-256 of UTF-8 of `llap.encounter.compare.v1`, LF and canonical `{session,epoch}`. Each person independently checks the words and agrees in person to link and exchange the full public history. Only then send an `accept` frame containing `{v:1,from,to,session,sig}` signed with prefix `llap.encounter.accept.v1` and LF. Here from and to are original profile keys. Verify the peer’s signature, identities and session ID. A scan, a matching name, a connected channel or a single approval is insufficient.
5. After both approvals, exchange inventories if [history reuse](#reusing-meeting-history) was negotiated. Send one `history` frame containing a signed transfer (v1 for an original device). Check the sender, profile, name, box, both heads, active status and exact epoch on a trial merge. Fail closed on a changed head, block, expired invitation or cancellation. Append and durably store an ordinary fresh signed meet on this merged graph. Send that single signed event in a `meet` frame. Require the peer’s corresponding signed meet to continue their transferred head in the same epoch. Recheck the path before saving the returned graph. Send a `saved` frame containing the session ID after local persistence. Distinguish local success from receipt on both screens. An interrupted exchange may require an ordinary update to finish.

**Reciprocal scanning.** Each screen can show its own ticket while listening for the other one. The first reader dials. After checking the incoming knock, the host can indicate that the other device has its code. Keep the host scanner open. If the host reads a code, verify it and require the exact same signed ticket as the incoming peer, even if another code refers to the same person. If both screens dial, keep the single channel chosen in step 2.

A host can wait to send `llap-ready` until it checks the return code or the user explicitly chooses to continue with one code. Keep the normal connection deadlines during setup. Once the authenticated data channel is open, limit this wait to the earlier ticket expiry and at most five minutes. Recheck eligibility before continuing. Close on cancellation or expiry. Readiness lets the pair compare words. It cannot prove a camera was used. Neither scan substitutes for the two signed approvals in step 4.

**Linked devices.** Either side independently uses the following variant when signing with a linked device. Older readers can decline v2 and offer a file exchange. Never substitute the original profile key for the signing device.

* Use `llap:meet:2:` and the closed ticket `{v:2,slot,box,name,room,nonce,expires,grant,sig}` in step 1. The prefix version must match the object. The grant is the full signed v1 device grant event without its computed ID. Verify the original signature and ordinary event shape, a non-null predecessor, a grant time no more than two minutes ahead and a signing key distinct from the owner. Require slot equal to the computed grant ID and box equal to the granted box. The grant author identifies the person, whose display name is checked against the transfer. The QR reveals the signed grant, including its time and previous event ID. All size and expiry limits still apply.
* To keep v2 readable by phone cameras, encode the QR and text forms as `llap:meet:2:` followed by exactly eleven fields separated by literal periods in this order. Use `author.prev.time.key.box.grantSig.room.nonce.expires.name.ticketSig`. The first six fields come from the grant, with key and box taken from its body. Both times are nonnegative safe integers in decimal without signs or leading zeroes. All other fields are unpadded base64url, including the exact UTF-8 bytes of the display name. Reconstruct the grant as `{v:1,author,prev,time,body:{type:"device",action:"grant",key,box},sig:grantSig}`, compute its normal ID for slot, then reconstruct the v2 ticket with the same box. Check both signatures on the canonical objects. Only the display encoding is compact. Signaling carries the complete ticket.
* Use the granted signing key for the invitation, signaling and acceptance with the same domain prefixes as above. The enclosing signal and acceptance formats remain v1. The complete ticket in the transcript binds the grant, device, owner and session. Address encrypted signals and transfer receipts to the device slot. Use the original profile identities for the two acceptance fields, cuts, blocks, epochs and link targets. Reject two devices of the same person.
* Check the local signing permission and any known remote permission before dialing, at each signaling and approval step, before sharing history and at each save. Reject known removals, conflicts, blocked pairs and inconsistent grants. A grant that could extend an unfamiliar or incomplete history can support a comparison only. Never insert a grant into the log from a ticket. Until updates arrive a peer may be unaware of a removal.
* Require the signed `llap/2` transfer from that exact owner, signing key and grant. Verify the full chain and active permission in both the transfer and trial merge. For both participants pin the owner head and the selected signing stream head at transfer. Each linked device appends a v2 meet to its own stream. Accept a peer meet only from the pinned key and slot, continuing its transferred head, after saving the local meet. Recheck the owner and device heads, permissions and epoch. A separate device of the same person cannot finish the comparison.

**Optional phone-camera link.** Append a literal `#` and the entire signed invitation text to a fixed HTTPS application URL, e.g. `https://example.org/#llap:meet:1:…`. Use at most 384 ASCII characters for the application address, without credentials, query or fragment. The complete text is at most 2,048 characters. Local testing can use HTTP on `localhost`, `127.0.0.1` or `[::1]`. An in-app scanner extracts the ticket without opening the address. The address is outside the signature and confers no authority. A browser client should remove the fragment from its address bar immediately, check the signed ticket locally, ask the user before joining the room and retain the manual option. Scanning with a phone camera opens a website, so check the app address before entering credentials. A camera or browser may keep a copy.

The consent records and invitations never belong in the graph. A malicious or careless participant may copy data, misrepresent a meeting or give others the invitation. In-person comparison matters. Block and path changes apply only once received. Always offer a file or text alternative for devices without a camera or a working direct route.

### Reusing meeting history

This optional extension saves bandwidth when two screens already hold some of the same signed records. It also works when those records arrived in different orders. A first meeting between disjoint histories can cost a little more.

1. To offer reuse, include the session-level SDP line `a=llap-reuse:1` with CRLF before the first media section. Use the exact descriptions covered by the signed encounter transcript, including in a nearby introduction. Both offer and answer must contain the line. Otherwise follow the original exchange with no inventory and all records inline.
2. Only after both signed acceptances, each side sends one `have` frame. Its UTF-8 JSON array lists distinct event IDs in local order, up to 25,000 entries and 1,200,000 bytes before optional gzip. Freeze that list and retain those records through this meeting. Each index is meaningful only to this exchange. Send no private state or identifiers from outside the history being shared.
3. On receipt, validate the array. Construct the ordinary signed transfer for the complete history in sender order. In its events array an entry may be replaced with a zero-based integer index into the recipient’s list if the exact ID matches. Keep the signed record count, order, sender, device and log checkpoint unchanged. Send the result as the single `history` frame. Hints only affect encoding.
4. Resolve references using only the snapshot advertised by this receiver. Reject repeated indices, non-integers, negative or out-of-range indices, and transfers exceeding the normal 24 MiB limit in either compressed-reference or expanded JSON form. Independently verify and replay the complete ordered transfer into an empty graph. Apply all ordinary meeting checks before saving. On failure stop the meeting. Never fill gaps from an unrelated history or accept partial results. Standalone transfers, backups and ordinary unnegotiated meetings do not support indices.

### Nearby introduction without a room service

Two screens can exchange WebRTC setup by scanning a code each. This optional transport changes neither the signed history nor the conditions for a meeting or a device grant. It works on a shared network that allows peers to communicate. A hotspot can provide that network. An address in a code is visible to anyone able to read the screen. A code can be copied across the internet, so a successful connection alone does not establish physical proximity.

1. Use a new peer connection without ICE servers, media, or further candidate messages. Create a negotiated ordered reliable channel with ID 0. Use label `llap-near/1` for meetings or `llap-device/1` for approvals. Collect UDP host candidates for the local description. Use a single application media section for WebRTC data and a SHA-256 certificate fingerprint. Limit SDP to 8,192 printable ASCII characters including CRLF line endings and 1–16 candidates. Never include graph data or a service address.
2. Sign the closed object `{v:1,purpose,from,box,ref,reply,sdp}` with prefix `llap.nearby.v1` and LF using the screen's signing key. From and box are the signing and encryption public keys. Reply is null for an offer, or base64url of SHA-256 of the exact UTF-8 offer code, including prefix, for an answer. Use `llap:near:1:` followed by unpadded base64url of gzip of the signed canonical UTF-8 JSON with sig. Limit the complete code to 2,200 characters, expanded data to 12,288 bytes and ref to 2,048 characters. Use an alternative transport if the description cannot fit. Validate bounds, purpose, keys, binding, expiry and signature before applying remote descriptions. Reject unexpected answers and changes of peer. Close unused channels on cancellation, expiry and failure.
3. For purpose `meet`, ref is the sender's signed meeting code. Check both public keys against the ticket, using the signing key in the grant for a linked device. Apply normal invitation availability checks. A screen scanning an offer displays its answer and keeps reading. When offers cross, both answer and only the lower ticket slot in ASCII order applies the other's answer to its own offer. Keep only the winning connection.
4. Over that provisional channel the offerer sends a fresh encounter challenge. Use the encrypted meeting knock, offer and answer as three successive text messages, starting with the answering screen's knock. Bind both tickets and require exact equality of the offer and answer SDP strings with the descriptions exchanged visually. After verifying the answer the offerer sends the literal text `ready`. Continue with the normal session word check and both signed acceptances before sharing any public history. Do not import a partial history, truncate signed events or grant a path based on the introduction.
5. For purpose `approve`, the new device offers with its complete signed device request as ref. Require the matching request keys. The original device answers after its usual verification and grant, using base64url of SHA-256 of the UTF-8 request code as ref. Only accept a response to the current pending offer. The receiver installs its frame reader and sends the literal text `ready`. Recheck the request and active grant and use the existing one-approval and one-receipt exchange. Check the original keys against the signed encrypted approval and its replayed profile. Require the usual final word comparison before installation. The QR codes confer no access to the encrypted file.

### Calls

A call is temporary. Send control packets as JSON in the `call` frame type, capped at 2,048 UTF-8 bytes. Never put them in public history. The transport authenticates only its immediate peer. Do not relay a join under someone else’s name.

* The host chooses an exact device for each of two to eight distinct profiles including its own slot. Sort slots in ascending ASCII order. Require all slots active and every profile to have a current path to every other. The invitation is `{v:1,kind:"invite",id,host,slots,nonce,video}`. Host is the sending slot. Nonce is a fresh random 32-byte base64url value. Video is a boolean indicating the requested mode. ID is base64url of SHA-256 over UTF-8 of `llap.call.v1`, LF and canonical `{host,slots,nonce,video}`. Show participants before accepting. Ignore duplicate invitations and expire unanswered calls.
* After a local user accepts, send `{v:1,kind:"join",id,mic,video}` to the other participants over one authenticated channel per pair. The booleans describe the local microphone and camera. A host replies with its own join on acceptance. An invitee can answer with voice alone. A peer that received a join before accepting may ignore it. Respond to a first valid join even if a join was already sent. Never treat another person’s message as consent on behalf of the user.
* Attach local media to an endpoint only after local consent and a direct join from that exact endpoint for that call ID. Use the same schema with kind `state` for changes to mic or video flags. This status carries no permission. A participant declining or leaving sends `{v:1,kind:"decline",id}` or `{v:1,kind:"leave",id}`. Stop media on departure, loss of authorization, lock or channel failure. A change of audience requires a fresh invitation.

## View and reporting policy

Run breadth-first search from the viewer, excluding anyone who blocks them or whom they block. A mutual edge counts once. A DM is admitted only when both searches succeed. A client must also filter old conversations against the current view. Copies already delivered are beyond recall.

To assess a report, remove the subject and search again. Include only reporters reachable in the original view. Give zero weight to reporters reachable only through the subject. Give the viewer and direct links weight 1, two hops 1/2, three 1/4 and so on. Group by first step on the selected shortest path, count only the maximum in each group and sum the maxima. Equal-distance paths follow ascending ASCII key order at each branch. The score is a review aid. It is neither a probability nor proof of independent witnesses. Branches can rejoin, honest groups can share a bridge and cooperating accounts can create multiple paths. Silence carries no positive vote.

Remove one intermediary at a time to identify accounts on every path to a subject. Ask about fragile links and offer rechecks. The social client suggests a check after 90 days. No expiry, automatic guilt or transitive punishment follows. A forged accusation can itself be abuse.

### Separate paths to reporters

For a second measure, group current reports by subject and reason. Require the subject to be in the viewer’s network. Exclude the viewer’s own report. Remove the subject, frozen keys and profiles blocked in either direction relative to the viewer. Count paths to distinct remaining reporters with no shared vertex except the viewer. This measures routing options. The reporters can still be wrong, colluding or controlled by one person.

Use a unit-capacity edge between the entry and exit of every remaining vertex except the viewer. Give ordinary adjacency arcs capacity greater than the reporting limit. Start at the viewer’s exit. Stop at each reporter’s exit and connect it to a common sink. A path through another reporter can be shortened to end at that reporter. Find a maximum flow by augmenting along residual paths, allowing previous choices to change. The reference stops after finding one more route than requested. If the result is truncated, give a lower bound and omit the cut. Otherwise, the vertices with reachable entry but unreachable exit in the final residual graph form a minimum set whose removal separates the viewer from all these reporters. Other valid minimum sets can exist.

The routes show how the viewer could reach separate reporters. A shared intermediary is a dependency worth checking in person. Reports never change graph membership, and connectivity alone cannot establish independent testimony. Optional display preferences are private to each reader.

An optional preview can identify existing contacts whose direct link would add a separate route. Include all vertices the viewer can currently reach, then remove the subject and incident edges. Keep the disconnected components in this calculation. After an exact maximum flow, search backwards from the sink over residual edges. A new first step into a vertex can increase the flow precisely when its entry can still reach the sink. The added link contributes at most one because a path through its endpoint consumes that vertex. Omit the viewer, subject, direct neighbors and unavailable profiles. With a truncated count, make no recommendation. For a selected candidate, add a temporary source edge and augment once to show a complete possible set of paths. Never install this edge or use a prediction to authorize an interaction.

### First-link alternatives and change previews

To describe the consequences of losing one direct link, start with the current viewer’s reachable graph. Remove the viewer and find its remaining connected components. Count the viewer’s original direct neighbors in each. If a component has two or more, any one **direct link from the viewer** can disappear without costing the viewer access to anyone in that component. With one neighbor, losing that link disconnects the whole component. A new mutual link to a second member would add another way in. This measure says nothing about losing an intermediary or several links at once.

For a private preview of a specific cut, remove the undirected edge on a temporary graph and set only the viewer’s block flag as requested. Preserve any reciprocal block. Compare reachable profiles before and after. Check conversation eligibility from every member’s viewpoint on both graphs. The viewer can still reach a person whose path back is missing. Do not publish a prediction, substitute it for a verified event or treat it as permission to communicate. A replica with different information may see different results.

## Restricted items

The optional [sharing module](../protocol/sharing.js) lets an application send a signed object to a snapshot of a person's network. It uses ordinary version 1 or 2 `app` events. Relays and readers that know nothing about the extension can carry these events. It grants no links, messaging rights or identity claims. Public objects use the application's existing public format.

### Readers

Always include the author. The rule is one of `self`, `direct`, `two`, `three`, `network`, or a nonempty ascending list of distinct other profile IDs. Use shortest current distances from the author of at most 0, 1, 2, 3 or any finite number of links respectively. Include only people with a path back. Reject an explicit selection if anyone is ineligible. Add every active receiving slot for every selected person. Refuse to exceed 72 slots, including the author's own devices. Show the selection before signing and check the exact people and slots again at publication. Never truncate or fall back to public.

This is a snapshot. New links and devices receive no earlier keys automatically. A reader must have a current path both ways to the author or be the author, and must be one of the original recipients. An authorized device can share a retained key for one item with another active device of that same profile through an approved encrypted device transfer. Retiring or replacing an item, cutting a path and revoking a device cannot destroy keys, plaintext or old histories held by others. Applications must explain this limitation. The claimed distance rule cannot prove what the sender's graph looked like.

### Encoding

Use namespace `llap.share.v1`. The base fields are `app` (an application namespace following the same syntax as an app event), `item` (32 random bytes in base64url, unchanged across revisions), and `revision` (integer 1 through 10^12, starting at 1 and incremented for each change). For an update check the current event ID before signing. An item is scoped to its author and app. Its signed public metadata exposes these fields, event time, approximate size, the issuing device and all wrapped slot IDs.

Use a fresh [envelope](#envelopes) for each revision. The context is `{purpose:"llap.share.v1", app, item, revision, author, slot}` with slot equal to the issuing grant ID or the original author's ID. The UTF-8 plaintext is at most 448 KiB, a closed JSON object `{rule, members, value}`. Members are the sorted distinct profile IDs including the author. Value is an application object. Require a primary slot for each member, no other recipient beyond these profiles and their devices, and a slot for the issuer. Check the explicit list or self rule against membership. Validate the application's own schema before using any decrypted value.

Concatenate the envelope's base64url cipher, a literal dot and the compact JSON array of key wraps in slot order. While more than 3,200 characters remain, emit the first up to 4,096 as raw `data` of an `llap.share.part.v1` event and consume them. Emit the final `llap.share.v1` event with JSON data containing the base fields plus `salt`, `iv`, `ephemeral`, `parts` (the count, 0 through 152), and `tail` (the remaining string, possibly empty). All records must fit the usual 4,096 character cap. A reader walks exactly that many immediate signed predecessors in the same author's same issuing stream. Require active part records, each full except possibly the one immediately before the final event. Reverse those pieces, append the tail and check the envelope. Only the final signature publishes the item. Unfinished pieces have no independent meaning.

To withdraw, sign a new revision with just the base fields plus `closed:true`. Among structurally valid active records for each author, app and item, choose the greatest revision, favor withdrawal at equal revisions, then choose the lexicographically greater event ID. Apply this rule **before** attempting decryption so an excluded reader never falls back to an earlier revision. Ignore closed, malformed, unreadable or unknown content. Keep decrypted views separate from signed history and public exports.

## Relationships and shared cards

The optional [bonds module](../protocol/bonds.js) uses the `llap.bonds.v1` namespace inside signed `app` records. It associates people with each other or with one named object. All signers are people. A card never becomes an identity, a link, a recipient, a trust signal or permission to message. Compatible readers can ignore the entire extension.

Use closed JSON objects with the usual 4,096 UTF-16 code unit limit on the serialized data. Ignore unrecognized or malformed records. IDs use unpadded base64url for 32 bytes. Names, roles and descriptions use well-formed Unicode with no surrounding whitespace, C0 controls, DEL, U+0085, U+2028–202E or U+2066–2069. A name has 1–64 UTF-16 code units, a role 1–40, and a description 0–240. Render these as text.

| Data | Effect |
| --- | --- |
| `{type:"card",kind,name,about,role}` | A named pet or community. Kind is `pet` or `community`. The author is the creator and first participant. The event ID is the stable card ID. |
| `{type:"offer",to,epoch,digest,box}` | Encrypted invitation from the author to one other person with a current two-way path. Epoch is the sorted list of zero to two current cut IDs for the pair. |
| `{type:"accept",offer,nonce,bond}` | The invited person publishes the exact agreed terms. The offer field is the invitation event ID. |
| `{type:"end",offer}` | Either endpoint ends an invitation or withdraws an accepted association. |
| `{type:"archive",card}` | The creator removes a card and its memberships from current displays. |

The bond is either `{kind:"relationship",fromRole,toRole}` or `{kind:"member",card,role}`. For a relationship the recipient sees the sender as fromRole, and the sender sees the recipient as toRole. A membership specifies an existing card ID and the invited person's role. Only the creator can invite a member. Each card is immutable so a different name cannot silently inherit existing approvals.

### Private invitation and public agreement

1. Check the sender’s signing authority, paths in both directions, blocks and cut epoch. Review the two profiles’ exact receiving devices. Generate a fresh random 32-byte nonce and encode it as an ID. Keep it private until acceptance.
2. The digest is SHA-256 over the UTF-8 bytes of `llap.bond.v1` followed by a single LF and canonical JSON of `{from,to,epoch,nonce,bond}`, encoded as an ID. Here from is the profile author, including for a linked device. Canonicalize `{nonce,bond}`, encode as UTF-8 and right-pad with ASCII spaces to exactly 512 bytes.
3. Use the regular [envelope](../protocol/envelope.js) with context `{purpose:"llap.bonds.v1",from,to,epoch,digest}` for both original keys and all active linked devices of the two people, at most 18 slots. Require both original slots and exactly 528 ciphertext bytes including the tag. Recheck the reviewed device list, paths and epoch before sending. The participants, slots and timing are visible. A participant can disclose the terms early.
4. Open the envelope with its bound context, parse the padded plaintext, check every field and recompute the digest. Check card ownership for a membership. Show both profile labels or the precise card, role and publication audience. On explicit agreement the recipient signs an acceptance revealing the nonce and bond. Other readers check the commitment without decrypting the invitation. A different author or changed terms cannot supply a valid acceptance.
5. Resolve references across the whole active signed history independent of arrival order. Ignore archived, withdrawn and forked events. A valid end or archive wins regardless of order. A new offer requires new consent. Hide associations if the cut epoch has changed, the parties block one another, or either is outside the viewer’s network. Allow either endpoint to withdraw even after losing the path. The log can retain earlier statements.

Show pending requests only to their endpoints. Use the invitation ID to distinguish relationships, and count each person only once on a card. For repeated accepted memberships show the role from the lexicographically first surviving invitation ID in ASCII order. Keep all surviving IDs accessible for withdrawal. Recheck the exact audience before starting any conversation. Never add a new member to an old conversation automatically or pass along its history.

### Restricted agreements

The optional [agreements module](../protocol/agreements.js) uses the same relationship and membership terms as public bonds. Applications must keep this flow separate from public acceptance. An invitation, withdrawal or approval supplies no new path, contact permission or signing authority.

1. Choose the exact audience, including both participants. Use the [restricted item](#restricted-items) app identifier `llap.agreements.v1` for an intent addressed only to the two participants. Its value is `{type:"intent", nonce, bond, members, slots}`. Nonce is 32 fresh random bytes in base64url. Members and slots are sorted, distinct lists of the future readers and their active devices.
2. In the same signing stream immediately follow the intent with an ordinary app record in namespace `llap.agreements.v1` carrying `{type:"offer", to, epoch, digest}`. Epoch is the current pair of cut references as for a public bond. Digest is base64url SHA-256 over UTF-8 `llap.agreement.v1`, a newline and canonical `{from,to,epoch,nonce,bond,members,slots}`. From is the signing profile. The offer ID identifies this proposal. Observers see the two profiles and timing.
3. The recipient opens the intent, checks the offer and commitment and reviews both labels and all proposed readers. If the same people and devices are still reachable, accepting creates a separate restricted item under the same app identifier with value `{type:"approval",offer,nonce,bond}` addressed to exactly those members and slots. A changed list needs a fresh invitation. Neither party publishes the opening in plaintext.
4. Resolve references across active events. Show a relationship only if the inviter signed the commitment, its preceding intent is current, the invitee signed an approval and the digest matches the approval's opening, membership and actual envelope slots. At equal valid approvals use the smallest event ID. Check the epoch and mutual paths. A viewer must have paths to both people. A membership also requires a visible card owned by the inviter. Either participant can withdraw with `{type:"end",offer}` in the same ordinary app namespace. A withdrawal dominates all approvals. Earlier recipients can retain what they read.

## Consensus extension

Consensus describes agreement visible from one profile. It never establishes truth, grants a capability, or imposes a penalty. A client can ignore this entire extension. A conforming participant uses signed `app` events with namespace `llap.consensus.v1` and a JSON object in data. Apply the same unambiguous parsing and length rules as for other records. Ignore unknown and invalid shapes. The entire serialized data string must fit 4,096 UTF-16 code units.

| type | Other fields | Meaning |
| --- | --- | --- |
| claim | text, optional source and target | Standalone proposition or one tied to an event |
| point | parent, relation, text, optional source | A child of a claim, criterion, current report or another point. The relation is support, challenge, alternative or steelman |
| axis | target, text (1–120) | One criterion to evaluate independently, such as preserving the speaker's tone |
| stance | point, position, revision | Position is agree, unsure, disagree or null to withdraw. Revision is a positive safe integer |
| withdraw | point | The author withdraws the text of a claim, point or axis. Children remain readable. Use a report withdrawal for a report |

Text is 1–1,400 units unless a narrower range is specified. A source is a citation of 1–400 units. Treat both as plain text. An ID in parent, point or target references the full signed event. A target may be a post, reply or other application's event. Check its availability and ancestry. The application must also apply its own policy to that object, including withdrawals. Root each current report at the report event ID, outside general claim lists. A replaced or withdrawn report retires that review tree. Never treat an agreement with a report as another report.

Build the tree from active events with mutual paths to the viewer. Respect local hides and mutes. Resolve by ID across arrival orders. A child or response needs current mutual reachability to its parent or assessed point and to the root author. Ignore detached points. For each point and signing profile use the greatest revision, breaking ties by greatest ASCII event ID. A change increments that profile's previous revision, starting at one. Ignore self-assessments by a point's author. For an axis, exclude the target author instead. Retain later withdrawals. A retracted point has no current tally. Never roll a child's rating into its parent. The strength of a counterargument and the truth of the original proposition are separate judgments.

### Interpreting agreement

Show raw counts by position, including uncertainty and the viewer. Omit the viewer from the weighted result. As in reporting, remove a report's subject from path searches throughout that review tree. Count responses with no remaining route in the raw breakdown only. Give the closest respondents at one hop weight 1 and halve the weight for each additional hop. Use the deterministic first link from the shortest path. For each first link take the maximum weight for each of the three positions separately. If these maxima are A, U, D, distribute a total of max(A,U,D) in proportion to A, U, D. Sum across first links. Agreement is the fraction of total distributed weight assigned to agree, including uncertainty in the denominator. Show no percentage when the denominator is zero. Show the number of contributing first links with every percentage.

For example, four people two hops away through one friend agree and one direct contact disagrees. The agreeing group together has weight 0.5 and the direct contact has weight 1. The raw count is 4 to 1 and weighted agreement is one third. Distance and first links are design choices. People may share a source, coordinate responses or know less than someone further away. Silence adds no evidence. Always offer the competing arguments and an explanation of what counted. Beware of confirmation bias when choosing local display filters.

## Community translation extension

Use the namespace `llap.translations.v1`. The source is always a specific public post, reply, claim or argument identified by its signed event ID. Exclude reports, review threads about reports, private messages and missing, hidden or withdrawn originals. Only use events in the viewer's current graph. Require mutual paths between viewer and contributors, between contributors and original author, and between a reviewer and the translator. Check post ancestors. Recompute on changes to links, blocks, active versions, mutes and withdrawals.

| type | Other fields | Meaning |
| --- | --- | --- |
| request | target, language, active, revision | Express or cancel demand for this exact language and original |
| version | target, language, text (1–3,500), optional note (1–240) | One proposed translation. Preserve the original alongside it |
| thanks | version, active, revision | A reader other than the translator marks a specific translation helpful, or takes back that mark |
| withdraw | version | Only the translator can retire a version. Hide the associated evaluations with it |

Use the same JSON, field, length and revision rules as the consensus extension. Here active is a boolean. For requests apply the revision separately per author, original and language. For thanks apply it per author and version. The author can publish alternatives. Treat every version as a distinct work for review and never transfer votes between versions. Requests stay active until the requester cancels them. A request and its language are public records. Publishing a version never requires a request.

Language uses a [BCP 47](https://www.w3.org/International/articles/language-tags/) subset of at most 63 ASCII characters. Send the canonical form from [Intl.getCanonicalLocales](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Intl/getCanonicalLocales) with a 2–3 letter lowercase language, optional title-case four-letter script, optional uppercase two-letter or three-digit region, then optional lowercase variants (5–8 alphanumerics or one digit and three alphanumerics). Separate subtags with hyphens. Omit extensions and private preferences. Group by the exact wire string. A language tag is a contributor assertion and cannot establish fluency.

Each criterion is a consensus axis naming one version ID. People can suggest new criteria, argue about them and assess each one separately. There is no fixed list or universal translation score. If showing credit, count distinct original and language pairs with at least one current thanks from another visible profile for one of that translator's active versions. Credit does not unlock any privilege or increase a reviewer's weight.

## Shared lists

The optional `llap.tools.v1` namespace carries small tools such as a lending list. Use the following closed JSON shapes inside signed `app` data (at most 4,096 UTF-16 code units). Treat strings as text only. A definition cannot supply markup, code, destinations or permission to read other data. A reader chooses whether to use or pin a list. Never ask for secrets or automatically submit anything.

| Type | Other fields |
| --- | --- |
| list | title, purpose, fields |
| entry | tool, answers, revision |
| close | tool |

Text is nonempty, well-formed, unchanged by ECMAScript trim, with no U+0000–001F, U+007F, U+202A–202E or U+2066–2069. Title and purpose have limits of 60 and 240 UTF-16 units respectively. Fields is an ordered array of 1–6 objects containing exactly label (up to 48 units) and options. Labels are distinct. Options is an empty array for a short text field or an array of 2–8 distinct strings of at most 32 units each. Compare exact strings without case folding or normalization.

Tool always names the signed list event ID. Fields are immutable. Reusing a template creates an independent list with no inherited entries. Answers is an array containing one string per field in order, up to 240 units each, matching a listed option exactly where present. Null withdraws the entire entry. Revision is a positive safe integer. Start at 1 and increment the latest revision per profile and list, including withdrawals.

Consider only active events from reachable authors. Resolve definitions before entries regardless of receipt order. Omit invalid shapes, missing definitions, entries whose author and creator block one another and lists closed by their creator. Other people cannot close a list. Take the greatest valid revision per profile and list. On a tie prefer a withdrawal, then the greater ASCII event ID. Apply personal filters after revision selection so a hidden entry cannot revive its predecessor. Allow someone to issue a withdrawal referencing their own prior contribution even if the list becomes unavailable. Closing or withdrawing changes current views only. A public replica can retain all history.

## Message protection

### Current messages and letters

An immutable roster is an array of 2–8 distinct profile IDs including the author, sorted by ascending ASCII code. Always require paths from each member to every other member, both when sending and when displaying messages. Re-evaluate on any graph change. A roster change starts a separate conversation. Keep quoted replies in the same conversation. The signed mail body contains type, members and box. The context is the object `{purpose:"mail",author,members}`. Everyone who receives the public log can see who is speaking, when, the roster, which devices were addressed and approximate sizes.

Plaintext is a JSON object, UTF-8, at most 256 KiB. A short message uses mode `message` and text of 1–2,000 units. A letter uses mode `letter`, subject of 1–150 units and text of 1–64,000 units. Messages, letters, photos and voice notes support an optional reply event ID. A group of three or more may include a group name of 1–64 units in group. Names, subjects and photo descriptions exclude ASCII controls and bidirectional override and isolate controls. Parse unambiguously, validate fields again after opening and display text fields as plain text.

### Message reactions

Send a signed mail to exactly the original conversation roster. Encrypt a closed JSON record with `mode` set to `reaction`, the original message ID in `target`, a boolean `active` and exactly one of `emoji` or `sticker`. Set active to true to add the choice or false to remove just that choice. The current count is the number of distinct profiles with it active, across all their devices.

* `emoji` holds a Unicode emoji or short label. Compare the exact NFC string. Labels and sticker names contain 1–32 UTF-16 code units of well-formed Unicode with no leading or trailing ECMAScript whitespace. Exclude U+0000–001F, 007F–009F, 2028–202E and 2066–2069. Require at least one code point outside general categories C, Z and M.
* To introduce a picture, set active to true and `sticker` to an object with exactly `name`, `edge` (integer 16–64), `frames` (integer 1–24), `ms` (integer 100–5000 for the whole sequence) and `pixels`. Each frame is a square of edge pixels per side. Encode consecutive equally timed frames in row-major order from top left, four bytes per pixel (straight RGBA, sRGB). Encode the gzip stream of those bytes as unpadded base64url, at most 65536 compressed bytes. Limit inflation to exactly edge × edge × 4 × frames bytes. Omit metadata, avoid playing motion indefinitely and honor reduced motion. A malformed image must never initiate a fetch.
* To join, remove or reuse that sticker, send its introducing mail event ID as the `sticker` string. Resolve only an authenticated introduction in this same roster, never a chain of references. Each introduction has a distinct ID even when names match. Offer custom choices for reuse only within that roster while at least one use remains active. Removal does not erase signed history or copies already received.

Append ASCII spaces to compact UTF-8 JSON to reach 512 bytes before encryption for both additions and removals. For a picture introduction choose the first of 4096, 16384, 32768, 65536 or 90112 bytes that fits the base64url character count plus 512. The envelope still reveals the roster, time and padded size. Authenticate, validate and check the size before using a choice. Older readers may show an unsupported entry.

Resolve after merging, independently of arrival order. For each original, profile and choice, use the greatest signed time, breaking ties by greater ASCII event ID. Require active records, current paths, the viewer in the roster and a readable ordinary message with exactly that roster (including older direct messages). Ignore inaccessible references and control targets. Reactions do not add conversation bubbles, mark messages read or change the group name.

Early single-choice readers sent precisely `mode`, `target` and `emoji`, padded to 128 bytes. Treat the latest such record per original and profile as clearing all earlier choices by that profile and selecting only its emoji, or none for null. Later individual updates still apply. The original allowed strings are

    ❤️ 👍 😂 😮 😢 🙏 🔥 🎉 👏 💯 😍 🥰 😆 🥹 🤣 😭 🤔 😅 😬 😡 👀 😎 🙂 🫡 🫶 💪 👎 🤝 ✅ ❌ 🙌 🥳 💔 🤯 🤗 🖖

### Optional seen receipts

A participant may send a signed mail with the same roster as the messages displayed. Encrypt exactly `{"mode":"seen","targets":[...]}`. Use 1–40 distinct message event IDs in ascending ASCII order. Append ASCII spaces to the compact UTF-8 JSON to reach 128 bytes for 1–2 IDs, 512 for 3–10 or 2048 for 11–40. Validate the size and shape after authenticated opening. The envelope still reveals participants, time and padded length. Older readers may show an unsupported entry.

Count each active receipt author once per target across all devices. Resolve after merging, independently of arrival order. Only apply to an active, readable message from another profile with exactly the same roster. Ignore reactions and receipts as targets. Never infer earlier messages from these IDs or send acknowledgments of receipts. Receipts do not create conversation entries, unread counts or changes of title. A receipt is a claim by a device that the message appeared in the conversation. It implies delivery, but cannot prove attention, comprehension or media playback. Absence of a receipt proves nothing.

### Optional friend requests

Two people already able to exchange mail can privately agree that they know each other. Use a two-person signed mail envelope with exactly one of the following encrypted JSON forms, padded with ASCII spaces to 512 UTF-8 bytes.

* `{"mode":"friend","action":"ask","epoch":[]}` names the current pair epoch (zero to two latest cut IDs in ascending ASCII order).
* `{"mode":"friend","action":"accept","target":"…"}` names the other person's exact request event ID.
* `{"mode":"friend","action":"end","targets":["…"]}` closes 1–10 distinct request IDs in ascending ASCII order. Either participant can cancel, decline or end. Repeat for larger sets.

Resolve active authenticated records after merging. Require an identical pair, current epoch and messaging eligibility. An end wins over every acceptance of that request, regardless of arrival order. A new request needs fresh acceptance. Group outstanding requests by peer. Even simultaneous requests require explicit acceptance. Hide these records from conversation bubbles and read receipts. Their contents are encrypted, but mail metadata remains visible. A missing path suspends access. A cut between participants invalidates old requests even after unblocking.

This agreement never changes links, routes, report weights, authority over devices or permission to message. An app may include accepted friends alongside direct links in an explicitly named audience, resolving it to a concrete recipient list before encrypting. Existing publications retain their original recipients.

### Photos and short voice notes

These optional modes use the same mail envelope. The required fields are mode, text, mime, data and exactly one of alt or duration. Text is a caption or transcript of 0–2,000 units. Data is the actual media encoded as canonical unpadded base64url. Require 12–172,032 decoded bytes. The attachment and all of these fields go **inside** the encrypted envelope. The signed roster, device list, time and overall size remain public. A reader that lacks a mode can still carry the event unchanged.

* Mode `photo` requires mime `image/jpeg` and alt, a nonblank description of 1–200 units. The bytes begin with `FF D8 FF` and end with `FF D9`.
* Mode `voice` requires duration, an integer of 1–30,000 milliseconds, and one of three audio containers. For `audio/webm` require `1A 45 DF A3` at byte zero. For `audio/ogg` require ASCII `OggS` at zero. For `audio/mp4` require ASCII `ftyp` at offset four. Omit codec parameters from mime.

Container markers and the sender’s time estimate do not validate a media stream or bound decoding cost. Re-encode photos before sending to omit the original metadata. Use a trusted local decoder only on request, never autoplay or load a remote URL, support text alongside the media and explain when playback is unavailable. Cancel capture when leaving the recorder. Refuse to send on unexpected recipient changes until the sender reviews them. Keep unsent media out of ordinary draft sync.

### Temporary media on an invitation-only service

This optional extension keeps file bytes outside the replicated log. Support is advertised on authenticated `GET /v1/events` with a CORS-exposed `LLAP-Media` header. Its value is a JSON object `{bytes,byteLimit,days}` of at most 512 UTF-8 bytes. The counts are current encrypted file bytes and a separate positive limit. Use nonnegative safe integers and a storage period of 1–365 whole days. Estimates can be stale. If absent or invalid, offer only the original inline format for new files.

1. Check the original media rules and recipient list. Explain the storage period and ask the sender to choose. A service can lose a file sooner. A recipient, operator or backup can keep copies longer.
2. Replace `data` in the inner photo or voice object with `file`, exactly `{v:1,service,days,bytes,iv,key}`. Here `bytes` is the decoded original length. `service` is SHA-256 of UTF-8 `llap.media.service.v1`, LF and the exact origin already selected for this relay. It is a binding, never a download address. Generate a fresh random 32-byte file key and 12-byte IV for every file. Encode the hash, key, IV and ciphertext with unpadded base64url.
3. Encrypt the original file bytes once using [AES-256-GCM](https://www.rfc-editor.org/rfc/rfc5116.html#section-5.2), appending the 16-byte authentication tag. Use [additional authenticated data](https://developer.mozilla.org/en-US/docs/Web/API/AesGcmParams) of UTF-8 `llap.media.v1`, LF and canonical JSON `{author,members,mime,service,days,bytes}`. Use the sorted roster including the sender. Keep the whole file reference and description **inside** encrypted mail. Perform ordinary checks, sealing and signing. The outer signed event format is unchanged.
4. Submit one authenticated `POST /v1/media` with JSON `{event,days,cipher}`, where event is the signed wire record. Apply ordinary write checks, the event request size limit, the advertised term and the separate space limit. Accept encrypted files of 28–172,048 bytes. Commit both or neither. A receipt has the usual `{id}` shape. Repeating an identical accepted upload may return that receipt while the file is available. A retry cannot replace the file, add one to an earlier record or extend its lifetime. A `503` with code `media-capacity` means the service could not fit this file. Never silently switch storage modes.
5. Only on explicit request, open and check the mail and compare the service binding to the selected origin. For that exact service send authenticated `POST /v1/media/read` with JSON `{id}` using the signed event ID. Send no key or filename. Check active access for this profile and device, membership in the exact conversation, current paths, event status and expiry. The service returns JSON `{cipher}` or `404` for an unavailable file. Readers enforce size bounds, verify the authentication tag, recheck eligibility after the request and repeat the inline container checks before decoding. Later devices still need a key for that particular message.

The service learns which events have files, sizes, terms and which devices request them. It cannot validate the file contents or the inner reference. A mismatch can leave an unreadable file. Count days from the service’s acceptance time in 86,400-second intervals. Expiry ends service access to the file. Descriptions and keys stay in the signed encrypted history. Backing up, copying or moving that history carries no separate file bytes. A client that does not understand the extension can carry the signed record unchanged.

### Reviewing receiving devices

Keep a view of the exact recipient slots while someone reviews a message. For an original device the slot and signing key are the owner’s profile ID. The box is the immutable public message key in that profile. For an additional device use its grant event ID as the slot, with the signing key and box in that grant. Include only active grants and available owners. Re-evaluate mutual paths and compare sorted slots immediately before preparing a message, again after encryption and before signing or committing. If anything changed, return control to the sender with the text intact. Never silently address a subset to resolve a disagreement.

An app can compare the latest addressed slots with the last signed mail the sender sent to that roster. Show additions and removals separately. A new device can read new mail addressed to it. Another authorized device may separately share individual earlier message keys. A removal cannot erase earlier copies.

For **device words**, use SHA-256 of UTF-8 `llap.device.compare.v1`, LF and the canonical JSON object `{owner,slot,key,box}` with all four full IDs. Render the same eight numbered positions or hexadecimal fallback as for a [human-readable comparison](#human-readable-comparison). See the device entry in [comparison.json](comparison.json). A new grant produces a different comparison. A display name does not affect these words. Label them separately from personal words and meeting words. The binding is public and can be copied. Matching displays alone confer no authority, proof of possession or evidence that no other device holds a copy.

### Envelopes

Use standard [Web Crypto](https://www.w3.org/TR/WebCryptoAPI/) operations. This experimental combination requires independent review. Domain labels below mean UTF-8 of the literal label, one LF, and the canonical JSON value. Binary fields are unpadded base64url. Generate fresh keys and randomness for every envelope.

1. Generate an ephemeral X25519 key pair, random 32-byte salt, random 12-byte iv and a random AES-256-GCM content key. Set ephemeral to the raw public key. Form header `{context,ephemeral,salt,iv}`.
2. Include one slot per recipient key. For a new mail record use every member's primary ID with its profile box key, plus every active grant ID with its device box key. Sort unique slots by ASCII. A new record must use the exact current set. Replaying an older message requires all primary slots and only known grants of roster members, including the sender's grant if delegated. Refuse a new record that reuses one of its author's envelope public keys. Historical records by one author that share an envelope key can arrive from two of that author's signing streams, each valid alone. They are one message. Keep the record with the smallest ASCII event ID among those not withdrawn by a device checkpoint or conflict, archive the others, and decide again whenever a revocation or conflict changes which records are withdrawn. Never fail a merge or a refresh for this. Every copy then keeps the same record whichever arrived first.
3. For each slot compute X25519 with the ephemeral private key and that recipient's message public key. Use the resulting 32 bytes as HKDF-SHA-256 input, the envelope salt and the label `llap.wrap.v1` with `{header,slot}` as info. Derive a 256-bit AES-KW key. Use [AES key wrap](https://www.rfc-editor.org/rfc/rfc3394) on the raw content key. Each item of keys is `{slot,wrapped}` with 40 wrapped bytes.
4. Encrypt the plaintext with the content key, iv and 128-bit authentication tag. Use the label `llap.envelope.v1` with `{context,ephemeral,salt,iv,keys}` as additional authenticated data. The box is `{ephemeral,salt,iv,keys,cipher}`. Append the authentication tag to the ciphertext in cipher. Authenticate the enclosing signed record and current permission before use.
5. Recipients use their own slot, private message key and ephemeral public key to derive the same wrapping key, unwrap and authenticate the message. A missing slot means that device was absent when the message was sealed. An already-authorized device can explicitly deliver a historical content key to another device of that same profile inside an authenticated encrypted transfer. Never send those keys as public events.

The profile and device message keys are long-lived. Compromise of one may expose all messages addressed to it. Revocation only stops future addressing once received by a sender. Offline or dishonest senders can retain stale keys. Participants can share their own copies.

### Legacy direct messages

Apply X25519 using the sender and receiver message keys. Derive an AES-256-GCM key with HKDF-SHA-256, 32 zero salt bytes and UTF-8 info `llap.dm.v1/AUTHOR/RECIPIENT` with the two literal IDs substituted. Use a fresh random 12-byte IV, UTF-8 plaintext, no extra authenticated data, and append the 16-byte tag to the ciphertext. Sign the enclosing event as usual. Browser and Node use Web Crypto. See [RFC 7748](https://www.rfc-editor.org/rfc/rfc7748), [RFC 8032](https://www.rfc-editor.org/rfc/rfc8032) and [AES-GCM parameters](https://developer.mozilla.org/en-US/docs/Web/API/AesGcmParams).

This pilot uses static message keys. It lacks forward secrecy, post-compromise recovery, key rotation and metadata hiding. A stolen key or malicious web client may expose past messages and enable impersonation. Serve a trusted client over HTTPS. A compromised device calls for a new profile and fresh links. A backup restores the same authority and does not revoke the original.

## Encrypted delivery through another channel

For a private carrier file, start from an existing group of 2–8 people with paths between every pair. The group includes the sender. Obtain consent to share all signed public history with the other members. A full transfer lets them check individual events and their ancestors. It includes link history, public reports, and encrypted mail with public addresses. It excludes the device’s secret keys, drafts and private settings. Avoid carriers that truncate, rewrite or publicly post a file.

1. Create an ordinary signed transfer at a single log tip. Make a receipt with exactly `{v:1,sender,slot,tip,members,sig}`. Sender is the same profile, slot is its primary key or sending device grant, and members is the exact roster in ascending ASCII order. The same signing device signs UTF-8 of `llap.delivery.v1`, LF and canonical receipt without sig.
2. Gzip the UTF-8 JSON object `{receipt,transfer}` with no other fields. Limit the raw transfer to 24 MiB, raw object to 24 MiB plus 4,096 bytes and compressed bytes to 25 MiB.
3. Seal those bytes with the mail envelope rules using context `{purpose:"delivery",v:1}`. Use all active slots for every other member and no sender slots, at most 63. Abort if the log changed during preparation. Write the ASCII prefix `llap:delivery:1:` followed by the canonical JSON envelope, up to 35 MiB. A text file can carry these bytes. The carrier can observe recipient slot IDs, timing and size.
4. Require an active, addressed recipient. Authenticate and open the envelope before bounded decompression. Check the receipt, corresponding transfer signature, device authority, roster, slot set, log tip and every event. Require a different sender, the receiver in the roster and paths between every pair on both replicas. Reject a known revoked or conflicting sending device. Stage a normal merge, recheck permissions and do not open a conversation after loss of a path. The transfer itself creates no special membership or permission. Reopening a file never repeats an event.

This method uses the same key material as mail, with a separate context. It has the same limitations around key compromise, retained copies and incomplete revocation information. A share dialog opening gives no assurance of delivery or reading.

### Compact encrypted updates

For a repeat exchange, a device can omit the predecessors of records each recipient has already supplied. A group still shares public history, including encrypted mail addresses. Require the same consent as for a full file. A compact file needs previously verified records on every receiving device. It cannot introduce people, recover a signing key or establish a claim that a sender’s history is complete.

1. After verifying a full update from one device, remember up to 128 of its terminal event IDs for that slot locally. A terminal record is one that no record in the set names as `prev`. Choose a subset if necessary. A missing hint increases the amount of data to send. Never infer receipt by any other device belonging to the person.
2. For every current recipient slot walk `prev` back from the remembered IDs in your verified local log. Include each starting ID. Follow no other fields. Intersect the sets across all recipient slots. Represent the intersection by its terminal IDs, retaining at most 128, sorted in ascending ASCII order without duplicates, as `base`. Recompute the omitted set from this base. If a slot has no common history, a sending device’s grant is absent from the common history or a record needed for a hint is missing, use a full file.
3. Put all other wire records in original local log order in `events`, with between 1 and 25,000 entries. Compute `digest` as unpadded base64url SHA-256 of UTF-8 of `llap.changes.events.v1`, LF and the canonical JSON array of their event IDs in that order. The receipt has exactly `{v:1,sender,slot,members,targets,base,digest,sig}`. The sender, slot and members follow the full-file rules. Targets is the complete sorted list of 1–63 recipient slots. Sign UTF-8 of `llap.changes.v1`, LF and the canonical receipt excluding sig.
4. Gzip the UTF-8 JSON object `{receipt,events}` and seal for exactly those slots with context `{purpose:"changes",v:1}`. Use the full-file size limits and prefix the canonical envelope with `llap:changes:1:`. Abort preparation if the local log changes.
5. Require a current addressed recipient, another sender, both in the roster, a currently authorized sending slot, mutual paths between all members and an exact match between envelope slots, targets and current recipient slots. Authenticate, bound decompression, check the receipt signature and expand the base against the receiver’s verified log. If any record is absent, ask for a full file. Never add a record on the strength of a hint.
6. Replay every included wire record on a temporary copy, preserving independent local changes. A record already held can be replayed. Reject duplicates within the file, overlaps with the base, missing dependencies, changed order or digest mismatch. Recheck the sending key, recipient slots, authority, paths and unchanged local tip. Commit atomically. On success, the base closure plus the signed list of changes can inform the next hint for that sending slot. Never include unrelated local records in this hint.

Hints can become stale as devices lose data, change or restore backups. Keep them private, bounded and disposable. Ordinary encrypted delivery remains the fallback. Both formats rely on the available graph and cannot detect withheld records or guarantee delivery.

## Writer pages

This optional format lets a reader follow one person without any path, contact list or relay. Use the v1 JSON, integer, text, key and signature conventions. A page is a closed object of at most 2 MiB of UTF-8 JSON. Its only fields are

* `format` is `llap.author/1`.
* `author` is the person's original public signing key.
* `profile` contains only `kind` (`person`), `name` and `bio` with the same constraints as a v1 profile.
* `issued` is a nonnegative safe integer in Unix milliseconds. Reject a time more than two minutes in the future.
* `posts` is an ordered array of zero to twenty records each containing exactly `source`, `time`, `body` and `id`. The source is the 32-byte ID of a selected post, unique within the edition. The time is an event timestamp no later than `issued`. The body must be a v1 post body. Compute the detached ID as base64url of SHA-256 over UTF-8 of `llap.author.post.v1`, LF, and canonical JSON of `{author,source,time,body}`. Verify every ID. Never use a writer's unverified source reference as a local bookmark key.
* `sig` is the original key's Ed25519 signature over UTF-8 of `llap.author.v1`, LF, and canonical JSON of the entire object except `sig`.

The author chooses their own active top-level posts, including work from authorized devices, and signs this edition separately. The page makes a new assertion about the material. The reader has no proof that a source event exists, that the name is genuine, that this is the latest edition, or that a single human controls the key. Compare the key through an independent channel. A compact text form is `llap:author:1:` followed by unpadded base64url of gzip-compressed JSON. Bound compressed and decompressed input separately to 2 MiB.

Pin the chosen public key. A later edition from that key replaces the entire selection. Refuse a changed signing key, earlier time, or different edition with the same time. An identical edition is a no-op. An empty selection removes all posts from this view. Old copies can survive elsewhere. Display these posts as outside the network. Never insert a page in the event log, infer other authors or links from it, or grant replies, votes, conversations or device privileges. A URL is a transport choice made locally by the reader. Opening an external URL discloses a request to its operator.

## Third-party check

A relying service keeps a single-use request {v:1, origin, nonce, until} in its own session. Use a canonical HTTPS origin, 32 random bytes for nonce and a five-minute deadline. After explicit consent, sign `llap.membership.v1`, LF and canonical {request,id}. Return {request,id,sig} privately. The service checks the original request, expiration, signature and single-use state, then queries its own fresh graph from its chosen root. Never trust a claimant-supplied path. The copied origin string alone cannot establish who requested the signature.

### Local connection policy

The relying service chooses a starting profile `root`, a minimum path count `minimum` (1–16, default 1) and an optional time window `days` (1–3650, default null). These settings stay on the relying side. They add no fields to the signed request or proof. Pin the starting key independently of the applicant.

1. Verify the single-use proof. Obtain the relying service’s own current signed network. Check the deadline again after refreshing. Reject an unavailable, inconsistent or expired check. The example performs one action per request.
2. Exclude the starting key itself, unavailable profiles and anyone excluded by the starting profile’s block rules. Work only within its reachable network of active two-way links.
3. If a window is set, keep a link if the later signed time in its latest completed confirmation is at least `now - days * 86400000` in milliseconds. Use the verifier’s current time and the normal event validation rules. A pending check-in cannot refresh the date. Recompute paths on this temporary view. Filtering never cuts a link or alters message permissions.
4. Count paths from the starting key to the signing profile that have no **intermediate** profile in common. Count a direct edge only once. A common intermediary carrying many apparently different paths contributes at most one. Require the configured minimum. Return only the action result to the requester.

In the JavaScript reference, `connectionPaths(net, root, id, {since, limit})` lists up to `limit` paths (default 4, maximum 16). The optional inclusive `since` is a Unix millisecond timestamp. The result includes `more`, the original shortest distance `hops` and the filtered distance `qualifyingHops`. A missing route has a null distance. `evaluateConnection(net, id, policy)` is a local preview. `connectionCheck(origin, policy)` combines a fresh account proof with the rule. Pass a current network or a loader function as the second argument to `check(proof, source)`. A loader runs only after signature verification.

Several keys can belong to the same person, several people can coordinate, clocks can be wrong, and a source can hide revocations. A new participant may have few paths. These rules measure the structure and reported recency of one copy. They provide no universal personhood judgment. Offer a human review for people left out.

### Using a fixed copy for a local check

A service willing to miss subsequent changes can use a complete [signed transfer](#browser-transfers-and-replica-reconciliation) from its own starting profile for a limited time. This is an operator decision. The applicant never selects the file, deadline, starting key or checkpoint.

Keep the file outside the web root. Independently provision the server with local settings `{root,tip,until}`. The root is the chosen full profile key, tip is the exact log checkpoint and until is an absolute Unix millisecond deadline selected by the operator. These settings add no new wire data or signature. Never infer the deadline from the file modification time, the time of a restart or a claimed event time.

1. Check that the deadline is still in the future. Reveal to the person that the decision uses a fixed copy and when the server will stop using it. Keep keys, paths, history and the checkpoint off the response.
2. After checking the single-use account proof, read the file again and check the complete signed transfer. Its sender must be the selected root and its verified log checkpoint must exactly match the selected tip. Reusing an earlier verification is valid only on byte-for-byte identical input. Stop on any mismatch, missing file, unreadable data or expired deadline.
3. Check both deadlines again and apply the normal connection rule to that copy. A later link, block, device removal or signing conflict can be missing. Keep the window short. To update the network, replace the file and settings together and discard outstanding attempts. To stop using this copy, remove it or stop the service.

The deadline limits use by a cooperating service. It cannot recall files or establish that any record is current. Choose a live source for actions where a missed change is unacceptable.

### Browser approval

This optional transport carries exactly the same request and response. The verifier retains its challenge in the session where the user initiated the check. Both sites must use canonical HTTPS origins and top-level windows. Use exact [postMessage target origins and source checks](https://developer.mozilla.org/en-US/docs/Web/API/Window/postMessage). Do not use wildcard destinations. Accept only browser-delivered messages from the expected peer window and origin. Accept one exchange per window.

1. From a user action, the relying site opens the chosen provider’s `/verify.html#` followed by the percent-encoded requester origin. The fragment is only a routing hint. Keep the returned window reference. The provider remembers its opener, removes the fragment and sends `{type:"llap.ready.v1"}` to that origin.
2. The requester verifies the sender, window and exact shape and sends `{type:"llap.request.v1",request}` to the provider. The provider checks that the browser-supplied origin, fragment origin and origin field in the request all agree. Validate the request and expiry. No account details go in the URL.
3. Show the requester origin and what will leave the device. Require a separate explicit approval for this request on the active original device. On approval send `{type:"llap.response.v1",proof}` back only to the original requesting window and origin. Otherwise send only `{type:"llap.cancel.v1"}` or close without a response.
4. Verify the received proof against the retained challenge and a current graph. Discard the session on success, cancellation or expiration. Window restrictions can prevent a channel. Manual proofs need an independent origin check.

The public profile key is stable and can be correlated across sites. A website can mislead people about the purpose of a request. A valid proof establishes key control for this challenge only. It grants no permission to publish, message, inspect private state or assume that the key belongs to a particular human.

## Restoring a signing key

A backup can be authentic and out of date. Keep the restored copy read-only while gathering recent signed history. A still-active device should receive its own grant for concurrent use. A copy of a backup shares the same signing chain and cannot serve as a second independent device.

Compare the same profile key and device slot in two independently verified replicas. A primary head is the last v1 event in that chain. A secondary head starts at its grant and advances on its v2 chain. Treat a missing chain as unknown. Check for a suspended profile, revoked grant or device conflict first. Equal heads mean the copies agree for that key only. If the other head is an ancestor of the local one, the other copy is older. If the local head is its ancestor, the other copy is newer. Two distinct heads without a shared line of descent indicate a conflict. Wall clocks, log length and a matching display name cannot establish ancestry.

Apply the normal verified merge, recheck authority and retain conflict evidence. Before resuming publication, confirm that no other copy of this signing key remains in use and that the last known actions are present. No peer can guarantee complete history. A compromised or missing primary key cannot be revoked by restoring its backup. Use a fresh profile and repeat in-person checks if the key is unsafe.

## Boundaries

The append-only log is public. Membership, revocations, all historical profile versions, reports, interactions, timestamps and ciphertext are enumerable even across disconnected components. The network filter is an application policy. A custom client can read public posts directly. Anyone can model arbitrary bytes as data outside the DM feature. No protocol can force unrelated services to obey its rules.

The reference implementation verifies the full log on clients and servers. Invitation-only relays can load sealed mail payloads from disk on demand. Every client still needs the full signed history. This is a small-network experiment. Do not accept untrusted public traffic before addressing storage exhaustion, moderation, history privacy, response limits, peer equivocation, key recovery, denial of service and independent implementation review. [Douceur's Sybil attack analysis](https://www.microsoft.com/en-us/research/publication/the-sybil-attack/) explains why multiple keys alone cannot establish distinct people.


## Browser transfers and replica reconciliation

An LLAP transfer is a JSON object with a signed header and records. All keys below are top-level.

| Key | Value |
| --- | --- |
| format | llap/1 |
| sender | A signing public key with a profile in this transfer |
| tip | Digest of the complete ordered history as defined under Transport |
| records | Number of events, 1–25,000 |
| signature | Ed25519 over UTF-8 of `llap.transfer.v1`, LF and the canonical object containing only the four header fields above |
| events | Array of signed wire objects in the order of the sender's log |

Files carry plain JSON. Text and QR transfers use `llap:transfer:1:` followed by base64url of gzipped UTF-8 JSON. The reader caps inflated transfers at 24 MiB. Transfer only to people who should receive a copy of the entire public log, including past records and encrypted message envelopes. Private identity keys never belong in a transfer. A signature authenticates the sending key's snapshot. It does not establish that the snapshot is recent, complete, or true.

Validate the container signature and record count. Independently verify and replay every event into a fresh graph. Reject missing ancestors, duplicate records, wrong senders, altered tips and unsupported formats. Merge only missing records in the order supplied into a staged copy. Keep local records the other party lacks. A failed import must leave the previous view intact. Measure the staged copy before committing: if the local history still fits in one transfer (24 MiB and 25,000 records) and the result would not, refuse the import whole and say why. Otherwise a file from anyone could leave a browser-only profile unable to export, back up or complete an in-person meeting, all of which send one transfer. A copy that was already too large keeps importing as before. A view of a relay is never sent as a transfer and is exempt. Use a conditional durable write against the previous local tip before publishing the new view. Relay pulls also stage the complete batch before a single SQLite transaction.

Fresh submissions use `Network.ingest(wire, true)`. `Network.replay` is for historical streams. Both verify the same signatures. What a replica shows must follow from the set of records it holds, never from the order in which they arrived. A file, a relay or a peer can choose that order.

Path requirements therefore apply to new records only. A relay or a signing client refuses a new report, message, reply or vote whose author lacks the required path. A historical record of those types keeps its place whatever the graph looked like when it arrived, and every view checks the current graph instead:

* Count a report only from a reporter the viewer reaches, as described under [view and reporting policy](#view-and-reporting-policy).
* Open a message only while every roster member reaches every other.
* Show a reply or a vote only while its author and the author of every ancestor reach each other, and no ancestor is removed, withdrawn or frozen. The reference check is `Network.shows(event)`.

Archive only what the records alone show can never take effect: a meet signed for an earlier cut epoch or for a blocked pair, a signed primary conflict, and a repeated envelope key as described under [envelopes](#envelopes). Preserve the signed bytes so that author's chain continues. Do not deliver archived messages or show archived content. Applications iterate `activeEvents()` and still check current paths.

Readers before this rule archived a report, message, reply or vote that arrived ahead of its path, for good. A copy written by one of them needs no conversion. It replays its stored records under this rule and shows them when the current graph allows. Checkpoints cover record IDs only and do not change.

Within one pair and cut epoch, process confirmations in ascending order by signed time then ASCII event ID. A new statement replaces the same side's unmatched half. Consume both sides once when their times differ by less than ten minutes. Clear the pending halves and check-in history when either side cuts. Two valid signatures by the same author over different successors of a known predecessor, including two genesis profiles, are evidence of a fork. On historic import, quarantine that author, retain the evidence and stop trusting or routing through that key. Do not choose the newest timestamp to resolve it. A stale online submission returns 409 instead of publishing a fork. Never let a record referring to another user's predecessor suspend that other user.

### Multi-part QR updates

Use this optional transport when a text update is too dense for one scan. A device displaying codes exposes the same data as sending the full text. Ask the sender before sharing, keep a file option for older clients and large updates, and allow pausing or stepping through the codes by hand.

1. Start with the complete, unmodified text `llap:KIND:1:…` of a public transfer (`transfer`), encrypted conversation (`delivery` or `changes`) or encrypted device update or approval (`private`). Never put a backup, a device key or a meeting invitation in these codes.
2. Encode the text as UTF-8. Split the resulting 337 to 43,008 bytes into 336-byte pieces, with the last piece between 1 and 336 bytes. Compute DIGEST as unpadded base64url of SHA-256 over the full UTF-8 byte string.
3. Display one QR code per piece with ASCII contents `llap:qr:1:KIND:DIGEST:INDEX:COUNT:PIECE`. INDEX runs from 1 to COUNT. Both are decimal without leading zeros. COUNT is 2 to 128. PIECE is canonical unpadded base64url of the bytes of this piece. A code has at most 520 characters.
4. Accept only kinds expected in the current screen. Pin one kind, digest and count on the first valid code. Accept the pieces in any order. Ignore exact duplicates. Reject a different set or a conflicting piece without replacing the current set. Keep one bounded collection in memory. Clear it on cancellation, leaving the screen or five minutes after the first code. Repeats do not extend that time.
5. Only on receiving every piece, concatenate their bytes in order, check the digest, decode strict UTF-8 without stripping a byte order mark and check the complete prefix against KIND. Discard a failed set. The digest only groups pieces. Pass the assembled text through the original sender, signature, authorization, expiry, decryption and replay checks for that kind before accepting anything. Scanning codes never signs a link or approves a device.

Framing example only. The ASCII text `llap:transfer:1:` followed by 321 uppercase A characters has 337 bytes. Its final code is `llap:qr:1:transfer:YHfPTfSwQbdwoPP0cXfp37ORPB_h80JH1UJZEDx0w9w:2:2:QQ`. This example exercises the framing only. It contains no signed history.

## Permission to use the specification

The LLAP specification and accompanying public test vectors are dedicated to the public domain under [CC0 1.0 Universal](CC0-1.0.txt). You can write an independent implementation, translate these documents and use the fixtures without obtaining permission. CC0 includes a fallback license where the waiver is ineffective. It does not grant patent or trademark rights.

The reference software has its own [Mozilla Public License 2.0](https://www.mozilla.org/MPL/2.0/). The conformance tests are software. The public example data they consume is CC0.
