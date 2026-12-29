import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";

const endpointSource = readFileSync(
  new URL("../../src/app/(dashboard)/dashboard/endpoint/EndpointPageClient.js", import.meta.url),
  "utf-8"
);

describe("EndpointPageClient KeyAccessControls usage", () => {
  it("passes required modal props to every KeyAccessControls instance and drops legacy inline props", () => {
    const usages = endpointSource.match(/<KeyAccessControls\b[\s\S]*?\/>/g) || [];
    expect(usages).toHaveLength(1);
    const usage = usages[0];
    expect(usage).toContain("access={editAccess}");
    expect(usage).toContain("onChange=");
    expect(usage).toContain("pickerOpen={pickerOpen}");
    expect(usage).toContain("setPickerOpen={setPickerOpen}");
    expect(usage).not.toContain("apiKey=");
    expect(usage).not.toContain("onRequestRestrict=");
    expect(endpointSource).not.toContain("handleUpdateKeyAccess");
  });

  it("renders KeyAccessSummary in the API key list row", () => {
    expect(endpointSource).toContain("<KeyAccessSummary access={key.access} onEdit={() => handleEditKey(key)} />");
  });
});
