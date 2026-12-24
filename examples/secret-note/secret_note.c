/* Practice target for Decompile Studio: the note is stored encrypted, so it does not show up in a strings search.
 * Build: gcc -O1 -s -shared -o secret_note.dll secret_note.c */
#include <stddef.h>

static const unsigned char NOTE[] = {
#include "note.inc"
};

/* Each byte is XORed with a key that starts at 0x5A and grows by 7 after every byte. */
__declspec(dllexport) size_t reveal_note(char *out, size_t cap) {
    unsigned char key = 0x5A;
    size_t i;
    if (cap < sizeof NOTE + 1) return 0;
    for (i = 0; i < sizeof NOTE; i++) {
        out[i] = (char)(NOTE[i] ^ key);
        key += 7;
    }
    out[i] = 0;
    return i;
}
