import {
  ACTIVE_ORIGIN_SWAP_BLOCKS_RETURN,
  hasActiveSwapFromOrigin,
  nicknamesLeavingRegularCancellation,
} from "./originSwapReturnGuard";

describe("originSwapReturnGuard", () => {
  it("erkennt, wer die rechtzeitige Absage verlässt", () => {
    expect(nicknamesLeavingRegularCancellation(["Anton", "Bob"], ["Bob"])).toEqual(["Anton"]);
    expect(nicknamesLeavingRegularCancellation(["Anton"], ["anton"])).toEqual([]);
    expect(nicknamesLeavingRegularCancellation(undefined, [])).toEqual([]);
  });

  it("blockt nur einen erfüllten Tausch vom selben Ursprungstermin", () => {
    const swaps = [
      {
        participantId: "Anton",
        fromCourseId: 2,
        fromDate: "2025-10-02",
        status: "active" as const,
      },
      {
        participantId: "Anton",
        fromCourseId: 2,
        fromDate: "2025-10-09",
        status: "active" as const,
      },
      {
        participantId: "Anton",
        fromCourseId: 2,
        fromDate: "2025-10-02",
        status: "pending" as const,
      },
    ];

    expect(hasActiveSwapFromOrigin(swaps, "anton", 2, "2025-10-02")).toBe(true);
    expect(hasActiveSwapFromOrigin(swaps, "Anton", 2, "2025-10-09")).toBe(true);
    expect(hasActiveSwapFromOrigin(swaps, "Anton", 2, "2025-11-01")).toBe(false);
    expect(ACTIVE_ORIGIN_SWAP_BLOCKS_RETURN).toMatch(/erfüllter Tausch/);
  });
});
