# 🖖 LLAP in Dewy

This is a standalone reader for small, already verified graphs and a way to reproduce LLAP’s public comparison words. The code is pure Dewy. It uses no foreign libraries or package manager. Signing, replay, device authority and network transport still belong to the [JavaScript implementation](../protocol/). Never give a raw list of claimed links the same weight as a verified graph.

## Run

Use the [Dewy compiler](https://dewy-lang.org/). These commands run from the LLAP checkout root. Testing used the native Linux x86-64 compiler reporting `0.0.0-dev.0`. Development builds can differ.

```sh
dewy test dewy/spec.dewy
dewy dewy/vectors.dewy
```

The first command checks the shared English dictionary, the published example, encoding boundaries, SHA-256 test vectors, path selection and independent report weights. The second prints deterministic test cases. To compare those cases to a separate implementation, run `node dewy/interop.mjs` on Node 24.12 or newer with `dewy` in PATH. This optional test harness launches the complete Dewy executable and compares its output. No JavaScript runs inside the reader.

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

## Standalone library modules

* [graph.dewy](lib/graph.dewy) builds undirected graphs, labels connected components, skips excluded vertices during breadth-first search and reconstructs individual routes.
* [encoding.dewy](lib/encoding.dewy) provides checked unsigned decimal parsing into a signed 64-bit integer, unsigned bit unpacking, hex rendering, bytewise ordering and unpadded base64url validation.
* [sha256.dewy](lib/sha256.dewy) hashes a complete array of public bytes according to [FIPS 180-4](https://csrc.nist.gov/pubs/fips/180-4/upd1/final). Checks include the [NIST digest examples](https://csrc.nist.gov/CSRC/media/Projects/Cryptographic-Standards-and-Guidelines/documents/examples/SHA256.pdf). This experimental code has had no independent review. Keep secret-key operations in established implementations.

Each library module stands on its own and can be used independently of LLAP under [MPL 2.0](../LICENSE).
