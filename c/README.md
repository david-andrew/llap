# 🖖 LLAP for C services

The [C11 interface](llap.h) can issue and verify a single account-control request, check record signatures, compute event IDs and log checkpoints, and calculate the public comparisons for a profile, a meeting and a receiving device. It uses OpenSSL 3 or later and has no JavaScript runtime dependency. It is separate from [Dewy](../dewy/).

**Scope.** A signature answers “did this key sign my one-time request?” A comparison answers “are we looking at the same public data?” Neither establishes a person's identity. This library does not read a relay, check a chain, validate a device grant, determine whether two profiles are linked or authorize an action. Keep those decisions in the relying application. This is a pilot with no independent security review.

## Try the terminal example

From the LLAP checkout root, with OpenSSL development headers installed, run

```sh
cc -std=c11 -Wall -Wextra -O2 c/llap.c c/check.c -o llap-check -lcrypto
./llap-check https://garden.example
```

Use a disposable profile. In 302.social open **Settings → Verify for another app** on its original device. Copy the one-line request, read the origin, create the response and paste it into the same terminal. Only answer requests you started. Anyone can put an origin into a pasted request. The example does not contact that address or any other service. Treat the profile ID as linkable across sites.

## In an application

1. Call `llap_begin(configured_origin, now_ms)` with the server’s clock. Retain the returned object in this session. A null pointer means failure. Supply a canonical HTTPS origin up to 240 ASCII characters. Use lower-case DNS labels with a final label starting with a letter, or the literal loopback test address `127.0.0.1`. An optional nondefault port is supported. Configure a real, valid site independently. The library only checks its allowed syntax.
2. Send the string from `llap_request(check)` as JSON from your HTTPS origin. Let the person read the origin and explicitly approve the request. For a browser use [the approval exchange](../docs/protocol.md#browser-approval). Serialize its returned object with `canon(proof)` from [events.js](../protocol/events.js) before the browser sends it back. Bind the response to the initiating session and check its actual origin. See the separate [server example](../examples/club/).
3. Call `llap_verify(check, bytes, size, now_ms, id)` once. Supply the raw canonical UTF-8 response, excluding a terminal newline or NUL. Enforce `LLAP_PROOF_LIMIT` while receiving it. The output buffer needs `LLAP_ID_LENGTH + 1` bytes. An exact return value of 1 means the signature checked. All other outcomes require a new request.
4. Call `llap_free(check)` when finished, on cancellation and on timeout. Each object permits one attempt, including failures. Keep its lifetime synchronized with all readers. A correct proof expires after five minutes. For an access decision, check time again after refreshing your own trusted graph and apply [your own rule](../docs/protocol.md#local-connection-policy).

The verifier accepts only the canonical byte order `id`, `request`, `sig` with no whitespace. Its request fields are `nonce`, `origin`, `until`, `v`. All variable fields have fixed width except the exact, locally retained request. This deliberately narrow interface lets the server avoid a general JSON decoder for these bytes. Passing raw input through a lenient parser first can lose duplicate fields.

The implementation checks [OpenSSL random generation](https://docs.openssl.org/3.5/man3/RAND_bytes/), [base64 encoding and decoding](https://docs.openssl.org/3.5/man3/EVP_EncodeInit/) and [one-shot Ed25519 verification](https://docs.openssl.org/3.5/man3/EVP_DigestVerifyInit/). The algorithm takes the whole domain-separated message and a null digest. No signing key is required on the server.

## Check a record

This interface works at the boundary between a strict decoder and an application's history reader. It accepts fields from a decoded record. It does **no JSON parsing**.

1. Apply the [wire format](../docs/protocol.md#wire-format) to the complete input first. Reject invalid UTF-8, duplicate keys, unexpected fields, wrong types, invalid lengths, invalid bodies and out-of-range numbers before converting any field. Keep the input within `LLAP_RECORD_LIMIT` bytes. A C string must not conceal bytes after an embedded NUL.
2. Populate `llap_record` from that object. Use `NULL` for a null predecessor and for absent device and grant fields on v1. Serialize the checked body object into canonical UTF-8, provide those bytes in `body` and their exact length in `body_length`. Never paste a raw JSON fragment from a peer into this field. Keep the input unchanged throughout the call.
3. Supply a separate `char id[LLAP_ID_LENGTH + 1]` and call `llap_verify_record_signature(&record, id)`. It constructs the canonical outer fields and checks the correct signature prefix and signing key for v1 or v2. On success it returns 1 and writes the ID of the full signed record. Discard input on any other return value. Before asking OpenSSL, it applies the [signature validity rule](../docs/protocol.md#signature-validity), so the answer for an unusual key or signature never depends on the library version.
4. Check the predecessor, current device authority, allowed action, references, time and local rules on the **same validated representation**. A device signature alone cannot authorize an action on the owner's behalf.
5. To mirror a relay, call `llap_checkpoint(prior, id, next)` once per accepted log position. Use `NULL` for the first prior, then the last checkpoint and a distinct `char next[LLAP_ID_LENGTH + 1]` each time. Check for success and compare the page checkpoints before replacing local state. A replayed duplicate never adds another position to your own deduplicated log. Each upstream retains its own order.

The [signed replay examples](../docs/replay.json) include both versions, early and delayed revocations, conflicting histories and the expected final checkpoints. Their synthetic records must stay out of real logs.

## Compare in person

Use `llap_profile` with a full public profile key. For `llap_meeting`, supply two distinct profile keys and the active pair’s zero, one or two cut IDs in either order. For `llap_device`, supply the full verified binding. Recheck it after display if a device or grant changes. All inputs are NUL-terminated canonical ASCII strings.

On success, `positions[0..7]` holds zero-based indices into a reviewed [word list](../words/). Display all eight in order, down the first column and then down the second. The `hex` field is the shorter fallback. A comparison is public. Never use it as a password.

## Interoperability

The optional [test harness](interop.mjs) requires Node 24.12 or later to act as an independent signer. Run `node c/interop.mjs`. It builds two temporary executables, checks comparisons, signatures, IDs, checkpoints and approvals across implementations and removes the executables. Set `CC=clang SANITIZE=1` to use Clang’s address and undefined behavior checks.
