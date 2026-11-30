import Foundation
import Combine

final class GameLogManager {
    static let shared = GameLogManager()
    enum Level { case error }
    func log(_ message: String, level: Level) {}
}

@main
struct GameLibraryChecks {
    @MainActor
    static func waitUntil(line: Int = #line, _ condition: () -> Bool) async throws {
        for _ in 0..<200 {
            if condition() { return }
            try await Task.sleep(nanoseconds: 10_000_000)
        }
        throw NSError(domain: "LibraryChecks", code: line, userInfo: [NSLocalizedDescriptionKey: "Timed out at line \(line)"])
    }

    @MainActor
    static func main() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        let suite = "emu-library-check-" + UUID().uuidString
        let defaults = UserDefaults(suiteName: suite)!
        defer {
            try? FileManager.default.removeItem(at: root)
            defaults.removePersistentDomain(forName: suite)
        }
        for name in ["A", "B"] {
            let folder = root.appendingPathComponent(name)
            try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
            try Data("<title>\(name)</title>".utf8).write(to: folder.appendingPathComponent("index.html"))
        }
        let library = GameLibraryManager(directoryURL: root, defaults: defaults)
        try await waitUntil { library.games.count == 2 }
        // Older stored records predate cover metadata and still decode.
        var oldRecord = try JSONSerialization.jsonObject(with: JSONEncoder().encode(library.games[0])) as! [String: Any]
        oldRecord.removeValue(forKey: "coverImageModifiedAt")
        _ = try JSONDecoder().decode(Game.self, from: JSONSerialization.data(withJSONObject: oldRecord))
        let first = library.games
        var updates = 0
        let observer = library.$games.dropFirst().sink { _ in updates += 1 }
        for _ in 0..<50 { library.loadGames() }
        try await Task.sleep(nanoseconds: 300_000_000)
        precondition(library.games == first && updates == 0, "Unchanged refreshes preserve identity and skip publication")
        let reopened = GameLibraryManager(directoryURL: root, defaults: defaults)
        try await waitUntil { reopened.games.count == 2 }
        precondition(reopened.games == first, "Sandbox identity persists across manager recreation")
        let cover = root.appendingPathComponent("B/cover.png")
        try Data("cover".utf8).write(to: cover)
        library.loadGames()
        try await waitUntil { library.games[1].coverImageRelativePath?.hasSuffix(root.lastPathComponent + "/B/cover.png") == true }
        let coverDate = library.games[1].coverImageModifiedAt!
        try FileManager.default.setAttributes([.modificationDate: coverDate.addingTimeInterval(10)], ofItemAtPath: cover.path)
        library.loadGames()
        try await waitUntil { library.games[1].coverImageModifiedAt != coverDate }
        precondition(library.games[1].id == first[1].id, "Updating covers keeps the card identity")
        let survivor = library.games[1]
        library.loadGames()
        library.removeGame(first[0])
        try await waitUntil { library.games.count == 1 }
        try await Task.sleep(nanoseconds: 100_000_000)
        precondition(library.games == [survivor], "Stale refresh cannot resurrect a removed game")
        precondition(FileManager.default.fileExists(atPath: root.appendingPathComponent("A/index.html").path))
        withExtendedLifetime(observer) {}

        // Exercise the upgrade path with two external entries. Neither old game
        // directory needs to be available once its private saves exist.
        let old = Game(title: "Old", rootDirectoryName: "Old", engineType: .rpgMakerMV, isExternalStorage: true)
        let new = Game(title: "New", rootDirectoryName: "New", engineType: .rpgMakerMV, isExternalStorage: true)
        let oldSaves = GameLibraryManager.privateSaveDirectory(for: old)
        let newSaves = GameLibraryManager.privateSaveDirectory(for: new)
        defer {
            try? FileManager.default.removeItem(at: oldSaves)
            try? FileManager.default.removeItem(at: newSaves)
        }
        for directory in [oldSaves, newSaves] {
            try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
            try Data("1".utf8).write(to: directory.appendingPathComponent(".imported"))
        }
        let oldSlot = Data("old slot".utf8)
        let newSlot = Data("new slot".utf8)
        try oldSlot.write(to: oldSaves.appendingPathComponent("FILE1.RPGSAVE"))
        try oldSlot.write(to: oldSaves.appendingPathComponent("file5.rpgsave"))
        try oldSlot.write(to: oldSaves.appendingPathComponent("drill_global.rpgsave"))
        try newSlot.write(to: newSaves.appendingPathComponent("file1.rpgsave"))
        let imported = try library.importMVProgress(from: .game(old), into: new)
        precondition(imported.copied == 1 && imported.skipped == 1 && imported.failed.isEmpty)
        let original = try Data(contentsOf: oldSaves.appendingPathComponent("file5.rpgsave"))
        let copied = try Data(contentsOf: newSaves.appendingPathComponent("file5.rpgsave"))
        let untouched = try Data(contentsOf: newSaves.appendingPathComponent("file1.rpgsave"))
        precondition(original == oldSlot && copied == oldSlot && untouched == newSlot)
        precondition(!FileManager.default.fileExists(atPath: newSaves.appendingPathComponent("drill_global.rpgsave").path))
        try oldSlot.write(to: oldSaves.appendingPathComponent("file6.rpgsave"))
        let retry = try library.importMVProgress(from: .folder(oldSaves), into: new)
        precondition(retry.copied == 1 && retry.skipped == 2 && retry.failed.isEmpty)
        print("PASS: stable library IDs, unchanged refreshes and removal race")
    }
}
