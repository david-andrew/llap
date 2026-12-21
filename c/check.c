// SPDX-License-Identifier: MPL-2.0
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. See https://mozilla.org/MPL/2.0/ for a copy.

/* Standalone demonstration of a single proof. Use disposable profiles. */
#include "llap.h"
#include <stdio.h>
#include <stdlib.h>
#include <time.h>

static uint64_t now(void) {
    struct timespec stamp;
    if (timespec_get(&stamp, TIME_UTC) != TIME_UTC || stamp.tv_sec < 0)
        return UINT64_MAX;
    return (uint64_t)stamp.tv_sec * 1000 + (uint64_t)stamp.tv_nsec / 1000000;
}

int main(int argc, char **argv) {
    llap_challenge *check = argc == 2 ? llap_begin(argv[1], now()) : NULL;
    if (!check) {
        fputs("Pass a configured HTTPS origin and check your clock and OpenSSL setup.\n",
              stderr);
        return EXIT_FAILURE;
    }
    puts(llap_request(check));
    fflush(stdout);
    fputs("Paste the canonical response from your original device, then press Enter.\n",
          stderr);
    char line[LLAP_PROOF_LIMIT + 1], id[LLAP_ID_LENGTH + 1];
    size_t length = 0;
    int ch;
    while (length < sizeof line && (ch = getchar()) != '\n' && ch != EOF)
        line[length++] = (char)ch;
    if (length && line[length - 1] == '\r')
        length--;
    int ok = !ferror(stdin) && llap_verify(check, line, length, now(), id);
    llap_free(check);
    if (!ok) {
        fputs("Could not verify this response. Start a fresh request.\n", stderr);
        return EXIT_FAILURE;
    }
    printf("Signature verified for %s\n", id);
    puts("No network or identity was checked.");
    return EXIT_SUCCESS;
}
