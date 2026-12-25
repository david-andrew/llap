// SPDX-License-Identifier: MPL-2.0
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. See https://mozilla.org/MPL/2.0/ for a copy.

#include "llap.h"
#include <inttypes.h>
#include <openssl/evp.h>
#include <openssl/rand.h>
#include <stdatomic.h>
#include <stdbool.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

struct llap_challenge {
    char request[384];
    uint64_t expires;
    atomic_bool used;
};

static bool lower(char c) { return c >= 'a' && c <= 'z'; }
static bool digit(char c) { return c >= '0' && c <= '9'; }

/* A narrow configured subset of HTTPS origins with no JSON escapes.
 * Handle the loopback test address explicitly. Avoid IPv4 shorthand. */
static bool valid_origin(const char *origin) {
    if (!origin || strncmp(origin, "https://", 8) != 0 || strlen(origin) > 240)
        return false;
    const char *host = origin + 8;
    const char *end = host + strcspn(host, ":");
    if (*end) {
        uint32_t port = 0;
        if (!end[1] || end[1] == '0')
            return false;
        for (const char *p = end + 1; *p; p++) {
            if (!digit(*p))
                return false;
            port = port * 10 + (unsigned)(*p - '0');
            if (port > 65535)
                return false;
        }
        if (port == 443)
            return false;
    }
    if (end - host == 9 && !memcmp(host, "127.0.0.1", 9))
        return true;
    const char *label = host;
    for (const char *p = host; p <= end; p++) {
        if (p == end || *p == '.') {
            if (p == label || p - label > 63 || *label == '-' || p[-1] == '-')
                return false;
            if (p == end)
                return lower(*label);
            label = p + 1;
        } else if (!lower(*p) && !digit(*p) && *p != '-')
            return false;
    }
    return false;
}

enum { SIG_LENGTH = 86, BASE64_LIMIT = 88 };

/* Only the fixed LLAP lengths for IDs, nonces and signatures. */
static int encode(const unsigned char *bytes, int n, char text[BASE64_LIMIT + 1]) {
    if (n != 32 && n != 64)
        return 0;
    unsigned char padded[BASE64_LIMIT + 1];
    int full = EVP_EncodeBlock(padded, bytes, n);
    if (full != 4 * ((n + 2) / 3))
        return 0;
    int size = (n * 4 + 2) / 3;
    for (int i = 0; i < size; i++) {
        char c = (char)padded[i];
        text[i] = c == '+' ? '-' : c == '/' ? '_' : c;
    }
    text[size] = '\0';
    return size;
}

static bool decode(const char *s, int n, unsigned char *bytes) {
    if (n != 32 && n != 64)
        return false;
    int length = (n * 4 + 2) / 3;
    int full = 4 * ((n + 2) / 3);
    unsigned char padded[BASE64_LIMIT], data[BASE64_LIMIT / 4 * 3];
    memset(padded, '=', sizeof padded);
    for (int i = 0; i < length; i++) {
        char c = s[i];
        if (!lower(c) && !(c >= 'A' && c <= 'Z') && !digit(c) && c != '-' && c != '_')
            return false;
        padded[i] = (unsigned char)(c == '-' ? '+' : c == '_' ? '/' : c);
    }
    if (EVP_DecodeBlock(data, padded, full) != full / 4 * 3)
        return false;
    char exact[BASE64_LIMIT + 1];
    if (encode(data, n, exact) != length || memcmp(exact, s, (size_t)length))
        return false;
    memcpy(bytes, data, (size_t)n);
    return true;
}

llap_challenge *llap_begin(const char *origin, uint64_t now) {
    if (!valid_origin(origin) || now > UINT64_C(9007199254740991) - 300000)
        return NULL;
    unsigned char bytes[32];
    char nonce[BASE64_LIMIT + 1];
    if (RAND_bytes(bytes, sizeof bytes) != 1 || encode(bytes, 32, nonce) != LLAP_ID_LENGTH)
        return NULL;
    llap_challenge *check = malloc(sizeof *check);
    if (!check)
        return NULL;
    atomic_init(&check->used, false);
    check->expires = now + 300000;
    int n = snprintf(check->request, sizeof check->request,
                     "{\"nonce\":\"%s\",\"origin\":\"%s\",\"until\":%" PRIu64 ",\"v\":1}",
                     nonce, origin, check->expires);
    if (n < 0 || (size_t)n >= sizeof check->request) {
        free(check);
        return NULL;
    }
    return check;
}

const char *llap_request(const llap_challenge *check) { return check ? check->request : NULL; }

void llap_free(llap_challenge *check) { free(check); }

