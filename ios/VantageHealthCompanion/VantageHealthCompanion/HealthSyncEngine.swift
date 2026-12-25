import Foundation
import HealthKit

struct VantageSyncSnapshot: Codable, Equatable {
    var onDate: String
    var atTime: String
    var timeZone: String
    var metrics: [String: Double]
    var readinessScore: Int?
}

struct VantageSyncServerReply: Codable {
    var parsedSamples: Int?
    var synced: Int?
    var updated: Int?
    var skipped: Int?
    var readinessScore: Double?
    var error: String?
}

@MainActor
final class HealthSyncEngine: ObservableObject {
    static let shared = HealthSyncEngine()

    private let store = HKHealthStore()
    private let defaults = UserDefaults.standard

    @Published var serverURL: String {
        didSet { defaults.set(serverURL.trimmingCharacters(in: .whitespacesAndNewlines), forKey: "vantage_server_url") }
    }
    @Published var syncToken: String {
        didSet { defaults.set(syncToken.trimmingCharacters(in: .whitespacesAndNewlines), forKey: "vantage_sync_token") }
    }
    @Published var authorizationStateLabel: String = "Checking HealthKit…"
    @Published var isAuthorizedReady: Bool = false
    @Published var isSyncing: Bool = false
    @Published var lastSyncSummary: String = "Not synced yet"
    @Published var latestSnapshot: VantageSyncSnapshot?

    private var observersInstalled = false

    init() {
        self.serverURL = defaults.string(forKey: "vantage_server_url") ?? ""
        self.syncToken = defaults.string(forKey: "vantage_sync_token") ?? ""
    }

    var readTypes: Set<HKObjectType> {
        var set = Set<HKObjectType>()
        let qIds: [HKQuantityTypeIdentifier] = [
            .activeEnergyBurned,
            .basalEnergyBurned,
            .stepCount,
            .appleExerciseTime,
            .restingHeartRate,
            .heartRateVariabilitySDNN,
            .vo2Max,
            .oxygenSaturation,
            .respiratoryRate,
            .bodyMass,
            .bodyFatPercentage,
            .leanBodyMass,
            .bloodPressureSystolic,
            .bloodPressureDiastolic,
            .heartRate,
            .dietaryWater
        ]
        for id in qIds {
            if let qt = HKObjectType.quantityType(forIdentifier: id) {
                set.insert(qt)
            }
        }
        if let sleep = HKObjectType.categoryType(forIdentifier: .sleepAnalysis) {
            set.insert(sleep)
        }
        return set
    }

    var shareTypes: Set<HKSampleType> {
        var set = Set<HKSampleType>()
        for id in [HKQuantityTypeIdentifier.bloodPressureSystolic, .bloodPressureDiastolic, .heartRate] {
            if let qt = HKObjectType.quantityType(forIdentifier: id) {
                set.insert(qt)
            }
        }
        return set
    }

