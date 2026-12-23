import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { renderHook, act } from "@testing-library/react";
import { useCourseSwaps } from "./useCourseSwaps";
import type { Course, CourseDateOverride, Swap, User } from "shared/types";

vi.mock("../api/swaps", () => ({
  createSwap: vi.fn(),
  deleteSwap: vi.fn(),
  processPromotions: vi.fn(),
  processRingSwaps: vi.fn(),
}));

vi.mock("../api/overrides", () => ({
  createOverride: vi.fn(),
  updateOverride: vi.fn(),
}));

vi.mock("../api/promoteWaitlist", () => ({
  promoteWaitlistPerson: vi.fn(),
}));

vi.mock("../lib/waitlist", () => ({
  getEffectiveWaitlist: vi.fn().mockReturnValue([]),
}));

const { createSwap, deleteSwap, processPromotions, processRingSwaps } = await import("../api/swaps");
const { createOverride, updateOverride } = await import("../api/overrides");
const { promoteWaitlistPerson: promoteWaitlistPersonApi } = await import("../api/promoteWaitlist");

const baseUser: User = {
  nickname: "alice",
  email: "",
  role: "participant",
};

const course: Course = {
  tenantId: "default-tenant",
  id: 1,
  name: "Yoga Basic",
  weekday: "Monday",
  time: "10:00",
  capacity: 10,
  participants: ["alice"],
  dates: ["2099-06-16"],
};

const baseOverride: CourseDateOverride = {
  courseId: 1,
  date: "2099-06-16",
  participants: ["alice"],
  swapped: [],
  waitlist: [],
};

const pendingSwap: Swap = {
  participantId: "alice",
  fromCourseId: 1,
  fromDate: "2099-06-16",
  toCourseId: 2,
  toDate: "2099-06-17",
  status: "pending",
};

