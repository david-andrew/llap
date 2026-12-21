// SPDX-License-Identifier: MPL-2.0
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. See https://mozilla.org/MPL/2.0/ for a copy.

/* Test harness only. Its clock is supplied by the interoperability test. */
#include "llap.h"
#include <assert.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

static int proof(const char *origin, uint64_t start, uint64_t when) {
    llap_challenge *check = llap_begin(origin, start);
    if (!check)
        return 1;
    puts(llap_request(check));
    fflush(stdout);

    char data[LLAP_PROOF_LIMIT + 1], id[LLAP_ID_LENGTH + 1];
    size_t length = fread(data, 1, sizeof data, stdin);
    assert(!ferror(stdin));
    int valid = llap_verify(check, data, length, when, id);
    if (valid) {
        assert(strlen(id) == LLAP_ID_LENGTH);
        puts(id);
    } else {
        assert(id[0] == '\0');
        puts("declined");
    }
    assert(!llap_verify(check, data, length, start, id));
    assert(id[0] == '\0');
    llap_free(check);
    return 0;
}

int main(int argc, char **argv) {
    assert(!llap_begin(NULL, 0));
    assert(!llap_begin("https://example.org", UINT64_MAX));
    assert(!llap_request(NULL));
    llap_free(NULL);
    if (argc < 3)
        return 1;
    if (!strcmp(argv[1], "proof") && argc == 5)
        return proof(argv[2], strtoull(argv[3], NULL, 10), strtoull(argv[4], NULL, 10));

    llap_comparison out;
    int ok = 0;
    if (!strcmp(argv[1], "profile") && argc == 3)
        ok = llap_profile(argv[2], &out);
    if (!strcmp(argv[1], "device") && argc == 6)
        ok = llap_device(argv[2], argv[3], argv[4], argv[5], &out);
    if (!strcmp(argv[1], "meeting") && argc >= 4 && argc <= 7) {
        const char *epoch[3] = {NULL, NULL, NULL};
        for (int i = 4; i < argc; i++)
            epoch[i - 4] = argv[i];
        ok = llap_meeting(argv[2], argv[3], epoch, (size_t)(argc - 4), &out);
    }
    if (!ok)
        return 1;
    printf("%s", out.hex);
    for (size_t i = 0; i < 8; i++)
        printf(" %u", (unsigned)out.positions[i]);
    putchar('\n');
    return 0;
}
