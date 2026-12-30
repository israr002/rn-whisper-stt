package com.tinyasrrn

import android.util.Log

/**
 * Transcript text for log messages. Users' speech stays out of logcat, where other tools and
 * bug reports can read it, unless a developer turns it on for debugging:
 * `adb shell setprop log.tag.TinyAsrRn DEBUG` (reset with `INFO`). Timings are always logged.
 */
internal object LogText {
    private const val TAG = "TinyAsrRn"

    fun of(text: String): String =
        if (Log.isLoggable(TAG, Log.DEBUG)) text else "<${text.length} chars>"
}
