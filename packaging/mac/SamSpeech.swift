// SAM's listener: turns a sound file into text on this Mac, with the speech recognition that
// comes with macOS 26. Nothing is sent anywhere, and a language is only ever downloaded (from
// Apple) by "install", which SAM runs after a person presses the button for it.
//   SamSpeech status                      {"supported": ["en_GB", ...], "installed": [...], "best": "en_GB"}
//   SamSpeech transcribe <file> <locale>  {"text": "..."}
//   SamSpeech install <locale>            {"installed": true}
// A problem is {"error": "<code>"} and exit code 1. Build: see scripts/package-mac.sh.
import AVFoundation
import Foundation
import Speech

func answer(_ value: [String: Any], code: Int32 = 0) -> Never {
    let data = (try? JSONSerialization.data(withJSONObject: value, options: [.sortedKeys])) ?? Data()
    FileHandle.standardOutput.write(data)
    exit(code)
}

func fail(_ code: String) -> Never { answer(["error": code], code: 1) }

@available(macOS 26.0, *)
func run(_ args: [String]) async throws {
    guard SpeechTranscriber.isAvailable else { fail("unavailable") }
    let installed = await SpeechTranscriber.installedLocales.map(\.identifier).sorted()
    if args.first == "status" {
        let supported = await SpeechTranscriber.supportedLocales.map(\.identifier).sorted()
        let best = await SpeechTranscriber.supportedLocale(equivalentTo: Locale.current)?.identifier
        answer(["supported": supported, "installed": installed, "best": best ?? "en_US"])
    }
    guard let wanted = args.last,
        let locale = await SpeechTranscriber.supportedLocale(equivalentTo: Locale(identifier: wanted))
    else { fail("language") }
    let transcriber = SpeechTranscriber(locale: locale, preset: .transcription)
    if args.first == "install" {
        if let request = try await AssetInventory.assetInstallationRequest(supporting: [transcriber]) {
            try await request.downloadAndInstall()
        }
        answer(["installed": true])
    }
    guard args.first == "transcribe", args.count == 3 else { fail("usage") }
    guard installed.contains(locale.identifier) else { fail("not_installed") }
    guard let file = try? AVAudioFile(forReading: URL(fileURLWithPath: args[1])), file.length > 0
    else { fail("unreadable") }
    let words = Task {
        var text = ""
        for try await result in transcriber.results { text += String(result.text.characters) }
        return text
    }
    let analyzer = SpeechAnalyzer(modules: [transcriber])
    if let last = try await analyzer.analyzeSequence(from: file) {
        try await analyzer.finalizeAndFinish(through: last)
    } else {
        await analyzer.cancelAndFinishNow()
    }
    answer(["text": try await words.value.trimmingCharacters(in: .whitespacesAndNewlines)])
}

if #available(macOS 26.0, *) {
    do {
        try await run(Array(CommandLine.arguments.dropFirst()))
    } catch {
        FileHandle.standardError.write(Data("\(error)\n".utf8))
        fail("failed")
    }
} else {
    fail("old_macos")
}
