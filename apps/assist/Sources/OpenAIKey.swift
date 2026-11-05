import Foundation

/// Where Relay Assist finds the OpenAI key (Brain's model calls and the Voice input and output).
enum OpenAIKey {
    /// What `.noKey` errors say: every place `find` looks, in short.
    static let missingMessage = "No OpenAI key found (OPENAI_API_KEY or ~/.omp/agent/.env)."

    /// In order: `$OPENAI_API_KEY`, the env file (`$RELAY_BUDDY_ENV_FILE`, else Isaac's secrets file),
    /// then `~/.omp/agent/.env`, where Relay's onboarding saves a pasted key. Nil when none has one.
    static func find(
        env: [String: String] = ProcessInfo.processInfo.environment,
        home: URL = FileManager.default.homeDirectoryForCurrentUser
    ) -> String? {
        if let key = env["OPENAI_API_KEY"]?.trimmingCharacters(in: .whitespaces), !key.isEmpty { return key }
        let secrets = env["RELAY_BUDDY_ENV_FILE"] ?? "/Users/ike/Eva/secrets/openai.env"
        if let key = value(inFile: secrets) { return key }
        return value(inFile: home.appendingPathComponent(".omp/agent/.env").path)
    }

    /// The first non-empty `OPENAI_API_KEY=` line (optional `export `, quotes stripped) of a dotenv file.
    static func value(inFile path: String) -> String? {
        guard let text = try? String(contentsOfFile: path, encoding: .utf8) else { return nil }
        for raw in text.split(separator: "\n") {
            var line = raw.trimmingCharacters(in: .whitespaces)
            if line.hasPrefix("export ") { line = String(line.dropFirst(7)) }
            guard line.hasPrefix("OPENAI_API_KEY=") else { continue }
            let value = line.dropFirst("OPENAI_API_KEY=".count).trimmingCharacters(in: CharacterSet(charactersIn: "\"' "))
            if !value.isEmpty { return value }
        }
        return nil
    }
}
