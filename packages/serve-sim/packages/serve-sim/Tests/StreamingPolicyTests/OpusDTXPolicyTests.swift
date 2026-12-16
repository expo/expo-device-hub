import XCTest
@testable import StreamingPolicy

final class OpusDTXPolicyTests: XCTestCase {
    func testRemovesUseDTXFromOpusOnly() {
        let offer = [
            "v=0",
            "m=audio 9 UDP/TLS/RTP/SAVPF 111 0",
            "a=rtpmap:111 opus/48000/2",
            "a=fmtp:111 minptime=10;usedtx=1;useinbandfec=1",
            "a=rtpmap:0 PCMU/8000",
            "a=fmtp:0 usedtx=1",
            "",
        ].joined(separator: "\r\n")
        let rewritten = OpusDTXPolicy.removingDTX(fromOffer: offer)
        XCTAssertTrue(rewritten.contains("a=fmtp:111 minptime=10;useinbandfec=1\r\n"))
        XCTAssertTrue(rewritten.contains("a=fmtp:0 usedtx=1\r\n"))
    }

    func testDropsAnOpusFmtpLineThatOnlyAskedForDTX() {
        let offer = "m=audio 9 RTP 111\r\na=rtpmap:111 opus/48000/2\r\na=fmtp:111 usedtx=1\r\na=sendrecv\r\n"
        XCTAssertEqual(
            OpusDTXPolicy.removingDTX(fromOffer: offer),
            "m=audio 9 RTP 111\r\na=rtpmap:111 opus/48000/2\r\na=sendrecv\r\n"
        )
    }

    func testLeavesOffersWithoutDTXUnchanged() {
        let offer = "m=audio 9 RTP 111\na=rtpmap:111 OPUS/48000/2\na=fmtp:111 minptime=10\n"
        XCTAssertEqual(OpusDTXPolicy.removingDTX(fromOffer: offer), offer)
    }

    func testLeavesVideoOnlyOffersUnchanged() {
        let offer = "m=video 9 RTP 96\r\na=rtpmap:96 VP8/90000\r\na=fmtp:96 usedtx=1\r\n"
        XCTAssertEqual(OpusDTXPolicy.removingDTX(fromOffer: offer), offer)
    }
}
