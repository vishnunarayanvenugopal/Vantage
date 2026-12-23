package com.vantage.mobile.plugins

import android.content.Context
import androidx.health.connect.client.HealthConnectClient
import androidx.health.connect.client.permission.HealthPermission
import androidx.health.connect.client.records.*
import androidx.health.connect.client.request.ReadRecordsRequest
import androidx.health.connect.client.time.TimeRangeFilter
import com.getcapacitor.JSArray
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import java.time.Instant
import java.time.LocalDate
import java.time.ZoneId
import java.time.Duration
import kotlin.math.roundToInt
import kotlin.reflect.KClass

/**
 * Android Google Health Connect Capacitor Plugin implementing the identical
 * `VantageHealthSync` JS bridge as iOS `VantageHealthSyncPlugin.swift`.
 * Emits generic { source: "health-connect", metricKey, onDate, value, unit, timeZone, retryKey }
 * records for POST /api/v1/connectors/sync.
 */
@CapacitorPlugin(name = "VantageHealthSync")
class VantageHealthConnectPlugin : Plugin() {

    private fun recordClassFor(metricKey: String): KClass<out Record>? = when (metricKey) {
        "active_energy_burned" -> ActiveCaloriesBurnedRecord::class
        "basal_energy_burned" -> BasalMetabolicRateRecord::class
        "total_energy_burned" -> TotalCaloriesBurnedRecord::class
        "step_count" -> StepsRecord::class
        "body_mass" -> WeightRecord::class
        "body_fat_pct" -> BodyFatRecord::class
        "lean_body_mass" -> LeanBodyMassRecord::class
        "sleep_hours" -> SleepSessionRecord::class
        "resting_heart_rate" -> RestingHeartRateRecord::class
        "blood_pressure_systolic", "blood_pressure_diastolic" -> BloodPressureRecord::class
        "hydration_ml" -> HydrationRecord::class
        "workout_minutes" -> ExerciseSessionRecord::class
        else -> null
    }

    private fun sdkAvailable(ctx: Context): Boolean =
        HealthConnectClient.getSdkStatus(ctx) == HealthConnectClient.SDK_AVAILABLE

    @PluginMethod
    fun isAvailable(call: PluginCall) {
        val ret = JSObject()
        ret.put("available", sdkAvailable(context))
        ret.put("source", "health-connect")
        call.resolve(ret)
    }

    @PluginMethod
    override fun requestPermissions(call: PluginCall) {
        if (!sdkAvailable(context)) {
            call.resolve(JSObject().put("granted", false).put("reason", "Health Connect unavailable on this device"))
            return
        }
        val keys = call.getArray("metricKeys")?.toList<String>() ?: emptyList()
        val permissions = keys.mapNotNull { recordClassFor(it)?.let { cls -> HealthPermission.getReadPermission(cls) } }.toSet()
        if (permissions.isEmpty()) {
            call.resolve(JSObject().put("granted", false).put("reason", "No supported metricKeys requested"))
            return
        }
        val client = HealthConnectClient.getOrCreate(context)
        CoroutineScope(Dispatchers.IO).launch {
            try {
                val granted = client.permissionController.getGrantedPermissions()
                val allGranted = granted.containsAll(permissions)
                call.resolve(
                    JSObject()
                        .put("granted", allGranted)
                        .put("missingCount", permissions.minus(granted).size)
                )
            } catch (e: Exception) {
                call.resolve(JSObject().put("granted", false).put("error", e.message ?: "Permission check failed"))
            }
        }
    }