describe("useCourseSwaps", () => {
  beforeEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
    (updateOverride as ReturnType<typeof vi.fn>).mockResolvedValue(undefined);
    (createOverride as ReturnType<typeof vi.fn>).mockResolvedValue(undefined);
    (createSwap as unknown as ReturnType<typeof vi.fn>).mockResolvedValue(undefined);
    (deleteSwap as unknown as ReturnType<typeof vi.fn>).mockResolvedValue(undefined);
    (promoteWaitlistPersonApi as ReturnType<typeof vi.fn>).mockResolvedValue({
      message: "ok",
      swaps: [],
      overrides: [],
    });
    (processRingSwaps as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({
      message: "Ring swap analysis complete",
      diagnostics: {
        pendingSwaps: 0,
        graphNodes: 0,
        graphEdges: 0,
        detectedCycles: 0,
        selectedCycles: 0,
        droppedSwaps: 0,
      },
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("onToggleAbsence persistiert kurzfristige Absage im Cutoff vor processPromotions", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2099, 5, 16, 9, 30));

    const fetchData = vi.fn().mockResolvedValue(undefined);
    const setOverrides = vi.fn((updater: (prev: CourseDateOverride[]) => CourseDateOverride[]) =>
      updater([baseOverride]),
    );
    const setSwaps = vi.fn();
    (updateOverride as ReturnType<typeof vi.fn>).mockResolvedValue(undefined);
    (processPromotions as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({
      swaps: [],
      overrides: [{ ...baseOverride, shortNoticeCancellations: [] }],
    });

    const { result } = renderHook(() =>
      useCourseSwaps(
        [course],
        [baseOverride],
        setOverrides as unknown as (
          value:
            | CourseDateOverride[]
            | ((prev: CourseDateOverride[]) => CourseDateOverride[])
        ) => void,
        [],
        setSwaps as unknown as (
          value: Swap[] | ((prev: Swap[]) => Swap[])
        ) => void,
        baseUser,
        { nickname: baseUser.nickname },
        fetchData,
      ),
    );

    await act(async () => {
      await result.current.onToggleAbsence(course, "2099-06-16", baseUser.nickname);
    });

    expect(updateOverride).toHaveBeenCalledWith(1, "2099-06-16", {
      participants: [],
      cancelledParticipants: [],
      swapped: [],
      waitlist: [],
      shortNoticeCancellations: ["alice"],
    });
    expect(processPromotions).toHaveBeenCalledTimes(1);
    vi.useRealTimers();
  });

  it("onToggleAbsence aktualisiert Overrides und ruft processPromotions auf", async () => {
    const fetchData = vi.fn().mockResolvedValue(undefined);
    const setOverrides = vi.fn();
    const setSwaps = vi.fn();

    (processPromotions as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({
      swaps: [],
      overrides: [],
    });

    const { result } = renderHook(() =>
      useCourseSwaps(
        [course],
        [baseOverride],
        setOverrides as unknown as (
          value:
            | CourseDateOverride[]
            | ((prev: CourseDateOverride[]) => CourseDateOverride[])
        ) => void,
        [],
        setSwaps as unknown as (
          value: Swap[] | ((prev: Swap[]) => Swap[])
        ) => void,
        baseUser,
        { nickname: baseUser.nickname },
        fetchData,
      ),
    );

    await act(async () => {
      await result.current.onToggleAbsence(course, "2099-06-16", baseUser.nickname);
    });

    expect(processPromotions).toHaveBeenCalledTimes(1);
  });

  it("requestSwap legt Swap mit Status 'pending' an und ruft Ringtausch + Promotions auf", async () => {
    const fetchData = vi.fn().mockResolvedValue(undefined);
    const setOverrides = vi.fn((updater: (prev: CourseDateOverride[]) => CourseDateOverride[]) =>
      updater([baseOverride]),
    );
    const setSwaps = vi.fn();

    (processPromotions as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({
      swaps: [pendingSwap],
      overrides: [baseOverride],
    });

    const { result } = renderHook(() =>
      useCourseSwaps(
        [course],
        [baseOverride],
        setOverrides as unknown as (
          value:
            | CourseDateOverride[]
            | ((prev: CourseDateOverride[]) => CourseDateOverride[])
        ) => void,
        [],
        setSwaps as unknown as (
          value: Swap[] | ((prev: Swap[]) => Swap[])
        ) => void,
        baseUser,
        { nickname: baseUser.nickname },
        fetchData,
      ),
    );

    await act(async () => {
      await result.current.requestSwap(course, "2099-06-16", 1, "2099-06-17", baseUser.nickname);
    });

    expect(createSwap).toHaveBeenCalledTimes(1);
    const [swapArg] = (createSwap as unknown as ReturnType<typeof vi.fn>).mock.calls[0];
    expect((swapArg as Swap).status).toBe("pending");
    expect(processRingSwaps).toHaveBeenCalledTimes(1);
    expect(processPromotions).toHaveBeenCalledTimes(1);
  });

  it("requestSwap blockiert neue Anfrage, wenn vom Ursprung schon ein aktiver Tausch besteht", async () => {
    const targetCourse: Course = {
      ...course,
      id: 2,
      dates: ["2099-06-17"],
      participants: ["bob"],
    };
    const activeSwap: Swap = {
      participantId: "alice",
      fromCourseId: 1,
      fromDate: "2099-06-16",
      toCourseId: 3,
      toDate: "2099-06-18",
      status: "active",
    };
    const alertSpy = vi.spyOn(window, "alert").mockImplementation(() => {});
    const fetchData = vi.fn().mockResolvedValue(undefined);
    const setOverrides = vi.fn();
    const setSwaps = vi.fn();

    const { result } = renderHook(() =>
      useCourseSwaps(
        [course, targetCourse],
        [baseOverride],
        setOverrides as unknown as (
          value:
            | CourseDateOverride[]
            | ((prev: CourseDateOverride[]) => CourseDateOverride[])
        ) => void,
        [activeSwap],
        setSwaps as unknown as (
          value: Swap[] | ((prev: Swap[]) => Swap[])
        ) => void,
        baseUser,
        { nickname: baseUser.nickname },
        fetchData,
      ),
    );

    await act(async () => {
      await result.current.requestSwap(course, "2099-06-16", 2, "2099-06-17", baseUser.nickname);
    });

    expect(alertSpy).toHaveBeenCalledWith("Du hast bereits einen aktiven Tausch für diesen Termin!");
    expect(createSwap).not.toHaveBeenCalled();
    alertSpy.mockRestore();
  });

  it("requestSwap blockiert Zieltermin im Cutoff", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2099, 5, 17, 9, 30));

    const fetchData = vi.fn().mockResolvedValue(undefined);
    const setOverrides = vi.fn();
    const setSwaps = vi.fn();
    const alertSpy = vi.spyOn(window, "alert").mockImplementation(() => {});

    const targetCourse: Course = {
      ...course,
      id: 2,
      time: "10:00",
      capacity: 2,
      participants: ["bob"],
      dates: ["2099-06-17"],
    };

    const { result } = renderHook(() =>
      useCourseSwaps(
        [course, targetCourse],
        [{ ...baseOverride, date: "2099-06-20" }],
        setOverrides as unknown as (
          value:
            | CourseDateOverride[]
            | ((prev: CourseDateOverride[]) => CourseDateOverride[])
        ) => void,
        [],
        setSwaps as unknown as (
          value: Swap[] | ((prev: Swap[]) => Swap[])
        ) => void,
        baseUser,
        { nickname: baseUser.nickname },
        fetchData,
        { cancellationSwapCutoffMinutesBeforeStart: 60 },
      ),
    );

    await act(async () => {
      await result.current.requestSwap(course, "2099-06-20", 2, "2099-06-17", baseUser.nickname);
    });

    expect(alertSpy).toHaveBeenCalledWith(
      "Für diesen Zieltermin ist keine Wartelisten-Anfrage mehr möglich (persönlicher Zeitpuffer / Absagefrist).",
    );
    expect(createSwap).not.toHaveBeenCalled();
    alertSpy.mockRestore();
    vi.useRealTimers();
  });

  it("requestSwap blockiert Zieltermin im persönlichen Wartelisten-Puffer (#438)", async () => {
    vi.useFakeTimers();
    // 15:20, Kurs 18:00 → 160 Min.; Studio 120 erlaubt, persönlich 210 sperrt
    vi.setSystemTime(new Date(2099, 5, 17, 15, 20));

    const fetchData = vi.fn().mockResolvedValue(undefined);
    const setOverrides = vi.fn();
    const setSwaps = vi.fn();
    const alertSpy = vi.spyOn(window, "alert").mockImplementation(() => {});

    const targetCourse: Course = {
      ...course,
      id: 2,
      time: "18:00",
      capacity: 1,
      participants: ["bob"],
      dates: ["2099-06-17"],
    };

    const { result } = renderHook(() =>
      useCourseSwaps(
        [course, targetCourse],
        [{ ...baseOverride, date: "2099-06-20" }],
        setOverrides as unknown as (
          value:
            | CourseDateOverride[]
            | ((prev: CourseDateOverride[]) => CourseDateOverride[])
        ) => void,
        [],
        setSwaps as unknown as (
          value: Swap[] | ((prev: Swap[]) => Swap[])
        ) => void,
        baseUser,
        { nickname: baseUser.nickname },
        fetchData,
        { cancellationSwapCutoffMinutesBeforeStart: 120 },
        [],
        210,
      ),
    );

    await act(async () => {
      await result.current.requestSwap(course, "2099-06-20", 2, "2099-06-17", baseUser.nickname);
    });

    expect(alertSpy).toHaveBeenCalledWith(
      "Für diesen Zieltermin ist keine Wartelisten-Anfrage mehr möglich (persönlicher Zeitpuffer / Absagefrist).",
    );
    expect(createSwap).not.toHaveBeenCalled();
    alertSpy.mockRestore();
    vi.useRealTimers();
  });

  it("confirmSwap bricht ab, wenn nur Überplanungs-Freiraum am Ziel", async () => {
    const fetchData = vi.fn().mockResolvedValue(undefined);
    const setOverrides = vi.fn((updater: (prev: CourseDateOverride[]) => CourseDateOverride[]) =>
      updater([baseOverride]),
    );
    const setSwaps = vi.fn();

    const overbookTarget: Course = {
      ...course,
      id: 2,
      capacity: 2,
      overbookLimit: 1,
      participants: ["bob", "carol"],
      dates: ["2099-06-17"],
    };

    const alertSpy = vi.spyOn(window, "alert").mockImplementation(() => {});

    const { result } = renderHook(() =>
      useCourseSwaps(
        [course, overbookTarget],
        [baseOverride],
        setOverrides as unknown as (
          value:
            | CourseDateOverride[]
            | ((prev: CourseDateOverride[]) => CourseDateOverride[])
        ) => void,
        [],
        setSwaps as unknown as (
          value: Swap[] | ((prev: Swap[]) => Swap[])
        ) => void,
        baseUser,
        { nickname: baseUser.nickname },
        fetchData,
      ),
    );

    await act(async () => {
      await result.current.confirmSwap(course, "2099-06-16", 2, "2099-06-17", baseUser.nickname);
    });

    expect(alertSpy).toHaveBeenCalledWith("Der gewählte Ersatztermin ist inzwischen voll.");
    expect(createSwap).not.toHaveBeenCalled();
    alertSpy.mockRestore();
  });

  it("confirmSwap bricht ab, wenn der Zieltermin inzwischen voll ist", async () => {
    const fetchData = vi.fn().mockResolvedValue(undefined);
    const setOverrides = vi.fn((updater: (prev: CourseDateOverride[]) => CourseDateOverride[]) =>
      updater([baseOverride]),
    );
    const setSwaps = vi.fn();

    const fullTargetCourse: Course = {
      ...course,
      id: 2,
      name: "Yoga Advanced",
      capacity: 1,
      participants: ["bob"], // bereits voll
      dates: ["2099-06-17"],
    };

    const alertSpy = vi.spyOn(window, "alert").mockImplementation(() => {});

    const { result } = renderHook(() =>
      useCourseSwaps(
        [course, fullTargetCourse],
        [baseOverride],
        setOverrides as unknown as (
          value:
            | CourseDateOverride[]
            | ((prev: CourseDateOverride[]) => CourseDateOverride[])
        ) => void,
        [],
        setSwaps as unknown as (
          value: Swap[] | ((prev: Swap[]) => Swap[])
        ) => void,
        baseUser,
        { nickname: baseUser.nickname },
        fetchData,
      ),
    );

    await act(async () => {
      await result.current.confirmSwap(course, "2099-06-16", 2, "2099-06-17", baseUser.nickname);
    });

    expect(alertSpy).toHaveBeenCalledWith("Der gewählte Ersatztermin ist inzwischen voll.");
    expect(createSwap).not.toHaveBeenCalled();
    expect(processPromotions).not.toHaveBeenCalled();

    alertSpy.mockRestore();
  });

  it("cancelSwap löscht Swaps und ruft deleteSwap sowie processPromotions auf", async () => {
    const fetchData = vi.fn().mockResolvedValue(undefined);
    const setOverrides = vi.fn((updater: (prev: CourseDateOverride[]) => CourseDateOverride[]) =>
      updater([baseOverride]),
    );
    const setSwaps = vi.fn();

    (processPromotions as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({
      swaps: [],
      overrides: [],
    });

    const { result } = renderHook(() =>
      useCourseSwaps(
        [course],
        [baseOverride],
        setOverrides as unknown as (
          value:
            | CourseDateOverride[]
            | ((prev: CourseDateOverride[]) => CourseDateOverride[])
        ) => void,
        [pendingSwap],
        setSwaps as unknown as (
          value: Swap[] | ((prev: Swap[]) => Swap[])
        ) => void,
        baseUser,
        { nickname: baseUser.nickname },
        fetchData,
      ),
    );

    await act(async () => {
      await result.current.cancelSwap(pendingSwap, 1, "2099-06-16");
    });

    expect(deleteSwap).toHaveBeenCalledTimes(1);
    expect(processRingSwaps).toHaveBeenCalledTimes(1);
    expect(processPromotions).toHaveBeenCalledTimes(1);
  });

  it("cancelSwap vom Ursprung bereinigt Wartelisten aller pending Ziele", async () => {
    const targetCourseA: Course = {
      ...course,
      id: 2,
      name: "Yoga A",
      dates: ["2099-06-17"],
      participants: ["bob"],
    };
    const targetCourseB: Course = {
      ...course,
      id: 3,
      name: "Yoga B",
      dates: ["2099-06-17"],
      participants: ["carol"],
    };
    const overrideA: CourseDateOverride = {
      courseId: 2,
      date: "2099-06-17",
      participants: ["bob"],
      swapped: [],
      waitlist: ["alice"],
    };
    const overrideB: CourseDateOverride = {
      courseId: 3,
      date: "2099-06-17",
      participants: ["carol"],
      swapped: [],
      waitlist: ["alice"],
    };
    const pendingToA: Swap = {
      participantId: "alice",
      fromCourseId: 1,
      fromDate: "2099-06-16",
      toCourseId: 2,
      toDate: "2099-06-17",
      status: "pending",
    };
    const pendingToB: Swap = {
      participantId: "alice",
      fromCourseId: 1,
      fromDate: "2099-06-16",
      toCourseId: 3,
      toDate: "2099-06-17",
      status: "pending",
    };

    const fetchData = vi.fn().mockResolvedValue(undefined);
    let latestOverrides: CourseDateOverride[] = [baseOverride, overrideA, overrideB];
    const setOverrides = vi.fn((updater: (prev: CourseDateOverride[]) => CourseDateOverride[]) => {
      latestOverrides = updater(latestOverrides);
    });
    const setSwaps = vi.fn();

    (processPromotions as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({
      swaps: [],
      overrides: [],
    });

    const { result } = renderHook(() =>
      useCourseSwaps(
        [course, targetCourseA, targetCourseB],
        latestOverrides,
        setOverrides as unknown as (
          value:
            | CourseDateOverride[]
            | ((prev: CourseDateOverride[]) => CourseDateOverride[])
        ) => void,
        [pendingToA, pendingToB],
        setSwaps as unknown as (
          value: Swap[] | ((prev: Swap[]) => Swap[])
        ) => void,
        baseUser,
        { nickname: baseUser.nickname },
        fetchData,
      ),
    );

    await act(async () => {
      await result.current.cancelSwap(pendingToA, 1, "2099-06-16");
    });

    expect(deleteSwap).toHaveBeenCalledTimes(2);
    expect(updateOverride).toHaveBeenCalledWith(
      2,
      "2099-06-17",
      expect.objectContaining({ waitlist: [] }),
    );
    expect(updateOverride).toHaveBeenCalledWith(
      3,
      "2099-06-17",
      expect.objectContaining({ waitlist: [] }),
    );
  });

  it("cancelSwap einer offenen Anfrage lässt historischen aktiven Tausch und vergangenes Ziel unangetastet", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2099-06-10T10:00:00Z"));

    const pastTargetCourse: Course = {
      ...course,
      id: 2,
      name: "Yoga Past",
      dates: ["2099-06-05"],
      participants: ["bob"],
    };
    const pendingTargetCourse: Course = {
      ...course,
      id: 3,
      name: "Yoga Next",
      dates: ["2099-06-20"],
      participants: ["carol"],
    };
    const originOverride: CourseDateOverride = {
      ...baseOverride,
      participants: [],
      cancelledParticipants: ["alice"],
    };
    const pastTargetOverride: CourseDateOverride = {
      courseId: 2,
      date: "2099-06-05",
      participants: ["bob"],
      swapped: ["alice"],
      waitlist: [],
    };
    const pendingTargetOverride: CourseDateOverride = {
      courseId: 3,
      date: "2099-06-20",
      participants: ["carol"],
      swapped: [],
      waitlist: ["alice"],
    };
    const historicalSwap: Swap = {
      participantId: "alice",
      fromCourseId: 1,
      fromDate: "2099-06-16",
      toCourseId: 2,
      toDate: "2099-06-05",
      status: "active",
    };
    const pendingToNext: Swap = {
      participantId: "alice",
      fromCourseId: 1,
      fromDate: "2099-06-16",
      toCourseId: 3,
      toDate: "2099-06-20",
      status: "pending",
    };

    const fetchData = vi.fn().mockResolvedValue(undefined);
    const setOverrides = vi.fn();
    const setSwaps = vi.fn();

    (processPromotions as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({
      swaps: [historicalSwap],
      overrides: [originOverride, pastTargetOverride, pendingTargetOverride],
    });

    const { result } = renderHook(() =>
      useCourseSwaps(
        [course, pastTargetCourse, pendingTargetCourse],
        [originOverride, pastTargetOverride, pendingTargetOverride],
        setOverrides as unknown as (
          value:
            | CourseDateOverride[]
            | ((prev: CourseDateOverride[]) => CourseDateOverride[])
        ) => void,
        [pendingToNext, historicalSwap],
        setSwaps as unknown as (
          value: Swap[] | ((prev: Swap[]) => Swap[])
        ) => void,
        baseUser,
        { nickname: baseUser.nickname },
        fetchData,
      ),
    );

    await act(async () => {
      await result.current.cancelSwap(pendingToNext, 1, "2099-06-16");
    });

    expect(deleteSwap).toHaveBeenCalledTimes(1);
    expect(deleteSwap).toHaveBeenCalledWith(pendingToNext);
    expect(deleteSwap).not.toHaveBeenCalledWith(historicalSwap);
    expect(updateOverride).not.toHaveBeenCalledWith(
      2,
      "2099-06-05",
      expect.anything(),
    );
    expect(updateOverride).toHaveBeenCalledWith(
      3,
      "2099-06-20",
      expect.objectContaining({ waitlist: [] }),
    );
  });

  it("cancelSwap pending sendet nur Wartelisten-Patch bei vollem Termin", async () => {
    const targetCourse: Course = {
      ...course,
      id: 2,
      capacity: 2,
      participants: ["bob", "carol"],
      dates: ["2099-06-17"],
    };
    const fullOverride: CourseDateOverride = {
      courseId: 2,
      date: "2099-06-17",
      participants: ["bob", "carol"],
      swapped: [],
      waitlist: ["alice"],
    };
    const pendingToTarget: Swap = {
      ...pendingSwap,
      toCourseId: 2,
      toDate: "2099-06-17",
    };

    const fetchData = vi.fn().mockResolvedValue(undefined);
    const setOverrides = vi.fn();
    const setSwaps = vi.fn();

    (processPromotions as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({
      swaps: [],
      overrides: [],
    });

    const { result } = renderHook(() =>
      useCourseSwaps(
        [course, targetCourse],
        [baseOverride, fullOverride],
        setOverrides as unknown as (
          value:
            | CourseDateOverride[]
            | ((prev: CourseDateOverride[]) => CourseDateOverride[])
        ) => void,
        [pendingToTarget],
        setSwaps as unknown as (
          value: Swap[] | ((prev: Swap[]) => Swap[])
        ) => void,
        baseUser,
        { nickname: baseUser.nickname },
        fetchData,
      ),
    );

    await act(async () => {
      await result.current.cancelSwap(pendingToTarget, 1, "2099-06-16");
    });

    expect(updateOverride).toHaveBeenCalledWith(2, "2099-06-17", { waitlist: [] });
    expect(updateOverride).not.toHaveBeenCalledWith(
      2,
      "2099-06-17",
      expect.objectContaining({ participants: expect.anything() }),
    );
  });

  it("requestSwap erstellt Swap erneut bei verwaistem Wartelisten-Eintrag", async () => {
    const targetCourse: Course = {
      ...course,
      id: 2,
      capacity: 2,
      participants: ["bob", "carol"],
      dates: ["2099-06-17"],
    };
    const orphanedOverride: CourseDateOverride = {
      courseId: 2,
      date: "2099-06-17",
      participants: ["bob", "carol"],
      swapped: [],
      waitlist: ["alice"],
    };

    const fetchData = vi.fn().mockResolvedValue(undefined);
    const setOverrides = vi.fn();
    const setSwaps = vi.fn();

    (processPromotions as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({
      swaps: [
        {
          ...pendingSwap,
          toCourseId: 2,
          toDate: "2099-06-17",
          status: "pending",
        },
      ],
      overrides: [orphanedOverride],
    });

    const { result } = renderHook(() =>
      useCourseSwaps(
        [course, targetCourse],
        [baseOverride, orphanedOverride],
        setOverrides as unknown as (
          value:
            | CourseDateOverride[]
            | ((prev: CourseDateOverride[]) => CourseDateOverride[])
        ) => void,
        [],
        setSwaps as unknown as (
          value: Swap[] | ((prev: Swap[]) => Swap[])
        ) => void,
        baseUser,
        { nickname: baseUser.nickname },
        fetchData,
      ),
    );

    await act(async () => {
      await result.current.requestSwap(course, "2099-06-16", 2, "2099-06-17", baseUser.nickname);
    });

    expect(updateOverride).not.toHaveBeenCalled();
    expect(createSwap).toHaveBeenCalledTimes(1);
    expect(processPromotions).toHaveBeenCalledTimes(1);
  });

  it("cancelSwap blockiert Abbrechen bei vergangenem Ursprung und Ziel", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 0, 1, 12, 0));

    const targetCourse: Course = {
      ...course,
      id: 2,
      dates: ["2020-01-13"],
    };
    const historicalSwap: Swap = {
      ...pendingSwap,
      fromDate: "2020-01-06",
      toDate: "2020-01-13",
      toCourseId: 2,
      status: "active",
    };
    const alertSpy = vi.spyOn(window, "alert").mockImplementation(() => {});
    const fetchData = vi.fn().mockResolvedValue(undefined);
    const setOverrides = vi.fn();
    const setSwaps = vi.fn();

    const { result } = renderHook(() =>
      useCourseSwaps(
        [course, targetCourse],
        [baseOverride],
        setOverrides as unknown as (
          value:
            | CourseDateOverride[]
            | ((prev: CourseDateOverride[]) => CourseDateOverride[])
        ) => void,
        [historicalSwap],
        setSwaps as unknown as (
          value: Swap[] | ((prev: Swap[]) => Swap[])
        ) => void,
        baseUser,
        { nickname: baseUser.nickname },
        fetchData,
      ),
    );

    await act(async () => {
      await result.current.cancelSwap(historicalSwap, 1, "2020-01-06");
    });

    expect(alertSpy).toHaveBeenCalledWith(
      expect.stringContaining("Vergangenheit"),
    );
    expect(deleteSwap).not.toHaveBeenCalled();

    alertSpy.mockRestore();
  });

  it("cancelSwap #458: aktiver Same-Course-Zieltermin im Cutoff → SN, Swap bleibt", async () => {
    vi.useFakeTimers();
    // Kurs 10:00, Cutoff 60 Min → 09:30 liegt im Fenster
    vi.setSystemTime(new Date(2099, 5, 23, 9, 30));

    const rollingCourse: Course = {
      ...course,
      id: 5,
      name: "DoYoDurchgehend",
      time: "10:00",
      dates: ["2099-06-16", "2099-06-23"],
      participants: ["alice"],
    };
    const originOverride: CourseDateOverride = {
      courseId: 5,
      date: "2099-06-16",
      participants: [],
      cancelledParticipants: ["alice"],
      swapped: [],
      waitlist: [],
    };
    const targetOverride: CourseDateOverride = {
      courseId: 5,
      date: "2099-06-23",
      participants: [],
      cancelledParticipants: [],
      swapped: ["alice"],
      waitlist: [],
    };
    const activeSameCourseSwap: Swap = {
      participantId: "alice",
      fromCourseId: 5,
      fromDate: "2099-06-16",
      toCourseId: 5,
      toDate: "2099-06-23",
      status: "active",
    };

    const fetchData = vi.fn().mockResolvedValue(undefined);
    let latestOverrides = [originOverride, targetOverride];
    const setOverrides = vi.fn((updater: (prev: CourseDateOverride[]) => CourseDateOverride[]) => {
      latestOverrides = updater(latestOverrides);
    });
    const setSwaps = vi.fn();
    (updateOverride as ReturnType<typeof vi.fn>).mockResolvedValue(undefined);

    const { result } = renderHook(() =>
      useCourseSwaps(
        [rollingCourse],
        latestOverrides,
        setOverrides as unknown as (
          value: CourseDateOverride[] | ((prev: CourseDateOverride[]) => CourseDateOverride[])
        ) => void,
        [activeSameCourseSwap],
        setSwaps as unknown as (value: Swap[] | ((prev: Swap[]) => Swap[])) => void,
        baseUser,
        { nickname: baseUser.nickname },
        fetchData,
      ),
    );

    await act(async () => {
      // Klick am ZIEL-Termin — früher nur courseId → fälschlich isOrigin
      await result.current.cancelSwap(activeSameCourseSwap, 5, "2099-06-23");
    });

    expect(deleteSwap).not.toHaveBeenCalled();
    expect(updateOverride).toHaveBeenCalledWith(
      5,
      "2099-06-23",
      expect.objectContaining({
        swapped: ["alice"],
        shortNoticeCancellations: ["alice"],
      }),
    );
    expect(latestOverrides.find((o) => o.date === "2099-06-23")?.shortNoticeCancellations).toEqual([
      "alice",
    ]);
  });

  it("cancelSwap #458: aktiver Promote-Swap am Ziel außerhalb Cutoff entfernt aus swapped", async () => {
    const originCourse: Course = {
      ...course,
      id: 1,
      participants: ["xavier"],
      dates: ["2099-06-16"],
    };
    const targetCourse: Course = {
      ...course,
      id: 2,
      name: "DoYoDurchgehend",
      participants: ["bob"],
      dates: ["2099-06-23"],
    };
    const targetOverride: CourseDateOverride = {
      courseId: 2,
      date: "2099-06-23",
      participants: [],
      cancelledParticipants: [],
      swapped: ["xavier"],
      waitlist: [],
    };
    const originOverride: CourseDateOverride = {
      courseId: 1,
      date: "2099-06-16",
      participants: [],
      cancelledParticipants: ["xavier"],
      swapped: [],
      waitlist: [],
    };
    const activePromoteSwap: Swap = {
      participantId: "xavier",
      fromCourseId: 1,
      fromDate: "2099-06-16",
      toCourseId: 2,
      toDate: "2099-06-23",
      status: "active",
    };

    const fetchData = vi.fn().mockResolvedValue(undefined);
    let latestOverrides = [originOverride, targetOverride];
    const setOverrides = vi.fn((updater: (prev: CourseDateOverride[]) => CourseDateOverride[]) => {
      latestOverrides = typeof updater === "function" ? updater(latestOverrides) : updater;
    });
    const setSwaps = vi.fn();
    (deleteSwap as ReturnType<typeof vi.fn>).mockResolvedValue(undefined);
    (updateOverride as ReturnType<typeof vi.fn>).mockResolvedValue(undefined);
    (processPromotions as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({
      swaps: [],
      overrides: [
        originOverride,
        { ...targetOverride, swapped: [] },
      ],
    });

    const { result } = renderHook(() =>
      useCourseSwaps(
        [originCourse, targetCourse],
        latestOverrides,
        setOverrides as unknown as (
          value: CourseDateOverride[] | ((prev: CourseDateOverride[]) => CourseDateOverride[])
        ) => void,
        [activePromoteSwap],
        setSwaps as unknown as (value: Swap[] | ((prev: Swap[]) => Swap[])) => void,
        { nickname: "xavier", email: "", role: "participant" },
        { nickname: "xavier" },
        fetchData,
      ),
    );

    await act(async () => {
      await result.current.cancelSwap(activePromoteSwap, 2, "2099-06-23");
    });

    expect(updateOverride).toHaveBeenCalledWith(
      2,
      "2099-06-23",
      expect.objectContaining({ swapped: [] }),
    );
    // Override vor Swap-Delete (#458)
    const updateOrder = (updateOverride as ReturnType<typeof vi.fn>).mock.invocationCallOrder[0];
    const deleteOrder = (deleteSwap as ReturnType<typeof vi.fn>).mock.invocationCallOrder[0];
    expect(updateOrder).toBeLessThan(deleteOrder);
    expect(deleteSwap).toHaveBeenCalledTimes(1);
  });

  it("cancelSwap #462: Full-Cancel außerhalb Cutoff räumt shortNoticeCancellations mit auf", async () => {
    const originCourse: Course = {
      ...course,
      id: 1,
      participants: ["xavier"],
      dates: ["2099-06-16"],
    };
    const targetCourse: Course = {
      ...course,
      id: 2,
      name: "DoYoDurchgehend",
      participants: ["bob"],
      dates: ["2099-06-23"],
    };
    const targetOverride: CourseDateOverride = {
      courseId: 2,
      date: "2099-06-23",
      participants: [],
      cancelledParticipants: [],
      swapped: ["xavier"],
      waitlist: [],
      shortNoticeCancellations: ["xavier"],
    };
    const originOverride: CourseDateOverride = {
      courseId: 1,
      date: "2099-06-16",
      participants: [],
      cancelledParticipants: ["xavier"],
      swapped: [],
      waitlist: [],
    };
    const activePromoteSwap: Swap = {
      participantId: "xavier",
      fromCourseId: 1,
      fromDate: "2099-06-16",
      toCourseId: 2,
      toDate: "2099-06-23",
      status: "active",
    };

    const fetchData = vi.fn().mockResolvedValue(undefined);
    let latestOverrides = [originOverride, targetOverride];
    const setOverrides = vi.fn((updater: (prev: CourseDateOverride[]) => CourseDateOverride[]) => {
      latestOverrides = typeof updater === "function" ? updater(latestOverrides) : updater;
    });
    const setSwaps = vi.fn();
    (deleteSwap as ReturnType<typeof vi.fn>).mockResolvedValue(undefined);
    (updateOverride as ReturnType<typeof vi.fn>).mockResolvedValue(undefined);
    (processPromotions as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({
      swaps: [],
      overrides: [
        originOverride,
        { ...targetOverride, swapped: [], shortNoticeCancellations: [] },
      ],
    });

    const { result } = renderHook(() =>
      useCourseSwaps(
        [originCourse, targetCourse],
        latestOverrides,
        setOverrides as unknown as (
          value: CourseDateOverride[] | ((prev: CourseDateOverride[]) => CourseDateOverride[])
        ) => void,
        [activePromoteSwap],
        setSwaps as unknown as (value: Swap[] | ((prev: Swap[]) => Swap[])) => void,
        { nickname: "xavier", email: "", role: "participant" },
        { nickname: "xavier" },
        fetchData,
      ),
    );

    await act(async () => {
      await result.current.cancelSwap(activePromoteSwap, 2, "2099-06-23");
    });

    expect(updateOverride).toHaveBeenCalledWith(
      2,
      "2099-06-23",
      expect.objectContaining({
        swapped: [],
        shortNoticeCancellations: [],
      }),
    );
    expect(
      latestOverrides.find((o) => o.courseId === 2 && o.date === "2099-06-23")
        ?.shortNoticeCancellations,
    ).toEqual([]);
  });

  it("cancelSwap #462: Cutoff-SN findet Override trotz abweichendem Datumsformat (sameInstant)", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2099, 5, 23, 9, 30));

    const rollingCourse: Course = {
      ...course,
      id: 5,
      name: "DoYoDurchgehend",
      time: "10:00",
      dates: ["2099-06-16", "2099-06-23"],
      participants: ["alice"],
    };
    const originOverride: CourseDateOverride = {
      courseId: 5,
      date: "2099-06-16",
      participants: [],
      cancelledParticipants: ["alice"],
      swapped: [],
      waitlist: [],
    };
    // Abweichendes ISO-Format — striktes === würde den Override verfehlen
    const targetOverride: CourseDateOverride = {
      courseId: 5,
      date: "2099-06-23T00:00:00.000Z",
      participants: [],
      cancelledParticipants: [],
      swapped: ["alice"],
      waitlist: [],
      shortNoticeCancellations: [],
    };
    const activeSameCourseSwap: Swap = {
      participantId: "alice",
      fromCourseId: 5,
      fromDate: "2099-06-16",
      toCourseId: 5,
      toDate: "2099-06-23",
      status: "active",
    };

    const fetchData = vi.fn().mockResolvedValue(undefined);
    let latestOverrides = [originOverride, targetOverride];
    const setOverrides = vi.fn((updater: (prev: CourseDateOverride[]) => CourseDateOverride[]) => {
      latestOverrides = updater(latestOverrides);
    });
    const setSwaps = vi.fn();
    (updateOverride as ReturnType<typeof vi.fn>).mockResolvedValue(undefined);

    const { result } = renderHook(() =>
      useCourseSwaps(
        [rollingCourse],
        latestOverrides,
        setOverrides as unknown as (
          value: CourseDateOverride[] | ((prev: CourseDateOverride[]) => CourseDateOverride[])
        ) => void,
        [activeSameCourseSwap],
        setSwaps as unknown as (value: Swap[] | ((prev: Swap[]) => Swap[])) => void,
        baseUser,
        { nickname: baseUser.nickname },
        fetchData,
      ),
    );

    await act(async () => {
      await result.current.cancelSwap(activeSameCourseSwap, 5, "2099-06-23");
    });

    expect(createOverride).not.toHaveBeenCalled();
    expect(updateOverride).toHaveBeenCalledWith(
      5,
      "2099-06-23",
      expect.objectContaining({
        shortNoticeCancellations: ["alice"],
      }),
    );
    expect(deleteSwap).not.toHaveBeenCalled();
  });

  it("onToggleAbsence #462: SN-Undo findet Override trotz abweichendem Datumsformat", async () => {
    const overrideWithIsoDate: CourseDateOverride = {
      courseId: 1,
      date: "2099-06-16T00:00:00.000Z",
      participants: [],
      cancelledParticipants: [],
      swapped: [],
      waitlist: [],
      shortNoticeCancellations: ["alice"],
    };
    const fetchData = vi.fn().mockResolvedValue(undefined);
    const setOverrides = vi.fn((updater: (prev: CourseDateOverride[]) => CourseDateOverride[]) =>
      updater([overrideWithIsoDate]),
    );
    const setSwaps = vi.fn();
    (updateOverride as ReturnType<typeof vi.fn>).mockResolvedValue(undefined);
    (processPromotions as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({
      swaps: [],
      overrides: [{ ...overrideWithIsoDate, shortNoticeCancellations: [] }],
    });

    const { result } = renderHook(() =>
      useCourseSwaps(
        [course],
        [overrideWithIsoDate],
        setOverrides as unknown as (
          value: CourseDateOverride[] | ((prev: CourseDateOverride[]) => CourseDateOverride[])
        ) => void,
        [],
        setSwaps as unknown as (value: Swap[] | ((prev: Swap[]) => Swap[])) => void,
        baseUser,
        { nickname: baseUser.nickname },
        fetchData,
      ),
    );

    await act(async () => {
      await result.current.onToggleAbsence(course, "2099-06-16", baseUser.nickname);
    });

    expect(updateOverride).toHaveBeenCalledWith(
      1,
      "2099-06-16",
      expect.objectContaining({
        shortNoticeCancellations: [],
        cancelledParticipants: [],
      }),
    );
  });

  it("RC-Rücknahme #462: cleanupAllSwapsFromOrigin räumt SN am Ziel mit auf", async () => {
    const targetCourse: Course = {
      ...course,
      id: 2,
      name: "Yoga Ziel",
      participants: ["bob"],
      dates: ["2099-06-17"],
    };
    const originOverride: CourseDateOverride = {
      ...baseOverride,
      participants: [],
      cancelledParticipants: ["alice"],
    };
    const targetOverride: CourseDateOverride = {
      courseId: 2,
      date: "2099-06-17",
      participants: [],
      cancelledParticipants: [],
      swapped: ["alice"],
      waitlist: [],
      shortNoticeCancellations: ["alice"],
    };
    const activeSwap: Swap = {
      participantId: "alice",
      fromCourseId: 1,
      fromDate: "2099-06-16",
      toCourseId: 2,
      toDate: "2099-06-17",
      status: "active",
    };

    const fetchData = vi.fn().mockResolvedValue(undefined);
    let latestOverrides = [originOverride, targetOverride];
    const setOverrides = vi.fn((updater: (prev: CourseDateOverride[]) => CourseDateOverride[]) => {
      latestOverrides = typeof updater === "function" ? updater(latestOverrides) : updater;
    });
    const setSwaps = vi.fn();
    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(true);
    (deleteSwap as ReturnType<typeof vi.fn>).mockResolvedValue(undefined);
    (updateOverride as ReturnType<typeof vi.fn>).mockResolvedValue(undefined);
    (processPromotions as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({
      swaps: [],
      overrides: latestOverrides,
    });

    const { result } = renderHook(() =>
      useCourseSwaps(
        [course, targetCourse],
        latestOverrides,
        setOverrides as unknown as (
          value: CourseDateOverride[] | ((prev: CourseDateOverride[]) => CourseDateOverride[])
        ) => void,
        [activeSwap],
        setSwaps as unknown as (value: Swap[] | ((prev: Swap[]) => Swap[])) => void,
        baseUser,
        { nickname: baseUser.nickname },
        fetchData,
      ),
    );

    await act(async () => {
      await result.current.onToggleAbsence(course, "2099-06-16", baseUser.nickname);
    });

    expect(deleteSwap).toHaveBeenCalledTimes(1);
    expect(updateOverride).toHaveBeenCalledWith(
      2,
      "2099-06-17",
      expect.objectContaining({
        swapped: [],
        shortNoticeCancellations: [],
      }),
    );
    confirmSpy.mockRestore();
  });

  it("confirmSwap löst übrige pending Anfragen vom selben Ursprung auf", async () => {
    const fetchData = vi.fn().mockResolvedValue(undefined);
    const setOverrides = vi.fn((updater: (prev: CourseDateOverride[]) => CourseDateOverride[]) =>
      updater([
        baseOverride,
        {
          courseId: 2,
          date: "2099-06-17",
          participants: ["bob"],
          swapped: [],
          waitlist: ["alice", "mia"],
        },
        {
          courseId: 3,
          date: "2099-06-18",
          participants: ["nora"],
          swapped: [],
          waitlist: ["ALICE", "zoe"],
        },
      ]),
    );
    const setSwaps = vi.fn();
    const targetCourse: Course = {
      ...course,
      id: 4,
      name: "Yoga Ziel",
      participants: [],
      dates: ["2099-06-19"],
    };
    const pendingA: Swap = {
      participantId: "alice",
      fromCourseId: 1,
      fromDate: "2099-06-16",
      toCourseId: 2,
      toDate: "2099-06-17",
      status: "pending",
    };
    const pendingB: Swap = {
      participantId: "Alice",
      fromCourseId: 1,
      fromDate: "2099-06-16",
      toCourseId: 3,
      toDate: "2099-06-18",
      status: "pending",
    };

    (processPromotions as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({
      swaps: [],
      overrides: [],
    });

    const { result } = renderHook(() =>
      useCourseSwaps(
        [course, targetCourse],
        [
          baseOverride,
          { courseId: 2, date: "2099-06-17", participants: ["bob"], swapped: [], waitlist: ["alice", "mia"] },
          { courseId: 3, date: "2099-06-18", participants: ["nora"], swapped: [], waitlist: ["ALICE", "zoe"] },
        ],
        setOverrides as unknown as (
          value:
            | CourseDateOverride[]
            | ((prev: CourseDateOverride[]) => CourseDateOverride[])
        ) => void,
        [pendingA, pendingB],
        setSwaps as unknown as (
          value: Swap[] | ((prev: Swap[]) => Swap[])
        ) => void,
        baseUser,
        { nickname: baseUser.nickname },
        fetchData,
      ),
    );

    await act(async () => {
      await result.current.confirmSwap(course, "2099-06-16", 4, "2099-06-19", baseUser.nickname);
    });

    expect(createSwap).toHaveBeenCalledTimes(1);
    expect(deleteSwap).toHaveBeenCalledTimes(2);
    expect(updateOverride).toHaveBeenCalledWith(
      2,
      "2099-06-17",
      expect.objectContaining({ waitlist: ["mia"] }),
    );
    expect(updateOverride).toHaveBeenCalledWith(3, "2099-06-18", { waitlist: ["zoe"] });
    expect(processPromotions).toHaveBeenCalledTimes(1);
  });

  it("confirmSwap bleibt erfolgreich, wenn das Backend übrige pending Anfragen schon gelöscht hat", async () => {
    const fetchData = vi.fn().mockResolvedValue(undefined);
    const setOverrides = vi.fn();
    const setSwaps = vi.fn();
    const targetCourse: Course = {
      ...course,
      id: 4,
      name: "Yoga Ziel",
      participants: [],
      dates: ["2099-06-19"],
    };
    const pendingA: Swap = {
      participantId: "alice",
      fromCourseId: 1,
      fromDate: "2099-06-16",
      toCourseId: 2,
      toDate: "2099-06-17",
      status: "pending",
    };
    const alertSpy = vi.spyOn(window, "alert").mockImplementation(() => {});

    (deleteSwap as unknown as ReturnType<typeof vi.fn>).mockRejectedValue({
      response: { status: 404 },
      isAxiosError: true,
    });
    (processPromotions as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({
      swaps: [],
      overrides: [],
    });

    const { result } = renderHook(() =>
      useCourseSwaps(
        [course, targetCourse],
        [
          baseOverride,
          { courseId: 2, date: "2099-06-17", participants: ["bob"], swapped: [], waitlist: ["alice"] },
        ],
        setOverrides as unknown as (
          value:
            | CourseDateOverride[]
            | ((prev: CourseDateOverride[]) => CourseDateOverride[])
        ) => void,
        [pendingA],
        setSwaps as unknown as (
          value: Swap[] | ((prev: Swap[]) => Swap[])
        ) => void,
        baseUser,
        { nickname: baseUser.nickname },
        fetchData,
      ),
    );

    await act(async () => {
      await result.current.confirmSwap(course, "2099-06-16", 4, "2099-06-19", baseUser.nickname);
    });

    expect(createSwap).toHaveBeenCalledTimes(1);
    expect(alertSpy).not.toHaveBeenCalledWith("Fehler beim Bestätigen des Tauschs. Daten werden neu geladen.");
    expect(processPromotions).toHaveBeenCalledTimes(1);
    alertSpy.mockRestore();
  });

  it("RC-Rücknahme mit pending Swaps zeigt Warnung und räumt Swaps auf", async () => {
    const fetchData = vi.fn().mockResolvedValue(undefined);
    const setOverrides = vi.fn((updater: (prev: CourseDateOverride[]) => CourseDateOverride[]) =>
      updater([
        {
          ...baseOverride,
          participants: [],
          cancelledParticipants: ["alice"], // RC: user ist ausgetragen
        },
        {
          courseId: 2,
          date: "2099-06-17",
          participants: ["bob"],
          swapped: [],
          waitlist: ["alice", "mia"],
        },
      ]),
    );
    const setSwaps = vi.fn();
    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(true);

    const pending: Swap = {
      participantId: "alice",
      fromCourseId: 1,
      fromDate: "2099-06-16",
      toCourseId: 2,
      toDate: "2099-06-17",
      status: "pending",
    };

    (processPromotions as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({
      swaps: [],
      overrides: [],
    });

    const { result } = renderHook(() =>
      useCourseSwaps(
        [course],
        [
          { ...baseOverride, participants: [], cancelledParticipants: ["alice"] },
          { courseId: 2, date: "2099-06-17", participants: ["bob"], swapped: [], waitlist: ["alice", "mia"] },
        ],
        setOverrides as unknown as (
          value:
            | CourseDateOverride[]
            | ((prev: CourseDateOverride[]) => CourseDateOverride[])
        ) => void,
        [pending],
        setSwaps as unknown as (
          value: Swap[] | ((prev: Swap[]) => Swap[])
        ) => void,
        baseUser,
        { nickname: baseUser.nickname },
        fetchData,
      ),
    );

    await act(async () => {
      await result.current.onToggleAbsence(course, "2099-06-16", baseUser.nickname);
    });

    expect(confirmSpy).toHaveBeenCalledWith(
      expect.stringContaining("Offene Tauschanfragen (1) werden gelöscht."),
    );
    expect(deleteSwap).toHaveBeenCalledTimes(1);
    expect(updateOverride).toHaveBeenCalledWith(
      2,
      "2099-06-17",
      expect.objectContaining({ waitlist: ["mia"] }),
    );
    confirmSpy.mockRestore();
  });

  it("RC-Rücknahme bricht bei Warnung-Abbruch ab", async () => {
    const fetchData = vi.fn().mockResolvedValue(undefined);
    const setOverrides = vi.fn((updater: (prev: CourseDateOverride[]) => CourseDateOverride[]) =>
      updater([{ ...baseOverride, participants: [], cancelledParticipants: ["alice"] }]),
    );
    const setSwaps = vi.fn();
    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(false);

    const { result } = renderHook(() =>
      useCourseSwaps(
        [course],
        [{ ...baseOverride, participants: [], cancelledParticipants: ["alice"] }],
        setOverrides as unknown as (
          value:
            | CourseDateOverride[]
            | ((prev: CourseDateOverride[]) => CourseDateOverride[])
        ) => void,
        [],
        setSwaps as unknown as (
          value: Swap[] | ((prev: Swap[]) => Swap[])
        ) => void,
        baseUser,
        { nickname: baseUser.nickname },
        fetchData,
      ),
    );

    await act(async () => {
      await result.current.onToggleAbsence(course, "2099-06-16", baseUser.nickname);
    });

    expect(confirmSpy).toHaveBeenCalled();
    expect(processPromotions).not.toHaveBeenCalled();
    confirmSpy.mockRestore();
  });

  it("RC-Rücknahme blockiert bei aktivem Swap in der Vergangenheit", async () => {
    const fetchData = vi.fn().mockResolvedValue(undefined);
    const setOverrides = vi.fn((updater: (prev: CourseDateOverride[]) => CourseDateOverride[]) =>
      updater([{ ...baseOverride, participants: [], cancelledParticipants: ["alice"] }]),
    );
    const setSwaps = vi.fn();
    const alertSpy = vi.spyOn(window, "alert").mockImplementation(() => {});

    const activePast: Swap = {
      participantId: "alice",
      fromCourseId: 1,
      fromDate: "2099-06-16",
      toCourseId: 9,
      toDate: "2000-01-01",
      status: "active",
    };

    const { result } = renderHook(() =>
      useCourseSwaps(
        [course],
        [{ ...baseOverride, participants: [], cancelledParticipants: ["alice"] }],
        setOverrides as unknown as (
          value:
            | CourseDateOverride[]
            | ((prev: CourseDateOverride[]) => CourseDateOverride[])
        ) => void,
        [activePast],
        setSwaps as unknown as (
          value: Swap[] | ((prev: Swap[]) => Swap[])
        ) => void,
        baseUser,
        { nickname: baseUser.nickname },
        fetchData,
      ),
    );

    await act(async () => {
      await result.current.onToggleAbsence(course, "2099-06-16", baseUser.nickname);
    });

    // RC-Rücknahme: spezifischer Hinweis statt generischem Absage-Block (#462)
    expect(alertSpy).toHaveBeenCalledWith(
      "Diese Absage kann nicht mehr zurückgenommen werden, weil ein aktiver Tausch in der Vergangenheit liegt.",
    );
    expect(processPromotions).not.toHaveBeenCalled();
    expect(updateOverride).not.toHaveBeenCalled();
    alertSpy.mockRestore();
  });

  it("RC ohne Platz bis maxCapacity stellt Anfrage auf Rücknahme und lässt Tausche stehen (#453)", async () => {
    const fetchData = vi.fn().mockResolvedValue(undefined);
    const fullCourse: Course = {
      ...course,
      capacity: 1,
      overbookLimit: 0,
      participants: ["alice", "bob"],
    };
    const fullOverride: CourseDateOverride = {
      courseId: 1,
      date: "2099-06-16",
      participants: [],
      cancelledParticipants: ["alice"],
      swapped: [],
      waitlist: ["carol"],
    };
    const setOverrides = vi.fn((updater: (prev: CourseDateOverride[]) => CourseDateOverride[]) =>
      updater([fullOverride]),
    );
    const pending: Swap = {
      participantId: "alice",
      fromCourseId: 1,
      fromDate: "2099-06-16",
      toCourseId: 2,
      toDate: "2099-06-17",
      status: "pending",
    };
    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(true);
    (processPromotions as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({
      swaps: [],
      overrides: [fullOverride],
    });

    const { result } = renderHook(() =>
      useCourseSwaps(
        [fullCourse],
        [fullOverride],
        setOverrides as unknown as (
          value: CourseDateOverride[] | ((prev: CourseDateOverride[]) => CourseDateOverride[])
        ) => void,
        [pending],
        vi.fn(),
        baseUser,
        { nickname: baseUser.nickname },
        fetchData,
      ),
    );

    let outcome: boolean | "returnRequested" | undefined;
    await act(async () => {
      outcome = await result.current.onToggleAbsence(fullCourse, "2099-06-16", baseUser.nickname);
    });

    expect(outcome).toBe("returnRequested");
    expect(confirmSpy).toHaveBeenCalledWith(expect.stringContaining("automatisch zurück"));
    expect(deleteSwap).not.toHaveBeenCalled();
    expect(updateOverride).toHaveBeenCalledWith(
      1,
      "2099-06-16",
      expect.objectContaining({
        cancelledParticipants: ["alice"],
        waitlist: ["alice", "carol"],
      }),
    );
    confirmSpy.mockRestore();
  });

  it("stellt keine Anfrage auf Rücknahme, wenn vom Ursprung ein aktiver Tausch besteht", async () => {
    const fetchData = vi.fn().mockResolvedValue(undefined);
    const fullCourse: Course = {
      ...course,
      capacity: 1,
      overbookLimit: 0,
      participants: ["alice", "bob"],
    };
    const fullOverride: CourseDateOverride = {
      courseId: 1,
      date: "2099-06-16",
      participants: [],
      cancelledParticipants: ["alice"],
      swapped: [],
      waitlist: ["carol"],
    };
    const activeSwap: Swap = {
      participantId: "alice",
      fromCourseId: 1,
      fromDate: "2099-06-16",
      toCourseId: 2,
      toDate: "2000-01-01",
      status: "active",
    };
    const alertSpy = vi.spyOn(window, "alert").mockImplementation(() => {});
    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(true);

    const { result } = renderHook(() =>
      useCourseSwaps(
        [fullCourse],
        [fullOverride],
        vi.fn() as unknown as (
          value: CourseDateOverride[] | ((prev: CourseDateOverride[]) => CourseDateOverride[])
        ) => void,
        [activeSwap],
        vi.fn(),
        baseUser,
        { nickname: baseUser.nickname },
        fetchData,
      ),
    );

    let outcome: boolean | "returnRequested" | undefined;
    await act(async () => {
      outcome = await result.current.onToggleAbsence(fullCourse, "2099-06-16", baseUser.nickname);
    });

    expect(outcome).toBe(false);
    expect(updateOverride).not.toHaveBeenCalled();
    expect(confirmSpy).not.toHaveBeenCalled();
    alertSpy.mockRestore();
    confirmSpy.mockRestore();
  });

  it("RC stellt Anfrage auf Rücknahme, wenn Gäste die Raumgrenze schon sprengen (#453)", async () => {
    const fetchData = vi.fn().mockResolvedValue(undefined);
    const guestBlownCourse: Course = {
      ...course,
      capacity: 2,
      overbookLimit: 0,
      participants: ["alice"],
    };
    const guestBlownOverride: CourseDateOverride = {
      courseId: 1,
      date: "2099-06-16",
      participants: [],
      cancelledParticipants: ["alice"],
      swapped: [],
      waitlist: ["carol"],
      anonymousTrialCount: 3,
    };
    const setOverrides = vi.fn((updater: (prev: CourseDateOverride[]) => CourseDateOverride[]) =>
      updater([guestBlownOverride]),
    );
    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(true);
    (processPromotions as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({
      swaps: [],
      overrides: [guestBlownOverride],
    });

    const { result } = renderHook(() =>
      useCourseSwaps(
        [guestBlownCourse],
        [guestBlownOverride],
        setOverrides as unknown as (
          value: CourseDateOverride[] | ((prev: CourseDateOverride[]) => CourseDateOverride[])
        ) => void,
        [],
        vi.fn(),
        baseUser,
        { nickname: baseUser.nickname },
        fetchData,
      ),
    );

    let outcome: boolean | "returnRequested" | undefined;
    await act(async () => {
      outcome = await result.current.onToggleAbsence(
        guestBlownCourse,
        "2099-06-16",
        baseUser.nickname,
      );
    });

    expect(outcome).toBe("returnRequested");
    expect(confirmSpy).toHaveBeenCalledWith(expect.stringContaining("automatisch zurück"));
    expect(deleteSwap).not.toHaveBeenCalled();
    expect(updateOverride).toHaveBeenCalledWith(
      1,
      "2099-06-16",
      expect.objectContaining({
        cancelledParticipants: ["alice"],
        waitlist: ["alice", "carol"],
      }),
    );
    confirmSpy.mockRestore();
  });

  it("Rücknahme-Anfrage zurückziehen lässt die Absage stehen und nimmt nur die Warteliste (#453)", async () => {
    const fetchData = vi.fn().mockResolvedValue(undefined);
    const returnOverride: CourseDateOverride = {
      courseId: 1,
      date: "2099-06-16",
      participants: [],
      cancelledParticipants: ["alice"],
      swapped: [],
      waitlist: ["alice", "carol"],
    };
    const setOverrides = vi.fn();
    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(true);
    const pending: Swap = {
      participantId: "alice",
      fromCourseId: 1,
      fromDate: "2099-06-16",
      toCourseId: 2,
      toDate: "2099-06-17",
      status: "pending",
    };

    const { result } = renderHook(() =>
      useCourseSwaps(
        [course],
        [returnOverride],
        setOverrides as unknown as (
          value: CourseDateOverride[] | ((prev: CourseDateOverride[]) => CourseDateOverride[])
        ) => void,
        [pending],
        vi.fn(),
        baseUser,
        { nickname: baseUser.nickname },
        fetchData,
      ),
    );

    let outcome = false;
    await act(async () => {
      outcome = await result.current.withdrawReturnRequest(course, "2099-06-16", baseUser.nickname);
    });

    expect(outcome).toBe(true);
    expect(confirmSpy).toHaveBeenCalledWith(expect.stringContaining("zurückziehen"));
    expect(deleteSwap).not.toHaveBeenCalled();
    expect(updateOverride).toHaveBeenCalledWith(
      1,
      "2099-06-16",
      expect.objectContaining({
        cancelledParticipants: ["alice"],
        waitlist: ["carol"],
      }),
    );
    confirmSpy.mockRestore();
  });

  it("adjustGuestCount erhöht anonymousTrialCount per updateOverride", async () => {
    const setOverrides = vi.fn();
    const fetchData = vi.fn().mockResolvedValue(undefined);
    (updateOverride as ReturnType<typeof vi.fn>).mockResolvedValue(undefined);
    (processPromotions as ReturnType<typeof vi.fn>).mockResolvedValue({ overrides: [] });

    const { result } = renderHook(() =>
      useCourseSwaps(
        [course],
        [baseOverride],
        setOverrides as unknown as (
          value: CourseDateOverride[] | ((prev: CourseDateOverride[]) => CourseDateOverride[])
        ) => void,
        [],
        vi.fn(),
        baseUser,
        { nickname: baseUser.nickname },
        fetchData,
      ),
    );

    await act(async () => {
      await result.current.adjustGuestCount(course, "2099-06-16", 1);
    });

    expect(updateOverride).toHaveBeenCalledWith(1, "2099-06-16", { anonymousTrialCount: 1 });
    expect(createOverride).not.toHaveBeenCalled();
    expect(fetchData).toHaveBeenCalled();
    expect(processPromotions).not.toHaveBeenCalled();
  });

  it("adjustGuestCount: 409 needs_confirm → Confirm und Retry mit Flag", async () => {
    const setOverrides = vi.fn();
    const fetchData = vi.fn().mockResolvedValue(undefined);
    const needsConfirm = Object.assign(new Error("Die Raumgrenze (10 Plätze) würde überschritten (11)."), {
      code: "capacity_exceeded_needs_confirm",
    });
    (updateOverride as ReturnType<typeof vi.fn>)
      .mockRejectedValueOnce(needsConfirm)
      .mockResolvedValueOnce(undefined);
    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(true);

    const { result } = renderHook(() =>
      useCourseSwaps(
        [course],
        [baseOverride],
        setOverrides as unknown as (
          value: CourseDateOverride[] | ((prev: CourseDateOverride[]) => CourseDateOverride[])
        ) => void,
        [],
        vi.fn(),
        baseUser,
        { nickname: baseUser.nickname },
        fetchData,
      ),
    );

    await act(async () => {
      await result.current.adjustGuestCount(course, "2099-06-16", 1);
    });

    expect(confirmSpy).toHaveBeenCalled();
    expect(updateOverride).toHaveBeenNthCalledWith(1, 1, "2099-06-16", { anonymousTrialCount: 1 });
    expect(updateOverride).toHaveBeenNthCalledWith(2, 1, "2099-06-16", {
      anonymousTrialCount: 1,
      confirmExceedMaxCapacity: true,
    });
    expect(fetchData).toHaveBeenCalled();
    confirmSpy.mockRestore();
  });

  it("adjustGuestCount: 409 needs_confirm → createOverride Retry mit Flag", async () => {
    const setOverrides = vi.fn();
    const fetchData = vi.fn().mockResolvedValue(undefined);
    const needsConfirm = Object.assign(new Error("Die Raumgrenze (10 Plätze) würde überschritten (11)."), {
      code: "capacity_exceeded_needs_confirm",
    });
    (createOverride as ReturnType<typeof vi.fn>)
      .mockRejectedValueOnce(needsConfirm)
      .mockResolvedValueOnce(undefined);
    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(true);

    const { result } = renderHook(() =>
      useCourseSwaps(
        [course],
        [],
        setOverrides as unknown as (
          value: CourseDateOverride[] | ((prev: CourseDateOverride[]) => CourseDateOverride[])
        ) => void,
        [],
        vi.fn(),
        baseUser,
        { nickname: baseUser.nickname },
        fetchData,
      ),
    );

    await act(async () => {
      await result.current.adjustGuestCount(course, "2099-06-16", 1);
    });

    expect(confirmSpy).toHaveBeenCalled();
    expect(createOverride).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ anonymousTrialCount: 1 }),
    );
    expect(createOverride).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        anonymousTrialCount: 1,
        confirmExceedMaxCapacity: true,
      }),
    );
    expect(updateOverride).not.toHaveBeenCalled();
    expect(fetchData).toHaveBeenCalled();
    confirmSpy.mockRestore();
  });

  it("adjustGuestCount legt Override per createOverride an", async () => {
    const setOverrides = vi.fn();
    const fetchData = vi.fn().mockResolvedValue(undefined);
    (createOverride as ReturnType<typeof vi.fn>).mockResolvedValue(undefined);

    const { result } = renderHook(() =>
      useCourseSwaps(
        [course],
        [],
        setOverrides as unknown as (
          value: CourseDateOverride[] | ((prev: CourseDateOverride[]) => CourseDateOverride[])
        ) => void,
        [],
        vi.fn(),
        baseUser,
        { nickname: baseUser.nickname },
        fetchData,
      ),
    );

    await act(async () => {
      await result.current.adjustGuestCount(course, "2099-06-16", 1);
    });

    expect(createOverride).toHaveBeenCalledWith(
      expect.objectContaining({
        anonymousTrialCount: 1,
        participants: [],
        cancelledParticipants: [],
      }),
    );
    expect(fetchData).toHaveBeenCalled();
  });

  it("adjustGuestCount reduziert Gäste und ruft processPromotions auf", async () => {
    const setOverrides = vi.fn();
    const fetchData = vi.fn().mockResolvedValue(undefined);
    (updateOverride as ReturnType<typeof vi.fn>).mockResolvedValue(undefined);
    (processPromotions as ReturnType<typeof vi.fn>).mockResolvedValue({
      overrides: [baseOverride],
    });

    const { result } = renderHook(() =>
      useCourseSwaps(
        [course],
        [{ ...baseOverride, anonymousTrialCount: 1 }],
        setOverrides as unknown as (
          value: CourseDateOverride[] | ((prev: CourseDateOverride[]) => CourseDateOverride[])
        ) => void,
        [],
        vi.fn(),
        baseUser,
        { nickname: baseUser.nickname },
        fetchData,
      ),
    );

    await act(async () => {
      await result.current.adjustGuestCount(course, "2099-06-16", -1);
    });

    expect(updateOverride).toHaveBeenCalledWith(1, "2099-06-16", { anonymousTrialCount: 0 });
    expect(processPromotions).toHaveBeenCalled();
  });

  it("promoteWaitlistPerson ruft nach Erfolg processPromotions auf (#459)", async () => {
    const setOverrides = vi.fn();
    const setSwaps = vi.fn();
    const fetchData = vi.fn().mockResolvedValue(undefined);
    const targetOverride: CourseDateOverride = {
      courseId: 1,
      date: "2099-06-16",
      participants: [],
      cancelledParticipants: [],
      swapped: [],
      waitlist: ["xavier"],
    };
    (promoteWaitlistPersonApi as ReturnType<typeof vi.fn>).mockResolvedValue({
      message: "ok",
      swaps: [],
      overrides: [{ ...targetOverride, waitlist: [], swapped: ["xavier"] }],
    });
    (processPromotions as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({
      swaps: [],
      overrides: [{ ...targetOverride, waitlist: [], swapped: ["xavier"] }],
    });

    const { result } = renderHook(() =>
      useCourseSwaps(
        [course],
        [targetOverride],
        setOverrides as unknown as (
          value: CourseDateOverride[] | ((prev: CourseDateOverride[]) => CourseDateOverride[])
        ) => void,
        [],
        setSwaps as unknown as (value: Swap[] | ((prev: Swap[]) => Swap[])) => void,
        { ...baseUser, role: "admin" },
        { nickname: baseUser.nickname },
        fetchData,
      ),
    );

    await act(async () => {
      await result.current.promoteWaitlistPerson(course, "2099-06-16", "xavier");
    });

    expect(promoteWaitlistPersonApi).toHaveBeenCalledWith(1, "2099-06-16", {
      participantId: "xavier",
    });
    expect(processPromotions).toHaveBeenCalledTimes(1);
  });

  it("promoteWaitlistPerson: unvollständige Promotions-Antwort → fetchData (#459)", async () => {
    const setOverrides = vi.fn();
    const setSwaps = vi.fn();
    const fetchData = vi.fn().mockResolvedValue(undefined);
    const targetOverride: CourseDateOverride = {
      courseId: 1,
      date: "2099-06-16",
      participants: [],
      cancelledParticipants: [],
      swapped: [],
      waitlist: ["xavier"],
    };
    (promoteWaitlistPersonApi as ReturnType<typeof vi.fn>).mockResolvedValue({
      message: "ok",
      swaps: [],
      overrides: [{ ...targetOverride, waitlist: [], swapped: ["xavier"] }],
    });
    // „Schlechte“ 200: swaps fehlt → früher kein fetchData (Bugbot-Medium)
    (processPromotions as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({
      message: "Promotions processed",
      iterations: 0,
      promoted: 0,
    });

    const { result } = renderHook(() =>
      useCourseSwaps(
        [course],
        [targetOverride],
        setOverrides as unknown as (
          value: CourseDateOverride[] | ((prev: CourseDateOverride[]) => CourseDateOverride[])
        ) => void,
        [],
        setSwaps as unknown as (value: Swap[] | ((prev: Swap[]) => Swap[])) => void,
        { ...baseUser, role: "admin" },
        { nickname: baseUser.nickname },
        fetchData,
      ),
    );

    await act(async () => {
      await result.current.promoteWaitlistPerson(course, "2099-06-16", "xavier");
    });

    expect(processPromotions).toHaveBeenCalledTimes(1);
    expect(fetchData).toHaveBeenCalled();
  });
});

