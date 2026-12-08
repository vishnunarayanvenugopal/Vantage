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

    private func quantityType(for metricKey: String) -> (HKQuantityType, HKUnit, String, Bool)? {
        switch metricKey {
        case "active_energy_burned":
            guard let t = HKQuantityType.quantityType(forIdentifier: .activeEnergyBurned) else { return nil }
            return (t, .kilocalorie(), "kcal", true)
        case "basal_energy_burned":
            guard let t = HKQuantityType.quantityType(forIdentifier: .basalEnergyBurned) else { return nil }
            return (t, .kilocalorie(), "kcal", true)
        case "step_count":
            guard let t = HKQuantityType.quantityType(forIdentifier: .stepCount) else { return nil }
            return (t, .count(), "steps", true)
        case "body_mass":
            guard let t = HKQuantityType.quantityType(forIdentifier: .bodyMass) else { return nil }
            return (t, .gramUnit(with: .kilo), "kg", false)
        default:
            return nil
        }
    }

    @objc func isAvailable(_ call: CAPPluginCall) {
        call.resolve(["available": HKHealthStore.isHealthDataAvailable()])
    }

    @objc public override func requestPermissions(_ call: CAPPluginCall) {
        guard HKHealthStore.isHealthDataAvailable() else {
            call.resolve(["granted": false, "reason": "HealthKit unavailable on this device"])
            return
        }
        let keys = call.getArray("metricKeys", String.self) ?? []
        var readTypes = Set<HKObjectType>()
        for key in keys {
            if let resolved = quantityType(for: key) {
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

        for key in keys {
            guard let (qType, unit, unitLabel, isCumulative) = quantityType(for: key) else { continue }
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
                            let val = (q.doubleValue(for: unit) * 100).rounded() / 100
                            let dayStr = formatter.string(from: stats.startDate)
                            let record: [String: Any] = [
                                "source": "apple-health",
                                "metricKey": key,
                                "onDate": dayStr,
                                "value": val,
                                "unit": unitLabel,
                                "timeZone": tzName,
                                "retryKey": "apple-health:\(key):\(dayStr)"
                            ]
                            lock.lock()
                            samples.append(record)
                            lock.unlock()
                        }
                    }
                }
                group.leave()
            }
            store.execute(query)
        }

        group.notify(queue: .main) {
            call.resolve(["samples": samples])
        }
    }
}
