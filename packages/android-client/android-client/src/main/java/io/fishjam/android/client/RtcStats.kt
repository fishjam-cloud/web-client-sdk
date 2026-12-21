package io.fishjam.android.client

/**
 * One entry from an [RTCStatsReport](https://developer.mozilla.org/en-US/docs/Web/API/RTCStatsReport).
 * Array and map fields are dropped. Numbers are [Double].
 */
data class RtcStats(
    val id: String,
    val type: String,
    val timestampUs: Long,
    val members: Map<String, RtcStatMember>
)

/**
 * One value from an [RTCStatsReport](https://developer.mozilla.org/en-US/docs/Web/API/RTCStatsReport) member.
 * Array and map values are dropped. Numbers are [Double].
 */
sealed class RtcStatMember {
    data class Bool(val value: Boolean) : RtcStatMember()

    data class Number(val value: Double) : RtcStatMember()

    data class Text(val value: String) : RtcStatMember()
}

/** `audioLevel` of the first audio `media-source` report, from 0.0 to 1.0. */
internal fun audioLevel(stats: List<RtcStats>): Double? = stats.firstOrNull { stat ->
    stat.type == "media-source" && stat.text("kind") == "audio" && stat.number("audioLevel") != null
}?.number("audioLevel")

private fun RtcStats.number(key: String): Double? = (members[key] as? RtcStatMember.Number)?.value

private fun RtcStats.text(key: String): String? = (members[key] as? RtcStatMember.Text)?.value
