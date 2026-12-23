import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { StreamStatusPill } from "../client/components/stream-status-pill";
import type { StreamPhase } from "../client/simulator/stream-phase";

describe("StreamStatusPill", () => {
  test("reports a keyboard-only failure without claiming touch is unavailable", () => {
    const html = renderToStaticMarkup(<StreamStatusPill phase="live" keyboardUnavailable />);
    expect(html).toContain(">keyboard unavailable</span>");
    expect(html).toContain("Touch input remains available.");
  });
  test.each<StreamPhase>(["live", "connecting"])("shows input failure when %s", (phase) => {
    const html = renderToStaticMarkup(<StreamStatusPill phase={phase} inputUnavailable />);

    expect(html).toContain(">input unavailable</span>");
    expect(html).toContain("Touch and keyboard input are unavailable. Restart serve-sim to retry.");
    expect(html).not.toContain(">live</span>");
  });

  test.each<[StreamPhase, string]>([
    ["live", "live"],
    ["connecting", "connecting"],
    ["reconnecting", "reconnecting"],
    ["failed", "disconnected"],
  ])("labels the %s phase %s", (phase, label) => {
    const html = renderToStaticMarkup(<StreamStatusPill phase={phase} />);

    expect(html).toContain('data-testid="stream-status-pill"');
    expect(html).toContain(`</span>${label}</span>`);
  });
});
