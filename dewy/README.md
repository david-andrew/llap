# 🖖 LLAP in Dewy

This is a standalone reader for small, already verified graphs. It can reproduce LLAP’s public comparison words, canonical record bytes, event IDs and log checkpoints. The code is pure Dewy. It uses no foreign libraries or package manager. Signing, replay, device authority and network transport still belong to the [JavaScript implementation](../protocol/). Never give a raw list of claimed links the same weight as a verified graph.

## Run

Use the [Dewy compiler](https://dewy-lang.org/). These commands run from the LLAP checkout root. Testing used the native Linux x86-64 compiler reporting `0.0.0-dev.0`. Development builds can differ.

```sh
dewy test dewy/spec.dewy
dewy dewy/vectors.dewy
```

The first command checks the shared English dictionary, the published example, encoding boundaries, SHA-256 test vectors, path selection and independent report weights. The second prints deterministic test cases. To compare those cases to a separate implementation, run `node dewy/interop.mjs` on Node 24.12 or newer with `dewy` in PATH. This optional test harness launches the complete Dewy executable and compares its output. No JavaScript runs inside the reader.

## Reproduce a record

```dewy
from p"record.dewy" import (record_bytes log_checkpoint)
let record = record_bytes(wire)
if record.id =? "" return false
let first_checkpoint = log_checkpoint(none record.id)
```

The example computes the first checkpoint of a log in which the application has accepted this record. For later insertions pass the previous checkpoint as the first argument. An empty string from either function signals an error. Do not append an exact duplicate twice.

For a v1 or v2 record, `record_bytes` checks the outer shape and returns the event ID, signer, signature and exact signing input in `payload` as a UTF-8 string. **It does not verify signatures.** A known ID alone cannot establish that the signer, body or grant is valid. Applying the record also requires body validation, history checks and a current local policy. The [public cases](../docs/replay.json) let another reader compare results without trusting a server. [record_vectors.dewy](record_vectors.dewy) reads both sets of public records directly and checks the bytes used for each signature, then reconstructs the checkpoints in case order.

## Compare two keys

```dewy
from p"comparison.dewy" import (meeting_words display_words)
let positions = meeting_words(first_key second_key cut_ids)
let words = display_words(positions dictionary)
```

Use the two original public signing keys and the current cut epoch. `profile_words(key)` looks up an individual profile. Use `meeting_words` for a mutual confirmation. Both return eight zero-based positions or an empty array for invalid input. Require all eight and use the same reviewed [dictionary](../words/) on both devices. The positions and example are in [comparison.json](../docs/comparison.json). A match only establishes that the inputs agree. It confers no link by itself.

`device_words(owner slot key box)` uses the public signing and message keys bound in one verified, active grant or an original profile. For an original device, owner, slot and key are the same profile ID. These public words label [receiving devices](../docs/protocol.md#reviewing-receiving-devices). They cannot authorize a device.

## Check a meeting

Supply only the active, verified confirmations of one pair in one cut epoch. Sort by the ASCII event ID before assigning positions. Replace the entire input when a cut, a signing conflict or a revocation changes which confirmations are active.

```dewy
from p"links.dewy" import (Half link_state)
let records:array<Half> = [[side=1 time=70] [side=0 time=65] [side=0 time=71]]
let state = link_state(records 71)
```

Check `state.valid` first. The two sides are 0 and 1. Here `paired0` is 2, `paired1` is 1 and `checked` is 70 ms. The third confirmation starts another check-in. `pending0` is 3. A zero ID means the corresponding record is absent. The completed link holds even if the check-in expires. The deterministic [meeting cases](../docs/meetings.txt) include simultaneous comparisons, delayed delivery and skewed clocks. The reader sorts a small list by signed time and keeps ID order for ties. It cannot verify where a meeting took place or whose device signed.

## Read a graph

Assign integers starting at zero in ascending byte order of the public key **strings**. This preserves the tie break between equal paths. Supply current, mutually confirmed edges, active blocks in either direction and frozen profile IDs. Keep unconnected people as separate vertices. Build a fresh value when any of this changes.

```dewy
from p"lib/graph.dewy" import (Edge undirected route)
from p"view.dewy" import (Network paths gateways can_converse concerns circles)
let links = undirected(4 [[left=0 right=1] [left=1 right=2]])
let net:Network = [links=links blocks=[] frozen=[]]
let path = route(paths(net 0) 2)
let required = gateways(net 0 2)
let allowed = can_converse(net [0 1 2])
let score = concerns(net 0 2 [1])
let summary = circles(net 0)
```

An empty path means unreachable. A blocked or frozen viewer cannot acquire a path through someone they cannot see. A group needs a path from every participant to every other participant. Check message-specific constraints such as the member cap separately.

Pass only the latest active reporters **about that subject** to `concerns`. It counts visible reporters, removes the subject while finding independent routes and keeps the largest contribution per first hop. Totals are exact rational numbers. For small graphs the gateway check deliberately recomputes reachability with each candidate removed. The JavaScript reader uses a low-link index. Independent methods make the cross-check useful.

`circles` counts all reachable people except the viewer, visible edges, triangles through the viewer and how many people remain reachable after losing any single first link. `summary.label` maps each reachable person to the smallest ID in their group after removing the viewer. Other positions are −1. `summary.distances` counts people at each positive hop count. Two first links can meet again before the destination.

## Check separate routes

```dewy
from p"lib/graph.dewy" import undirected
from p"view.dewy" import (Network separate_paths connection_paths)
let links = undirected(6 [
    [left=0 right=1] [left=0 right=2] [left=1 right=3]
    [left=2 right=3] [left=1 right=4] [left=3 right=5] [left=4 right=5]
])
let net:Network = [links=links blocks=[] frozen=[]]
let reports = separate_paths(net 0 [3 4] 5 2)
let check = connection_paths(net 0 5 2)
```

Check `valid` before using either result. Here the reports about 5 come from 3 and 4. Removing 5 leaves two routes to distinct reporters. Each route uses a different first link and no later intermediary in common. A greedy path through 1 to 3 would leave no route to 4. The flow calculation can change that first choice. Use −1 as the omitted vertex when no exclusion is needed.

Both calls take a limit of 1–16. A true `more` means additional paths exist. Only when `more` is false does `reports.cut` give a minimum set of vertices that would disconnect all the reporters. It can include a reporter. For connections, both endpoints are shared and a direct edge counts once. A route measures connectivity. It cannot establish independent ownership, motive or honesty.

## Check a time window

```dewy
from p"connection.dewy" import (DatedNetwork evaluate_connection)
let current:DatedNetwork = [
    size=4 blocks=[] frozen=[]
    links=[
        [left=0 right=3 checked=100]
        [left=0 right=1 checked=864000000] [left=1 right=3 checked=8640000000]
        [left=0 right=2 checked=8640000000] [left=2 right=3 checked=8640000000]
    ]
]
let result = evaluate_connection(current 0 3 2 90 8640000000)
```

Supply one record per current mutual edge, with the last completed check-in in Unix milliseconds. Use the relying application's own verified graph and clock. The arguments after the graph are the viewer, subject, minimum separate routes, days (zero for any age) and current time. The example keeps a one-hop connection and applies a 90-day cutoff to the decision. The direct link is older. Both two-hop paths still qualify, including one checked exactly at the boundary.

Read `valid`, then `allowed` and `reason`. Missing distances are −1. Reasons match [the JavaScript policy](../protocol/connection.js). A caller still has to authenticate the person making a request and check that the graph is current.

## Standalone library modules

* [graph.dewy](lib/graph.dewy) builds undirected graphs, labels connected components, skips excluded vertices during breadth-first search and reconstructs individual routes.
* [flow.dewy](lib/flow.dewy) computes a bounded maximum integer flow with a separate residual edge for each input arc. `max_flow(size arcs source sink limit)` returns the flow per arc in input order and, for exact results, the source side of a minimum cut. The test harness enumerates every cut in 96 small directed multigraphs and checks capacity and conservation.
* [paths.dewy](lib/paths.dewy) combines the graph and flow modules to find vertex-disjoint paths from a single source to different targets with exclusions. It traces the final flow after any rerouting.
* [encoding.dewy](lib/encoding.dewy) provides checked unsigned decimal parsing into a signed 64-bit integer, unsigned bit unpacking, hex rendering, bytewise ordering and unpadded base64url encoding and validation.
* [integer_json.dewy](lib/integer_json.dewy) reads bounded JSON with exact integers from −9,007,199,254,740,991 through 9,007,199,254,740,991. It rejects negative zero, fractional and exponential notation, duplicate keys and unpaired surrogates. `parse_integer_json(text)` returns canonical JSON with UTF-16 key order, decoded keys and the canonical values of immediate children. An empty canonical string signals failure. `json_field` returns the canonical token or an empty string for a missing member. `read_json_string` accepts one quoted token and returns its text or `none`. `quote_json` escapes a string without normalization. The reader allows 512,000 input bytes, 12 container levels, 64 keys per object and 4,096 entries per array. A port that accepts more number spellings must still produce exactly the same canonical integers.
* [sha256.dewy](lib/sha256.dewy) hashes a complete array of public bytes according to [FIPS 180-4](https://csrc.nist.gov/pubs/fips/180-4/upd1/final). Checks include the [NIST digest examples](https://csrc.nist.gov/CSRC/media/Projects/Cryptographic-Standards-and-Guidelines/documents/examples/SHA256.pdf). This experimental code has had no independent review. Keep secret-key operations in established implementations.

The library modules can be used independently of LLAP under [MPL 2.0](../LICENSE).
