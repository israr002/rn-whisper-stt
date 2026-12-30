package com.whisperstt.whisperengine

import java.io.File

/** Which CPU cores this process may use, for choosing thread counts. */
internal object CpuCores {
    // Max frequency per core; cores above the slowest tier count as "fast"
    private val coreMaxFreq: Map<Int, Long> by lazy {
        (0 until Runtime.getRuntime().availableProcessors()).mapNotNull { cpu ->
            File("/sys/devices/system/cpu/cpu$cpu/cpufreq/cpuinfo_max_freq")
                .takeIf { it.canRead() }?.readText()?.trim()?.toLongOrNull()?.let { cpu to it }
        }.toMap()
    }

    /**
     * Thread count for the next run, from the cores this process may use *right now*.
     * In the foreground: one thread per fast core (adding LITTLE cores stalls the pool).
     * Some OEMs (e.g. vivo's h-background cpuset) confine background apps to LITTLE cores
     * even with a foreground service; then spread the work over up to 4 of them instead.
     */
    fun threadsForNow(): Int {
        if (coreMaxFreq.isEmpty()) return 4
        val allowed = allowedCores() ?: coreMaxFreq.keys
        val slowest = coreMaxFreq.values.min()
        val fastAllowed = allowed.count { (coreMaxFreq[it] ?: slowest) > slowest }
        return if (fastAllowed > 0) fastAllowed.coerceAtMost(4) else allowed.size.coerceIn(1, 4)
    }

    /** The device has fast cores, but this process is confined to the slow ones: in the background. */
    fun confinedToSlowCores(): Boolean {
        val slowest = coreMaxFreq.values.minOrNull() ?: return false
        if (coreMaxFreq.values.none { it > slowest }) return false
        val allowed = allowedCores() ?: return false
        return allowed.none { (coreMaxFreq[it] ?: slowest) > slowest }
    }

    // Cpus_allowed_list reflects the cpuset Android moves the process into, e.g. "0-5"
    private fun allowedCores(): Set<Int>? = runCatching {
        val line = File("/proc/self/status").readLines().first { it.startsWith("Cpus_allowed_list:") }
        line.substringAfter(':').trim().split(',').flatMap { part ->
            val (lo, hi) = part.split('-').let { it[0].toInt() to (it.getOrNull(1)?.toInt() ?: it[0].toInt()) }
            (lo..hi).toList()
        }.toSet()
    }.getOrNull()
}
