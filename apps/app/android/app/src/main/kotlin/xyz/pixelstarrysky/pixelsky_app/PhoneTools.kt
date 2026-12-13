package xyz.pixelstarrysky.pixelsky_app

import android.app.Activity
import android.content.Intent
import android.content.IntentFilter
import android.net.Uri
import android.os.BatteryManager
import android.provider.Settings

private const val TERMUX_PACKAGE = "com.termux"

internal class PhoneTools(
    private val foreground: () -> Boolean,
    private val launch: (Target) -> Boolean,
    private val battery: () -> Battery?,
) {
    enum class Target(val key: String, val action: String) {
        WIFI("wifi", Settings.ACTION_WIFI_SETTINGS),
        BLUETOOTH("bluetooth", Settings.ACTION_BLUETOOTH_SETTINGS),
        APP_SETTINGS("app_settings", Settings.ACTION_APPLICATION_DETAILS_SETTINGS),
        TERMUX("termux", Intent.ACTION_MAIN),
    }

    data class Battery(val level: Int, val scale: Int, val status: Int)

    constructor(activity: Activity, foreground: () -> Boolean) : this(
        foreground,
        launch = { target ->
            val intent = when (target) {
                Target.WIFI, Target.BLUETOOTH -> Intent(target.action)
                Target.APP_SETTINGS -> Intent(target.action, Uri.fromParts("package", activity.packageName, null))
                Target.TERMUX -> activity.packageManager.getLaunchIntentForPackage(TERMUX_PACKAGE)
                    ?.takeIf { it.action == target.action && it.component?.packageName == TERMUX_PACKAGE }
            }
            if (intent == null) false else {
                activity.startActivity(intent)
                true
            }
        },
        battery = {
            activity.registerReceiver(null, IntentFilter(Intent.ACTION_BATTERY_CHANGED))
                ?.takeIf { it.getBooleanExtra(BatteryManager.EXTRA_PRESENT, true) }
                ?.let { state ->
                    Battery(
                        state.getIntExtra(BatteryManager.EXTRA_LEVEL, -1),
                        state.getIntExtra(BatteryManager.EXTRA_SCALE, -1),
                        state.getIntExtra(BatteryManager.EXTRA_STATUS, BatteryManager.BATTERY_STATUS_UNKNOWN),
                    )
                }
        },
    )

    fun open(arguments: Any?): Boolean {
        if (arguments !is Map<*, *> || arguments.size != 1) return false
        val key = arguments["target"] as? String ?: return false
        val target = Target.entries.firstOrNull { it.key == key } ?: return false
        return try {
            foreground() && launch(target)
        } catch (_: RuntimeException) {
            false
        }
    }

    fun status(arguments: Any?): Map<String, Any?> {
        val state = try {
            if (arguments == null && foreground()) battery() else null
        } catch (_: RuntimeException) {
            null
        }
        val percent = state?.takeIf { it.scale > 0 && it.level in 0..it.scale }
            ?.let { (it.level * 100L / it.scale).toInt() }
        val charging = when (state?.status) {
            BatteryManager.BATTERY_STATUS_CHARGING, BatteryManager.BATTERY_STATUS_FULL -> true
            BatteryManager.BATTERY_STATUS_DISCHARGING, BatteryManager.BATTERY_STATUS_NOT_CHARGING -> false
            else -> null
        }
        return mapOf("batteryPercent" to percent, "charging" to charging)
    }
}
