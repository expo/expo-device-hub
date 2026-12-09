import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";

import { DeviceTitle } from "../dashboard/DeviceTitle";

describe("device title", () => {
  test.each([
    ["unknown", "Checking recording status"],
    ["waiting", "Starting recording"],
    ["recording", "Recording"],
    ["finalizing", "Finishing recording"],
    ["complete", "Recording complete"],
    ["failed", "Recording failed"],
  ] as const)("shows %s recording independently of the stream connection", (recording, label) => {
    const markup = renderToStaticMarkup(
      <DeviceTitle
        device={{ id: "emulator-5554", name: "Pixel" }}
        status="reconnecting"
        recording={recording}
      />,
    );
    expect(markup).toContain(">Reconnecting</span>");
    expect(markup).toContain('role="status"');
    expect(markup).toContain(`>${label}</span>`);
  });
  test("keeps the status visible when a long label needs truncating", () => {
    const name = "868BF88E-084A-4E9D-9434-C2D3C0C567F3";
    const markup = renderToStaticMarkup(
      <DeviceTitle
        device={{ id: "00000000-0000-0000-0000-000000000000", name }}
        status="streaming"
      />,
    );
    const buttonContent = markup.slice(
      markup.indexOf(">", markup.indexOf("<button")) + 1,
      markup.lastIndexOf("</button>"),
    );

    expect(buttonContent).toStartWith(`<span title="${name}"`);
    expect(markup).toContain("max-width:min(100%, 320px)");
    expect(markup).toContain("box-sizing:border-box");
    expect(markup).toContain("flex:1 1 auto");
    expect(markup).toContain("min-width:0");
    expect(markup).toContain("overflow:hidden");
    expect(markup).toContain("text-overflow:ellipsis");
    expect(markup).toContain("white-space:nowrap");
    expect(markup).toContain(`title="${name}"`);
  });

  test.each([
    ["connecting", true],
    ["streaming", true],
    ["reconnecting", true],
    ["idle", false],
    ["error", false],
  ] as const)("the dot of the %s status pulses: %p", (status, pulses) => {
    const markup = renderToStaticMarkup(
      <DeviceTitle device={{ id: "emulator-5554", name: "Pixel" }} status={status} />,
    );
    // A status in progress pulses, as on the website. A status that ended is still.
    expect(markup.includes('class="hub-status-pulse"')).toBe(pulses);
  });

  test("keeps one live region and lets the label inside it animate", () => {
    const markup = renderToStaticMarkup(
      <DeviceTitle device={{ id: "emulator-5554", name: "Pixel" }} status="streaming" />,
    );
    // A screen reader announces a change inside a live region that stays in the page.
    expect(markup).toMatch(
      /<span aria-live="polite"[^>]*><span class="hub-status-label"[^>]*>Live</,
    );
  });

  test("labels a live stream that is re-establishing its transport", () => {
    const markup = renderToStaticMarkup(
      <DeviceTitle device={{ id: "emulator-5554", name: "Pixel" }} status="reconnecting" />,
    );

    expect(markup).toContain(">Reconnecting</span>");
    expect(markup).not.toContain(">Error</span>");
  });
});