    @PluginMethod
    fun syncRecent(call: PluginCall) {
        if (!sdkAvailable(context)) {
            call.resolve(JSObject().put("samples", JSArray()))
            return
        }
        val keys = call.getArray("metricKeys")?.toList<String>() ?: emptyList()
        val days = (call.getInt("days") ?: 3).coerceIn(1, 30)
        val zone = ZoneId.systemDefault()
        val tzName = zone.id
        val startInstant = LocalDate.now(zone).minusDays((days - 1).toLong()).atStartOfDay(zone).toInstant()
        val endInstant = Instant.now()
        val range = TimeRangeFilter.between(startInstant, endInstant)
        val client = HealthConnectClient.getOrCreate(context)

        CoroutineScope(Dispatchers.IO).launch {
            val out = JSArray()

            fun emit(metricKey: String, day: String, value: Double, unit: String) {
                val rounded = (value * 100.0).roundToInt() / 100.0
                val obj = JSObject()
                obj.put("source", "health-connect")
                obj.put("metricKey", metricKey)
                obj.put("onDate", day)
                obj.put("value", rounded)
                obj.put("unit", unit)
                obj.put("timeZone", tzName)
                obj.put("retryKey", "health-connect:$metricKey:$day")
                out.put(obj)
            }

            try {
                for (key in keys.distinct()) {
                    when (key) {
                        "step_count" -> {
                            val res = client.readRecords(ReadRecordsRequest(StepsRecord::class, range))
                            val byDay = mutableMapOf<String, Double>()
                            for (r in res.records) {
                                val d = r.endTime.atZone(zone).toLocalDate().toString()
                                byDay[d] = (byDay[d] ?: 0.0) + r.count.toDouble()
                            }
                            byDay.forEach { (d, v) -> emit(key, d, v, "steps") }
                        }
                        "active_energy_burned" -> {
                            val res = client.readRecords(ReadRecordsRequest(ActiveCaloriesBurnedRecord::class, range))
                            val byDay = mutableMapOf<String, Double>()
                            for (r in res.records) {
                                val d = r.endTime.atZone(zone).toLocalDate().toString()
                                byDay[d] = (byDay[d] ?: 0.0) + r.energy.inKilocalories
                            }
                            byDay.forEach { (d, v) -> emit(key, d, v, "kcal") }
                        }
                        "total_energy_burned" -> {
                            val res = client.readRecords(ReadRecordsRequest(TotalCaloriesBurnedRecord::class, range))
                            val byDay = mutableMapOf<String, Double>()
                            for (r in res.records) {
                                val d = r.endTime.atZone(zone).toLocalDate().toString()
                                byDay[d] = (byDay[d] ?: 0.0) + r.energy.inKilocalories
                            }
                            byDay.forEach { (d, v) -> emit(key, d, v, "kcal") }
                        }
                        "basal_energy_burned" -> {
                            val res = client.readRecords(ReadRecordsRequest(BasalMetabolicRateRecord::class, range))
                            val byDay = mutableMapOf<String, Double>()
                            for (r in res.records) {
                                val d = r.time.atZone(zone).toLocalDate().toString()
                                byDay[d] = r.basalMetabolicRate.inKilocaloriesPerDay
                            }
                            byDay.forEach { (d, v) -> emit(key, d, v, "kcal") }
                        }
                        "body_mass" -> {
                            val res = client.readRecords(ReadRecordsRequest(WeightRecord::class, range))
                            val byDay = mutableMapOf<String, Double>()
                            for (r in res.records) {
                                val d = r.time.atZone(zone).toLocalDate().toString()
                                byDay[d] = r.weight.inKilograms
                            }
                            byDay.forEach { (d, v) -> emit(key, d, v, "kg") }
                        }
                        "body_fat_pct" -> {
                            val res = client.readRecords(ReadRecordsRequest(BodyFatRecord::class, range))
                            val byDay = mutableMapOf<String, Double>()
                            for (r in res.records) {
                                val d = r.time.atZone(zone).toLocalDate().toString()
                                byDay[d] = r.percentage.value
                            }
                            byDay.forEach { (d, v) -> emit(key, d, v, "%") }
                        }
                        "lean_body_mass" -> {
                            val res = client.readRecords(ReadRecordsRequest(LeanBodyMassRecord::class, range))
                            val byDay = mutableMapOf<String, Double>()
                            for (r in res.records) {
                                val d = r.time.atZone(zone).toLocalDate().toString()
                                byDay[d] = r.mass.inKilograms
                            }
                            byDay.forEach { (d, v) -> emit(key, d, v, "kg") }
                        }
                        "sleep_hours" -> {
                            val res = client.readRecords(ReadRecordsRequest(SleepSessionRecord::class, range))
                            val byDay = mutableMapOf<String, Double>()
                            for (r in res.records) {
                                val d = r.endTime.atZone(zone).toLocalDate().toString()
                                byDay[d] = (byDay[d] ?: 0.0) + Duration.between(r.startTime, r.endTime).toMinutes() / 60.0
                            }
                            byDay.forEach { (d, v) -> emit(key, d, v, "h") }
                        }
                        "resting_heart_rate" -> {
                            val res = client.readRecords(ReadRecordsRequest(RestingHeartRateRecord::class, range))
                            val byDay = mutableMapOf<String, Double>()
                            for (r in res.records) {
                                val d = r.time.atZone(zone).toLocalDate().toString()
                                byDay[d] = r.beatsPerMinute.toDouble()
                            }
                            byDay.forEach { (d, v) -> emit(key, d, v, "bpm") }
                        }
                        "blood_pressure_systolic", "blood_pressure_diastolic" -> {
                            val res = client.readRecords(ReadRecordsRequest(BloodPressureRecord::class, range))
                            val byDay = mutableMapOf<String, Double>()
                            for (r in res.records) {
                                val d = r.time.atZone(zone).toLocalDate().toString()
                                byDay[d] = if (key == "blood_pressure_systolic") r.systolic.inMillimetersOfMercury else r.diastolic.inMillimetersOfMercury
                            }
                            byDay.forEach { (d, v) -> emit(key, d, v, "mmHg") }
                        }
                        "hydration_ml" -> {
                            val res = client.readRecords(ReadRecordsRequest(HydrationRecord::class, range))
                            val byDay = mutableMapOf<String, Double>()
                            for (r in res.records) {
                                val d = r.endTime.atZone(zone).toLocalDate().toString()
                                byDay[d] = (byDay[d] ?: 0.0) + r.volume.inMilliliters
                            }
                            byDay.forEach { (d, v) -> emit(key, d, v, "ml") }
                        }
                        "workout_minutes" -> {
                            val res = client.readRecords(ReadRecordsRequest(ExerciseSessionRecord::class, range))
                            val byDay = mutableMapOf<String, Double>()
                            for (r in res.records) {
                                val d = r.endTime.atZone(zone).toLocalDate().toString()
                                byDay[d] = (byDay[d] ?: 0.0) + Duration.between(r.startTime, r.endTime).toMinutes().toDouble()
                            }
                            byDay.forEach { (d, v) -> emit(key, d, v, "min") }
                        }
                    }
                }
                call.resolve(JSObject().put("samples", out))
            } catch (e: Exception) {
                call.reject("Health Connect sync error: ${e.message}")
            }
        }
    }
}
