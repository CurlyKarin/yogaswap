import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { act, cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import CoursesShell from "./CoursesShell";
import { User, Tenant, UserTenantMembership } from "shared/types";
import { formatWeekNavLabel, startOfWeekMonday, addWeeks } from "../lib/courseWeek";
import {
  buildWeekAnchorStorageKey,
  readStoredWeekAnchor,
  writeStoredWeekAnchor,
} from "../lib/weekNavPersistence";
import { getActorUserId } from "../api/delegation";
import { pickTodayFocusTarget } from "../lib/weekTodayFocus";

vi.mock("../api/delegation", () => ({
  getActorUserId: vi.fn(() => "maya"),
}));

vi.mock("../lib/weekTodayFocus", async () => {
  const actual = await vi.importActual<typeof import("../lib/weekTodayFocus")>("../lib/weekTodayFocus");
  return {
    ...actual,
    pickTodayFocusTarget: vi.fn(actual.pickTodayFocusTarget),
  };
});

const { mockUseCoursesData, createCoursesDataMock, lastWeekViewProps } = vi.hoisted(() => {
  type MockCoursesData = {
    loading: boolean;
    error: string | null;
    deferredError: string | null;
    courses: Array<{
      id: number;
      name: string;
      weekday: string;
      time: string;
      capacity: number;
      participants: string[];
      dates: string[];
      instructors?: string[];
    }>;
    weekCourseRows: Array<{
      course: {
        id: number;
        name: string;
        weekday: string;
        time: string;
        capacity: number;
        participants: string[];
        dates: string[];
        instructors?: string[];
      };
      occurrences: Array<{ dateIso: string; kind: "scheduled" | "excluded" }>;
    }>;
    hiddenPastCourseCount: number;
    overrides: [];
    enrollments: [];
    swaps: [];
    participantRoster: Array<{
      tenantId: string;
      userId: string;
      participantId?: string;
    }>;
    fetchData: ReturnType<typeof vi.fn>;
    softRefresh: ReturnType<typeof vi.fn>;
    refreshing: boolean;
    confirmSwap: ReturnType<typeof vi.fn>;
    requestSwap: ReturnType<typeof vi.fn>;
    cancelSwap: ReturnType<typeof vi.fn>;
    onToggleAbsence: ReturnType<typeof vi.fn>;
    withdrawReturnRequest: ReturnType<typeof vi.fn>;
    adjustGuestCount: ReturnType<typeof vi.fn>;
    promoteWaitlistPerson: ReturnType<typeof vi.fn>;
    canManageGuestSeats: boolean;
    earliestWeekAnchor: Date;
    latestWeekAnchor: Date;
    actor: { nickname: string; participantId?: string };
    participantNameByRef: Map<string, string>;
  };

  const createCoursesDataMock = (overrides: Partial<MockCoursesData> = {}): MockCoursesData => ({
    loading: false,
    refreshing: false,
    error: null,
    deferredError: null,
    courses: [],
    weekCourseRows: [],
    hiddenPastCourseCount: 0,
    overrides: [],
    enrollments: [],
    swaps: [],
    participantRoster: [],
    fetchData: vi.fn(async () => undefined),
    softRefresh: vi.fn(async () => undefined),
    confirmSwap: vi.fn(),
    requestSwap: vi.fn(),
    cancelSwap: vi.fn(),
    onToggleAbsence: vi.fn(),
    withdrawReturnRequest: vi.fn(),
    adjustGuestCount: vi.fn(),
    promoteWaitlistPerson: vi.fn(),
    canManageGuestSeats: false,
    earliestWeekAnchor: new Date(2026, 0, 5),
    latestWeekAnchor: new Date(2027, 0, 4),
    actor: { nickname: "maya", participantId: "maya" },
    participantNameByRef: new Map(),
    ...overrides,
  });

  return {
    createCoursesDataMock,
    mockUseCoursesData: vi.fn(() => createCoursesDataMock()),
    lastWeekViewProps: { current: null as Record<string, unknown> | null },
  };
});

vi.mock("./CourseList", () => ({
  default: () => <div>CourseList Mock</div>,
}));

vi.mock("../hooks/useCoursesData", () => ({
  useCoursesData: () => mockUseCoursesData(),
}));

vi.mock("./CourseWeekView", () => ({
  default: (props: Record<string, unknown>) => {
    lastWeekViewProps.current = props;
    if (props.loading) {
      return (
        <div role="status" aria-live="polite">
          Kurse werden geladen…
        </div>
      );
    }
    if (props.error) {
      return <div role="alert">{String(props.error)}</div>;
    }
    return <div>CourseWeekView Mock</div>;
  },
}));

const baseUser: User = {
  nickname: "maya",
  email: "maya@example.com",
  role: "participant",
};

const baseTenant: Tenant = {
  tenantId: "default-tenant",
  name: "Default",
};

const participantMembership: UserTenantMembership = {
  tenantId: "default-tenant",
  userId: "maya",
  participantId: "maya",
  role: "participant",
};

const adminMembership: UserTenantMembership = {
  tenantId: "default-tenant",
  userId: "admin",
  participantId: "admin",
  role: "admin",
};

describe("CoursesShell", () => {
  beforeEach(() => {
    cleanup();
    sessionStorage.clear();
    vi.mocked(getActorUserId).mockReturnValue("maya");
    vi.mocked(pickTodayFocusTarget).mockReset();
    mockUseCoursesData.mockReturnValue(createCoursesDataMock());
    lastWeekViewProps.current = null;
  });

  afterEach(() => {
    cleanup();
    sessionStorage.clear();
  });

  it("shows week view by default for participants without view toggle", () => {
    render(
      <CoursesShell
        currentUser={baseUser}
        tenant={baseTenant}
        membership={participantMembership}
      />,
    );

    expect(screen.getByText("CourseWeekView Mock")).toBeInTheDocument();
    expect(screen.queryByRole("group", { name: /kursansicht/i })).not.toBeInTheDocument();
    expect(screen.getByRole("navigation", { name: /kalenderwoche/i })).toBeInTheDocument();
    expect(screen.getByRole("region", { name: /wochenansicht/i })).toHaveAttribute(
      "aria-describedby",
      "course-views-hint",
    );
    const toolbar = document.getElementById("course-toolbar");
    expect(toolbar).toHaveClass("course-views-toolbar");
    expect(toolbar).not.toHaveClass("course-views-toolbar--with-toggle");
  });

  it("lets admin switch between week and course overview", async () => {
    const user = userEvent.setup();
    render(
      <CoursesShell
        currentUser={{ ...baseUser, nickname: "admin", role: "admin" }}
        tenant={baseTenant}
        membership={adminMembership}
      />,
    );

    expect(document.getElementById("course-toolbar")).toHaveClass(
      "course-views-toolbar--with-toggle",
    );

    const weekToggle = screen.getByRole("button", { name: /wochenansicht/i });
    const listToggle = screen.getByRole("button", { name: /kursübersicht/i });
    expect(weekToggle).toHaveAttribute("aria-controls", "course-week-panel");
    expect(listToggle).toHaveAttribute("aria-controls", "course-list-panel");

    expect(screen.getByText("CourseWeekView Mock")).toBeInTheDocument();

    await user.click(listToggle);
    expect(screen.getByRole("region", { name: /kursübersicht/i })).toBeInTheDocument();
    expect(screen.getByText("CourseList Mock")).toBeInTheDocument();
    expect(screen.queryByRole("navigation", { name: /kalenderwoche/i })).not.toBeInTheDocument();

    await user.click(weekToggle);
    expect(screen.getByText("CourseWeekView Mock")).toBeInTheDocument();
  });

  it("updates week label when navigating weeks", async () => {
    const user = userEvent.setup();
    render(
      <CoursesShell
        currentUser={baseUser}
        tenant={baseTenant}
        membership={participantMembership}
      />,
    );

    const nav = screen.getByRole("navigation", { name: /kalenderwoche/i });
    const label = within(nav).getByText(/^KW \d+ · /);
    expect(label).toHaveAttribute("aria-live", "polite");
    const before = label.textContent;
    await user.click(within(nav).getByRole("button", { name: /nächste woche/i }));
    expect(label.textContent).not.toBe(before);
  });

  it("setzt Fokus auf Nächste Woche nach Sprung zur frühesten KW", async () => {
    const user = userEvent.setup();
    const currentWeek = startOfWeekMonday(new Date());
    const previousWeek = new Date(currentWeek);
    previousWeek.setDate(previousWeek.getDate() - 7);

    mockUseCoursesData.mockReturnValue(
      createCoursesDataMock({ earliestWeekAnchor: previousWeek }),
    );

    render(
      <CoursesShell
        currentUser={baseUser}
        tenant={baseTenant}
        membership={participantMembership}
      />,
    );

    const nav = screen.getByRole("navigation", { name: /kalenderwoche/i });
    const prevBtn = within(nav).getByRole("button", { name: /vorherige woche/i });
    const nextBtn = within(nav).getByRole("button", { name: /nächste woche/i });

    expect(prevBtn).not.toBeDisabled();
    await user.click(prevBtn);

    expect(prevBtn).toBeDisabled();
    expect(nextBtn).toHaveFocus();
    expect(document.getElementById("course-week-nav-limit-status")).toHaveTextContent(
      "Früheste sichtbare Kalenderwoche erreicht.",
    );
  });

  it("erklärt deaktivierte Vorherige-Woche-Schaltfläche", () => {
    mockUseCoursesData.mockReturnValue(
      createCoursesDataMock({ earliestWeekAnchor: startOfWeekMonday(new Date()) }),
    );

    render(
      <CoursesShell
        currentUser={baseUser}
        tenant={baseTenant}
        membership={participantMembership}
      />,
    );

    const prevBtn = screen.getByRole("button", { name: /vorherige woche/i });
    expect(prevBtn).toBeDisabled();
    expect(prevBtn).toHaveAttribute("aria-describedby", "course-week-nav-prev-limit");
    expect(screen.getByText(/früheste sichtbare kalenderwoche erreicht/i)).toBeInTheDocument();
  });

  it("zeigt Lade- und Fehlerzustand in der Wochenansicht", () => {
    mockUseCoursesData.mockReturnValue(createCoursesDataMock({ loading: true }));

    const { rerender } = render(
      <CoursesShell
        currentUser={baseUser}
        tenant={baseTenant}
        membership={participantMembership}
      />,
    );

    expect(screen.getByText(/kurse werden geladen/i)).toBeInTheDocument();

    mockUseCoursesData.mockReturnValue(
      createCoursesDataMock({ error: "Netzwerkfehler" }),
    );

    rerender(
      <CoursesShell
        currentUser={baseUser}
        tenant={baseTenant}
        membership={participantMembership}
      />,
    );

    expect(screen.getByRole("alert")).toHaveTextContent("Netzwerkfehler");
  });

  it("restores weekAnchor from sessionStorage on mount", () => {
    const storedWeek = startOfWeekMonday(new Date(2026, 5, 14));
    writeStoredWeekAnchor(buildWeekAnchorStorageKey("default-tenant", "maya"), storedWeek);
    mockUseCoursesData.mockReturnValue(
      createCoursesDataMock({
        earliestWeekAnchor: startOfWeekMonday(new Date(2026, 0, 5)),
        latestWeekAnchor: startOfWeekMonday(new Date(2027, 0, 4)),
      }),
    );

    render(
      <CoursesShell
        currentUser={baseUser}
        tenant={baseTenant}
        membership={participantMembership}
      />,
    );

    expect(screen.getByText(formatWeekNavLabel(storedWeek))).toBeInTheDocument();
  });

  it("does not clamp a restored future week to today while courses are loading", () => {
    const todayWeek = startOfWeekMonday(new Date());
    const storedWeek = addWeeks(todayWeek, 4);
    writeStoredWeekAnchor(buildWeekAnchorStorageKey("default-tenant", "maya"), storedWeek);
    mockUseCoursesData.mockReturnValue(
      createCoursesDataMock({
        loading: true,
        earliestWeekAnchor: todayWeek,
        latestWeekAnchor: todayWeek,
      }),
    );

    render(
      <CoursesShell
        currentUser={baseUser}
        tenant={baseTenant}
        membership={participantMembership}
      />,
    );

    expect(screen.getByText(formatWeekNavLabel(storedWeek))).toBeInTheDocument();
    expect(
      readStoredWeekAnchor(buildWeekAnchorStorageKey("default-tenant", "maya"))?.getTime(),
    ).toBe(storedWeek.getTime());
  });

  it("persists week navigation in sessionStorage", async () => {
    const user = userEvent.setup();
    const storageKey = buildWeekAnchorStorageKey("default-tenant", "maya");
    const initialWeek = startOfWeekMonday(new Date());
    const expectedWeek = addWeeks(initialWeek, 1);

    render(
      <CoursesShell
        currentUser={baseUser}
        tenant={baseTenant}
        membership={participantMembership}
      />,
    );

    const nav = screen.getByRole("navigation", { name: /kalenderwoche/i });
    await user.click(within(nav).getByRole("button", { name: /nächste woche/i }));

    expect(within(nav).getByText(formatWeekNavLabel(expectedWeek))).toBeInTheDocument();
    expect(readStoredWeekAnchor(storageKey)?.getTime()).toBe(expectedWeek.getTime());
  });

  it("keeps weekAnchor when switching into delegation view", async () => {
    const user = userEvent.setup();
    vi.mocked(getActorUserId).mockReturnValue("admin");

    const { rerender } = render(
      <CoursesShell
        currentUser={{ ...baseUser, nickname: "admin", role: "admin" }}
        tenant={baseTenant}
        membership={adminMembership}
      />,
    );

    const nav = screen.getByRole("navigation", { name: /kalenderwoche/i });
    await user.click(within(nav).getByRole("button", { name: /nächste woche/i }));
    const labelAfterNav = within(nav).getByText(/^KW \d+ · /).textContent;

    rerender(
      <CoursesShell
        currentUser={{ ...baseUser, nickname: "maya", role: "participant" }}
        tenant={baseTenant}
        membership={adminMembership}
        forceParticipantView
      />,
    );

    expect(within(screen.getByRole("navigation", { name: /kalenderwoche/i })).getByText(
      /^KW \d+ · /,
    ).textContent).toBe(labelAfterNav);
  });

  it("resets to current week via Heute and updates sessionStorage", async () => {
    const user = userEvent.setup();
    const storageKey = buildWeekAnchorStorageKey("default-tenant", "maya");
    const currentWeek = startOfWeekMonday(new Date());
    const futureWeek = addWeeks(currentWeek, 2);

    render(
      <CoursesShell
        currentUser={baseUser}
        tenant={baseTenant}
        membership={participantMembership}
      />,
    );

    const nav = screen.getByRole("navigation", { name: /kalenderwoche/i });
    await user.click(within(nav).getByRole("button", { name: /nächste woche/i }));
    await user.click(within(nav).getByRole("button", { name: /nächste woche/i }));
    expect(within(nav).getByText(formatWeekNavLabel(futureWeek))).toBeInTheDocument();

    await user.click(within(nav).getByRole("button", { name: /zur aktuellen kalenderwoche/i }));

    expect(within(nav).getByText(formatWeekNavLabel(currentWeek))).toBeInTheDocument();
    expect(readStoredWeekAnchor(storageKey)?.getTime()).toBe(currentWeek.getTime());
  });

  it("fokussiert mit Heute den laufenden Kurs in der aktuellen Woche", async () => {
    const user = userEvent.setup();
    const currentWeek = startOfWeekMonday(new Date());
    vi.mocked(pickTodayFocusTarget).mockReturnValue({ courseId: 7, dateIso: "2099-06-16" });

    mockUseCoursesData.mockReturnValue(
      createCoursesDataMock({
        earliestWeekAnchor: addWeeks(currentWeek, -2),
        weekCourseRows: [
          {
            course: {
              id: 7,
              name: "Laufend",
              weekday: "Tuesday",
              time: "10:00",
              capacity: 10,
              participants: [],
              dates: ["2099-06-16"],
            },
            occurrences: [{ dateIso: "2099-06-16", kind: "scheduled" }],
          },
        ],
      }),
    );

    render(
      <CoursesShell
        currentUser={baseUser}
        tenant={baseTenant}
        membership={participantMembership}
      />,
    );

    const nav = screen.getByRole("navigation", { name: /kalenderwoche/i });
    await user.click(within(nav).getByRole("button", { name: /nächste woche/i }));
    await user.click(within(nav).getByRole("button", { name: /zur aktuellen kalenderwoche/i }));

    expect(within(nav).getByText(formatWeekNavLabel(currentWeek))).toBeInTheDocument();
    expect(pickTodayFocusTarget).toHaveBeenCalled();
    expect(lastWeekViewProps.current?.todayFocusRequest).toEqual(
      expect.objectContaining({ courseId: 7, dateIso: "2099-06-16", nonce: expect.any(Number) }),
    );
  });

  it("aktiviert „nur meine Kurse“ standardmäßig für Teilnehmende", () => {
    render(
      <CoursesShell
        currentUser={baseUser}
        tenant={baseTenant}
        membership={participantMembership}
      />,
    );

    const toggle = screen.getByRole("button", {
      name: /nur meine kurse anzeigen, inkl\. kursleitung/i,
    });
    expect(toggle).toHaveAttribute("aria-pressed", "true");
    expect(toggle).not.toBeDisabled();
  });

  it("lässt Teilnehmende zwischen nur-meine und allen Kursen umschalten", async () => {
    const user = userEvent.setup();
    render(
      <CoursesShell
        currentUser={baseUser}
        tenant={baseTenant}
        membership={participantMembership}
      />,
    );

    const toggle = screen.getByRole("button", {
      name: /nur meine kurse anzeigen, inkl\. kursleitung/i,
    });
    await user.click(toggle);
    expect(toggle).toHaveAttribute("aria-pressed", "false");

    await user.click(toggle);
    expect(toggle).toHaveAttribute("aria-pressed", "true");
  });

  it("lässt Admin den Filter auch ohne Kurszuordnung nutzen, Default alle (#406)", () => {
    render(
      <CoursesShell
        currentUser={{ ...baseUser, nickname: "admin", role: "admin" }}
        tenant={baseTenant}
        membership={adminMembership}
      />,
    );

    const toggle = screen.getByRole("button", {
      name: /nur meine kurse anzeigen, inkl\. kursleitung/i,
    });
    expect(toggle).not.toBeDisabled();
    expect(toggle).toHaveAttribute("aria-pressed", "false");
  });

  it("Default für Admin und Kursleitung: alle Kurse, Filter optional (#406)", async () => {
    const user = userEvent.setup();
    mockUseCoursesData.mockReturnValue(
      createCoursesDataMock({
        courses: [
          {
            id: 1,
            name: "Yoga",
            weekday: "Monday",
            time: "10:00",
            capacity: 10,
            participants: [],
            dates: ["2099-06-16"],
            instructors: ["admin"],
          },
        ],
        actor: { nickname: "admin" },
      }),
    );

    render(
      <CoursesShell
        currentUser={{ ...baseUser, nickname: "admin", role: "admin" }}
        tenant={baseTenant}
        membership={adminMembership}
      />,
    );

    const toggle = screen.getByRole("button", {
      name: /nur meine kurse anzeigen, inkl\. kursleitung/i,
    });
    expect(toggle).not.toBeDisabled();
    expect(toggle).toHaveAttribute("aria-pressed", "false");

    await user.click(toggle);
    expect(toggle).toHaveAttribute("aria-pressed", "true");
  });

  it("Default für Kursleitung: alle Kurse, Filter optional (#406)", () => {
    mockUseCoursesData.mockReturnValue(
      createCoursesDataMock({
        courses: [
          {
            id: 1,
            name: "Yoga",
            weekday: "Monday",
            time: "10:00",
            capacity: 10,
            participants: [],
            dates: ["2099-06-16"],
            instructors: ["maya"],
          },
        ],
        actor: { nickname: "maya" },
      }),
    );

    render(
      <CoursesShell
        currentUser={{ ...baseUser, nickname: "maya", role: "instructor" }}
        tenant={baseTenant}
        membership={{
          tenantId: "default-tenant",
          userId: "maya",
          role: "instructor",
        }}
      />,
    );

    const toggle = screen.getByRole("button", {
      name: /nur meine kurse anzeigen, inkl\. kursleitung/i,
    });
    expect(toggle).not.toBeDisabled();
    expect(toggle).toHaveAttribute("aria-pressed", "false");
  });

  it("Aktualisieren-Button ruft softRefresh auf und behält die Wochenansicht (#399)", async () => {
    const user = userEvent.setup();
    const softRefresh = vi.fn(async () => undefined);
    mockUseCoursesData.mockReturnValue(createCoursesDataMock({ softRefresh }));

    render(
      <CoursesShell
        currentUser={baseUser}
        tenant={baseTenant}
        membership={participantMembership}
      />,
    );

    const toolbar = document.getElementById("course-toolbar");
    expect(toolbar).toBeTruthy();
    const refreshBtn = within(toolbar as HTMLElement).getByRole("button", {
      name: /kursdaten aktualisieren/i,
    });
    await user.click(refreshBtn);

    expect(softRefresh).toHaveBeenCalledTimes(1);
    // Soft-Refresh: View-State bleibt (kein Full Reload / kein View-Wechsel)
    expect(screen.getByText("CourseWeekView Mock")).toBeInTheDocument();
    expect(screen.getByRole("navigation", { name: /kalenderwoche/i })).toBeInTheDocument();
  });

  it("visibilitychange triggert softRefresh mit Debounce (#399)", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const softRefresh = vi.fn(async () => undefined);
    mockUseCoursesData.mockReturnValue(createCoursesDataMock({ softRefresh }));

    render(
      <CoursesShell
        currentUser={baseUser}
        tenant={baseTenant}
        membership={participantMembership}
      />,
    );

    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => "visible",
    });
    document.dispatchEvent(new Event("visibilitychange"));
    expect(softRefresh).toHaveBeenCalledTimes(1);

    document.dispatchEvent(new Event("visibilitychange"));
    expect(softRefresh).toHaveBeenCalledTimes(1);

    await act(async () => {
      vi.advanceTimersByTime(30_000);
    });
    document.dispatchEvent(new Event("visibilitychange"));
    expect(softRefresh).toHaveBeenCalledTimes(2);

    vi.useRealTimers();
  });
});
