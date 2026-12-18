import { describe, expect, it } from "vitest";
import { clearBandPosition } from "./clearBand";

describe("clearBandPosition", () => {
  it("centers a row in the middle of the screen when nothing covers it", () => {
    expect(clearBandPosition(800, 0, 0)).toBe(0.5);
  });

  it("lifts a row above an open question card and its badges, below the header", () => {
    // 100pt of header, 400pt of composer, badges and card: the band runs from 400 to 700 up from the bottom.
    expect(clearBandPosition(800, 100, 400)).toBe(550 / 800);
  });

  it("stays on the screen when the covers leave no band", () => {
    expect(clearBandPosition(800, 300, 600)).toBe(0.75);
    expect(clearBandPosition(800, 0, 900)).toBe(1);
    expect(clearBandPosition(0, 0, 0)).toBe(0.5);
  });
});
