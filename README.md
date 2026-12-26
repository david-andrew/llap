# 🖖 LLAP

**An open protocol for turning in-person meetings into two-way links.**

LLAP stands for Local Link Attestation Protocol. Each participant starts a network with a single public key. When two people meet, they compare eight words and each signs a statement. An app can then answer “How am I connected to this person?” without asking a global identity provider.

Two signatures establish that the keys made those statements. People can lie, automate an account, share devices, or own many keys. A path alone is weak evidence of personhood. Anyone can start an independent graph and choose their own starting point.

**Experimental v1 draft.** For small, consenting test groups with disposable identities. The relay log is public, including past links, reports and message metadata. Read the [protocol and limitations](docs/protocol.md) before using it. The design has not had an independent security review.

## Implementations

The [JavaScript modules](protocol/) handle signing, verification, replay and transport. A separate [pure Dewy reader](dewy/) reproduces comparison words, canonical record bytes, event IDs, log checkpoints, link status, paths, circles, group eligibility, required intermediaries and report weights from checked inputs. It can also [check separate paths and link age](dewy/#check-separate-routes) for a local decision. The optional interoperability test compares the two implementations. The [wire specification](docs/protocol.md) is language independent and includes [meeting examples](docs/protocol.md#meeting-examples) for other implementations.

The [C11 implementation](c/) provides independent one-time proof verification, comparison words, record signature checks and log checkpoints using OpenSSL. A C service can verify control of a profile key without running JavaScript. It still needs a current trusted view of the network to evaluate a connection.

### Check a new reader

The [signed replay cases](docs/replay.json) come with [expected outcomes](docs/protocol.md#signed-replay-cases) for independent implementations. Try the JavaScript reader with `node examples/replay.mjs`. It runs offline and keeps no profiles or signing keys. The fixtures cover repeated delivery, separate device streams, link resets, conflicting copies, report paths and records whose prerequisites are missing.

To test another reader, have it accept a single UTF-8 JSON object on standard input and write its results as JSON on standard output. Substitute its actual command for `my-reader`.

```sh
node examples/replay.mjs --input | my-reader | node examples/replay.mjs --check
```

Use `--output` for a complete result from the [reference program](examples/replay.mjs). The checker exits unsuccessfully on missing, extra or different answers. A reader can also use the JSON fixture on its own without Node. These are examples of local consistency. A passing result cannot establish a production implementation's safety.

## Run your own relay

**Helping a few friends?** One volunteer can keep a group available when people go offline. Follow the [hosting guide](docs/hosting.md) to run the [Linux group starter](examples/host.mjs) with a current Node release (24.12 or later). Nobody else needs a server. Use a separate HTTPS address that points to `127.0.0.1:3021` on this computer. Keep that address for the life of the group.

```sh
node examples/host.mjs start https://group.example.org
```

Leave this running. It checks the address before saving the organizer’s first invitation in a private file. Use `node examples/host.mjs check` in a second terminal. The starter stores its settings and history under `~/.local/share/llap/group` by default. It offers 64 MiB for encrypted temporary files and keeps them for up to 90 days. Use `node examples/host.mjs --help` for backup and recovery commands. For a rehearsal on one computer, use `start --local` with 302.social running at `http://127.0.0.1:3020`. Practice has a separate folder. Never share a practice link as a way to join from another device.

### Build a service yourself

The relay uses plain JavaScript. There is no dependency install, code generation or build. Use Node 24.12 or later for the optional SQLite relay, command-line examples and tests. A browser client only needs to serve the files in `protocol/` over HTTPS and can omit `relay.js`.

```sh
node --test --test-concurrency=1 tests/*.test.js
node protocol/relay.js
```

To confirm that browsers give the same answers as Node for unusual keys and signatures, run `node tests/signature-browsers.mjs chromium=PATH firefox=PATH` with the paths of headless browser binaries. See [signature validity](docs/protocol.md#signature-validity).

The server listens on http://127.0.0.1:3020. SQLite stores signed events in `data/relay.sqlite`. Use a separate database for each process. Change `HOST`, `PORT` or `DB` as needed. Use a trusted HTTPS reverse proxy for other devices. Leave response buffering off for the event stream.

The optional relay’s `stats()` method returns local counters for memory, accepted and rejected requests, log size, open event streams and active submissions. It never returns people, messages or client addresses. The HTTP service does not publish these counters. The submission limit uses the socket address. Put a per-client rate limit on a reverse proxy and remember that upstream connections from one proxy share a budget.

### Run an invitation-only relay

For a small trial, give the group **one dedicated HTTPS service** and a separate database. Use the same website on every device, with a different invitation for each person. Open the first invitation on the organizer’s original device. This service keeps public records for people on different schedules. Optional file storage and chat alerts are off by default.

Prepare a private directory as the service user. Stop the service before changing its database. These commands assume a new database, a reverse proxy to loopback port 3021 and a site at `https://302.social`. Substitute your relay’s origin.

```sh
mkdir -m 700 data/group
node examples/invitation.js --host-link data/group/history.sqlite https://relay.example.org https://302.social data/group/start.txt
ACCESS_ORIGIN=https://relay.example.org DB=data/group/history.sqlite PORT=3021 REPORT_SECONDS=3600 node protocol/relay.js
```

Create the parent `data` directory first if needed. Keep that directory, the invitation, the SQLite files and any backups outside the web root and source control. Open the single link in `start.txt` privately within 24 hours. It gives the first claimant organizer access. Remove the file after use. The original device can create ordinary invitations. Send each one directly to its intended recipient and check in person. Anyone with a still-unused link can claim it. A new member can download the full public log even before linking. **Message contents have separate encryption.** The operator and other participants can still see addresses, timing, approximate size and the history of links, reports and blocks. Participants can copy and redistribute records.

The invitation-only database refuses to start without the configured origin. Do not use a previous version of the relay that predates the access check. Never mirror the database into a public relay. Restrict traffic at the proxy, forward the Authorization header, avoid logging headers or request bodies, disable caching and leave the event stream unbuffered. Use aggregate [capacity reports](#know-when-the-relay-needs-more-room). Keep a separate protected backup and test recovery before relying on this service.

To end someone’s service access, stop the service, confirm the full public profile key and run the following command. Restart with the same settings. This also retires any open invitations issued by that profile. It cannot erase recipients’ copies or change any link on their behalf.

```sh
node examples/invitation.js --remove-profile data/group/history.sqlite https://relay.example.org PUBLIC_PROFILE_KEY
```

For a custom client, parse a link locally with [readRelayInvitation](protocol/relay-access.js). Display the actual service origin and wait for consent. Keep a durable copy of the identity before redeeming an invitation. Use `new RelayAccess(origin, me)`, `await access.connect(invitation)` on first use and `await access.connect()` on later visits. Pass the access object as the second argument to `new RelayView(origin, access)`. Use `access.request` for the signed submission and `access.watch(changed, paused)` to listen for update counts. Call `access.close()` on lock. The [transport extension](docs/protocol.md#invitation-only-service-access) is optional.

### Keep pictures and recordings out of the shared history

For an invitation-only group, add `MAX_MEDIA_BYTES=67108864 MEDIA_DAYS=90` to the service environment to offer [separate storage for encrypted files](docs/protocol.md#temporary-media-on-an-invitation-only-service). The example allows 64 MiB of encrypted file bytes across the group and 90 days per file. The feature is off by default. Choose 1–365 days. Changes apply to future files. Keep the limit configured on restart. A full file store leaves ordinary text and safety actions available within their own limits.

The service can see the file size, message ID and retrieval requests. Expired bytes stop being served immediately. The reference service cleans up expired rows on startup, on successful file writes and hourly. SQLite, backups and recipients can retain copies. Leave extra disk space for database overhead, transaction files and backups. `REPORT_SECONDS` includes file counts, space, rejected writes and cleanup failures when enabled.

Clients can inspect `access.media` after refreshing. After sender review, call `prepareFileMail(net, me, members, data, reviewedSlots, access.origin, days)` from [mail.js](protocol/mail.js). Sign the returned `body` normally and post `{event, ...upload}` to `/v1/media` through `access.request`. To show the description, use `openMail`. To fetch on request, call `openFileMail(net, me, event, retainedKey, access, signal)`. Never send the file key separately. Readers need the service and a compatible app. A profile backup alone carries the description and key.

### Offer optional chat alerts

For an invitation-only service, set `PUSH_CONTACT` to your operator contact URI, for example `mailto:operator@example.org`. The relay shares that address with push providers. It generates a separate VAPID signing key when first enabled. Protect the database and backups as secrets. The database holds the signing key, private browser subscription addresses, selected conversations and last attempt times. Never log request bodies or authorization headers.

Each browser chooses individual conversations. The [alert extension](docs/protocol.md#optional-chat-alerts) accepts a limited set of browser push services. Each outbound request has an empty body. Allow direct outbound HTTPS only to the providers you use. A provider can learn device activity and timing. Alerts are limited to one attempt per subscribed device every five minutes. An alert can arrive after a chat has changed. An alert is never proof of message delivery.

The service accepts up to 256 devices with 16 conversations each. Monitor `pushDevices`, `pushPending`, `pushAccepted`, `pushFailures`, `pushRetired` and `pushCombined` in aggregate reports. An accepted request can still be lost. Removing `PUSH_CONTACT` suspends alerts. Subscriptions remain in this private database and may resume if re-enabled before expiry. Test with consenting devices before relying on alerts.

### Start a new relay from a browser network

**Serving the database makes the entire signed history available to anyone who can reach the relay.** This includes old links, removals, reports, blocks, posts and encrypted mail addresses. Keep the database and input file outside the web root. Review what you are about to share with the people involved. Never use a backup as an update.

In 302.social, choose **Settings → Shared relay → Prepare a new relay** on the browser with the history you want. Save the signed update and copy the setup command. Run it from this checkout. Substitute an unused database name in a private directory and use the exact settings from the export.

```sh
node examples/init-relay.js --public-history 302-update.llap new.sqlite '{"root":"YOUR_PROFILE_KEY","tip":"YOUR_CHECKPOINT"}'
# After reviewing the outcome, start the local relay separately.
DB=new.sqlite node protocol/relay.js
```

The [initializer](examples/init-relay.js) works offline. It checks the originator and exact checkpoint, verifies the signed history, applies the configured capacity limits, commits one transaction and reopens the database to replay it. It needs a directory with hard link support. A database, journal or SQLite side file at the requested name stops setup. A file prepared for a limited-time account check uses different settings and cannot authorize this operation.

No server address is embedded in an update. When the service is ready over HTTPS, choose **Settings → Shared relay** and check its address from the browser before switching. Wait to publish changes until after the switch. The service must have every signed record you have. People who met offline may have received them in a different order.

The [relay reader](protocol/relay-view.js) keeps the two [orders and checkpoints](docs/protocol.md#moving-a-network-to-a-relay) separate. Perform a first check only on an explicit user selection. Recheck both checkpoints at confirmation. Store the returned `position` and `next` together before using them. A null position means the logged order matches. Never fall back to `join` after a failed refresh.

```js
import { RelayView } from './protocol/relay-view.js'

const view = new RelayView(selectedAddress)
const preview = await view.join(local)
// Review the address, preview.tip and new records before committing the move.
// Later, after loading the saved view and position for that same source,
const update = await view.refresh(savedNetwork, savedPosition)
```

### Know when the relay needs more room

On an invitation-only service, `RelayAccess.space` shows the last reported bytes and record counts against the limits for ordinary changes. The optional [space estimate](docs/protocol.md#invitation-only-service-access) rides on the existing authenticated history request. It exposes no names or activity logs. A service can omit it.

The reference relay starts with a small pilot budget. You can enable periodic aggregate reports on standard output while it runs.

```sh
REPORT_SECONDS=60 MAX_RECORDS=25000 MAX_HISTORY_BYTES=20971520 node protocol/relay.js
```

The two limits shown are the defaults. A report contains `type: "llap.relay.v1"`, current and peak subscriber and submission counts, process memory, record count, history bytes, limits and cumulative failures. A report is emitted at startup and every 1–86,400 seconds as configured. Omit `REPORT_SECONDS` for no periodic reports. Keep logs private. Even aggregate activity can disclose timing in a small group.

* **open** means the signed log is below 80% of both limits.
* **review** means at least one is 80% full. Check available disk and memory, browser storage, growth in `capacityStops`, peak subscribers against `maxSubscribers`, and peak simultaneous submissions against `maxSubmissions`.
* **reserved** means only cuts (including blocks), device revocations, post or reply removals and report withdrawals can use the remaining space. Each ceiling reserves 5% rounded down. A large write can hit a limit earlier. A pull is one transaction, so an earlier ordinary record can also hold up a later cut. Each profile can use an equal part of the reserved space, so one profile cannot spend the room another needs to revoke a device.
* **full** means the log reached a hard limit. No new records fit. Known IDs remain readable and retries of stored records return the same receipt. Never delete a prefix to make room.

History bytes count the UTF-8 text of stored signed records. Leave extra room for indexes, peer references, backups, SQLite files and private browser data. The reserve can run out. It cannot ensure delivery. Back up the database and check the needs of all readers before raising a limit. A larger deployment needs a plan for initial synchronization and memory use. Lowering a ceiling keeps existing records intact. A repeat pull will resume at its last committed checkpoint after you provide enough space.

A public relay also gives a profile with no completed link there a small allowance of 64 records and 512 KiB, so one new key cannot fill the log. Change it with `MAX_UNLINKED_RECORDS` and `MAX_UNLINKED_BYTES`. `MAX_AUTHOR_RECORDS` and `MAX_AUTHOR_BYTES` limit every profile’s share and are off by default. An invitation-only relay applies an allowance only when you set one. Cuts, revocations, removals and report withdrawals never count. A refused write returns 403 with code `author-capacity` and adds to `authorStops`. These allowances bound one key. They do not stop someone who creates many.

The programmatic equivalent is `relay(file, {maxRecords, maxHistoryBytes, maxUnlinkedRecords, maxUnlinkedBytes, maxAuthorRecords, maxAuthorBytes})`. The optional report counters reset on restart, while stored record counts and bytes are reconstructed. See the [relay format](docs/protocol.md#transport).

### How a busy host protects chat

Every five seconds the service checks available memory, JavaScript heap use, disk space for the database, CPU, event loop delays and active requests. Optionally set `MEMORY_MIB` to a positive whole number to give the process a **soft** resident memory budget. Use OS limits separately if needed. No probe can guarantee a particular peak or keep a sleeping machine online.

| Level | What changes for members |
| --- | --- |
| normal | History pages target 256 KiB and at most 100 events. A single valid larger record can travel on its own. |
| busy | Older history arrives in smaller pages with short pauses. The latest few updates can still come through immediately. |
| light | New invitations, file uploads, posts with images and records over 32 KiB pause. Existing members can still read files. |
| chat | Small messages, profile and meeting records, reports and safety changes have priority. New posts and replies wait. |
| safety | Only cuts and blocks, device revocation, content removal and report withdrawal can be saved, subject to the remaining space. New signups wait without spending their invitation. |

The policy reacts to two consecutive bad readings, or immediately to low disk or critical memory. Disk thresholds are 512, 256, 64 and 16 MiB available to the service. Memory thresholds are 96, 64 and 32 MiB available to the process, or 80%, 90% and 100% of the optional resident budget. See [pressure.js](protocol/pressure.js) for all thresholds. Most restrictions ease one level per six better readings. Three consecutive storage failures protect the next 30 seconds for safety changes. An occasional failed write still requires the sender to check for a receipt. History restrictions persist while the history remains full.

The relay keeps at most 15 daily aggregate history observations. After three days it can estimate when ordinary history space may run out, if that is within 30 days. It uses local measurements, never signers' clocks. Treat a forecast as a reason to review the trend. It cannot predict sudden growth. Approaching 90%, 95% and 100% of ordinary history triggers paced downloads, smaller writes and safety-only writes respectively. Keep backups and plan with your group well in advance.

Use `access.service` and the optional third callback of `access.watch(changed, paused, serviceChanged)` to show [service status](docs/protocol.md#service-status-and-help). The original organizer device can volunteer with `access.setContact(true)`, withdraw with `access.setContact(false)`, or acknowledge an issue with `access.acknowledge(access.service.incident)` after review. Members see a coarse reason and any volunteered profile. Detailed hardware measurements remain local. Keep the operator's logs private.

### Try the workload on a spare machine

Run `node examples/profile-relay.mjs 7 3` for a week with three people, or `COMPACT=1 node examples/profile-relay.mjs 180 8` for six months with eight. The first number can be 0–180 days, the second 3–8 people. Use a private temporary directory with room for the database and journal. This [local example](examples/profile-relay.mjs) generates disposable signed conversations, starts a separate process on loopback, opens all live connections, checks every page boundary as everyone catches up, reads the last file and verifies a new message receipt. It removes the temporary directory on normal exit.

One simulated day has 30 texts, ten links and three separately encrypted 120 KiB files across the group. The last 90 days of file bytes are present. The example measures server replay, serving and storage. It excludes browser verification, media decoding, internet latency, TLS, real push providers, other workloads and ongoing backups. Fixture generation uses additional memory on the test machine. Output includes the local machine name. Review it before sharing.

`COMPACT=1` gives the child process `--max-old-space-size=80 --max-semi-space-size=4`. These [JavaScript heap settings](https://nodejs.org/api/cli.html#--max-old-space-sizesize-in-mib) leave other memory, including SQLite, buffers and the runtime, outside the limit. Monitor peak resident memory and leave headroom. Too small a heap can stop the service.

The relay replays and verifies the entire log on startup. It keeps at most 1 MiB of reusable history pages. A private relay loads encrypted mail payloads from the checked database on demand. Use `wireOf(event)` before closing the relay if you need to keep a standalone wire record.

### Repeat public records

The relay is independent of 302.social. Try a second copy in another terminal.

```sh
PORT=3021 DB=data/second.sqlite PEERS=http://127.0.0.1:3020 node protocol/relay.js
```

Every 15 seconds the second relay pulls signed history from the first. Set a comma-separated list of base URLs to pull from multiple peers. Configure both directions for two-way sharing. Only configure operators you trust with bandwidth, hosting and availability. Start with one writable source. A fork freezes that signing identity. There is no automatic peer discovery, global consensus or guaranteed global revocation.

The reference repeater remembers each configured source’s exact history order across restarts. SQLite stores the source checkpoint and an ordered list of references to existing log entries. It uses a digest of the normalized base URL as an index, which can still be recognizable if the URL is known. Keep the database private. Use base addresses without passwords, query strings or fragments. A changed prefix pauses that source. Check with the operator before trusting a replacement. Other sources can continue. The first pull after upgrading a database without source checkpoints starts at zero.

In addition to public event counts, `stats()` reports successful `pulls`, `failedPulls`, `activePulls` and the number of new events `imported` since start. A repeated or already-known record occupies its position in each source history and adds no second row to the main log.

## Read a network from another app

Copy the version of the browser modules you reviewed into your own site. Import them from a module script. The checks use the built-in Web Crypto API. There are no external imports in the browser code. In 302.social, Settings → Copy public profile key gives you a starting key.

```js
import { Network, sync } from './protocol/network.js'

const net = new Network()
let cursor = await sync(net, 'http://127.0.0.1:3020')
const path = net.paths(myPublicKey).get(otherPublicKey)
console.log(path?.map(id => net.people.get(id).name) ?? 'No path')
console.log(net.concerns(myPublicKey, otherPublicKey))

// Keep this cursor with this relay and this in-memory view only.
cursor = await sync(net, 'http://127.0.0.1:3020', cursor)
```

The read-only `paths(root)` view supports `size`, `get`, `has`, `keys`, `values`, `entries`, iteration, and `distance(id)` in hops. It is a snapshot. Ask for a fresh view after receiving updates. The implementation keeps a breadth-first predecessor index and materializes a path only when you read one. `net.gateways(root, person)` lists intermediaries individually necessary to reach that person. `net.canConverse(ids)` checks the view from every participant before a group exchange.

## Link before downloading photos

The optional [public content example](docs/content.md) signs a small reference in an application event. Two people can finish linking while the actual file is unavailable. Existing inline records remain unchanged.

## Resume an in-person meeting

Use [links.js](protocol/links.js) to show each participant what still needs their attention. `pendingLinks` returns unfinished meetings and check-ins in order of expiry, with a peer ID, a deadline in milliseconds and the ID of each outstanding confirmation. A completed comparison remains in `match` during a check-in.

```js
import { pendingLinks, linkStatus, withdrawConfirmation } from './protocol/links.js'

const waiting = pendingLinks(net, myPublicKey)
const { direct, match, mine, theirs, expires } = linkStatus(net, myPublicKey, otherPublicKey)
```

Never sign automatically. If the person chooses to withdraw a first confirmation, call `withdrawConfirmation(net, myLocalIdentity, otherPublicKey, mine)` on the updated network immediately before signing. This returns a public cut body or throws if circumstances changed. See [unfinished meetings](docs/protocol.md#unfinished-meetings-and-check-ins).

Within one pair and cut epoch, the JavaScript reader keeps an immutable, ordered index of check-ins. Inserting a late confirmation takes logarithmic work in the number of confirmations for the pair. Looking up their current match takes constant work. The index is local and rebuilt from signed records. Other readers can use the simple chronological pass in `confirmations` on an ordered array.

## Check the paths behind a concern

`net.concerns(viewer, subject)` gives a distance-weighted view with a cap per first link. Two first links can still meet at one intermediary. Use [review.js](protocol/review.js) to find actual separate routes for a single reason. This [vertex-disjoint paths](https://networkx.org/documentation/stable/reference/algorithms/generated/networkx.algorithms.connectivity.disjoint_paths.node_disjoint_paths.html) calculation uses no external library.

```js
import { reportPaths, reviewIndex } from './protocol/review.js'

const reports = reviewIndex(net, viewer).get(subject) ?? []
const { paths, cut, more } = reportPaths(net, viewer, subject, 'Spam')
```

The default returns up to four paths. If `more` is true, additional routes exist. Otherwise, `cut` lists one minimum set of profiles whose removal would disconnect all those reporters. Never treat that set as a verdict on the people in it. See [reporting policy](docs/protocol.md#separate-paths-to-reporters).

To show where an in-person check could help, call `reportOptions(net, viewer, subject, 'Spam')` from the same module. Each item in `candidates` identifies an existing reachable profile whose direct link would add one separate route to a reporter. Pass `{meet: candidate.id}` as the fifth argument to see those paths in `after`. If the count was truncated or the suggestion no longer helps, `after` is null. This preview never changes the network.

## Read one writer outside the graph

An individual can publish a signed JSON file on any static host. Pick specific current posts on the original device. Each new file replaces the previous edition. Pass an empty list to publish just a name and bio.

```js
import { publishAuthor, readAuthor, updateAuthor } from './protocol/author.js'

const page = await publishAuthor(net, me, [post.id])
const file = JSON.stringify(page)
// Reader with a known key and possibly a previous copy
const checked = await readAuthor(file, expectedWriterKey)
const latest = await updateAuthor(previous, checked)
```

Keep editions in the reader's private subscriptions, separate from the event log. The first key must come from somewhere the reader trusts. A signature verifies the key behind the publication. A self-chosen name or bio cannot establish a public identity. See [writer pages](docs/protocol.md#writer-pages).

## Show people how links matter

Use [circles and previews](protocol/reach.js) on a verified graph. `circles(net, viewer)` counts people and links in reach, distances, triangles through the viewer and how many people stay reachable if any one of the viewer’s direct links ends. `previewCut(net, viewer, peer, block, groups)` lists lost and gained paths, the remaining route to the other person and which supplied conversation rosters change eligibility. These are [local predictions](docs/protocol.md#first-link-alternatives-and-change-previews). No event is created.

## Verify account control

A profile ID is public. Someone typing it into a login form proves nothing. Use a one-time challenge and check a fresh local graph. The [working example](examples/check.js) takes the relay URL, your own trusted root key and the requesting app's HTTPS origin.

```sh
node examples/check.js http://127.0.0.1:3020 YOUR_ROOT_PUBLIC_KEY https://example.org
# Require two paths with a completed check on every link in the last 90 days
node examples/check.js http://127.0.0.1:3020 YOUR_ROOT_PUBLIC_KEY https://example.org 2 90
```

Paste the request into 302.social under Settings → Verify for another app. Paste the response back into the original terminal. Only use requests you initiated. A malicious party can claim any origin in a pasted request. This is a demonstration of account control and graph lookup and is unsuitable as a phishing-resistant sign-in flow.

### Ask from a browser

Serve [the example page](examples/browser.html) with its sibling script and the protocol directory at their existing paths over HTTPS. Start with a signature check, or choose your own signed public update and set a rule for how many separate paths to require and how recently the people along each path should have met. The sender of the file is the starting point. Check the full key. All file processing stays in the example tab.

A third-party site can open an approval window without asking people to copy JSON. Use [the browser exchange](docs/protocol.md#browser-approval) from a click on an HTTPS page. The person sees the actual site address in the approval window and chooses whether to share a stable public key and a one-time signature.

```js
import { requestProof } from './protocol/approval.js'
import { challenge } from './protocol/membership.js'

button.onclick = async () => {
  const check = challenge(location.origin)
  const proof = await requestProof('https://302.social', check.request)
  const { id, connected, hops } = await check.check(proof, net, myChosenRoot)
  // Use this result only in this local application.
}
```

For server-side decisions create and retain the challenge on the server in the requesting session. Supply its request to the browser, then send the returned proof back for verification on the server. Never accept a browser’s own assertion that it was connected. The requesting app chooses its own trusted root. A different provider can implement the same exchange.

### Check access to one action

The [community garden example](examples/club/) reveals a sample notice when the visitor meets the garden’s own rule. It runs separately from 302.social. The garden can choose a different site to request approval from. No registration with LLAP is needed.

```sh
APP_ORIGIN=https://garden.example ROOT=YOUR_ROOT_PUBLIC_KEY \
  RELAY=http://127.0.0.1:3020 MINIMUM=2 DAYS=90 node examples/club/server.js
```

Replace the example origin with the exact HTTPS origin of a dedicated host you control. Proxy it to `127.0.0.1:3030` without caching, logging bodies or forwarding any other sites. Use a trusted relay with the root profile and recent signed history. Set `PROVIDER` to a different HTTPS origin that implements browser approval. Omit `DAYS` to accept older links and `MINIMUM` to accept one path.

The [server](examples/club/server.js) serves a fixed list of public files and keeps a single attempt per browser in memory. A five-minute, [host-only cookie](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Set-Cookie#cookie_prefixes) identifies the request. The [client](examples/club/client.js) asks for approval only after a click. The server checks the [origin of the POST](https://cheatsheetseries.owasp.org/cheatsheets/Cross-Site_Request_Forgery_Prevention_Cheat_Sheet.html#checking-the-origin-header), consumes the attempt, checks the signature and refreshes the signed graph before releasing anything. An unavailable relay stops the check. Closing the page or restarting the server leaves no lasting access.

For your own app, use the same small [policy interface](docs/protocol.md#local-connection-policy).

```js
import { connectionCheck } from './protocol/connection.js'

// Keep this object in the requesting session. Send only check.request.
const check = connectionCheck('https://garden.example', {
  root: gardenPublicKey, minimum: 2, days: 90
})
// After approval, supply the proof and a function returning your fresh Network.
const { allowed } = await check.check(proof, readMyNetwork)
if (allowed) showSchedule()
```

This example is for a single-process pilot. Rate-limit requests at the proxy. Keep authorization decisions private and tied to one action. A relay can omit a recent change and someone can control several accounts. Check with people directly for important decisions. The browser approval flow reveals a stable profile key to the requesting site.

### Run the check without a relay

For a short event with a stable guest list, the organizer can select a signed public history and an explicit deadline. In 302.social on the organizer’s own browser profile, open **Settings → Exchange updates → Use in an app I run**. Choose a deadline, save the network file and copy the settings. The settings contain a public profile ID, an exact history checkpoint and an absolute deadline. Keep the file outside your web root. Never use a backup or let the visitor choose this input.

```sh
# Put the copied JSON between the single quotes.
LLAP_PIN='YOUR_COPIED_SETTINGS'
node examples/check.js --file ./302-update.llap "$LLAP_PIN" https://garden.example
APP_ORIGIN=https://garden.example LLAP_FILE=./302-update.llap LLAP_PIN="$LLAP_PIN" node examples/club/server.js
```

For your own service, use the [file adapter](examples/network-file.js) from Node or [networkFile](protocol/network-file.js) with a function that reopens your chosen file as a Uint8Array. A subsequent approval checks the file again. An absent, different or expired copy stops the check. To use a new export, restart with its matching settings.

```js
import { fileReader } from './examples/network-file.js'
import { connectionCheck } from './protocol/connection.js'
const load = fileReader(process.env.LLAP_FILE, process.env.LLAP_PIN)
const attempt = connectionCheck('https://garden.example', { root: load.pin.root })
// Keep the attempt in the originating server session until consent.
const { allowed } = await attempt.check(proof, load)
```

**A saved network can miss later blocks and new links.** Keep the window short. The [deadline](docs/protocol.md#using-a-fixed-copy-for-a-local-check) governs only this service. The history itself remains readable. Stop the service to end all pending checks. Choose a current source if changes need to take effect during the event.

## Carry an update through another service

[Encrypted delivery](docs/protocol.md#encrypted-delivery-through-another-channel) wraps a signed public history for the other members of a current conversation. A file or another messenger can carry the result. Ask before sharing the public history. The carrier can see recipient slot IDs and file size. Profiles that receive the update can see the whole public log. Ordinary mail envelopes still protect the message contents.

```js
import { prepareDelivery, openDelivery } from './protocol/delivery.js'
import { merge } from './protocol/transfer.js'
const text = await prepareDelivery(net, me, [me.id, friend.id])
// On the other device, with the file and a separate, already linked graph
const remote = await openDelivery(theirNet, friend, text)
const { next } = await merge(theirNet, remote.net)
if (!next.canConverse(remote.members)) throw Error('Check the links for this group')
```

Commit the staged graph atomically, validating the local tip and both device permissions again. The [302.social session](https://github.com/david-andrew/302.social/blob/main/docs/app/session.js) is a browser example.

For repeat exchanges, [compact encrypted updates](docs/protocol.md#compact-encrypted-updates) can skip history already supplied by every receiving device. This works for groups and keeps independent offline changes. A verified complete update supplies a hint for one sender slot. Keep these hints private and discardable.

```js
import { historyTips } from './protocol/changes.js'
import { changesSize, prepareChanges, openChanges } from './protocol/delivery.js'

// Keep hints on the device that checked the file, after committing the merge.
hints.set(remote.grant ?? remote.sender, historyTips(remote.net))
const size = changesSize(net, me, members, hints)
if (size) {
  const text = await prepareChanges(net, me, members, hints)
  // On a recipient, stage the result and persist it before exposing it.
  const update = await openChanges(theirNet, friend, text)
  // After committing update.next, theirHints.set(update.slot, update.tips).
}
```

Offer the full file when `changesSize` returns null or the recipient lacks earlier history. Hints cannot grant a path, identify a person or stand in for a signature.

## Share a restricted item

Use [an encrypted snapshot](docs/protocol.md#restricted-items) to choose readers by distance or by name. Review the reader and device list with the author. A later link alone cannot open an earlier post. People who already received something can keep it.

```js
import { previewShare, prepareShare, shares, openShare } from './protocol/sharing.js'

const app = 'example.notes.v1'
const audience = previewShare(net, me.id, 'two')
// Show audience.members and audience.slots before confirming.
const bodies = await prepareShare(net, me, app, { text: 'Meet by the clock' }, audience)
for (const body of bodies) await net.ingest(await net.make(me, body), true)
const mine = shares(net, app).find((item) => item.author === me.id)
const { value } = await openShare(net, me, mine)
```

## Shared tools

Use [a signed list](docs/protocol.md#shared-lists) for a signup sheet, equipment exchange or directory. People can open the same list from different apps. No remote code loads when a list arrives. This example assumes an existing graph and a local identity with a profile.

```js
import { tools, toolbox, entryFor } from './protocol/tools.js'
const publish = async body => net.ingest(await net.make(me, body), true)
const list = await publish(tools.event({
  type: 'list', title: 'Bike clinic', purpose: 'What can you bring?',
  fields: [{label: 'Tool', options: []}, {label: 'Shift', options: ['Early', 'Late']}]
}))
const read = () => toolbox(net, me.id)
await publish(entryFor(read(), list.id, ['Pump', 'Early']))
console.log(read().lists.get(list.id).entries.get(me.id).value.answers)
await publish(entryFor(read(), list.id, null)) // withdraw
await publish(tools.event({type: 'close', tool: list.id}))
```

This adds local signed events. Exchange updates with another replica to share them. List content and individual entries are public, including past edits. Never collect private information this way.

## Extend it

`./protocol/extensions.js` supplies a small interface. Register a parser locally and publish a signed event. Applications choose which namespaces they read. The poll extension in 302.social uses this same interface.

```js
import { extension } from './protocol/extensions.js'
const notices = extension('org.example.notice.v1', value => {
  if (typeof value !== 'string' || value.length > 140) throw Error('Invalid notice')
  return value
})
const wire = await net.make(myLocalIdentity, notices.event('Meet at noon'))
const response = await fetch('http://127.0.0.1:3020/v1/events', {
  method: 'POST',
  headers: {'Content-Type':'application/json'},
  body: JSON.stringify(wire)
})
if (!response.ok) throw Error(await response.text())
cursor = await sync(net, 'http://127.0.0.1:3020', cursor)
console.log(notices.read(net, myLocalIdentity.id))
```

Use `identity()` from `./protocol/events.js` for a new app-owned identity. Protect the private fields locally. Publish a profile with `net.make(identity, {type:'profile', name, bio:'', box:identity.box})` before other events. Never request a 302.social backup or a private key from another app.


## Work without a server

The browser-compatible modules use Web Crypto and native compression. A device can store signed wire events in IndexedDB and exchange an update by file, QR, or a WebRTC data channel. The same bundle works over a messaging or email attachment. Never send a backup to a contact.

```js
import { pack, unpack, merge } from './protocol/transfer.js'

const outgoing = JSON.stringify(await pack(net, myLocalIdentity))
const { net: remote, sender } = await unpack(incomingFileBytes)
const { next, records } = await merge(net, remote)
// Show the sender and changes, then commit records against the prior tip.
net.replace(next)
```

Imports carry the public history only. Signing keys stay on the device. Send an update back for two-way synchronization. With no relay and no live connection there is no background delivery. Read [reconciliation rules](docs/protocol.md#browser-transfers-and-replica-reconciliation) before integrating.

An optional [series of smaller QR codes](docs/protocol.md#multi-part-qr-updates) carries 337 to 43,008 bytes without a file service. Display each string from `await splitQr(text)` in turn. Keep the whole text available to copy. Limit the receiver to the kind of update the person expects.

```js
import { QrReader } from './protocol/qr-parts.js'
import { readTransferText } from './protocol/transfer.js'

const scanner = new QrReader(['transfer'])
async function scan(code) {
  const { have, count, next, value } = await scanner.read(code)
  if (!value) return { have, count, next }
  return { packet: await readTransferText(value) }
}
// Call scanner.reset() on cancellation, expiry or when leaving the screen.
```

The scanner accepts repeats and out-of-order codes. Keep one collection per scan and clear it after five minutes. The normal update reader still checks the assembled text and signatures. The [framing module](protocol/qr-parts.js) also supports encrypted conversation and device updates.

## Live connections

Use [rendezvous.js](protocol/rendezvous.js) with an explicitly selected room service to connect two known devices. [live.js](protocol/live.js) authenticates the signed negotiation against each local graph. [channel.js](protocol/channel.js) frames bounded messages and reconciles missing signed events. The transport requires a browser with WebRTC support. See the [wire format, room commands and privacy limits](docs/protocol.md#optional-live-transport). An application must decide what to share, request consent and end connections when authorization changes.

The [call controls](protocol/call.js) validate a temporary invitation for an exact roster of devices. Use them only over authenticated live channels. Media stays on the peer connections. Check current links and obtain local consent before turning on the microphone or camera. See the [call sequence](docs/protocol.md#calls).

### Let someone know a live message arrived

[receipts.js](protocol/receipts.js) implements [optional save confirmations](docs/protocol.md#optional-live-save-confirmations). On a normal authenticated live connection, call `receipts(pc, {local, remote, network, share, confirmed})` with the two endpoint slots. The `network()` callback returns the local graph only while that exact peer is authorized for live history exchange. Otherwise return null. The `share()` callback returns the receiver's current per-device choice, off by default.

Pass incoming data channels to `accept(channel)`, newly offered verified events to `offer(event)`, and the IDs of newly saved records from that peer to `saved(ids)` **after** the durable write. Call `close()` when the connection ends. Use `confirmed(eventID, owner)` only as a private hint from an addressed device. Never promise that the person saw the message.

## Meet in person on any active device

The [in-person meeting](docs/protocol.md#in-person-meetings) extension uses short, signed invitations even when the history is too large for a QR code. Use [encounter.js](protocol/encounter.js) for the comparison, two approvals and signed history merge. [rendezvous.js](protocol/rendezvous.js) supplies a data-only room. Its address is separate from live messaging. The user must see who is asking, compare the words in person and agree to share the full public record. A signed invitation alone never establishes a link.

For phone cameras, show `invitationLink(ticket, "https://example.org/")` with your own fixed application address. For a text fallback, use `invitationText(ticket)`. `await readInvitation(text)` validates either form locally. Scanners should never navigate to a supplied URL. Only dial after consent.

For two scans in either order, pass an optional `waitForCode(peer)` callback to `hostMeeting`. It runs once the authenticated data channel opens. Keep displaying the first reader’s code while it waits. Compare the second scan with the signed peer ticket using `invitationText(await readInvitation(scan)) === invitationText(peer)`. Resolve with `true` only on a match or an explicit one-camera choice. Return `false` to stop or abort with the supplied signal. Both screens still check the words and confirm. Hosts without this callback continue after one scan.

For [history reuse](docs/protocol.md#reusing-meeting-history), set `reuseHistory: true` in the room options or use `offerHistoryReuse(sdp)` on each nearby meeting description before signing. If the ceremony reports `reuse`, wait for both acceptances, send `inventory()` as a `have` frame, then pass the received inventory text to `share(text)`. Otherwise call `share()` as before. Both paths use the same `prepare` and `finish` checks. This saves retransmitting records the other device already has, including photos. It still requires a complete verified local history.

When a phone opens a meeting link without hosting its own room, use the optional `readyForCode()` callback on `joinMeeting`. Show that phone’s return code only after the authenticated channel opens. Otherwise an early scan can send the host looking for a room that does not exist. If the host is already ready, go straight to the comparison.

Original devices still use v1. A linked phone can show or scan the same way using a v2 ticket that includes its signed permission. Use `invitationOwner(ticket)` for the person and `ticket.slot` for the device. Check `availableInvitation(net, me, ticket)` before connecting. An unfamiliar permission needs the full signed history before it can establish a link. A removal can only take effect on devices that have received it. Older software can exchange files or use two original devices.

For two people on the same invitation-only service, [group scan checks](docs/protocol.md#optional-group-scan-checks) can reuse its existing update stream. If `access.scanHints` is true, display `scanCode(slot, nonce)` and call `access.watchScan(nonce, receive, signal)`. After checking a local `readScanCode` result, call `access.reportScan(result, nonce, signal)`. Check both the slot and `await scanTag(result.nonce)` against the incoming hint. Abort when leaving the screen. The service sees which devices meet. Both people must still check the words and confirm.

## Keep one identity on multiple devices

Use [pairing.js](protocol/pairing.js) to [pair two devices](docs/protocol.md#pair-a-new-device) and exchange encrypted updates. Show the words on both screens before granting access and again before accepting an approval. A private update can include selected application data. Keep passphrases and long-term private keys on the device that created them.

Large approvals can return to the new screen directly. Use [device-return.js](protocol/device-return.js) with a secure WebSocket URL for the [room adapter](docs/protocol.md#room-adapter), an abort signal and optional ICE servers. After the user opts in, call `receiveApproval(pending, options)` on the new device. On the original call `sendApproval(net, me, grantId, invite.code, approval.file, options)` with the existing signed file. The receiver gets the same checked result as `inspectApproval`. Require a second comparison before calling its `confirm()`. See [direct approval return](docs/protocol.md#direct-approval-return) for what the service sees.

A primary signs grants for independent signing and message keys. Each grant has its own stream, so offline posts merge without competing for the profile head. Use [devices.js](protocol/devices.js) and the [protocol rules](docs/protocol.md#additional-signing-devices). Verify device authorization through `net.ingest` or `net.replay` before treating a signed event as part of the network. Revocation affects peers after they receive it. It doesn’t erase copies. Keep the primary private keys on the original device and in a protected recovery backup.

If someone loses a device, an optional [one-use lock](docs/protocol.md#one-use-device-locks) can ask that device to forget its saved logins. [locks.js](protocol/locks.js) checks each direct helper’s permission and the exact signing device. The helper choice is public. A request requires delivery to a cooperating app. Use a signed device revocation to stop a linked device receiving new mail.

## List relationships, shared pets and communities

Use [bonds.js](protocol/bonds.js) for [two-person consent and shared profile cards](docs/protocol.md#relationships-and-shared-cards). A pet or community has one card ID, even when many people list it. It has no account or signing key. A family relationship lets the two people use different labels. Sending an invitation reveals the participants. The roles and card reference travel encrypted until acceptance. The accepted record is public.

```js
const invite = await offerBond(net, me, other.id, {
  kind: 'relationship', fromRole: 'parent', toRole: 'daughter',
})
// Sign and distribute the invite as an ordinary app event.
const review = await openBond(net, other, inviteEvent.id)
// Show both roles and the public audience before signing the answer.
const answer = await acceptBond(net, other, inviteEvent.id)
```

Use `bondBook(net, viewer)` to read the signed result after both updates arrive. Either person can use `endBond`. Before opening a group conversation, review the exact people and check their current messaging permissions independently. [Examples and tests](tests/bonds.test.js) cover a household with two shared pets, a walking group, additional devices and a disconnected member.

## Send messages and letters

The [mail module](protocol/mail.js) uses the same identity and conversation for short messages and longer letters. Pass all profile IDs including your own to `prepareMail(net, me, members, {mode:'message', text:'Hello'})`, sign the returned body and publish it. Use mode `letter` and include subject for correspondence. The receiving client calls `openMail(net, me, verifiedEvent)`. Every member must have a current path to every other member. See the [wire format and limitations](docs/protocol.md#current-messages-and-letters) before use.

The optional [photo and voice modes](docs/protocol.md#photos-and-short-voice-notes) carry one JPEG with a description or a short recording with an optional transcript in the same conversation. Each attachment is limited to 168 KiB before encoding. Its contents and type are encrypted. A replica still stores the ciphertext and can see its size.

Use [audience.js](protocol/audience.js) to show who can read new messages. `activeDevices(net, owner)` lists current receiving keys. `deviceFingerprint(net, owner, slot)` computes public [device words](docs/protocol.md#reviewing-receiving-devices). `deviceDelta(net, members, previousSlots)` separates new and removed devices. Pass the sorted snapshot from `audienceSlots(net, members)` as the optional fifth argument to `prepareMail` to stop when the list has changed since the user saw it. Always recheck the current network before signing.

## Build a discussion around a claim

Use [the consensus extension](protocol/consensus.js) for statements, evidence, counterarguments and ratings of individual points. Every client computes its own view. A rating has no effect on links, reports or account privileges.

```js
import { consensus, discussions, response } from './protocol/consensus.js'

const body = consensus.event({ type: 'claim', text: 'The reading room closes at six.' })
// Sign and publish this body like any other application record.
const view = discussions(net, myPublicKey)
for (const point of view.roots) {
  const { raw, agreement, branches } = view.summary(point)
  console.log(point.value.text, raw, agreement, branches)
  // To respond to another person's point, sign response(point, myPublicKey, 'unsure').
}
```

Read [how the tally works](docs/protocol.md#interpreting-agreement). The same API can attach independent criteria to someone else's translation or open a review of an active report.

## Translate a public statement

The [translation module](protocol/translations.js) groups requests by original event and language. Use `translations(net, myPublicKey).requested` for a volunteer queue. Each submitted version has a separate set of consensus criteria and reader acknowledgments. Read the [wire format and privacy rules](docs/protocol.md#community-translation-extension).

## Read words aloud

Use `meetingFingerprint(a, b, net.epoch(a, b))` from [words.js](protocol/words.js) once both profiles have been exchanged. Display `displayWords(print, wordList(text))` with the [same language](words/) on both devices, or `print.hex` as a fallback. Both participants can compare the words in order. These words are public. They do not authorize actions or recover keys. See [the specification](docs/protocol.md#human-readable-comparison) and [example](docs/comparison.json).

## Licensing

* **CC0-1.0** covers the protocol specifications and public test vectors in `docs/`. To the extent possible under law, David Samson has waived copyright and related or neighboring rights in those materials under the [CC0 dedication and fallback license](docs/CC0-1.0.txt).
* **MPL-2.0** covers the original reference software, tests, examples and repository material outside those specifications and vectors. See the [Mozilla Public License 2.0](LICENSE). Keep the file-level notices when distributing covered code.
* The ten third-party word lists in `words/` retain their [MIT license and attribution](words/LICENSE.txt).
* Implementations written independently from the specification can choose their own software license. These licenses cover the project’s own materials. Third-party material, people’s profiles and their messages retain their respective rights.
