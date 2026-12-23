import Foundation
import Capacitor
import HealthKit

@objc(VantageHealthSyncPlugin)
public class VantageHealthSyncPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "VantageHealthSyncPlugin"
    public let jsName = "VantageHealthSync"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "isAvailable", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "requestPermissions", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "syncRecent", returnType: CAPPluginReturnPromise)
    ]

    private let store = HKHealthStore()

    private func quantityType(for metricKey: String) -> (HKQuantityType, HKUnit, String, Bool, Double)? {
        switch metricKey {
        case "active_energy_burned":
            guard let t = HKQuantityType.quantityType(forIdentifier: .activeEnergyBurned) else { return nil }
            return (t, .kilocalorie(), "kcal", true, 1.0)
        case "basal_energy_burned":
            guard let t = HKQuantityType.quantityType(forIdentifier: .basalEnergyBurned) else { return nil }
            return (t, .kilocalorie(), "kcal", true, 1.0)
        case "step_count":
            guard let t = HKQuantityType.quantityType(forIdentifier: .stepCount) else { return nil }
            return (t, .count(), "steps", true, 1.0)
        case "body_mass":
            guard let t = HKQuantityType.quantityType(forIdentifier: .bodyMass) else { return nil }
            return (t, .gramUnit(with: .kilo), "kg", false, 1.0)
        case "body_fat_pct":
            guard let t = HKQuantityType.quantityType(forIdentifier: .bodyFatPercentage) else { return nil }
            return (t, .percent(), "%", false, 100.0)
        case "lean_body_mass":
            guard let t = HKQuantityType.quantityType(forIdentifier: .leanBodyMass) else { return nil }
            return (t, .gramUnit(with: .kilo), "kg", false, 1.0)
        case "resting_heart_rate":
            guard let t = HKQuantityType.quantityType(forIdentifier: .restingHeartRate) else { return nil }
            return (t, HKUnit.count().unitDivided(by: .minute()), "bpm", false, 1.0)
        case "blood_pressure_systolic":
            guard let t = HKQuantityType.quantityType(forIdentifier: .bloodPressureSystolic) else { return nil }
            return (t, .millimeterOfMercury(), "mmHg", false, 1.0)
        case "blood_pressure_diastolic":
            guard let t = HKQuantityType.quantityType(forIdentifier: .bloodPressureDiastolic) else { return nil }
            return (t, .millimeterOfMercury(), "mmHg", false, 1.0)
        case "hydration_ml":
            guard let t = HKQuantityType.quantityType(forIdentifier: .dietaryWater) else { return nil }
            return (t, .literUnit(with: .milli), "ml", true, 1.0)
        case "workout_minutes":
            guard let t = HKQuantityType.quantityType(forIdentifier: .appleExerciseTime) else { return nil }
            return (t, .minute(), "min", true, 1.0)
        default:
            return nil
        }
    }

    @objc func isAvailable(_ call: CAPPluginCall) {
        call.resolve(["available": HKHealthStore.isHealthDataAvailable(), "source": "apple-health"])
    }

    @objc public override func requestPermissions(_ call: CAPPluginCall) {
        guard HKHealthStore.isHealthDataAvailable() else {
            call.resolve(["granted": false, "reason": "HealthKit unavailable on this device"])
            return
        }
        let keys = call.getArray("metricKeys", String.self) ?? []
        var readTypes = Set<HKObjectType>()
        for key in keys {
            if key == "sleep_hours", let sleepType = HKObjectType.categoryType(forIdentifier: .sleepAnalysis) {
                readTypes.insert(sleepType)
            } else if key == "total_energy_burned" {
                if let a = HKQuantityType.quantityType(forIdentifier: .activeEnergyBurned) { readTypes.insert(a) }
                if let b = HKQuantityType.quantityType(forIdentifier: .basalEnergyBurned) { readTypes.insert(b) }
            } else if let resolved = quantityType(for: key) {
                readTypes.insert(resolved.0)
            }
        }
        if readTypes.isEmpty {
            call.resolve(["granted": false, "reason": "No supported metricKeys requested"])
            return
        }
        store.requestAuthorization(toShare: nil, read: readTypes) { success, error in
            DispatchQueue.main.async {
                call.resolve([
                    "granted": success,
                    "error": error?.localizedDescription ?? NSNull()
                ])
            }
        }
    }

    @objc func syncRecent(_ call: CAPPluginCall) {
        guard HKHealthStore.isHealthDataAvailable() else {
            call.resolve(["samples": []])
            return
        }
        let keys = call.getArray("metricKeys", String.self) ?? []
        let days = max(1, min(30, call.getInt("days") ?? 3))
        let calendar = Calendar.current
        let now = Date()
        let startOfToday = calendar.startOfDay(for: now)
        guard let startDate = calendar.date(byAdding: .day, value: -(days - 1), to: startOfToday) else {
            call.resolve(["samples": []])
            return
        }

        let formatter = DateFormatter()
        formatter.dateFormat = "yyyy-MM-dd"
        formatter.timeZone = TimeZone.current
        let tzName = TimeZone.current.identifier

        let group = DispatchGroup()
        let lock = NSLock()
        var samples: [[String: Any]] = []
        var activeByDay: [String: Double] = [:]
        var basalByDay: [String: Double] = [:]

        let effectiveKeys = Set(keys).union(keys.contains("total_energy_burned") ? ["active_energy_burned", "basal_energy_burned"] : [])

        for key in effectiveKeys {
            if key == "sleep_hours", let sleepType = HKObjectType.categoryType(forIdentifier: .sleepAnalysis) {
                group.enter()
                let predicate = HKQuery.predicateForSamples(withStart: startDate, end: now, options: .strictStartDate)
                let query = HKSampleQuery(sampleType: sleepType, predicate: predicate, limit: HKObjectQueryNoLimit, sortDescriptors: nil) { _, results, _ in
                    var hoursByDay: [String: Double] = [:]
                    for case let sample as HKCategorySample in (results ?? []) {
                        if sample.value != HKCategoryValueSleepAnalysis.inBed.rawValue && sample.value != HKCategoryValueSleepAnalysis.awake.rawValue {
                            let dayStr = formatter.string(from: sample.endDate)
                            hoursByDay[dayStr, default: 0.0] += sample.endDate.timeIntervalSince(sample.startDate) / 3600.0
                        }
                    }
                    lock.lock()
                    for (dayStr, hrs) in hoursByDay where hrs > 0 {
                        let val = (hrs * 100).rounded() / 100
                        samples.append([
                            "source": "apple-health",
                            "metricKey": "sleep_hours",
                            "onDate": dayStr,
                            "value": val,
                            "unit": "h",
                            "timeZone": tzName,
                            "retryKey": "apple-health:sleep_hours:\(dayStr)"
                        ])
                    }
                    lock.unlock()
                    group.leave()
                }
                store.execute(query)
                continue
            }

            guard let (qType, unit, unitLabel, isCumulative, scale) = quantityType(for: key) else { continue }
            group.enter()
            let options: HKStatisticsOptions = isCumulative ? .cumulativeSum : .mostRecent
            let interval = DateComponents(day: 1)
            let predicate = HKQuery.predicateForSamples(withStart: startDate, end: now, options: .strictStartDate)
            let query = HKStatisticsCollectionQuery(
                quantityType: qType,
                quantitySamplePredicate: predicate,
                options: options,
                anchorDate: startOfToday,
                intervalComponents: interval
            )
            query.initialResultsHandler = { _, collection, _ in
                if let collection = collection {
                    collection.enumerateStatistics(from: startDate, to: now) { stats, _ in
                        let quantity = isCumulative ? stats.sumQuantity() : stats.mostRecentQuantity()
                        if let q = quantity {
                            let val = (q.doubleValue(for: unit) * scale * 100).rounded() / 100
                            let dayStr = formatter.string(from: stats.startDate)
                            lock.lock()
                            if key == "active_energy_burned" { activeByDay[dayStr] = val }
                            if key == "basal_energy_burned" { basalByDay[dayStr] = val }
                            if keys.contains(key) {
                                samples.append([
                                    "source": "apple-health",
                                    "metricKey": key,
                                    "onDate": dayStr,
                                    "value": val,
                                    "unit": unitLabel,
                                    "timeZone": tzName,
                                    "retryKey": "apple-health:\(key):\(dayStr)"
                                ])
                            }
                            lock.unlock()
                        }
                    }
                }
                group.leave()
            }
            store.execute(query)
        }

        group.notify(queue: .main) {
            if keys.contains("total_energy_burned") {
                let allDays = Set(activeByDay.keys).union(basalByDay.keys)
                for dayStr in allDays {
                    let total = ((activeByDay[dayStr] ?? 0) + (basalByDay[dayStr] ?? 0))
                    if total > 0 {
                        samples.append([
                            "source": "apple-health",
                            "metricKey": "total_energy_burned",
                            "onDate": dayStr,
                            "value": (total * 100).rounded() / 100,
                            "unit": "kcal",
                            "timeZone": tzName,
                            "retryKey": "apple-health:total_energy_burned:\(dayStr)"
                        ])
                    }
                }
            }
            call.resolve(["samples": samples])
        }
    }
}
