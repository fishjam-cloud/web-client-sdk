package io.fishjam.example

import io.fishjam.android.client.RtcStatMember
import io.fishjam.android.client.RtcStats

/** `bytesReceived` of the video `inbound-rtp` report. */
internal fun inboundVideoBytesReceived(stats: List<RtcStats>): Double? = stats.firstOrNull { stat ->
    stat.type == "inbound-rtp" && stat.text("kind") == "video" && stat.number("bytesReceived") != null
}?.number("bytesReceived")

/**
 * Kilobits per second, where one kilobit is 1024 bits.
 * `null` when the interval is empty or the counter went backwards.
 */
internal fun receivedKilobitsPerSecond(previousBytes: Double, bytes: Double, elapsedSeconds: Double): Long? {
    if (elapsedSeconds <= 0.0 || bytes < previousBytes) return null
    return ((bytes - previousBytes) * 8.0 / elapsedSeconds / 1024.0).toLong()
}

private fun RtcStats.number(key: String): Double? = (members[key] as? RtcStatMember.Number)?.value

private fun RtcStats.text(key: String): String? = (members[key] as? RtcStatMember.Text)?.value
