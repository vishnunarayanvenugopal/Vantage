import PhotosUI
import SwiftUI
import UIKit

@main
struct VantageHealthCompanionApp: App {
    @StateObject private var engine = HealthSyncEngine.shared

    var body: some Scene {
        WindowGroup {
            CompanionHomeView(engine: engine)
                .task {
                    await handleSimulatorSelfTestIfRequested()
                    await engine.refreshAuthorizationStatus()
                    _ = await engine.collectTodaySnapshot()
                }
        }
    }

    /// Supports automated Xcode Simulator verification via `--auto-test-sync <serverURL> <token>`.
    @MainActor
    private func handleSimulatorSelfTestIfRequested() async {
        let args = ProcessInfo.processInfo.arguments
        guard let idx = args.firstIndex(of: "--auto-test-sync"), idx + 2 < args.count else { return }
        engine.serverURL = args[idx + 1]
        engine.syncToken = args[idx + 2]
        let sampleMetrics: [String: Double] = [
            "active_energy_burned": 845,
            "basal_energy_burned": 1790,
            "step_count": 9420,
            "workout_minutes": 52,
            "sleep_hours": 7.6,
            "sleep_deep_hours": 1.4,
            "sleep_rem_hours": 1.8,
            "hrv_ms": 58,
            "resting_heart_rate": 54,
            "blood_pressure_systolic": 118,
            "blood_pressure_diastolic": 76,
            "blood_pressure_pulse": 66
        ]
        let result = await engine.syncNow(overrideMetrics: sampleMetrics)
        let logURL = FileManager.default.temporaryDirectory.appendingPathComponent("vantage_sim_sync_result.txt")
        try? result.write(to: logURL, atomically: true, encoding: .utf8)
    }
}

struct CompanionHomeView: View {
    @ObservedObject var engine: HealthSyncEngine
    @State private var showOmronSheet = false
    @State private var pasteFeedback = ""

    var body: some View {
        NavigationStack {
            List {
                Section("Morning Readiness & Today's Apple Watch Snapshot") {
                    HStack(spacing: 16) {
                        ZStack {
                            Circle()
                                .stroke(Color.teal.opacity(0.2), lineWidth: 8)
                                .frame(width: 72, height: 72)
                            VStack(spacing: 0) {
                                Text(engine.latestSnapshot?.readinessScore.map(String.init) ?? "—")
                                    .font(.title2.bold())
                                Text("READY")
                                    .font(.caption2)
                                    .foregroundStyle(.secondary)
                            }
                        }
                        VStack(alignment: .leading, spacing: 4) {
                            Text(engine.lastSyncSummary)
                                .font(.subheadline.weight(.medium))
                            Text(engine.authorizationStateLabel)
                                .font(.caption)
                                .foregroundStyle(engine.isAuthorizedReady ? .green : .orange)
                        }
                    }
                    .padding(.vertical, 4)

                    Button {
                        Task { await engine.requestAllPermissions() }
                    } label: {
                        Label(
                            engine.isAuthorizedReady ? "Re-Verify HealthKit Permissions" : "1-Tap Authorize All HealthKit Metrics",
                            systemImage: "checkmark.shield.fill"
                        )
                    }

                    Button {
                        Task { _ = await engine.syncNow() }
                    } label: {
                        HStack {
                            Label(engine.isSyncing ? "Syncing to Vantage…" : "Sync Apple Health Now", systemImage: "arrow.triangle.2.circlepath.circle.fill")
                            Spacer()
                            if engine.isSyncing { ProgressView() }
                        }
                    }
                    .disabled(engine.isSyncing)
                }

                Section("Omron IntelliSense Blood Pressure (Non-Bluetooth)") {
                    Button {
                        showOmronSheet = true
                    } label: {
                        Label("Scan or Enter Omron Monitor (SYS / DIA / Pulse)", systemImage: "camera.viewfinder")
                    }
                }

                if let metrics = engine.latestSnapshot?.metrics, !metrics.isEmpty {
                    Section("Detected Metrics Today") {
                        ForEach(metrics.keys.sorted(), id: \.self) { key in
                            HStack {
                                Text(key.replacingOccurrences(of: "_", with: " ").capitalized)
                                Spacer()
                                Text(formatMetric(metrics[key] ?? 0))
                                    .foregroundStyle(.secondary)
                                    .monospacedDigit()
                            }
                        }
                    }
                }

                Section("Vantage Workspace Connection") {
                    TextField("Server URL (https://...)", text: $engine.serverURL)
                        .keyboardType(.URL)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                    SecureField("Sync Token", text: $engine.syncToken)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                    Button {
                        if let clip = UIPasteboard.general.string, engine.applySetupPaste(clip) {
                            pasteFeedback = "Applied setup key from clipboard."
                        } else {
                            pasteFeedback = "Clipboard did not contain a Server URL or Sync Token."
                        }
                    } label: {
                        Label("Paste Setup Key from Clipboard", systemImage: "doc.on.clipboard")
                    }
                    if !pasteFeedback.isEmpty {
                        Text(pasteFeedback).font(.caption).foregroundStyle(.secondary)
                    }
                }

                Section("Zero-Tap Morning Automation") {
                    Text("Open Apple Shortcuts → Automation → New Automation → Wake-Up Alarm ('Is Stopped') → choose 'Run Immediately' → select 'Sync Apple Health to Vantage'.")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
            }
            .navigationTitle("Vantage Sync")
            .sheet(isPresented: $showOmronSheet) {
                OmronCaptureSheet(engine: engine)
            }
        }
    }

    private func formatMetric(_ val: Double) -> String {
        val.truncatingRemainder(dividingBy: 1) == 0 ? String(Int(val)) : String(format: "%.2f", val)
    }
}

struct OmronCaptureSheet: View {
    @ObservedObject var engine: HealthSyncEngine
    @Environment(\.dismiss) private var dismiss

