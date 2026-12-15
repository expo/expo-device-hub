import Foundation

/// libwebrtc encodes stereo Opus when the offer's fmtp asks for it (`stereo=1`), but its
/// answer repeats only its own defaults. These parameters tell the browser that serve-sim
/// sends stereo (`sprop-stereo=1`) and can receive it (`stereo=1`).
public enum OpusStereoPolicy {
    private static let stereo = ["stereo=1", "sprop-stereo=1"]

    public static func addingStereo(toAnswer sdp: String) -> String {
        let separator = sdp.contains("\r\n") ? "\r\n" : "\n"
        var rewritten: [String] = []
        var section: [String] = []
        // Payload types are scoped to their m= section, so each audio section is rewritten alone.
        func flush() {
            rewritten += section.first?.hasPrefix("m=audio ") == true ? addingStereo(toAudio: section) : section
            section = []
        }
        for line in sdp.components(separatedBy: separator) {
            if line.hasPrefix("m=") { flush() }
            section.append(line)
        }
        flush()
        return rewritten.joined(separator: separator)
    }

    private static func addingStereo(toAudio lines: [String]) -> [String] {
        let opus = Set(lines.compactMap(opusPayloadType))
        guard !opus.isEmpty else { return lines }
        let withFmtp = Set(lines.compactMap { fmtp($0)?.payloadType }.filter(opus.contains))
        var rewritten: [String] = []
        for line in lines {
            if let (payloadType, parameters) = fmtp(line), opus.contains(payloadType) {
                let kept = parameters.split(separator: ";")
                    .map { $0.trimmingCharacters(in: .whitespaces) }
                    .filter { parameter in
                        let name = parameter.split(separator: "=", maxSplits: 1).first?
                            .trimmingCharacters(in: .whitespaces).lowercased()
                        return !parameter.isEmpty && name != "stereo" && name != "sprop-stereo"
                    }
                rewritten.append("a=fmtp:\(payloadType) \((kept + stereo).joined(separator: ";"))")
                continue
            }
            rewritten.append(line)
            if let payloadType = opusPayloadType(line), !withFmtp.contains(payloadType) {
                rewritten.append("a=fmtp:\(payloadType) \(stereo.joined(separator: ";"))")
            }
        }
        return rewritten
    }

    private static func opusPayloadType(_ line: String) -> String? {
        guard line.hasPrefix("a=rtpmap:") else { return nil }
        let parts = line.dropFirst("a=rtpmap:".count).split(separator: " ", maxSplits: 1)
        guard parts.count == 2, parts[1].lowercased().hasPrefix("opus/") else { return nil }
        return String(parts[0])
    }

    /// The payload type and the parameter text of an fmtp line, which may have no parameters.
    private static func fmtp(_ line: String) -> (payloadType: String, parameters: Substring)? {
        guard line.hasPrefix("a=fmtp:") else { return nil }
        let body = line.dropFirst("a=fmtp:".count)
        let payloadType = body.prefix { $0 != " " }
        guard !payloadType.isEmpty else { return nil }
        return (String(payloadType), body.dropFirst(payloadType.count))
    }
}
