import Foundation

/// libwebrtc's Opus sender uses DTX when the receiver's fmtp asks for it (`usedtx=1`).
/// DTX stops packets during silence, and a browser then cannot tell that audio
/// arrived. Removing the parameter from the offer keeps packets flowing.
public enum OpusDTXPolicy {
    public static func removingDTX(fromOffer sdp: String) -> String {
        let separator = sdp.contains("\r\n") ? "\r\n" : "\n"
        let lines = sdp.components(separatedBy: separator)
        var opusPayloadTypes = Set<String>()
        for line in lines where line.hasPrefix("a=rtpmap:") {
            let parts = line.dropFirst("a=rtpmap:".count).split(separator: " ", maxSplits: 1)
            guard parts.count == 2, parts[1].lowercased().hasPrefix("opus/") else { continue }
            opusPayloadTypes.insert(String(parts[0]))
        }
        guard !opusPayloadTypes.isEmpty else { return sdp }
        var changed = false
        let rewritten = lines.compactMap { line -> String? in
            guard line.hasPrefix("a=fmtp:") else { return line }
            let body = line.dropFirst("a=fmtp:".count)
            guard let space = body.firstIndex(of: " "),
                  opusPayloadTypes.contains(String(body[..<space])) else { return line }
            let parameters = body[body.index(after: space)...].split(separator: ";")
            let kept = parameters.filter {
                !$0.trimmingCharacters(in: .whitespaces).lowercased().hasPrefix("usedtx=")
            }
            guard kept.count != parameters.count else { return line }
            changed = true
            // An fmtp line needs at least one parameter.
            return kept.isEmpty ? nil : "a=fmtp:\(body[..<space]) \(kept.joined(separator: ";"))"
        }
        return changed ? rewritten.joined(separator: separator) : sdp
    }
}