/* The same answer as every other reader: a key or R must be the canonical
   encoding of a point outside the small subgroup, and S must be below the
   group order. The library is never asked about anything else. */
static bool strict_point(const unsigned char p[32]) {
    static const unsigned char small[10][32] = {
        {0},
        {[31] = 0x80},
        {[0] = 1},
        {[0] = 1, [31] = 0x80},
        {0x26, 0xe8, 0x95, 0x8f, 0xc2, 0xb2, 0x27, 0xb0, 0x45, 0xc3, 0xf4,
         0x89, 0xf2, 0xef, 0x98, 0xf0, 0xd5, 0xdf, 0xac, 0x05, 0xd3, 0xc6,
         0x33, 0x39, 0xb1, 0x38, 0x02, 0x88, 0x6d, 0x53, 0xfc, 0x05},
        {0x26, 0xe8, 0x95, 0x8f, 0xc2, 0xb2, 0x27, 0xb0, 0x45, 0xc3, 0xf4,
         0x89, 0xf2, 0xef, 0x98, 0xf0, 0xd5, 0xdf, 0xac, 0x05, 0xd3, 0xc6,
         0x33, 0x39, 0xb1, 0x38, 0x02, 0x88, 0x6d, 0x53, 0xfc, 0x85},
        {0xc7, 0x17, 0x6a, 0x70, 0x3d, 0x4d, 0xd8, 0x4f, 0xba, 0x3c, 0x0b,
         0x76, 0x0d, 0x10, 0x67, 0x0f, 0x2a, 0x20, 0x53, 0xfa, 0x2c, 0x39,
         0xcc, 0xc6, 0x4e, 0xc7, 0xfd, 0x77, 0x92, 0xac, 0x03, 0x7a},
        {0xc7, 0x17, 0x6a, 0x70, 0x3d, 0x4d, 0xd8, 0x4f, 0xba, 0x3c, 0x0b,
         0x76, 0x0d, 0x10, 0x67, 0x0f, 0x2a, 0x20, 0x53, 0xfa, 0x2c, 0x39,
         0xcc, 0xc6, 0x4e, 0xc7, 0xfd, 0x77, 0x92, 0xac, 0x03, 0xfa},
        {0xec, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff,
         0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff,
         0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x7f},
        {0xec, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff,
         0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff,
         0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff},
    };
    bool high = (p[31] & 127) == 127 && p[0] >= 0xed;
    for (size_t i = 1; high && i < 31; i++)
        high = p[i] == 0xff;
    if (high)
        return false;
    for (size_t i = 0; i < 10; i++)
        if (!memcmp(p, small[i], 32))
            return false;
    return true;
}

static bool strict_signature(const unsigned char s[64]) {
    static const unsigned char order[32] = {0xed, 0xd3, 0xf5, 0x5c, 0x1a, 0x63, 0x12, 0x58,
                                            0xd6, 0x9c, 0xf7, 0xa2, 0xde, 0xf9, 0xde, 0x14,
                                            [31] = 0x10};
    for (size_t i = 32; i-- > 0;) {
        if (s[32 + i] < order[i])
            return strict_point(s);
        if (s[32 + i] > order[i])
            return false;
    }
    return false;
}

static bool authentic(const unsigned char key[32], const unsigned char signature[64],
                      const unsigned char *message, size_t size) {
    if (!strict_point(key) || !strict_signature(signature))
        return false;
    EVP_PKEY *pub = EVP_PKEY_new_raw_public_key_ex(NULL, "ED25519", NULL, key, 32);
    if (!pub)
        return false;
    EVP_MD_CTX *ctx = EVP_MD_CTX_new();
    bool valid = ctx && EVP_DigestVerifyInit(ctx, NULL, NULL, NULL, pub) == 1 &&
                 EVP_DigestVerify(ctx, signature, 64, message, size) == 1;
    EVP_MD_CTX_free(ctx);
    EVP_PKEY_free(pub);
    return valid;
}

/* The canonical proof has exactly two variable fields of known width.
 * Match every other byte against the request saved in this session. */
