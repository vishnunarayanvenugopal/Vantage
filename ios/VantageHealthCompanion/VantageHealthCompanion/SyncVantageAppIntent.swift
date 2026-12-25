import AppIntents
import Foundation

struct SyncVantageHealthIntent: AppIntent {
    static var title: LocalizedStringResource = "Sync Apple Health to Vantage"
    static var description = IntentDescription(
        "Reads today's Apple Watch and iPhone sleep, HRV, resting heart rate, steps, and energy burn, computes your Morning Readiness Score, and syncs to Vantage."
    )
    static var openAppWhenRun: Bool = false

    @MainActor
    func perform() async throws -> some IntentResult & ProvidesDialog {
        let summary = await HealthSyncEngine.shared.syncNow()
        return .result(dialog: IntentDialog(stringLiteral: summary))
    }
}

struct VantageHealthShortcutsProvider: AppShortcutsProvider {
    static var appShortcuts: [AppShortcut] {
        AppShortcut(
            intent: SyncVantageHealthIntent(),
            phrases: [
                "Sync Apple Health with \(.applicationName)",
                "Sync my readiness to \(.applicationName)"
            ],
            shortTitle: "Sync Health to Vantage",
            systemImageName: "heart.text.square.fill"
        )
    }
}
