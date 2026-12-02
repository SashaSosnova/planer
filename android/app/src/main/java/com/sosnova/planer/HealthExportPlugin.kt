package com.sosnova.planer

import androidx.activity.result.ActivityResult
import androidx.health.connect.client.HealthConnectClient
import androidx.health.connect.client.PermissionController
import androidx.health.connect.client.permission.HealthPermission
import androidx.health.connect.client.records.MealType as HcMealType
import androidx.health.connect.client.records.NutritionRecord
import androidx.health.connect.client.records.WeightRecord
import androidx.health.connect.client.records.metadata.Metadata
import androidx.health.connect.client.time.TimeRangeFilter
import androidx.health.connect.client.units.Energy
import androidx.health.connect.client.units.Mass
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.ActivityCallback
import com.getcapacitor.annotation.CapacitorPlugin
import java.time.Instant
import java.time.ZoneId
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch

/**
 * Writes weight and food nutrition into Health Connect so Samsung Health can
 * pull them when the user has linked the two apps.
 */
@CapacitorPlugin(name = "HealthExport")
class HealthExportPlugin : Plugin() {
    private val pluginScope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private val permissionContract = PermissionController.createRequestPermissionResultContract()

    private val writePermissions = setOf(
        HealthPermission.getWritePermission(WeightRecord::class),
        HealthPermission.getWritePermission(NutritionRecord::class),
    )

    override fun handleOnDestroy() {
        super.handleOnDestroy()
        pluginScope.cancel()
    }

    @PluginMethod
    fun isAvailable(call: PluginCall) {
        val status = HealthConnectClient.getSdkStatus(context)
        val available = status == HealthConnectClient.SDK_AVAILABLE
        val reason = when (status) {
            HealthConnectClient.SDK_UNAVAILABLE -> "unavailable"
            HealthConnectClient.SDK_UNAVAILABLE_PROVIDER_UPDATE_REQUIRED -> "not_installed"
            else -> null
        }
        val result = JSObject()
        result.put("available", available)
        if (reason != null) result.put("reason", reason)
        call.resolve(result)
    }

    @PluginMethod
    fun checkAuthorization(call: PluginCall) {
        pluginScope.launch {
            val client = clientOrReject(call) ?: return@launch
            try {
                val granted = client.permissionController.getGrantedPermissions()
                call.resolve(authPayload(granted.containsAll(writePermissions)))
            } catch (e: Exception) {
                call.reject("Failed to check Health Connect permissions.", null, e)
            }
        }
    }

    @PluginMethod
    fun requestAuthorization(call: PluginCall) {
        pluginScope.launch {
            val client = clientOrReject(call) ?: return@launch
            try {
                val granted = client.permissionController.getGrantedPermissions()
                if (granted.containsAll(writePermissions)) {
                    call.resolve(authPayload(true))
                    return@launch
                }
                val intent = permissionContract.createIntent(context, writePermissions)
                startActivityForResult(call, intent, "handlePermissionResult")
            } catch (e: Exception) {
                call.reject("Failed to request Health Connect permissions.", null, e)
            }
        }
    }

    @ActivityCallback
    private fun handlePermissionResult(call: PluginCall?, result: ActivityResult) {
        if (call == null) return
        pluginScope.launch {
            try {
                val client = HealthConnectClient.getOrCreate(context)
                val granted = client.permissionController.getGrantedPermissions()
                call.resolve(authPayload(granted.containsAll(writePermissions)))
            } catch (e: Exception) {
                call.reject("Failed to read Health Connect permissions.", null, e)
            }
        }
    }

    @PluginMethod
    fun saveWeight(call: PluginCall) {
        val clientRecordId = call.getString("clientRecordId")
        val kg = call.getDouble("kg")
        val timeIso = call.getString("time")
        val version = call.getDouble("clientRecordVersion")?.toLong() ?: System.currentTimeMillis()
        if (clientRecordId.isNullOrBlank() || kg == null || timeIso.isNullOrBlank()) {
            call.reject("clientRecordId, kg and time are required")
            return
        }
        pluginScope.launch {
            val client = clientOrReject(call) ?: return@launch
            try {
                ensureWeightWriteAccess(client)
                val time = clampInstant(Instant.parse(timeIso))
                val record = WeightRecord(
                    time = time,
                    zoneOffset = ZoneId.systemDefault().rules.getOffset(time),
                    weight = Mass.kilograms(kg),
                    metadata = Metadata.manualEntry(
                        clientRecordId = clientRecordId,
                        clientRecordVersion = version,
                    ),
                )
                client.insertRecords(listOf(record))
                call.resolve()
            } catch (e: Exception) {
                call.reject(
                    "Failed to save weight to Health Connect: ${e.message ?: e.javaClass.simpleName}",
                    null,
                    e,
                )
            }
        }
    }

