#include "body.h"

/* SBUILD_CANARY is canary.txt, stripped (CMakeLists.txt). */
const char *body(void) { return "cpp:" SBUILD_CANARY; }