    @State private var pickerItem: PhotosPickerItem?
    @State private var systolicText = ""
    @State private var diastolicText = ""
    @State private var pulseText = ""
    @State private var statusMessage = "Pick a photo of your Omron LCD screen or type the 3 numbers."

    var body: some View {
        NavigationStack {
            Form {
                Section("1-Snap Omron LCD OCR (On-Device Vision)") {
                    PhotosPicker(selection: $pickerItem, matching: .images) {
                        Label("Select Monitor Photo for Auto-Read", systemImage: "photo.badge.magnifyingglass")
                    }
                    Text(statusMessage)
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }

                Section("Readings") {
                    TextField("Systolic (SYS mmHg)", text: $systolicText)
                        .keyboardType(.numberPad)
                    TextField("Diastolic (DIA mmHg)", text: $diastolicText)
                        .keyboardType(.numberPad)
                    TextField("Pulse (bpm, optional)", text: $pulseText)
                        .keyboardType(.numberPad)
                }

                Section {
                    Button("Save to Vantage & Apple Health") {
                        guard let sys = Int(systolicText), let dia = Int(diastolicText) else {
                            statusMessage = "Enter valid Systolic and Diastolic integers."
                            return
                        }
                        let pulse = Int(pulseText)
                        Task {
                            statusMessage = await engine.recordBloodPressureReading(systolic: sys, diastolic: dia, pulse: pulse)
                            dismiss()
                        }
                    }
                }
            }
            .navigationTitle("Omron BP Sync")
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Close") { dismiss() }
                }
            }
            .onChange(of: pickerItem) { _, newItem in
                guard let newItem else { return }
                Task {
                    if let data = try? await newItem.loadTransferable(type: Data.self),
                       let img = UIImage(data: data),
                       let parsed = await OmronMeterScanner.recognize(from: img) {
                        systolicText = String(parsed.systolic)
                        diastolicText = String(parsed.diastolic)
                        pulseText = parsed.pulse.map(String.init) ?? ""
                        statusMessage = "Detected \(parsed.systolic)/\(parsed.diastolic) mmHg\(parsed.pulse.map { " · Pulse \($0)" } ?? "")!"
                    } else {
                        statusMessage = "Could not detect stacked LCD digits — enter numbers below."
                    }
                }
            }
        }
    }
}
