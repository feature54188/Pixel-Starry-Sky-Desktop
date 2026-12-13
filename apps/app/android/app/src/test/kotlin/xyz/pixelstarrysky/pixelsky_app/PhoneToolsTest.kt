package xyz.pixelstarrysky.pixelsky_app

import android.os.BatteryManager

private val unknown = mapOf("batteryPercent" to null, "charging" to null)

private fun fixedTargets() {
    val actions = mutableListOf<String>()
    val tools = PhoneTools({ true }, { target -> actions.add(target.action) }, { null })
    val expected = mapOf(
        "wifi" to "android.settings.WIFI_SETTINGS",
        "bluetooth" to "android.settings.BLUETOOTH_SETTINGS",
        "app_settings" to "android.settings.APPLICATION_DETAILS_SETTINGS",
        "termux" to "android.intent.action.MAIN",
    )
    for (target in expected.keys) check(tools.open(mapOf("target" to target)))
    check(actions == expected.values.toList())
}

private fun invalidArguments() {
    val tools = PhoneTools({ true }, { throw AssertionError("Unexpected launch") }, { throw AssertionError("Unexpected read") })
    val invalid = listOf(
        null, "wifi", listOf("wifi"), emptyMap<String, String>(), mapOf("action" to "wifi"),
        mapOf("target" to null), mapOf("target" to 1), mapOf("target" to listOf("wifi")),
        mapOf("target" to "WIFI"), mapOf("target" to "wifi "), mapOf("target" to "other"),
        mapOf("target" to "android.settings.WIFI_SETTINGS"), mapOf("target" to "com.termux"),
    )
    for (arguments in invalid) check(!tools.open(arguments))
    for (extra in listOf("command", "file", "uri", "package", "extras", "intent")) {
        check(!tools.open(mapOf("target" to "termux", extra to null)))
    }
    check(tools.status(mapOf("target" to "wifi")) == unknown)
}

private fun foregroundRequired() {
    var active = false
    var launches = 0
    var reads = 0
    val tools = PhoneTools({ active }, { launches++; true }, { reads++; null })
    for (target in PhoneTools.Target.entries) check(!tools.open(mapOf("target" to target.key)))
    check(tools.status(null) == unknown)
    check(launches == 0 && reads == 0)
    active = true
    check(tools.open(mapOf("target" to "wifi")))
    check(tools.status(null) == unknown)
    active = false
    check(!tools.open(mapOf("target" to "wifi")))
    check(tools.status(null) == unknown)
    check(launches == 1 && reads == 1)
}

private fun unavailableActions() {
    val missing = PhoneTools({ true }, { target -> target != PhoneTools.Target.TERMUX }, { null })
    check(!missing.open(mapOf("target" to "termux")))
    val denied = PhoneTools({ true }, { throw SecurityException() }, { throw IllegalStateException() })
    check(!denied.open(mapOf("target" to "app_settings")))
    check(denied.status(null) == unknown)
}

private fun batteryBoundaries() {
    fun verify(level: Int, scale: Int, status: Int, percent: Int?, charging: Boolean?) {
        val tools = PhoneTools({ true }, { false }, { PhoneTools.Battery(level, scale, status) })
        check(tools.status(null) == mapOf("batteryPercent" to percent, "charging" to charging))
    }
    verify(0, 100, BatteryManager.BATTERY_STATUS_DISCHARGING, 0, false)
    verify(3, 4, BatteryManager.BATTERY_STATUS_CHARGING, 75, true)
    verify(Int.MAX_VALUE, Int.MAX_VALUE, BatteryManager.BATTERY_STATUS_FULL, 100, true)
    verify(50, 100, BatteryManager.BATTERY_STATUS_UNKNOWN, 50, null)
    verify(0, 0, BatteryManager.BATTERY_STATUS_NOT_CHARGING, null, false)
    verify(-1, 100, BatteryManager.BATTERY_STATUS_CHARGING, null, true)
    verify(101, 100, -1, null, null)
    verify(0, -1, 99, null, null)
}

fun main() {
    val cases = listOf(::fixedTargets, ::invalidArguments, ::foregroundRequired, ::unavailableActions, ::batteryBoundaries)
    for (test in cases) test()
    println("PhoneToolsTest: ${cases.size}/${cases.size} passed")
}
