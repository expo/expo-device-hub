import { useState } from "react";
import { createRoot } from "react-dom/client";
import { ClockControl } from "../../client/components/simulator-settings-tool";

declare global {
  interface Window {
    clockChanges: string[];
    clockFixture: typeof fixture;
  }
}

window.clockChanges = [];
HTMLInputElement.prototype.showPicker = () => {
  throw new DOMException("A framed page cannot open the native picker", "SecurityError");
};

const reset = () =>
  document.querySelector<HTMLButtonElement>('button[aria-label="Back to the host time"]')!;
const fixture = {
  ready: () =>
    new Promise<boolean>((resolve, reject) => {
      const deadline = Date.now() + 5000;
      const check = () => {
        if (document.querySelector('button[aria-label="Date & Time"]')) return resolve(true);
        if (Date.now() > deadline) return reject(new Error("Clock fixture did not mount"));
        setTimeout(check, 20);
      };
      check();
    }),
  open: () =>
    document.querySelector<HTMLButtonElement>('button[aria-label="Date & Time"]')!.click(),
  settled: () => new Promise<boolean>((resolve) => requestAnimationFrame(() => resolve(true))),
  edit: (value: string) => {
    const field = document.activeElement as HTMLInputElement;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  },
  resetPoint: () => {
    const rect = reset().getBoundingClientRect();
    return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
  },
  focusReset: () => reset().focus(),
  focusOutside: () =>
    document.querySelector<HTMLButtonElement>('button[aria-label="Another setting"]')!.focus(),
};
window.clockFixture = fixture;

function App() {
  const [pending, setPending] = useState(false);
  return (
    <>
      <ClockControl
        value="2030-01-01T09:00:00+09:00"
        zone="Asia/Tokyo"
        disabled={pending}
        onChange={(value) => {
          window.clockChanges.push(value);
          // Match the settings row: any non-reset write disables reset until its reply.
          setPending(value !== "host");
        }}
      />
      <button type="button" aria-label="Another setting">
        Another setting
      </button>
    </>
  );
}

createRoot(document.getElementById("root")!).render(<App />);
