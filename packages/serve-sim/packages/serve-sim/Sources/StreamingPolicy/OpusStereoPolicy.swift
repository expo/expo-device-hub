import Foundation

/// libwebrtc encodes stereo Opus when the offer's fmtp asks for it (`stereo=1`), but its
/// answer repeats only its own defaults. These parameters tell the browser that serve-sim
/// sends stereo (`sprop-stereo=1`) and can receive it (`stereo=1`).
public enum OpusStereoPolicy {
    private static let stereo = ["stereo=1", "sprop-stereo=1"]

    public static func addingStereo(toAnswer sdp: String) -> String {
        let separator = sdp.contains("\r\n") ? "\r\n" : "\n"
        let lines = sdp.components(separatedBy: separator)
        let opus = Set(lines.compactMap(opusPayloadType))
        guard !opus.isEmpty else { return sdp }
        let withFmtp = Set(lines.compactMap(fmtpPayloadType).filter(opus.contains))
        var rewritten: [String] = []
        for line in lines {
            if let payloadType = fmtpPayloadType(line), opus.contains(payloadType) {
                let parameters = line.dropFirst("a=fmtp:\(payloadType) ".count).split(separator: ";")
                let kept = parameters.map { $0.trimmingCharacters(in: .whitespaces) }.filter {
                    let name = $0.split(separator: "=").first?.lowercased()
                    return name != "stereo" && name != "sprop-stereo"
                }
                rewritten.append("a=fmtp:\(payloadType) \((kept + stereo).joined(separator: ";"))")
                continue
            }
            rewritten.append(line)
            if let payloadType = opusPayloadType(line), !withFmtp.contains(payloadType) {
                rewritten.append("a=fmtp:\(payloadType) \(stereo.joined(separator: ";"))")
            }
        }
        return rewritten.joined(separator: separator)
    }

    private static func opusPayloadType(_ line: String) -> String? {
        guard line.hasPrefix("a=rtpmap:") else { return nil }
        let parts = line.dropFirst("a=rtpmap:".count).split(separator: " ", maxSplits: 1)
        guard parts.count == 2, parts[1].lowercased().hasPrefix("opus/") else { return nil }
        return String(parts[0])
    }

    private static func fmtpPayloadType(_ line: String) -> String? {
        guard line.hasPrefix("a=fmtp:") else { return nil }
        let body = line.dropFirst("a=fmtp:".count)
        guard let space = body.firstIndex(of: " ") else { return nil }
        return String(body[..<space])
    }
}
