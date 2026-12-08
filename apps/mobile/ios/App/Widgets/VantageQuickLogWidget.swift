import AppIntents
import SwiftUI
import WidgetKit

/// Shared App Group container and UserDefaults keys for syncing the latest metric snapshot.
private enum VantageWidgetStore {
    static let appGroupID = "group.app.vantage.personal"
    static let quickLogURL = URL(string: "vantage://quick-log")!

    static let titleKey = "vantage.latest_metric.title"
    static let valueKey = "vantage.latest_metric.value"
    static let unitKey = "vantage.latest_metric.unit"
    static let updatedAtKey = "vantage.latest_metric.updated_at"

    static func loadSnapshot() -> VantageMetricSnapshot? {
        guard let defaults = UserDefaults(suiteName: appGroupID) else {
            return nil
        }
        let title = defaults.string(forKey: titleKey)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let value = defaults.string(forKey: valueKey)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        guard !title.isEmpty, !value.isEmpty else {
            return nil
        }
        let unit = defaults.string(forKey: unitKey)?.trimmingCharacters(in: .whitespacesAndNewlines)
        let timestamp = defaults.object(forKey: updatedAtKey) as? TimeInterval
        let updatedAt = timestamp.map { Date(timeIntervalSince1970: $0) }
        return VantageMetricSnapshot(
            title: title,
            value: value,
            unit: unit?.isEmpty == false ? unit : nil,
            updatedAt: updatedAt
        )
    }
}

struct VantageMetricSnapshot: Equatable {
    let title: String
    let value: String
    let unit: String?
    let updatedAt: Date?
}

struct VantageQuickLogEntry: TimelineEntry {
    let date: Date
    let snapshot: VantageMetricSnapshot?
}

@available(iOS 16.0, *)
struct VantageOpenQuickLogIntent: AppIntent {
    static var title: LocalizedStringResource = "Quick Log Entry"
    static var description = IntentDescription("Opens Vantage directly to the quick-log composer.")
    static var openAppWhenRun: Bool = true

    func perform() async throws -> some IntentResult {
        .result()
    }
}

@available(iOS 17.0, *)
struct VantageQuickLogConfigurationIntent: WidgetConfigurationIntent {
    static var title: LocalizedStringResource = "Quick Log"
    static var description = IntentDescription("Displays your latest synced metric and opens the Vantage composer.")
}

@available(iOS 17.0, *)
struct VantageQuickLogTimelineProvider: AppIntentTimelineProvider {
    func placeholder(in context: Context) -> VantageQuickLogEntry {
        VantageQuickLogEntry(
            date: Date(),
            snapshot: VantageMetricSnapshot(
                title: "Latest Metric",
                value: "—",
                unit: nil,
                updatedAt: nil
            )
        )
    }

    func snapshot(for configuration: VantageQuickLogConfigurationIntent, in context: Context) async -> VantageQuickLogEntry {
        VantageQuickLogEntry(
            date: Date(),
            snapshot: VantageWidgetStore.loadSnapshot()
        )
    }

    func timeline(for configuration: VantageQuickLogConfigurationIntent, in context: Context) async -> Timeline<VantageQuickLogEntry> {
        let now = Date()
        let entry = VantageQuickLogEntry(
            date: now,
            snapshot: VantageWidgetStore.loadSnapshot()
        )
        let nextRefresh = Calendar.current.date(byAdding: .minute, value: 30, to: now) ?? now.addingTimeInterval(1800)
        return Timeline(entries: [entry], policy: .after(nextRefresh))
    }
}

struct VantageQuickLogWidgetEntryView: View {
    @Environment(\.widgetFamily) private var family
    let entry: VantageQuickLogEntry

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 6) {
                Image(systemName: "plus.circle.fill")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(.tint)
                Text("Vantage")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(.secondary)
                Spacer(minLength: 0)
            }

            Spacer(minLength: 0)

            if let snapshot = entry.snapshot {
                Text(snapshot.title)
                    .font(.caption.weight(.medium))
                    .foregroundStyle(.secondary)
                    .lineLimit(1)

                HStack(alignment: .firstTextBaseline, spacing: 4) {
                    Text(snapshot.value)
                        .font(.title2.weight(.bold))
                        .minimumScaleFactor(0.75)
                        .lineLimit(1)
                    if let unit = snapshot.unit {
                        Text(unit)
                            .font(.caption.weight(.medium))
                            .foregroundStyle(.secondary)
                            .lineLimit(1)
                    }
                }
            } else {
                Text("Latest Metric")
                    .font(.caption.weight(.medium))
                    .foregroundStyle(.secondary)
                    .lineLimit(1)

                Text("No synced data")
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(.primary)
                    .lineLimit(1)
            }

            Spacer(minLength: 0)

            HStack {
                if family != .systemSmall, let updatedAt = entry.snapshot?.updatedAt {
                    Text(updatedAt, style: .relative)
                        .font(.caption2)
                        .foregroundStyle(.tertiary)
                        .lineLimit(1)
                    Spacer(minLength: 8)
                }

                Label("Quick Log", systemImage: "square.and.pencil")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(.tint)
                    .lineLimit(1)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
        .widgetURL(VantageWidgetStore.quickLogURL)
    }
}

@available(iOS 17.0, *)
struct VantageQuickLogWidget: Widget {
    let kind = "VantageQuickLogWidget"

    var body: some WidgetConfiguration {
        AppIntentConfiguration(
            kind: kind,
            intent: VantageQuickLogConfigurationIntent.self,
            provider: VantageQuickLogTimelineProvider()
        ) { entry in
            VantageQuickLogWidgetEntryView(entry: entry)
                .containerBackground(.fill.tertiary, for: .widget)
        }
        .configurationDisplayName("Vantage Quick Log")
        .description("View your latest synced metric and jump straight to the quick-log composer.")
        .supportedFamilies([.systemSmall, .systemMedium])
    }
}