int llap_verify(llap_challenge *check, const char *proof, size_t length, uint64_t now,
                char id[LLAP_ID_LENGTH + 1]) {
    if (id)
        id[0] = '\0';
    if (!check || atomic_exchange(&check->used, true) || !proof || !id ||
        length > LLAP_PROOF_LIMIT || now >= check->expires || check->expires - now > 360000)
        return 0;
    static const char lead[] = "{\"id\":\"";
    static const char middle[] = "\",\"request\":";
    static const char tail[] = ",\"sig\":\"";
    static const char close[] = "\"}";
    size_t request_size = strlen(check->request);
    size_t end_id = sizeof lead - 1 + LLAP_ID_LENGTH;
    size_t start_request = end_id + sizeof middle - 1;
    size_t end_request = start_request + request_size;
    size_t start_sig = end_request + sizeof tail - 1;
    size_t end_sig = start_sig + SIG_LENGTH;
    if (length != end_sig + sizeof close - 1 || memcmp(proof, lead, sizeof lead - 1) ||
        memcmp(proof + end_id, middle, sizeof middle - 1) ||
        memcmp(proof + start_request, check->request, request_size) ||
        memcmp(proof + end_request, tail, sizeof tail - 1) ||
        memcmp(proof + end_sig, close, sizeof close - 1))
        return 0;
    const char *key = proof + (sizeof lead - 1);
    unsigned char pub[32], sig[64];
    if (!decode(key, 32, pub) || !decode(proof + start_sig, 64, sig))
        return 0;

    static const char prefix[] = "llap.membership.v1\n";
    unsigned char message[sizeof prefix + LLAP_PROOF_LIMIT];
    memcpy(message, prefix, sizeof prefix - 1);
    memcpy(message + sizeof prefix - 1, proof, end_request);
    message[sizeof prefix - 1 + end_request] = '}';
    if (!authentic(pub, sig, message, sizeof prefix + end_request))
        return 0;
    memcpy(id, key, LLAP_ID_LENGTH);
    id[LLAP_ID_LENGTH] = '\0';
    return 1;
}

static bool valid_id(const char *id) {
    unsigned char bytes[32];
    return id && strlen(id) == LLAP_ID_LENGTH && decode(id, 32, bytes);
}

static int digest_id(const char *data, size_t length, char out[LLAP_ID_LENGTH + 1]) {
    unsigned char digest[EVP_MAX_MD_SIZE];
    unsigned int size;
    char text[BASE64_LIMIT + 1];
    if (EVP_Digest(data, length, digest, &size, EVP_sha256(), NULL) != 1 || size != 32 ||
        encode(digest, 32, text) != LLAP_ID_LENGTH)
        return 0;
    memcpy(out, text, LLAP_ID_LENGTH + 1);
    return 1;
}

int llap_checkpoint(const char *prior, const char *event, char next[LLAP_ID_LENGTH + 1]) {
    if (!next)
        return 0;
    next[0] = '\0';
    if ((prior && !valid_id(prior)) || !valid_id(event))
        return 0;
    char message[sizeof "llap.log.v1\n\n" + 2 * LLAP_ID_LENGTH];
    int n = snprintf(message, sizeof message, "llap.log.v1\n%s\n%s", prior ? prior : "", event);
    return n > 0 && (size_t)n < sizeof message && digest_id(message, (size_t)n, next);
}

/* Only the body is variable-length JSON. It must come from the caller's
 * validated representation. Build both envelopes from the same fields. */
static int envelope(char *out, size_t room, const llap_record *r, bool with_signature) {
    char device[sizeof ",\"device\":\"\",\"grant\":\"\"" + 2 * LLAP_ID_LENGTH] = "";
    char prev[LLAP_ID_LENGTH + 3] = "null";
    char signature[sizeof ",\"sig\":\"\"" + SIG_LENGTH] = "";
    if (r->device && snprintf(device, sizeof device, ",\"device\":\"%s\",\"grant\":\"%s\"",
                              r->device, r->grant) != (int)sizeof device - 1)
        return -1;
    if (r->prev && snprintf(prev, sizeof prev, "\"%s\"", r->prev) != (int)sizeof prev - 1)
        return -1;
    if (with_signature &&
        snprintf(signature, sizeof signature, ",\"sig\":\"%s\"", r->sig) != (int)sizeof signature - 1)
        return -1;
    return snprintf(out, room,
                    "{\"author\":\"%s\",\"body\":%.*s%s,\"prev\":%s%s,\"time\":%" PRIu64 ",\"v\":%u}",
                    r->author, (int)r->body_length, r->body, device, prev, signature, r->time, r->v);
}