    @PluginMethod
    fun saveNutrition(call: PluginCall) {
        val clientRecordId = call.getString("clientRecordId")
        val startIso = call.getString("startTime")
        val endIso = call.getString("endTime")
        val kcal = call.getDouble("kcal")
        val version = call.getDouble("clientRecordVersion")?.toLong() ?: System.currentTimeMillis()
        if (clientRecordId.isNullOrBlank() || startIso.isNullOrBlank() || endIso.isNullOrBlank() || kcal == null) {
            call.reject("clientRecordId, startTime, endTime and kcal are required")
            return
        }
        val protein = call.getDouble("protein")
        val fat = call.getDouble("fat")
        val carbs = call.getDouble("carbs")
        val name = call.getString("name")
        val mealType = mapMealType(call.getString("mealType"))
        pluginScope.launch {
            val client = clientOrReject(call) ?: return@launch
            try {
                ensureNutritionWriteAccess(client)
                val (start, end) = clampInterval(Instant.parse(startIso), Instant.parse(endIso))
                val offset = ZoneId.systemDefault().rules.getOffset(start)
                val record = NutritionRecord(
                    startTime = start,
                    startZoneOffset = offset,
                    endTime = end,
                    endZoneOffset = ZoneId.systemDefault().rules.getOffset(end),
                    energy = Energy.kilocalories(kcal.coerceAtLeast(0.0)),
                    protein = protein?.let { Mass.grams(it.coerceAtLeast(0.0)) },
                    totalFat = fat?.let { Mass.grams(it.coerceAtLeast(0.0)) },
                    totalCarbohydrate = carbs?.let { Mass.grams(it.coerceAtLeast(0.0)) },
                    name = name?.take(100),
                    mealType = mealType,
                    metadata = Metadata.manualEntry(
                        clientRecordId = clientRecordId,
                        clientRecordVersion = version,
                    ),
                )
                client.insertRecords(listOf(record))
                call.resolve()
            } catch (e: Exception) {
                call.reject(
                    "Failed to save nutrition to Health Connect: ${e.message ?: e.javaClass.simpleName}",
                    null,
                    e,
                )
            }
        }
    }

    @PluginMethod
    fun deleteWeight(call: PluginCall) {
        val timeIso = call.getString("time")
        if (timeIso.isNullOrBlank()) {
            call.reject("time is required")
            return
        }
        pluginScope.launch {
            val client = clientOrReject(call) ?: return@launch
            try {
                ensureWeightWriteAccess(client)
                val time = clampInstant(Instant.parse(timeIso))
                client.deleteRecords(
                    WeightRecord::class,
                    TimeRangeFilter.between(time, time.plusSeconds(1)),
                )
                call.resolve()
            } catch (e: Exception) {
                call.reject(
                    "Failed to delete weight from Health Connect: ${e.message ?: e.javaClass.simpleName}",
                    null,
                    e,
                )
            }
        }
    }

    @PluginMethod
    fun deleteNutrition(call: PluginCall) {
        val startIso = call.getString("startTime")
        val endIso = call.getString("endTime")
        val clientRecordId = call.getString("clientRecordId")
        if (startIso.isNullOrBlank() || endIso.isNullOrBlank()) {
            call.reject("startTime and endTime are required")
            return
        }
        pluginScope.launch {
            val client = clientOrReject(call) ?: return@launch
            try {
                ensureNutritionWriteAccess(client)
                val (start, end) = clampInterval(Instant.parse(startIso), Instant.parse(endIso))
                if (!clientRecordId.isNullOrBlank()) {
                    client.deleteRecords(
                        NutritionRecord::class,
                        recordIdsList = emptyList(),
                        clientRecordIdsList = listOf(clientRecordId),
                    )
                } else {
                    client.deleteRecords(
                        NutritionRecord::class,
                        TimeRangeFilter.between(start, end),
                    )
                }
                call.resolve()
            } catch (e: Exception) {
                call.reject(
                    "Failed to delete nutrition from Health Connect: ${e.message ?: e.javaClass.simpleName}",
                    null,
                    e,
                )
            }
        }
    }

    private suspend fun ensureWeightWriteAccess(client: HealthConnectClient) {
        val need = HealthPermission.getWritePermission(WeightRecord::class)
        val granted = client.permissionController.getGrantedPermissions()
        if (!granted.contains(need)) {
            throw IllegalStateException("Нет разрешения WRITE_WEIGHT в Health Connect")
        }
    }

    private suspend fun ensureNutritionWriteAccess(client: HealthConnectClient) {
        val need = HealthPermission.getWritePermission(NutritionRecord::class)
        val granted = client.permissionController.getGrantedPermissions()
        if (!granted.contains(need)) {
            throw IllegalStateException("Нет разрешения WRITE_NUTRITION в Health Connect")
        }
    }

    /** Health Connect rejects future timestamps. */
    private fun clampInstant(value: Instant, now: Instant = Instant.now()): Instant =
        if (value.isAfter(now)) now else value

    private fun clampInterval(
        startRaw: Instant,
        endRaw: Instant,
        now: Instant = Instant.now(),
    ): Pair<Instant, Instant> {
        var end = if (endRaw.isAfter(now)) now else endRaw
        var start = if (startRaw.isAfter(end)) end.minusSeconds(60) else startRaw
        if (!start.isBefore(end)) {
            start = end.minusSeconds(60)
        }
        return start to end
    }

    private fun clientOrReject(call: PluginCall): HealthConnectClient? {
        val status = HealthConnectClient.getSdkStatus(context)
        if (status != HealthConnectClient.SDK_AVAILABLE) {
            call.reject("Health Connect unavailable")
            return null
        }
        return HealthConnectClient.getOrCreate(context)
    }

    private fun authPayload(authorized: Boolean): JSObject {
        val result = JSObject()
        result.put("authorized", authorized)
        return result
    }

    private fun mapMealType(raw: String?): Int {
        return when (raw) {
            "breakfast" -> HcMealType.MEAL_TYPE_BREAKFAST
            "lunch" -> HcMealType.MEAL_TYPE_LUNCH
            "dinner" -> HcMealType.MEAL_TYPE_DINNER
            "snack" -> HcMealType.MEAL_TYPE_SNACK
            else -> HcMealType.MEAL_TYPE_UNKNOWN
        }
    }
}
