import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import tailwindPlugin from "bun-plugin-tailwind";
import { startTestBrowser } from "../browser-e2e";

describe("select popup layout", () => {
  let server: ReturnType<typeof Bun.serve>;
  let browser: Awaited<ReturnType<typeof startTestBrowser>>;

  beforeAll(async () => {
    const bundle = await Bun.build({
      entrypoints: [
        join(import.meta.dir, "select-popup.child.tsx"),
        join(import.meta.dir, "../../client/global.css"),
      ],
      target: "browser",
      plugins: [tailwindPlugin],
    });
    expect(bundle.success, bundle.logs.join("\n")).toBe(true);
    const script = bundle.outputs.find((output) => output.path.endsWith(".js"))!;
    const styles = bundle.outputs.find((output) => output.path.endsWith(".css"))!;
    server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        const path = new URL(request.url).pathname;
        if (path === "/picker.js") return new Response(script);
        if (path === "/picker.css") return new Response(styles);
        return new Response(
          '<!doctype html><html><head><link rel="stylesheet" href="/picker.css"></head><body><div id="root"></div><script type="module" src="/picker.js"></script></body></html>',
          { headers: { "content-type": "text/html" } },
        );
      },
    });
    browser = await startTestBrowser();
  }, 30_000);

  afterAll(async () => {
    await browser?.close();
    server?.stop(true);
  });

  test.each([300, 900])(
    "the final unfiltered zone is clickable in a %ipx pane",
    async (height) => {
      const { cdp } = browser;
      await cdp.send("Emulation.setDeviceMetricsOverride", {
        width: 800,
        height,
        deviceScaleFactor: 1,
        mobile: false,
      });
      await cdp.send("Page.navigate", { url: `http://127.0.0.1:${server.port}/` });
      const deadline = Date.now() + 10_000;
      while (!(await cdp.evaluate<boolean>('!!document.querySelector("button")'))) {
        if (Date.now() >= deadline) throw new Error("Time Zone picker did not mount");
        await Bun.sleep(25);
      }
      await cdp.evaluate('document.querySelector("button").click()');
      const popup = await cdp.evaluate<{
        top: number;
        bottom: number;
        height: number;
        options: number;
        query: string;
      }>(`new Promise(resolve => requestAnimationFrame(() => {
      const popup = document.querySelector('[role=listbox]');
      const rect = popup.getBoundingClientRect();
      resolve({top: rect.top, bottom: rect.bottom, height: rect.height,
        options: popup.querySelectorAll('[role=option]').length,
        query: popup.querySelector('input').value});
    }))`);
      expect(popup.options).toBeGreaterThan(400);
      expect(popup.query).toBe("");
      expect(popup.top).toBeGreaterThanOrEqual(8);
      expect(popup.bottom).toBeLessThanOrEqual(height - 8);
      expect(popup.height).toBeLessThanOrEqual(Math.min(360, height - 16));

      const last = await cdp.evaluate<{ x: number; y: number; label: string; hit: boolean }>(
        `new Promise(resolve => requestAnimationFrame(() => {
        const popup = document.querySelector('[role=listbox]');
        popup.scrollTop = popup.scrollHeight;
        const option = popup.querySelector('[role=option]:last-child');
        const rect = option.getBoundingClientRect();
        const x = rect.left + rect.width / 2, y = rect.top + rect.height / 2;
        resolve({x, y, label: option.textContent, hit: option.contains(document.elementFromPoint(x, y))});
      }))`,
      );
      expect(last.hit).toBe(true);
      for (const type of ["mousePressed", "mouseReleased"]) {
        await cdp.send("Input.dispatchMouseEvent", {
          type,
          x: last.x,
          y: last.y,
          button: "left",
          clickCount: 1,
        });
      }
      expect(await cdp.evaluate('document.querySelector("button").textContent')).toBe(last.label);
      expect(await cdp.evaluate('document.querySelector("[role=listbox]") === null')).toBe(true);
    },
    15_000,
  );
});
