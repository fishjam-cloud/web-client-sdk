#ifndef FISHJAM_IOS_LOG_H
#define FISHJAM_IOS_LOG_H

#include <stdint.h>

// Called from fishjam-core. Defined in FishjamLog.c.
void fishjam_ios_log(int32_t level, const char *message);

#endif
