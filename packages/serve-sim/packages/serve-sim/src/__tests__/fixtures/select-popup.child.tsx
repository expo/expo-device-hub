import { useState } from "react";
import { createRoot } from "react-dom/client";
import { Select } from "../../client/components/select";
import { timeZoneOptions } from "../../client/components/simulator-settings-tool";

function Picker() {
  const [zone, setZone] = useState("host");
  return (
    <div style={{ position: "absolute", top: 120, left: 100 }}>
      <Select
        label="Time Zone"
        value={zone}
        options={timeZoneOptions(new Date("2030-01-01T00:00:00Z"))}
        searchable
        onChange={setZone}
      />
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<Picker />);