int llap_verify_record_signature(const llap_record *r, char id[LLAP_ID_LENGTH + 1]) {
    if (!id)
        return 0;
    id[0] = '\0';
    if (!r || !valid_id(r->author) || (r->prev && !valid_id(r->prev)) ||
        r->time > UINT64_C(9007199254740991) || !r->sig || strlen(r->sig) != SIG_LENGTH ||
        !r->body || r->body_length < 2 || r->body_length > LLAP_RECORD_LIMIT ||
        r->body[0] != '{' || r->body[r->body_length - 1] != '}')
        return 0;
    if (r->v == 1) {
        if (r->device || r->grant)
            return 0;
    } else if (r->v != 2 || !r->prev || !valid_id(r->device) || !valid_id(r->grant))
        return 0;
    for (size_t i = 0; i < r->body_length; i++)
        if ((unsigned char)r->body[i] < 32)
            return 0;
    unsigned char key[32], signature[64];
    if (!decode(r->device ? r->device : r->author, 32, key) || !decode(r->sig, 64, signature))
        return 0;

    const char *prefix = r->v == 1 ? "llap.event.v1\n" : "llap.event.v2\n";
    const size_t lead = strlen(prefix);
    const size_t room = r->body_length + 512;
    char *bytes = malloc(lead + room);
    if (!bytes)
        return 0;
    int ok = 0;
    memcpy(bytes, prefix, lead);
    int n = envelope(bytes + lead, room, r, false);
    if (n > 0 && (size_t)n < room && n <= LLAP_RECORD_LIMIT &&
        authentic(key, signature, (unsigned char *)bytes, lead + (size_t)n)) {
        n = envelope(bytes, room, r, true);
        if (n > 0 && (size_t)n < room && n <= LLAP_RECORD_LIMIT)
            ok = digest_id(bytes, (size_t)n, id);
    }
    free(bytes);
    return ok;
}

static int compare(const char *text, llap_comparison *out) {
    unsigned char hash[EVP_MAX_MD_SIZE];
    unsigned int size;
    if (!out || EVP_Digest(text, strlen(text), hash, &size, EVP_sha256(), NULL) != 1 ||
        size != 32)
        return 0;
    static const char hex[] = "0123456789ABCDEF";
    for (int i = 0; i < 10; i++) {
        out->hex[i * 2] = hex[hash[i] >> 4];
        out->hex[i * 2 + 1] = hex[hash[i] & 15];
    }
    out->hex[20] = '\0';
    /* The first 88 bits are eight unsigned 11-bit dictionary positions. */
    uint32_t value = 0;
    unsigned int bits = 0, pos = 0;
    for (int i = 0; i < 11; i++) {
        value = (value << 8) | hash[i];
        bits += 8;
        if (bits >= 11) {
            bits -= 11;
            out->positions[pos++] = (uint16_t)((value >> bits) & 2047);
        }
    }
    return 1;
}

int llap_profile(const char *id, llap_comparison *out) {
    if (!valid_id(id))
        return 0;
    char payload[80];
    int size = snprintf(payload, sizeof payload, "llap.meet.v1/%s", id);
    return size > 0 && (size_t)size < sizeof payload && compare(payload, out);
}

static void order(const char **a, const char **b) {
    if (strcmp(*a, *b) > 0) {
        const char *tmp = *a;
        *a = *b;
        *b = tmp;
    }
}

int llap_meeting(const char *a, const char *b, const char *const *epoch, size_t count,
                 llap_comparison *out) {
    if (!valid_id(a) || !valid_id(b) || !strcmp(a, b) || count > 2 || (count && !epoch))
        return 0;
    for (size_t i = 0; i < count; i++)
        if (!valid_id(epoch[i]))
            return 0;
    order(&a, &b);
    char cuts[100] = "";
    int n = 0;
    if (count == 1)
        n = snprintf(cuts, sizeof cuts, "\"%s\"", epoch[0]);
    if (count == 2) {
        const char *first = epoch[0], *second = epoch[1];
        order(&first, &second);
        n = snprintf(cuts, sizeof cuts, "\"%s\",\"%s\"", first, second);
    }
    if (n < 0 || (size_t)n >= sizeof cuts)
        return 0;
    char payload[256];
    int size =
        snprintf(payload, sizeof payload,
                 "llap.compare.v1\n{\"epoch\":[%s],\"keys\":[\"%s\",\"%s\"]}", cuts, a, b);
    return size > 0 && (size_t)size < sizeof payload && compare(payload, out);
}

int llap_device(const char *owner, const char *slot, const char *key, const char *box,
                llap_comparison *out) {
    if (!valid_id(owner) || !valid_id(slot) || !valid_id(key) || !valid_id(box) ||
        (!strcmp(owner, slot) != !strcmp(owner, key)))
        return 0;
    char payload[256];
    int size = snprintf(payload, sizeof payload,
                        "llap.device.compare.v1\n{\"box\":\"%s\",\"key\":\"%s\",\"owner\":\"%"
                        "s\",\"slot\":\"%s\"}",
                        box, key, owner, slot);
    return size > 0 && (size_t)size < sizeof payload && compare(payload, out);
}
