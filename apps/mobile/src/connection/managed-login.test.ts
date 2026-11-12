import { describe, expect, it } from "vitest";
import { managedLoginEnabled } from "./managed-login";

describe("managed login flag", () => {
  it("is on only for EXPO_PUBLIC_MANAGED_LOGIN=1", () => {
    expect(managedLoginEnabled("1")).toBe(true);
    for (const off of [undefined, "", "0", "true", "yes"]) expect(managedLoginEnabled(off), String(off)).toBe(false);
  });
});
