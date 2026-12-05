import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { CHROME, startTestBrowser } from "./browser-e2e";

test.skipIf(!existsSync(CHROME))(
  "pointer and keyboard resets discard the focused inline clock draft",
  async () => {
    const bundle = await Bun.build({
      entrypoints: [
        new URL("./fixtures/clock-control-browser.child.tsx", import.meta.url).pathname,
      ],
      target: "browser",
      minify: true,
      format: "esm",
      define: { "process.env.NODE_ENV": '"production"' },
      plugins: [
        {
          name: "preact-as-in-preview",
          setup(build) {
            const path = (file: string) =>
              new URL(`../../node_modules/preact/${file}`, import.meta.url).pathname;
            build.onResolve({ filter: /^react-dom\/client$/ }, () => ({
              path: path("compat/client.mjs"),
            }));
            build.onResolve({ filter: /^react(-dom)?$/ }, () => ({
              path: path("compat/dist/compat.module.js"),
            }));
            build.onResolve({ filter: /^react\/jsx(-dev)?-runtime$/ }, () => ({
              path: path("jsx-runtime/dist/jsxRuntime.module.js"),
            }));
            build.onResolve({ filter: /avcc-codec\.js$/ }, () => ({
              path: new URL("../client/avcc-codec.ts", import.meta.url).pathname,
            }));
          },
        },
      ],
    });
    expect(bundle.success, bundle.logs.join("\n")).toBe(true);
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        if (new URL(request.url).pathname === "/fixture.js") return new Response(bundle.outputs[0]);
        return new Response(
          '<!doctype html><div id="root"></div><script type="module" src="/fixture.js"></script>',
          {
            headers: { "Content-Type": "text/html" },
          },
        );
      },
    });
    let browser: Awaited<ReturnType<typeof startTestBrowser>> | undefined;
    try {
      browser = await startTestBrowser();
      const cdp = browser.cdp;
      const loaded = new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("Clock fixture page did not load")), 5000);
        cdp.onEvent = (method) => {
          if (method === "Page.loadEventFired") {
            clearTimeout(timer);
            resolve();
          }
        };
      });
      await cdp.send("Page.navigate", { url: `http://127.0.0.1:${server.port}` });
      await loaded;
      cdp.onEvent = undefined;
      await cdp.evaluate("window.clockFixture.ready()");
      await cdp.evaluate("window.clockFixture.open()");
      await cdp.evaluate("window.clockFixture.settled()");
      expect(await cdp.evaluate("document.activeElement.type")).toBe("datetime-local");
      await cdp.evaluate('window.clockFixture.edit("2035-06-01T09:30")');
      const point = await cdp.evaluate<{ x: number; y: number }>(
        "window.clockFixture.resetPoint()",
      );
      await cdp.send("Input.dispatchMouseEvent", {
        type: "mousePressed",
        button: "left",
        clickCount: 1,
        ...point,
      });
      await cdp.send("Input.dispatchMouseEvent", {
        type: "mouseReleased",
        button: "left",
        clickCount: 1,
        ...point,
      });
      expect(await cdp.evaluate("window.clockChanges")).toEqual(["host"]);
      await cdp.evaluate("window.clockFixture.settled()");
      await cdp.evaluate("window.clockFixture.open()");
      await cdp.evaluate("window.clockFixture.settled()");
      await cdp.evaluate('window.clockFixture.edit("2036-01-02T03:04")');
      const tab = async (shift = false) => {
        const key = { key: "Tab", code: "Tab", windowsVirtualKeyCode: 9, modifiers: shift ? 8 : 0 };
        await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", ...key });
        await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", ...key });
      };
      // Chromium tabs through datetime-local's native segments before leaving the input.
      for (let step = 0; step < 12; step++) {
        await tab();
        if (await cdp.evaluate('document.activeElement.type !== "datetime-local"')) break;
      }
      expect(await cdp.evaluate('document.activeElement.getAttribute("role")')).toBe("img");
      expect(await cdp.evaluate("window.clockChanges")).toEqual(["host"]);
      await tab(true);
      expect(await cdp.evaluate("document.activeElement.type")).toBe("datetime-local");
      await tab();
      await tab();
      expect(await cdp.evaluate('document.activeElement.getAttribute("aria-label")')).toBe(
        "Back to the host time",
      );
      await cdp.send("Input.dispatchKeyEvent", {
        type: "keyDown",
        key: "Enter",
        code: "Enter",
        text: "\r",
        windowsVirtualKeyCode: 13,
      });
      await cdp.send("Input.dispatchKeyEvent", {
        type: "keyUp",
        key: "Enter",
        code: "Enter",
        windowsVirtualKeyCode: 13,
      });
      expect(await cdp.evaluate("window.clockChanges")).toEqual(["host", "host"]);
      for (const target of ["warning", "reset", "input"]) {
        await cdp.evaluate("window.clockFixture.settled()");
        await cdp.evaluate("window.clockFixture.open()");
        await cdp.evaluate("window.clockFixture.settled()");
        await cdp.evaluate('window.clockFixture.edit("2038-03-04T05:06")');
        if (target !== "input") {
          for (let step = 0; step < 12; step++) {
            await tab();
            if (await cdp.evaluate('document.activeElement.type !== "datetime-local"')) break;
          }
          expect(await cdp.evaluate('document.activeElement.getAttribute("role")')).toBe("img");
          if (target === "reset") {
            await tab();
            expect(await cdp.evaluate('document.activeElement.getAttribute("aria-label")')).toBe(
              "Back to the host time",
            );
          }
        }
        for (const type of ["keyDown", "keyUp"]) {
          await cdp.send("Input.dispatchKeyEvent", {
            type,
            key: "Escape",
            code: "Escape",
            windowsVirtualKeyCode: 27,
          });
        }
        await cdp.evaluate("window.clockFixture.focusOutside()");
        expect(await cdp.evaluate("window.clockChanges")).toEqual(["host", "host"]);
        expect(
          await cdp.evaluate('!!document.querySelector("button[aria-label=\\"Date & Time\\"]")'),
        ).toBe(true);
      }
      await cdp.evaluate("window.clockFixture.settled()");
      await cdp.evaluate("window.clockFixture.open()");
      await cdp.evaluate("window.clockFixture.settled()");
      await cdp.evaluate('window.clockFixture.edit("2037-02-03T04:05")');
      await cdp.evaluate("window.clockFixture.focusOutside()");
      expect(await cdp.evaluate("window.clockChanges")).toEqual([
        "host",
        "host",
        "2037-02-03T04:05",
      ]);
    } finally {
      await browser?.close();
      server.stop(true);
    }
  },
  30_000,
);
