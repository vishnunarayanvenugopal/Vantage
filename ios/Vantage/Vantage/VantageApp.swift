import SwiftUI

@main
struct VantageApp: App {
    var body: some Scene {
        WindowGroup {
            TrackerList()
        }
    }
}

struct TrackerList: View {
    @State private var tables: [SheetTable] = []
    @State private var message = "Loading your sheets…"
    private let client = SheetClient()

    var body: some View {
        NavigationStack {
            List(tables) { table in
                NavigationLink(table.name) {
                    RowList(table: table.name)
                }
            }
            .navigationTitle("Vantage")
            .overlay {
                if tables.isEmpty { Text(message).foregroundStyle(.secondary).padding() }
            }
            .refreshable { await load() }
            .task { await load() }
        }
    }

    private func load() async {
        do {
            tables = try await client.tables()
            message = tables.isEmpty ? "No sheets yet." : ""
        } catch {
            message = error.localizedDescription
        }
    }
}

struct RowList: View {
    let table: String
    @State private var columns: [String] = []
    @State private var rows: [SheetRow] = []
    @State private var message = "Loading…"
    @State private var adding = false
    private let client = SheetClient()

    var body: some View {
        List {
            if rows.isEmpty {
                Text(message).foregroundStyle(.secondary)
            }
            ForEach(rows) { row in
                VStack(alignment: .leading, spacing: 4) {
                    Text(headline(row)).font(.headline)
                    Text(detail(row)).font(.subheadline).foregroundStyle(.secondary)
                }
                .swipeActions {
                    Button("Remove", role: .destructive) {
                        Task { await remove(row) }
                    }
                }
            }
        }
        .navigationTitle(table)
        .toolbar {
            Button("Add") { adding = true }
        }
        .sheet(isPresented: $adding) {
            AddRow(table: table, columns: columns) {
                adding = false
                Task { await load() }
            }
        }
        .refreshable { await load() }
        .task { await load() }
    }

    private func headline(_ row: SheetRow) -> String {
        for key in ["activity", "name", "policy", "provider", "exercise"] {
            if let value = row.values[key], !value.isEmpty { return value }
        }
        return row.values.values.first { !$0.isEmpty } ?? "Row"
    }

    private func detail(_ row: SheetRow) -> String {
        columns.filter { !["activity", "name", "id"].contains($0) }
            .compactMap { key -> String? in
                let value = row.values[key] ?? ""
                return value.isEmpty ? nil : "\(key.replacingOccurrences(of: "_", with: " ")) \(value)"
            }
            .prefix(4)
            .joined(separator: " · ")
    }

    private func load() async {
        do {
            let loaded = try await client.rows(in: table)
            columns = loaded.columns
            rows = loaded.rows.sorted { left, right in
                let a = Int(left.values["step"] ?? "")
                let b = Int(right.values["step"] ?? "")
                if let a, let b, a != b { return a < b }
                return (left.values["on_date"] ?? "") > (right.values["on_date"] ?? "")
            }
            message = rows.isEmpty ? "No rows yet." : ""
        } catch {
            message = error.localizedDescription
        }
    }

    private func remove(_ row: SheetRow) async {
        do {
            try await client.remove(table: table, id: row.id)
            await load()
        } catch {
            message = error.localizedDescription
        }
    }
}

struct AddRow: View {
    let table: String
    let columns: [String]
    var saved: () -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var values: [String: String] = [:]
    @State private var message = ""
    private let client = SheetClient()

    private var fields: [String] {
        columns.filter { $0 != "id" && $0 != "occurred_at" }
    }

    var body: some View {
        NavigationStack {
            Form {
                ForEach(fields, id: \.self) { field in
                    TextField(field.replacingOccurrences(of: "_", with: " "), text: binding(field))
                        .textInputAutocapitalization(.never)
                }
                if !message.isEmpty { Text(message).foregroundStyle(.red) }
            }
            .navigationTitle("Add")
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Close") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) { Button("Save") { Task { await save() } } }
            }
            .onAppear {
                if values["on_date", default: ""].isEmpty {
                    values["on_date"] = ISO8601DateFormatter().string(from: Date()).prefix(10).description
                }
            }
        }
    }

    private func binding(_ field: String) -> Binding<String> {
        Binding(get: { values[field, default: ""] }, set: { values[field] = $0 })
    }

    private func save() async {
        do {
            try await client.save(table: table, row: values)
            saved()
            dismiss()
        } catch {
            message = error.localizedDescription
        }
    }
}
