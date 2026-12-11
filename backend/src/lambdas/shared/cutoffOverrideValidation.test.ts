import type { CourseDateOverride } from "@yogaswap/shared";
import {
  validateSelfServiceOverrideTransition,
  validateShortNoticeParticipantsInvariant,
} from "./cutoffOverrideValidation";

function makeOverride(partial: Partial<CourseDateOverride> = {}): CourseDateOverride {
  return {
    courseId: 1,
    date: "2099-06-15",
    participants: ["alice"],
    swapped: [],
    waitlist: [],
    shortNoticeCancellations: [],
    ...partial,
  };
}

describe("cutoffOverrideValidation", () => {
  const baseInput = {
    actorNickname: "alice",
    courseTime: "10:00",
    dateIso: "2099-06-15",
    tenantSettings: { cancellationSwapCutoffMinutesBeforeStart: 60 },
    baseParticipants: ["alice"],
  };

  it("fordert für SN-Einträge eine effektive Belegung", () => {
    const error = validateShortNoticeParticipantsInvariant(
      makeOverride({
        participants: [],
        cancelledParticipants: ["alice"],
        shortNoticeCancellations: ["alice"],
      }),
      ["alice"],
    );
    expect(error).toBe("Kurzfristig abgesagte Teilnehmer müssen in der Teilnehmerliste stehen.");
  });

  it("erlaubt SN im Delta-Modell wenn Person noch im Stamm steht", () => {
    const error = validateShortNoticeParticipantsInvariant(
      makeOverride({
        participants: [],
        cancelledParticipants: [],
        shortNoticeCancellations: ["alice"],
      }),
      ["alice"],
    );
    expect(error).toBeNull();
  });

  it("blockiert SN-Setzen außerhalb des Cutoff", () => {
    const before = makeOverride();
    const after = makeOverride({ shortNoticeCancellations: ["alice"] });
    const error = validateSelfServiceOverrideTransition({
      ...baseInput,
      before,
      after,
      now: new Date(2099, 5, 15, 8, 0),
    });
    expect(error).toBe("Kurzfristige Absage ist nur kurz vor Kursbeginn möglich.");
  });

  it("erlaubt SN-Setzen innerhalb des Cutoff bei bestehendem participants-Eintrag", () => {
    const before = makeOverride();
    const after = makeOverride({ shortNoticeCancellations: ["alice"] });
    const error = validateSelfServiceOverrideTransition({
      ...baseInput,
      before,
      after,
      now: new Date(2099, 5, 15, 9, 30),
    });
    expect(error).toBeNull();
  });

  it("erlaubt SN-Rücknahme innerhalb des Cutoff", () => {
    const before = makeOverride({ shortNoticeCancellations: ["alice"] });
    const after = makeOverride({ shortNoticeCancellations: [] });
    const error = validateSelfServiceOverrideTransition({
      ...baseInput,
      before,
      after,
      now: new Date(2099, 5, 15, 9, 30),
    });
    expect(error).toBeNull();
  });

  it("sperrt RC-Entfernung aus participants im Cutoff", () => {
    const before = makeOverride();
    const after = makeOverride({
      participants: [],
      cancelledParticipants: ["alice"],
    });
    const error = validateSelfServiceOverrideTransition({
      ...baseInput,
      before,
      after,
      now: new Date(2099, 5, 15, 9, 30),
    });
    expect(error).toBe("In diesem Zeitfenster nur kurzfristige Absage möglich (Platz bleibt belegt).");
  });

  it("erlaubt RC-Rücknahme im Cutoff, wenn die Person wieder belegt wird", () => {
    const before = makeOverride({
      participants: [],
      cancelledParticipants: ["alice"],
    });
    const after = makeOverride({
      participants: [],
      cancelledParticipants: [],
    });
    const error = validateSelfServiceOverrideTransition({
      ...baseInput,
      before,
      after,
      now: new Date(2099, 5, 15, 9, 30),
    });
    expect(error).toBeNull();
  });

  it("sperrt im Cutoff den Neueintritt ohne vorherige RC-Absage", () => {
    const before = makeOverride({
      participants: [],
      cancelledParticipants: [],
      swapped: [],
    });
    const after = makeOverride({
      participants: [],
      cancelledParticipants: [],
      swapped: ["mia"],
    });
    const error = validateSelfServiceOverrideTransition({
      ...baseInput,
      actorNickname: "mia",
      before,
      after,
      now: new Date(2099, 5, 15, 9, 30),
    });
    expect(error).toBe("Absage kann in diesem Zeitfenster nicht zurückgenommen werden.");
  });

  it("erlaubt unveränderte Actor-Werte", () => {
    const before = makeOverride();
    const after = makeOverride({ waitlist: ["mia"] });
    const error = validateSelfServiceOverrideTransition({
      ...baseInput,
      before,
      after,
      now: new Date(2099, 5, 15, 9, 30),
    });
    expect(error).toBeNull();
  });

  it("erlaubt SN für Legacy-Swap-in im Cutoff (#376)", () => {
    const before = makeOverride({
      participants: [],
      swapped: ["charlie"],
      shortNoticeCancellations: [],
    });
    const after = makeOverride({
      participants: [],
      swapped: ["charlie"],
      shortNoticeCancellations: ["charlie"],
    });
    expect(
      validateShortNoticeParticipantsInvariant(after, ["alice"]),
    ).toBeNull();
    const error = validateSelfServiceOverrideTransition({
      ...baseInput,
      actorNickname: "charlie",
      baseParticipants: ["alice"],
      before,
      after,
      now: new Date(2099, 5, 15, 9, 30),
    });
    expect(error).toBeNull();
  });

  it("erlaubt SN für Stamm im Delta-Modell im Cutoff (#376)", () => {
    const before = makeOverride({
      participants: [],
      cancelledParticipants: [],
      swapped: [],
    });
    const after = makeOverride({
      participants: [],
      cancelledParticipants: [],
      swapped: [],
      shortNoticeCancellations: ["alice"],
    });
    const error = validateSelfServiceOverrideTransition({
      ...baseInput,
      before,
      after,
      now: new Date(2099, 5, 15, 9, 30),
    });
    expect(error).toBeNull();
  });
});
