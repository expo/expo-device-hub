import XCTest
@testable import StreamingPolicy

final class OpusStereoPolicyTests: XCTestCase {
    func testAddsStereoToTheOpusFmtpOnly() {
        let answer = [
            "v=0",
            "m=audio 9 UDP/TLS/RTP/SAVPF 111 0",
            "a=rtpmap:111 opus/48000/2",
            "a=fmtp:111 minptime=10;useinbandfec=1",
            "a=rtpmap:0 PCMU/8000",
            "a=fmtp:0 minptime=10",
            "",
        ].joined(separator: "\r\n")
        let rewritten = OpusStereoPolicy.addingStereo(toAnswer: answer)
        XCTAssertTrue(rewritten.contains("a=fmtp:111 minptime=10;useinbandfec=1;stereo=1;sprop-stereo=1\r\n"))
        XCTAssertTrue(rewritten.contains("a=fmtp:0 minptime=10\r\n"))
    }

    func testReplacesAMonoSetting() {
        let answer = "m=audio 9 RTP 111\na=rtpmap:111 opus/48000/2\na=fmtp:111 stereo=0; SPROP-STEREO=0;minptime=10\n"
        XCTAssertEqual(
            OpusStereoPolicy.addingStereo(toAnswer: answer),
            "m=audio 9 RTP 111\na=rtpmap:111 opus/48000/2\na=fmtp:111 minptime=10;stereo=1;sprop-stereo=1\n"
        )
    }

    func testAddsAnFmtpLineWhenOpusHasNone() {
        let answer = "m=audio 9 RTP 111\r\na=rtpmap:111 OPUS/48000/2\r\na=sendonly\r\n"
        XCTAssertEqual(
            OpusStereoPolicy.addingStereo(toAnswer: answer),
            "m=audio 9 RTP 111\r\na=rtpmap:111 OPUS/48000/2\r\na=fmtp:111 stereo=1;sprop-stereo=1\r\na=sendonly\r\n"
        )
    }

    func testScopesPayloadTypesToEachAudioSection() {
        let answer = [
            "m=video 9 RTP 110 111",
            "a=rtpmap:110 VP8/90000",
            "a=rtpmap:111 rtx/90000",
            "a=fmtp:111 apt=110",
            "m=audio 9 RTP 111",
            "a=rtpmap:111 opus/48000/2",
            "a=sendonly",
            "m=audio 9 RTP 111",
            "a=rtpmap:111 opus/48000/2",
            "a=fmtp:111 minptime=10",
            "",
        ].joined(separator: "\r\n")
        XCTAssertEqual(OpusStereoPolicy.addingStereo(toAnswer: answer), [
            "m=video 9 RTP 110 111",
            "a=rtpmap:110 VP8/90000",
            "a=rtpmap:111 rtx/90000",
            "a=fmtp:111 apt=110",
            "m=audio 9 RTP 111",
            "a=rtpmap:111 opus/48000/2",
            "a=fmtp:111 stereo=1;sprop-stereo=1",
            "a=sendonly",
            "m=audio 9 RTP 111",
            "a=rtpmap:111 opus/48000/2",
            "a=fmtp:111 minptime=10;stereo=1;sprop-stereo=1",
            "",
        ].joined(separator: "\r\n"))
    }

    func testDropsEmptyParametersAndTrimsNames() {
        let answer = "m=audio 9 RTP 111\na=rtpmap:111 opus/48000/2\na=fmtp:111 minptime=10; ; Stereo = 0;\n"
        XCTAssertEqual(
            OpusStereoPolicy.addingStereo(toAnswer: answer),
            "m=audio 9 RTP 111\na=rtpmap:111 opus/48000/2\na=fmtp:111 minptime=10;stereo=1;sprop-stereo=1\n"
        )
    }

    func testReplacesAnFmtpLineWithoutParameters() {
        let answer = "m=audio 9 RTP 111\na=rtpmap:111 opus/48000/2\na=fmtp:111\n"
        XCTAssertEqual(
            OpusStereoPolicy.addingStereo(toAnswer: answer),
            "m=audio 9 RTP 111\na=rtpmap:111 opus/48000/2\na=fmtp:111 stereo=1;sprop-stereo=1\n"
        )
    }

    func testLeavesAStereoAnswerUnchanged() {
        let answer = "m=audio 9 RTP 111\r\na=rtpmap:111 opus/48000/2\r\na=fmtp:111 minptime=10;stereo=1;sprop-stereo=1\r\n"
        XCTAssertEqual(OpusStereoPolicy.addingStereo(toAnswer: answer), answer)
    }

    func testLeavesAnswersWithoutOpusUnchanged() {
        let answer = "m=video 9 RTP 96\r\na=rtpmap:96 VP8/90000\r\na=fmtp:96 x-google-start-bitrate=1000\r\n"
        XCTAssertEqual(OpusStereoPolicy.addingStereo(toAnswer: answer), answer)
    }
}
