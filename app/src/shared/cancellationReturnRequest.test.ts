import { describe, expect, it } from "vitest";
import {
  isCancellationReturnRequest,
  listsAfterReturnReinstatement,
  placeCancellationReturnRequest,
} from "shared/cancellationReturnRequest";

describe("cancellationReturnRequest (#453)", () => {
  it("erkennt die Schnittmenge aus RC und Warteliste", () => {
    expect(isCancellationReturnRequest("anton", ["anton"], ["anton", "carol"])).toBe(true);
    expect(isCancellationReturnRequest("carol", ["anton"], ["anton", "carol"])).toBe(false);
    expect(isCancellationReturnRequest("anton", ["anton"], ["carol"])).toBe(false);
  });

  it("stellt die Anfrage vor normale Warteliste, hinter schon wartende Rückkehren (FIFO)", () => {
    expect(placeCancellationReturnRequest(["carol"], ["erin"], "erin")).toEqual(["erin", "carol"]);
    expect(
      placeCancellationReturnRequest(["erin", "carol"], ["erin", "anton"], "anton"),
    ).toEqual(["erin", "anton", "carol"]);
  });

  it("nimmt bei Übernahme aus RC und Warteliste, Stamm bleibt ohne swapped", () => {
    expect(
      listsAfterReturnReinstatement({
        user: "anton",
        cancelledParticipants: ["anton"],
        waitlist: ["anton", "carol"],
        swapped: [],
        onStem: true,
      }),
    ).toEqual({
      cancelledParticipants: [],
      waitlist: ["carol"],
      swapped: [],
    });
  });

  it("setzt eine Person ohne Stamm wieder in swapped", () => {
    expect(
      listsAfterReturnReinstatement({
        user: "anton",
        cancelledParticipants: ["anton"],
        waitlist: ["anton"],
        swapped: [],
        onStem: false,
      }).swapped,
    ).toEqual(["anton"]);
  });
});
