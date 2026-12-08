import Foundation

struct SheetTable: Identifiable, Hashable {
    var id: String { name }
    var name: String
}

struct SheetRow: Identifiable, Hashable {
    var id: String
    var values: [String: String]
}

enum SheetError: LocalizedError {
    case refused(String)
    case unreadable
    var errorDescription: String? {
        switch self {
        case .refused(let message): return message
        case .unreadable: return "The sheet did not return data."
        }
    }
}

final class NoFollow: NSObject, URLSessionTaskDelegate {
    func urlSession(
        _ session: URLSession,
        task: URLSessionTask,
        willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest,
        completionHandler: @escaping (URLRequest?) -> Void
    ) {
        completionHandler(nil)
    }
}

actor SheetClient {
    private let session: URLSession
    private let follow = NoFollow()

    init() {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.timeoutIntervalForRequest = 40
        session = URLSession(configuration: configuration)
    }

    func tables() async throws -> [SheetTable] {
        let body = try await send(["action": "list"])
        let names = body["tables"] as? [String] ?? []
        return names.filter { $0 != "Sheet1" }.sorted().map { SheetTable(name: $0) }
    }

    func rows(in table: String) async throws -> (columns: [String], rows: [SheetRow]) {
        let body = try await send(["action": "rows", "table": table])
        let columns = (body["columns"] as? [String] ?? []).filter { $0 != "id" }
        let raw = body["rows"] as? [[String: Any]] ?? []
        let rows = raw.map { item -> SheetRow in
            var values: [String: String] = [:]
            for (key, value) in item where key != "id" {
                values[key] = text(value)
            }
            return SheetRow(id: text(item["id"]), values: values)
        }
        return (columns, rows)
    }

    func save(table: String, row: [String: String]) async throws {
        var payload = row
        if payload["id", default: ""].isEmpty {
            payload["id"] = UUID().uuidString
        }
        if payload["occurred_at", default: ""].isEmpty {
            payload["occurred_at"] = ISO8601DateFormatter().string(from: Date())
        }
        _ = try await send(["action": "put", "table": table, "row": payload])
    }

    func remove(table: String, id: String) async throws {
        _ = try await send(["action": "remove", "table": table, "id": id])
    }

    private func send(_ fields: [String: Any]) async throws -> [String: Any] {
        var body = fields
        body["token"] = SheetAccess.token
        var request = URLRequest(url: SheetAccess.url)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONSerialization.data(withJSONObject: body)
        let (data, response) = try await session.data(for: request, delegate: follow)
        let http = response as? HTTPURLResponse
        let payload: Data
        if let location = http?.value(forHTTPHeaderField: "Location"), let next = URL(string: location),
           [301, 302, 303, 307, 308].contains(http?.statusCode ?? 0) {
            let (followed, _) = try await session.data(from: next)
            payload = followed
        } else {
            payload = data
        }
        guard let parsed = try JSONSerialization.jsonObject(with: payload) as? [String: Any] else {
            throw SheetError.unreadable
        }
        if let message = parsed["error"] as? String, !message.isEmpty {
            throw SheetError.refused(message)
        }
        return parsed
    }

    private func text(_ value: Any?) -> String {
        switch value {
        case let text as String: return text
        case let number as NSNumber: return number.stringValue
        case nil: return ""
        default: return String(describing: value!)
        }
    }
}
