// SPDX-License-Identifier: MPL-2.0
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. See https://mozilla.org/MPL/2.0/ for a copy.

#ifndef LLAP_H
#define LLAP_H

#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

#define LLAP_ID_LENGTH 43
#define LLAP_PROOF_LIMIT 576
#define LLAP_RECORD_LIMIT (500 * 1024)

/* Keep one live challenge in the initiating session. All times are Unix
 * milliseconds from the verifier's clock. Never accept them from a client. */
typedef struct llap_challenge llap_challenge;

/* Configure a canonical HTTPS origin with a lower-case ASCII DNS host.
 * Returns NULL on bad configuration, clock range or randomness failure. */
llap_challenge *llap_begin(const char *origin, uint64_t now);

/* Canonical request JSON, owned by the challenge. */
const char *llap_request(const llap_challenge *check);

/* Consume the attempt, including on failure. Supply exact canonical JSON
 * bytes. Success returns 1 and a NUL-terminated public ID. No graph verdict.
 * The output buffer must be distinct from the input. */
int llap_verify(llap_challenge *check, const char *proof, size_t length, uint64_t now,
                char id[LLAP_ID_LENGTH + 1]);

/* Free only after all users have finished. Also use on cancellation. */
void llap_free(llap_challenge *check);

/* Fields from a strictly decoded record. Provide the canonical UTF-8 body
 * generated from the same validated object used by your application. All
 * strings except body are NUL-terminated. Supply NULL for absent IDs. */
typedef struct {
    unsigned int v;
    const char *author;
    const char *device;
    const char *grant;
    const char *prev;
    uint64_t time;
    const char *body;
    size_t body_length;
    const char *sig;
} llap_record;

/* Check the signature and compute the signed record ID. The caller checks
 * body syntax, canonicalization, history, authorization and current policy.
 * A successful v2 signature says nothing about the validity of the grant.
 * Use a separate output buffer. Success is 1. */
int llap_verify_record_signature(const llap_record *record, char id[LLAP_ID_LENGTH + 1]);

/* Advance the log checkpoint by one accepted insertion. Use NULL for the
 * empty prefix and a separate output buffer. Success is 1. */
int llap_checkpoint(const char *prior, const char *event, char next[LLAP_ID_LENGTH + 1]);

/* Public comparisons. Supply NUL-terminated IDs from verified records.
 * Only use the output on success (1). Positions index a 2048-word list. */
typedef struct {
    uint16_t positions[8];
    char hex[21];
} llap_comparison;

int llap_profile(const char *id, llap_comparison *out);
int llap_meeting(const char *a, const char *b, const char *const *epoch, size_t count,
                 llap_comparison *out);
int llap_device(const char *owner, const char *slot, const char *key, const char *box,
                llap_comparison *out);

#ifdef __cplusplus
}
#endif

#endif