    /// Parses a 1-paste setup string ("https://host|token") or plain URL/token from clipboard.
    func applySetupPaste(_ raw: String) -> Bool {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return false }
        if trimmed.contains("|") {
            let parts = trimmed.split(separator: "|", maxSplits: 1).map(String.init)
            if parts.count == 2 {
                serverURL = parts[0].trimmingCharacters(in: CharacterSet(charactersIn: "/ "))
                syncToken = parts[1].trimmingCharacters(in: .whitespacesAndNewlines)
                return true
            }
        }
        if trimmed.lowercased().hasPrefix("http://") || trimmed.lowercased().hasPrefix("https://") {
            serverURL = trimmed.trimmingCharacters(in: CharacterSet(charactersIn: "/ "))
            return true
        }
        if trimmed.count >= 32 {
            syncToken = trimmed
            return true
        }
        return false
    }

    func refreshAuthorizationStatus() async {
        guard HKHealthStore.isHealthDataAvailable() else {
            authorizationStateLabel = "HealthKit unavailable on this device"
            isAuthorizedReady = false
            return
        }
        do {
            let status = try await store.statusForAuthorizationRequest(toShare: shareTypes, read: readTypes)
            switch status {
            case .unnecessary:
                authorizationStateLabel = "HealthKit permissions configured"
                isAuthorizedReady = true
                installBackgroundObserversIfNeeded()
            case .shouldRequest:
                authorizationStateLabel = "Permissions needed — tap Authorize HealthKit"
                isAuthorizedReady = false
            case .unknown:
                authorizationStateLabel = "Unknown permission status"
                isAuthorizedReady = false
            @unknown default:
                authorizationStateLabel = "Ready to request permissions"
                isAuthorizedReady = false
            }
        } catch {
            authorizationStateLabel = "Status check: \(error.localizedDescription)"
            isAuthorizedReady = false
        }
    }

    /// Explicitly presents the iOS HealthKit authorization sheet so no metric stays 'Authorization not determined'.
    func requestAllPermissions() async {
        guard HKHealthStore.isHealthDataAvailable() else {
            authorizationStateLabel = "HealthKit unavailable on this device"
            return
        }
        do {
            try await store.requestAuthorization(toShare: shareTypes, read: readTypes)
            await refreshAuthorizationStatus()
            _ = await collectTodaySnapshot()
        } catch {
            authorizationStateLabel = "Permission error: \(error.localizedDescription)"
        }
    }

    func installBackgroundObserversIfNeeded() {
        guard !observersInstalled, HKHealthStore.isHealthDataAvailable() else { return }
        observersInstalled = true
        let watchedIds: [HKQuantityTypeIdentifier] = [
            .activeEnergyBurned,
            .stepCount,
            .restingHeartRate,
            .heartRateVariabilitySDNN,
            .bloodPressureSystolic
        ]
        for id in watchedIds {
            guard let sampleType = HKObjectType.quantityType(forIdentifier: id) else { continue }
            let query = HKObserverQuery(sampleType: sampleType, predicate: nil) { [weak self] _, completionHandler, error in
                if error == nil {
                    Task { @MainActor in
                        _ = await self?.syncNow(allowSilentSkip: true)
                    }
                }
                completionHandler()
            }
            store.execute(query)
            store.enableBackgroundDelivery(for: sampleType, frequency: .hourly) { _, _ in }
        }
    }

    func computeReadiness(sleepHours: Double?, hrvMs: Double?, restingHr: Double?) -> Int? {
        var weighted = 0.0
        var totalShare = 0.0
        if let s = sleepHours, s > 0 {
            let ratio = min(1.0, max(0.0, (s - 4.5) / (7.75 - 4.5)))
            weighted += ratio * 0.45
            totalShare += 0.45
        }
        if let h = hrvMs, h > 0 {
            let ratio = min(1.0, max(0.0, (h - 20.0) / (60.0 - 20.0)))
            weighted += ratio * 0.35
            totalShare += 0.35
        }
        if let r = restingHr, r > 0 {
            let ratio = min(1.0, max(0.0, (84.0 - r) / (84.0 - 54.0)))
            weighted += ratio * 0.20
            totalShare += 0.20
        }
        guard totalShare > 0 else { return nil }
        return max(1, min(100, Int(((weighted / totalShare) * 100.0).rounded())))
    }

    func collectTodaySnapshot() async -> VantageSyncSnapshot {
        let now = Date()
        let cal = Calendar.current
        let startOfDay = cal.startOfDay(for: now)
        let last24h = now.addingTimeInterval(-24 * 3600)
        let sleepWindowStart = now.addingTimeInterval(-18 * 3600)

        let df = DateFormatter()
        df.locale = Locale(identifier: "en_US_POSIX")
        df.dateFormat = "yyyy-MM-dd"
        let onDate = df.string(from: now)

        let tf = DateFormatter()
        tf.locale = Locale(identifier: "en_US_POSIX")
        tf.dateFormat = "HH:mm"
        let atTime = tf.string(from: now)

        var metrics: [String: Double] = [:]

        if HKHealthStore.isHealthDataAvailable() {
            async let activeKcal = queryCumulativeSum(.activeEnergyBurned, unit: .kilocalorie(), start: startOfDay, end: now)
            async let basalKcal = queryCumulativeSum(.basalEnergyBurned, unit: .kilocalorie(), start: startOfDay, end: now)
            async let steps = queryCumulativeSum(.stepCount, unit: .count(), start: startOfDay, end: now)
            async let workoutMin = queryCumulativeSum(.appleExerciseTime, unit: .minute(), start: startOfDay, end: now)
            async let waterMl = queryCumulativeSum(.dietaryWater, unit: .literUnit(with: .milli), start: startOfDay, end: now)

            async let rhr = queryMostRecentQuantity(.restingHeartRate, unit: HKUnit.count().unitDivided(by: .minute()), start: last24h, end: now)
            async let hrv = queryMostRecentQuantity(.heartRateVariabilitySDNN, unit: .secondUnit(with: .milli), start: last24h, end: now)
            async let vo2 = queryMostRecentQuantity(.vo2Max, unit: HKUnit(from: "ml/kg*min"), start: now.addingTimeInterval(-7 * 86400), end: now)
            async let spo2 = queryMostRecentQuantity(.oxygenSaturation, unit: .percent(), start: last24h, end: now)
            async let resp = queryMostRecentQuantity(.respiratoryRate, unit: HKUnit.count().unitDivided(by: .minute()), start: last24h, end: now)
            async let sys = queryMostRecentQuantity(.bloodPressureSystolic, unit: .millimeterOfMercury(), start: startOfDay, end: now)
            async let dia = queryMostRecentQuantity(.bloodPressureDiastolic, unit: .millimeterOfMercury(), start: startOfDay, end: now)
            async let sleepBreakdown = querySleepBreakdown(start: sleepWindowStart, end: now)

            if let v = await activeKcal, v > 0 { metrics["active_energy_burned"] = round2(v) }
            if let v = await basalKcal, v > 0 { metrics["basal_energy_burned"] = round2(v) }
            if let a = metrics["active_energy_burned"], let b = metrics["basal_energy_burned"] {
                metrics["total_energy_burned"] = round2(a + b)
            }
            if let v = await steps, v > 0 { metrics["step_count"] = v.rounded() }
            if let v = await workoutMin, v > 0 { metrics["workout_minutes"] = round2(v) }
            if let v = await waterMl, v > 0 { metrics["hydration_ml"] = v.rounded() }
            if let v = await rhr, v > 0 { metrics["resting_heart_rate"] = round2(v) }
            if let v = await hrv, v > 0 { metrics["hrv_ms"] = round2(v) }
            if let v = await vo2, v > 0 { metrics["vo2_max"] = round2(v) }
            if let v = await spo2, v > 0 { metrics["blood_oxygen_pct"] = round2(v <= 1.0 ? v * 100.0 : v) }
            if let v = await resp, v > 0 { metrics["respiratory_rate"] = round2(v) }
            if let v = await sys, v > 0 { metrics["blood_pressure_systolic"] = v.rounded() }
            if let v = await dia, v > 0 { metrics["blood_pressure_diastolic"] = v.rounded() }

            let sb = await sleepBreakdown
            if sb.totalHours > 0 { metrics["sleep_hours"] = round2(sb.totalHours) }
            if sb.deepHours > 0 { metrics["sleep_deep_hours"] = round2(sb.deepHours) }
            if sb.remHours > 0 { metrics["sleep_rem_hours"] = round2(sb.remHours) }
        }

        let readiness = computeReadiness(
            sleepHours: metrics["sleep_hours"],
            hrvMs: metrics["hrv_ms"],
            restingHr: metrics["resting_heart_rate"]
        )
        if let readiness {
            metrics["readiness_score"] = Double(readiness)
        }

        let snap = VantageSyncSnapshot(
            onDate: onDate,
            atTime: atTime,
            timeZone: TimeZone.current.identifier,
            metrics: metrics,
            readinessScore: readiness
        )
        latestSnapshot = snap
        return snap
    }

    @discardableResult
    func syncNow(overrideMetrics: [String: Double]? = nil, allowSilentSkip: Bool = false) async -> String {
        let cleanBase = serverURL.trimmingCharacters(in: CharacterSet(charactersIn: "/ \n\t"))
        let cleanToken = syncToken.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanBase.isEmpty, !cleanToken.isEmpty else {
            if !allowSilentSkip {
                lastSyncSummary = "Enter your Vantage Server URL and Sync Token first."
            }
            return lastSyncSummary
        }
        guard let url = URL(string: "\(cleanBase)/api/v1/connectors/apple-health/shortcut") else {
            lastSyncSummary = "Invalid Server URL."
            return lastSyncSummary
        }

        isSyncing = true
        defer { isSyncing = false }

        var snapshot = await collectTodaySnapshot()
        if let overrideMetrics {
            for (k, v) in overrideMetrics {
                snapshot.metrics[k] = v
            }
            if let r = computeReadiness(
                sleepHours: snapshot.metrics["sleep_hours"],
                hrvMs: snapshot.metrics["hrv_ms"],
                restingHr: snapshot.metrics["resting_heart_rate"]
            ) {
                snapshot.metrics["readiness_score"] = Double(r)
                snapshot.readinessScore = r
            }
            latestSnapshot = snapshot
        }

        if snapshot.metrics.isEmpty {
            let msg = "No HealthKit samples found for today yet (check Health permissions if unexpected)."
            if !allowSilentSkip { lastSyncSummary = msg }
            return msg
        }

        let payload: [String: Any] = [
            "source": "apple-health",
            "onDate": snapshot.onDate,
            "atTime": snapshot.atTime,
            "timeZone": snapshot.timeZone,
            "metrics": snapshot.metrics
        ]

        do {
            var req = URLRequest(url: url)
            req.httpMethod = "POST"
            req.timeoutInterval = 20
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            req.setValue("Bearer \(cleanToken)", forHTTPHeaderField: "Authorization")
            req.httpBody = try JSONSerialization.data(withJSONObject: payload, options: [])

            let (data, response) = try await URLSession.shared.data(for: req)
            let code = (response as? HTTPURLResponse)?.statusCode ?? 0
            let decoded = try? JSONDecoder().decode(VantageSyncServerReply.self, from: data)

            if (200..<300).contains(code) {
                let syncedCount = (decoded?.synced ?? 0) + (decoded?.updated ?? 0)
                let readinessPart = snapshot.readinessScore.map { " · Readiness \($0)/100" } ?? ""
                let msg = "Synced \(syncedCount) metrics at \(snapshot.atTime)\(readinessPart)"
                lastSyncSummary = msg
                return msg
            } else {
                let errText = decoded?.error ?? "HTTP \(code)"
                let msg = "Sync failed: \(errText)"
                lastSyncSummary = msg
                return msg
            }
        } catch {
            let msg = "Network error: \(error.localizedDescription)"
            lastSyncSummary = msg
            return msg
        }
    }

    /// Saves an Omron blood pressure reading to Apple Health AND pushes straight to Vantage.
    func recordBloodPressureReading(systolic: Int, diastolic: Int, pulse: Int?) async -> String {
        let now = Date()
        if HKHealthStore.isHealthDataAvailable(),
           let sysType = HKQuantityType.quantityType(forIdentifier: .bloodPressureSystolic),
           let diaType = HKQuantityType.quantityType(forIdentifier: .bloodPressureDiastolic),
           let bpCorrType = HKCorrelationType.correlationType(forIdentifier: .bloodPressure) {
            let sysSample = HKQuantitySample(
                type: sysType,
                quantity: HKQuantity(unit: .millimeterOfMercury(), doubleValue: Double(systolic)),
                start: now,
                end: now
            )
            let diaSample = HKQuantitySample(
                type: diaType,
                quantity: HKQuantity(unit: .millimeterOfMercury(), doubleValue: Double(diastolic)),
                start: now,
                end: now
            )
            let correlation = HKCorrelation(type: bpCorrType, start: now, end: now, objects: [sysSample, diaSample])
            try? await store.save(correlation)
            if let pulse, pulse > 0, let hrType = HKQuantityType.quantityType(forIdentifier: .heartRate) {
                let hrSample = HKQuantitySample(
                    type: hrType,
                    quantity: HKQuantity(unit: HKUnit.count().unitDivided(by: .minute()), doubleValue: Double(pulse)),
                    start: now,
                    end: now
                )
                try? await store.save(hrSample)
            }
        }

        var extra: [String: Double] = [
            "blood_pressure_systolic": Double(systolic),
            "blood_pressure_diastolic": Double(diastolic)
        ]
        if let pulse, pulse > 0 {
            extra["blood_pressure_pulse"] = Double(pulse)
        }
        return await syncNow(overrideMetrics: extra)
    }

    // MARK: - HealthKit Queries

    private func round2(_ val: Double) -> Double {
        (val * 100.0).rounded() / 100.0
    }

    private func queryCumulativeSum(
        _ id: HKQuantityTypeIdentifier,
        unit: HKUnit,
        start: Date,
        end: Date
    ) async -> Double? {
        guard let qType = HKQuantityType.quantityType(forIdentifier: id) else { return nil }
        let pred = HKQuery.predicateForSamples(withStart: start, end: end, options: .strictStartDate)
        return await withCheckedContinuation { cont in
            let query = HKStatisticsQuery(quantityType: qType, quantitySamplePredicate: pred, options: .cumulativeSum) { _, stats, _ in
                cont.resume(returning: stats?.sumQuantity()?.doubleValue(for: unit))
            }
            store.execute(query)
        }
    }

    private func queryMostRecentQuantity(
        _ id: HKQuantityTypeIdentifier,
        unit: HKUnit,
        start: Date,
        end: Date
    ) async -> Double? {
        guard let qType = HKQuantityType.quantityType(forIdentifier: id) else { return nil }
        let pred = HKQuery.predicateForSamples(withStart: start, end: end, options: .strictStartDate)
        let sort = NSSortDescriptor(key: HKSampleSortIdentifierEndDate, ascending: false)
        return await withCheckedContinuation { cont in
            let query = HKSampleQuery(sampleType: qType, predicate: pred, limit: 1, sortDescriptors: [sort]) { _, samples, _ in
                let qty = (samples?.first as? HKQuantitySample)?.quantity.doubleValue(for: unit)
                cont.resume(returning: qty)
            }
            store.execute(query)
        }
    }

    private func querySleepBreakdown(start: Date, end: Date) async -> (totalHours: Double, deepHours: Double, remHours: Double) {
        guard let sleepType = HKObjectType.categoryType(forIdentifier: .sleepAnalysis) else {
            return (0, 0, 0)
        }
        let pred = HKQuery.predicateForSamples(withStart: start, end: end, options: [])
        let sort = NSSortDescriptor(key: HKSampleSortIdentifierStartDate, ascending: true)
        return await withCheckedContinuation { cont in
            let query = HKSampleQuery(sampleType: sleepType, predicate: pred, limit: 400, sortDescriptors: [sort]) { _, samples, _ in
                guard let items = samples as? [HKCategorySample], !items.isEmpty else {
                    cont.resume(returning: (0, 0, 0))
                    return
                }
                var asleepIntervals: [(Date, Date)] = []
                var deepSec = 0.0
                var remSec = 0.0

                for s in items {
                    let val = HKCategoryValueSleepAnalysis(rawValue: s.value)
                    let isAsleep: Bool
                    switch val {
                    case .asleepUnspecified, .asleepCore, .asleepDeep, .asleepREM:
                        isAsleep = true
                    default:
                        isAsleep = false
                    }
                    guard isAsleep else { continue }
                    let st = max(start, s.startDate)
                    let en = min(end, s.endDate)
                    guard en > st else { continue }
                    asleepIntervals.append((st, en))
                    if val == .asleepDeep { deepSec += en.timeIntervalSince(st) }
                    if val == .asleepREM { remSec += en.timeIntervalSince(st) }
                }

                // Merge overlapping intervals from Watch + iPhone so sleep is never double-counted
                let sorted = asleepIntervals.sorted { $0.0 < $1.0 }
                var merged: [(Date, Date)] = []
                for iv in sorted {
                    if let last = merged.last, iv.0 <= last.1 {
                        merged[merged.count - 1] = (last.0, max(last.1, iv.1))
                    } else {
                        merged.append(iv)
                    }
                }
                let totalSec = merged.reduce(0.0) { $0 + $1.1.timeIntervalSince($1.0) }
                cont.resume(returning: (totalSec / 3600.0, deepSec / 3600.0, remSec / 3600.0))
            }
            store.execute(query)
        }
    }
}
