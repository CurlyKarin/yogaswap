import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import React from "react";
import CourseList from "./CourseList";
import { createCourse, deleteCourse, updateCourse } from "../api/courses";
import { getParticipants } from "../api/participants";
import type { User, Tenant, UserTenantMembership, Course } from "shared/types";
import { canSeeCourse } from "shared/permissions";

vi.mock("../api/courses");
vi.mock("../api/participants");
const mockedCreateCourse = createCourse as unknown as ReturnType<typeof vi.fn>;
const mockedUpdateCourse = updateCourse as unknown as ReturnType<typeof vi.fn>;
const mockedDeleteCourse = deleteCourse as unknown as ReturnType<typeof vi.fn>;
const mockedGetParticipants = getParticipants as unknown as ReturnType<typeof vi.fn>;
const mockedCanSeeCourse = canSeeCourse as unknown as ReturnType<typeof vi.fn>;

vi.mock("shared/permissions", async (importOriginal) => {
  const actual = await importOriginal<typeof import("shared/permissions")>();
  return {
    ...actual,
    canSeeCourse: vi.fn(),
  };
});

const baseUser: User = {
  nickname: "alice",
  email: "",
  role: "participant",
};

const baseTenant: Tenant = {
  tenantId: "default-tenant",
  name: "Default Tenant",
  settings: {},
};

const baseMembership: UserTenantMembership = {
  tenantId: "default-tenant",
  userId: "alice",
  participantId: "alice",
  role: "participant",
};

function formatDateForDisplay(isoDate: string): string {
  return new Intl.DateTimeFormat(navigator.language, { dateStyle: "medium", timeZone: "UTC" }).format(
    new Date(`${isoDate}T12:00:00.000Z`),
  );
}


const swapHandlers = {
  onToggleAbsence: vi.fn(async () => true),
  onWithdrawReturnRequest: vi.fn(async () => true),
  confirmSwap: vi.fn(),
  requestSwap: vi.fn(),
  cancelSwap: vi.fn(),
  adjustGuestCount: vi.fn(async () => undefined),
  promoteWaitlistPerson: vi.fn(async () => undefined),
};

type ListProps = React.ComponentProps<typeof CourseList>;

function renderList(props: Partial<ListProps> = {}) {
  const {
    currentUser = baseUser,
    courses = [],
    overrides = [],
    enrollments = [],
    swaps = [],
    participantRoster = [],
    loading = false,
    error = null,
    onRefresh = vi.fn(async () => undefined),
    canManageGuestSeats = false,
    ...rest
  } = props;
  const tenant = "tenant" in props ? props.tenant : baseTenant;
  const membership = "membership" in props ? props.membership : baseMembership;
  return render(
    <CourseList
      currentUser={currentUser}
      tenant={tenant}
      membership={membership}
      courses={courses}
      overrides={overrides}
      enrollments={enrollments}
      swaps={swaps}
      participantRoster={participantRoster}
      loading={loading}
      error={error}
      onRefresh={onRefresh}
      canManageGuestSeats={canManageGuestSeats}
      {...swapHandlers}
      {...rest}
    />,
  );
}

describe("CourseList", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockedCreateCourse.mockReset();
    mockedUpdateCourse.mockReset();
    mockedDeleteCourse.mockReset();
    mockedGetParticipants.mockReset();
    mockedGetParticipants.mockResolvedValue([]);
    mockedCanSeeCourse.mockImplementation(() => true);
  });

  afterEach(() => {
    cleanup();
  });

  it("zeigt während des Ladens 'Loading...' an und rendert anschließend Kurse (mit zukünftigen Terminen)", async () => {
    const mockCourses: Course[] = [
      {
        tenantId: "default-tenant",
        id: 1,
        name: "Yoga Basic",
        weekday: "Monday",
        time: "10:00",
        capacity: 10,
        participants: ["alice"],
        dates: ["2099-06-16"],
      },
    ];

    const { rerender } = renderList({ loading: true, courses: [] });
    expect(screen.getByText(/Loading.../i)).toBeInTheDocument();

    rerender(
      <CourseList
        currentUser={baseUser}
        tenant={baseTenant}
        membership={baseMembership}
        courses={mockCourses}
        overrides={[]}
        enrollments={[]}
        swaps={[]}
        participantRoster={[]}
        loading={false}
        error={null}
        onRefresh={vi.fn(async () => undefined)}
        canManageGuestSeats={false}
        {...swapHandlers}
      />,
    );

    expect(screen.queryByText(/Loading.../i)).not.toBeInTheDocument();
    expect(
      screen.queryByText(/Aktuell keine Kurse in dieser Ansicht/i),
    ).not.toBeInTheDocument();
  });

  it("zeigt eine Fehlermeldung an, wenn das Laden fehlschlägt", () => {
    renderList({ error: "Failed to load data" });
    expect(screen.getByText(/Failed to load data/i)).toBeInTheDocument();
  });

  it("strukturiert geladene Kurse als region mit article-Karten", async () => {
    const mockCourses: Course[] = [
      {
        tenantId: "default-tenant",
        id: 1,
        name: "Yoga Basic",
        weekday: "Monday",
        time: "10:00",
        capacity: 10,
        participants: ["alice"],
        dates: ["2099-06-16"],
      },
    ];

    renderList({ courses: mockCourses });

    expect(screen.getByRole("region", { name: /kursübersicht/i })).toBeInTheDocument();
    expect(screen.getByRole("article", { name: /kurs:\s*yoga basic/i })).toBeInTheDocument();
  });

  it("zeigt Empty-State, wenn keine sichtbaren zukünftigen Termine vorhanden sind", async () => {
    const pastOnlyCourses: Course[] = [
      {
        tenantId: "default-tenant",
        id: 1,
        name: "Vergangener Kurs",
        weekday: "Monday",
        time: "10:00",
        capacity: 10,
        participants: ["alice"],
        dates: ["2000-01-01"],
      },
    ];

    renderList({ courses: pastOnlyCourses });

    const emptyState = screen.getByText(/Aktuell keine Kurse in dieser Ansicht/i);
    expect(emptyState).toBeInTheDocument();
    expect(emptyState.closest('[role="status"]')).toBeTruthy();
  });

  it("filtert Kurse anhand von canSeeCourse und sortiert sie nach ID", async () => {
    const { canSeeCourse } = await import("shared/permissions");

    const unsortedCourses: Course[] = [
      {
        tenantId: "default-tenant",
        id: 2,
        name: "Kurs B",
        weekday: "Tuesday",
        time: "11:00",
        capacity: 10,
        participants: [],
        dates: ["2099-06-17"],
      },
      {
        tenantId: "default-tenant",
        id: 1,
        name: "Kurs A",
        weekday: "Monday",
        time: "10:00",
        capacity: 10,
        participants: [],
        dates: ["2099-06-16"],
      },
    ];
    (canSeeCourse as unknown as ReturnType<typeof vi.fn>)
      .mockImplementation((membershipArg: UserTenantMembership, _settings, courseArg: Course) => {
        // Nur Kurs mit ID 2 ist sichtbar
        expect(membershipArg).toEqual(baseMembership);
        return courseArg.id === 2;
      });

    renderList({ courses: unsortedCourses });

    expect(screen.queryByText("Kurs A")).not.toBeInTheDocument();
    expect(screen.getByText("Kurs B")).toBeInTheDocument();
  });

  it("wendet canSeeCourse mit Cognito-Fallback an, wenn kein Tenant/Membership übergeben wird", async () => {
    const mockCourses: Course[] = [
      {
        tenantId: "default-tenant",
        id: 1,
        name: "Kurs A",
        weekday: "Monday",
        time: "10:00",
        capacity: 10,
        participants: [],
        dates: ["2099-06-16"],
      },
      {
        tenantId: "default-tenant",
        id: 2,
        name: "Kurs B",
        weekday: "Tuesday",
        time: "11:00",
        capacity: 10,
        participants: [],
        dates: ["2099-06-17"],
      },
    ];

    const { canSeeCourse } = await import("shared/permissions");

    renderList({ courses: mockCourses, tenant: undefined, membership: undefined });

    const kursAElements = screen.getAllByText("Kurs A");
    const kursBElements = screen.getAllByText("Kurs B");
    expect(kursAElements.length).toBeGreaterThan(0);
    expect(kursBElements.length).toBeGreaterThan(0);
    expect(canSeeCourse).toHaveBeenCalled();
  });

  it("zeigt Admin-Kursverwaltung und legt Kurs über Modal an", async () => {
    const adminMembership: UserTenantMembership = {
      ...baseMembership,
      role: "admin",
    };
    const mockCourses: Course[] = [
      {
        tenantId: "default-tenant",
        id: 1,
        name: "Kurs A",
        weekday: "Mon",
        time: "10:00",
        capacity: 10,
        status: "draft",
        participants: [],
        dates: ["2099-06-16"],
      },
    ];
    mockedCreateCourse.mockResolvedValue({
      id: 2,
      name: "Neuer Kurs",
      weekday: "Tue",
      time: "18:30",
      capacity: 12,
      status: "draft",
      participants: [],
      dates: [],
    });

    renderList({ courses: mockCourses, membership: adminMembership });

    const courseMatches = await screen.findAllByText("Kurs A");
    expect(courseMatches.length).toBeGreaterThan(0);

    const user = userEvent.setup();
    const createButtons = screen.getAllByRole("button", { name: /kurs anlegen/i });
    await user.click(createButtons[createButtons.length - 1]);
    expect(screen.getByText(/Kursblock: z\. B\. Quartal/i)).toBeInTheDocument();
    await user.type(screen.getByLabelText("Kursname"), "Neuer Kurs");
    await user.clear(screen.getByLabelText("Reguläre Kapazität"));
    await user.type(screen.getByLabelText("Reguläre Kapazität"), "12");
    await user.click(screen.getByRole("button", { name: /^anlegen$/i }));

    await waitFor(() => {
      expect(mockedCreateCourse).toHaveBeenCalledWith(
        expect.objectContaining({
          name: "Neuer Kurs",
          capacity: 12,
          planningMode: "bounded_series",
          visibilityMode: "fixed_window",
          instructors: [],
        }),
      );
    });
  });

  it("speichert Kursleitung beim Anlegen und Bearbeiten (#319)", async () => {
    const adminMembership: UserTenantMembership = {
      ...baseMembership,
      role: "admin",
      userId: "admin",
    };
    mockedGetParticipants.mockResolvedValue([
      {
        tenantId: "default-tenant",
        userId: "Maya",
        displayName: "Maya",
        status: "active",
        role: "instructor",
      },
      {
        tenantId: "default-tenant",
        userId: "Ines",
        displayName: "Ines",
        status: "active",
        role: "admin",
      },
      {
        tenantId: "default-tenant",
        userId: "Luna",
        displayName: "Luna",
        status: "active",
        role: "participant",
      },
    ]);
    mockedCreateCourse.mockResolvedValue({
      id: 2,
      name: "Mit Leitung",
      weekday: "Tue",
      time: "18:30",
      capacity: 10,
      status: "draft",
      participants: [],
      instructors: ["Maya"],
      dates: [],
    });
    mockedUpdateCourse.mockResolvedValue({
      id: 1,
      name: "Kurs A",
      weekday: "Mon",
      time: "10:00",
      capacity: 10,
      status: "draft",
      participants: [],
      instructors: ["Maya", "Ines"],
      dates: ["2099-06-16"],
    });

    const mockCourses: Course[] = [
      {
        tenantId: "default-tenant",
        id: 1,
        name: "Kurs A",
        weekday: "Mon",
        time: "10:00",
        capacity: 10,
        status: "draft",
        participants: [],
        instructors: ["Maya"],
        dates: ["2099-06-16"],
      },
    ];

    renderList({ courses: mockCourses, membership: adminMembership });
    const user = userEvent.setup();

    await user.click(screen.getAllByRole("button", { name: /kurs anlegen/i }).at(-1)!);
    await waitFor(() => {
      expect(screen.getByLabelText(/Kursleitung Maya/i)).toBeInTheDocument();
    });
    expect(screen.queryByLabelText(/Kursleitung Luna/i)).not.toBeInTheDocument();
    await user.type(screen.getByLabelText("Kursname"), "Mit Leitung");
    await user.click(screen.getByLabelText(/Kursleitung Maya/i));
    await user.click(screen.getByRole("button", { name: /^anlegen$/i }));
    await waitFor(() => {
      expect(mockedCreateCourse).toHaveBeenCalledWith(
        expect.objectContaining({ name: "Mit Leitung", instructors: ["Maya"] }),
      );
    });

    await user.click(screen.getByRole("button", { name: /kurs bearbeiten kurs a/i }));
    await waitFor(() => {
      expect(screen.getByLabelText(/Kursleitung Maya/i)).toBeChecked();
    });
    await user.click(screen.getByLabelText(/Kursleitung Ines/i));
    await user.click(screen.getByRole("button", { name: /^speichern$/i }));
    await waitFor(() => {
      expect(mockedUpdateCourse).toHaveBeenCalledWith(
        "1",
        expect.objectContaining({ instructors: ["Maya", "Ines"] }),
      );
    });
  });

  it("zeigt für Instructor nur Überplanung aktiv, Admin-Aktionen deaktiviert", async () => {
    const instructorMembership: UserTenantMembership = {
      ...baseMembership,
      role: "instructor",
    };
    const mockCourses: Course[] = [
      {
        tenantId: "default-tenant",
        id: 1,
        name: "Kurs A",
        weekday: "Mon",
        time: "10:00",
        capacity: 10,
        status: "active",
        participants: [],
        dates: ["2099-06-16"],
      },
    ];

    renderList({ courses: mockCourses, membership: instructorMembership });

    const courseMatches = await screen.findAllByText("Kurs A");
    expect(courseMatches.length).toBeGreaterThan(0);

    expect(
      screen
        .getAllByRole("button", { name: /kurs anlegen/i })
        .some((button) => button.hasAttribute("disabled")),
    ).toBe(true);
    const overbookEdit = screen.getByRole("button", { name: /überplanung bearbeiten kurs a/i });
    expect(overbookEdit).not.toHaveAttribute("disabled");
    expect(screen.queryByRole("button", { name: /kurs bearbeiten kurs a/i })).toBeNull();
    expect(
      screen
        .getAllByRole("button", { name: /kurs löschen kurs a/i })
        .some((button) => button.hasAttribute("disabled")),
    ).toBe(true);
    expect(
      screen
        .getAllByRole("button", { name: /mitglieder bearbeiten kurs a/i })
        .some((button) => button.hasAttribute("disabled")),
    ).toBe(true);
    expect(
      screen
        .getAllByRole("button", { name: /termin(e bearbeiten| absagen) kurs a/i })
        .some((button) => button.hasAttribute("disabled")),
    ).toBe(true);
  });

  it("erlaubt zugeordnete Kursleitung Terminabsage (#141)", async () => {
    const instructorMembership: UserTenantMembership = {
      ...baseMembership,
      userId: "Maya",
      role: "instructor",
    };
    const instructorUser: User = {
      ...baseUser,
      nickname: "Maya",
      role: "instructor",
    };
    const mockCourses: Course[] = [
      {
        tenantId: "default-tenant",
        id: 1,
        name: "Kurs A",
        weekday: "Mon",
        time: "10:00",
        capacity: 10,
        status: "active",
        participants: [],
        instructors: ["Maya"],
        dates: ["2099-06-16"],
      },
    ];

    renderList({
      courses: mockCourses,
      membership: instructorMembership,
      currentUser: instructorUser,
    });

    expect(
      await screen.findByRole("button", {
        name: /termine? (bearbeiten|absagen) kurs a/i,
      }),
    ).not.toHaveAttribute("disabled");
  });

  it("gibt Kursleitung ohne Einschränkungen volle Kursverwaltung (#141)", async () => {
    const instructorMembership: UserTenantMembership = {
      ...baseMembership,
      userId: "Maya",
      role: "instructor",
    };
    const instructorUser: User = {
      ...baseUser,
      nickname: "Maya",
      role: "instructor",
    };
    const mockCourses: Course[] = [
      {
        tenantId: "default-tenant",
        id: 1,
        name: "Kurs A",
        weekday: "Mon",
        time: "10:00",
        capacity: 10,
        status: "active",
        participants: [],
        instructors: ["Maya"],
        dates: ["2099-06-16"],
      },
    ];

    renderList({
      courses: mockCourses,
      membership: instructorMembership,
      currentUser: instructorUser,
      tenant: {
        ...baseTenant,
        settings: { instructorHasCourseManagementRestrictions: false },
      },
    });

    expect(
      screen
        .getAllByRole("button", { name: /kurs anlegen/i })
        .some((button) => !button.hasAttribute("disabled")),
    ).toBe(true);
    expect(
      await screen.findByRole("button", { name: /termine bearbeiten kurs a/i }),
    ).not.toHaveAttribute("disabled");
    expect(
      screen.getByRole("button", { name: /kurs bearbeiten kurs a/i }),
    ).not.toHaveAttribute("disabled");
    expect(
      screen
        .getAllByRole("button", { name: /kurs löschen kurs a/i })
        .some((button) => !button.hasAttribute("disabled")),
    ).toBe(true);
  });

  it("blendet Kursverwaltung im Vertretungsmodus aus und zeigt Kurse der vertretenen Person", async () => {
    const { canSeeCourse: realCanSeeCourse } = await vi.importActual<
      typeof import("shared/permissions")
    >("shared/permissions");
    mockedCanSeeCourse.mockImplementation(realCanSeeCourse);

    const adminMembership: UserTenantMembership = {
      ...baseMembership,
      userId: "admin",
      role: "admin",
      participantId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
    };
    const delegatedUser: User = {
      ...baseUser,
      nickname: "maya",
      role: "participant",
    };
    const mockCourses: Course[] = [
      {
        tenantId: "default-tenant",
        id: 1,
        name: "Kurs A",
        weekday: "Mon",
        time: "10:00",
        capacity: 10,
        status: "active",
        participants: ["maya"],
        dates: ["2099-06-16"],
      },
    ];

    renderList({
      currentUser: delegatedUser,
      membership: adminMembership,
      courses: mockCourses,
      participantRoster: [
        {
          tenantId: "default-tenant",
          userId: "maya",
          participantId: "11111111-2222-4333-8444-555555555555",
        },
        {
          tenantId: "default-tenant",
          userId: "admin",
          participantId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
        },
      ],
      forceParticipantView: true,
    });

    expect(screen.getAllByText("Kurs A").length).toBeGreaterThan(0);
    expect(screen.queryByText(/Kurse verwalten/i)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /kurs anlegen/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /mitglieder bearbeiten kurs a/i })).not.toBeInTheDocument();

    expect(mockedCanSeeCourse).toHaveBeenCalled();
    const firstMembershipArg = mockedCanSeeCourse.mock.calls[0][0] as UserTenantMembership;
    expect(firstMembershipArg.role).toBe("participant");
    expect(firstMembershipArg.userId).toBe("maya");
    expect(firstMembershipArg.participantId).toBeUndefined();
  });

  it("aktiviert Speichern im Edit-Dialog erst nach Änderungen", async () => {
    const adminMembership: UserTenantMembership = {
      ...baseMembership,
      role: "admin",
    };
    const mockCourses: Course[] = [
      {
        tenantId: "default-tenant",
        id: 1,
        name: "Kurs A",
        weekday: "Mon",
        time: "10:00",
        capacity: 10,
        status: "draft",
        participants: [],
        dates: ["2099-06-16"],
      },
    ];
    mockedUpdateCourse.mockResolvedValue({
      ...mockCourses[0],
      name: "Kurs A Neu",
    });

    renderList({ courses: mockCourses, membership: adminMembership });

    const courseMatches = await screen.findAllByText("Kurs A");
    expect(courseMatches.length).toBeGreaterThan(0);

    const user = userEvent.setup();
    await user.click(screen.getAllByRole("button", { name: /kurs bearbeiten kurs a/i })[0]);

    const saveButton = screen.getByRole("button", { name: /^speichern$/i });
    expect(saveButton).toBeDisabled();
    expect(screen.getByText(/Kursblock: z\. B\. Quartal/i)).toBeInTheDocument();

    const nameInput = screen.getByLabelText("Kursname bearbeiten");
    await user.clear(nameInput);
    await user.type(nameInput, "Kurs A Neu");
    expect(saveButton).not.toBeDisabled();

    await user.click(saveButton);

    await waitFor(() => {
      expect(mockedUpdateCourse).toHaveBeenCalledWith(
        "1",
        expect.objectContaining({
          name: "Kurs A Neu",
        }),
      );
    });
  });

  it("überschreibt beim Kursbearbeiten keinen gesetzten Kursblock-Zeitraum", async () => {
    const adminMembership: UserTenantMembership = {
      ...baseMembership,
      role: "admin",
    };
    const mockCourses: Course[] = [
      {
        tenantId: "default-tenant",
        id: 1,
        name: "Kurzer Block",
        weekday: "Mon",
        time: "10:00",
        capacity: 10,
        status: "draft",
        planningMode: "bounded_series",
        seriesStartDate: "2026-01-05",
        seriesEndDate: "2026-01-05",
        visibleFrom: "2026-01-05",
        visibleUntil: "2026-01-05",
        participants: [],
        dates: ["2026-01-05"],
      },
    ];
    mockedUpdateCourse.mockResolvedValue({ ...mockCourses[0], name: "Kurzer Block umbenannt" });

    renderList({ courses: mockCourses, membership: adminMembership });

    const user = userEvent.setup();
    await screen.findByText("Kurzer Block");
    await user.click(screen.getAllByRole("button", { name: /kurs bearbeiten kurzer block/i })[0]);

    const nameInput = screen.getByLabelText("Kursname bearbeiten");
    await user.clear(nameInput);
    await user.type(nameInput, "Kurzer Block umbenannt");
    await user.click(screen.getByRole("button", { name: /^speichern$/i }));

    await waitFor(() => {
      expect(mockedUpdateCourse).toHaveBeenCalledWith(
        "1",
        expect.not.objectContaining({
          seriesStartDate: expect.any(String),
          seriesEndDate: expect.any(String),
        }),
      );
    });
  });

  it("sperrt Modus und Inaktiv bei aktivem Durchlaufend-Kurs mit Teilnehmern", async () => {
    const adminMembership: UserTenantMembership = {
      ...baseMembership,
      role: "admin",
    };
    const mockCourses: Course[] = [
      {
        tenantId: "default-tenant",
        id: 1,
        name: "Rollend",
        weekday: "Mon",
        time: "10:00",
        capacity: 10,
        status: "active",
        planningMode: "rolling_continuous",
        visibilityMode: "rolling_horizon",
        participants: ["luna"],
        dates: ["2099-06-16"],
      },
    ];

    renderList({ courses: mockCourses, membership: adminMembership });

    const user = userEvent.setup();
    await screen.findByText("Rollend");
    await user.click(screen.getByRole("button", { name: /kurs bearbeiten rollend/i }));

    expect(screen.getByLabelText("Planungsmodus bearbeiten")).toBeDisabled();
    expect(screen.getByText(/Planungsmodus kann bei einem aktiven Kurs/)).toBeInTheDocument();
    expect(screen.getByLabelText("Status bearbeiten")).toBeEnabled();
    await user.click(screen.getByLabelText("Status bearbeiten"));
    const inactiveOption = screen.getByRole("option", { name: /inaktiv/i });
    expect(inactiveOption).toHaveAttribute("aria-disabled", "true");
    expect(screen.getByText(/ein Kursende/)).toBeInTheDocument();
  });

  it("setzt Fokus beim Öffnen ins Edit-Modal und hält Tab im Dialog", async () => {
    const adminMembership: UserTenantMembership = {
      ...baseMembership,
      role: "admin",
    };
    const mockCourses: Course[] = [
      {
        tenantId: "default-tenant",
        id: 1,
        name: "Kurs A",
        weekday: "Mon",
        time: "10:00",
        capacity: 10,
        status: "draft",
        participants: [],
        dates: ["2099-06-16"],
      },
    ];

    renderList({ courses: mockCourses, membership: adminMembership });

    const user = userEvent.setup();
    await screen.findAllByText("Kurs A");
    await user.click(screen.getAllByRole("button", { name: /kurs bearbeiten kurs a/i })[0]);

    const nameInput = screen.getByLabelText("Kursname bearbeiten");
    await waitFor(() => {
      expect(nameInput).toHaveFocus();
    });

    // Durch viele Tabs darf der Fokus den Dialog nicht verlassen.
    for (let i = 0; i < 10; i += 1) {
      await user.tab();
      const active = document.activeElement;
      expect(active).not.toBeNull();
      expect(screen.getByLabelText("Kurs bearbeiten").contains(active as Node)).toBe(true);
    }
  });

  it("schließt den Lösch-Dialog mit Escape", async () => {
    const adminMembership: UserTenantMembership = {
      ...baseMembership,
      role: "admin",
    };
    const mockCourses: Course[] = [
      {
        tenantId: "default-tenant",
        id: 1,
        name: "Kurs A",
        weekday: "Mon",
        time: "10:00",
        capacity: 10,
        status: "inactive",
        participants: [],
        dates: ["2099-06-16"],
      },
    ];

    renderList({ courses: mockCourses, membership: adminMembership });

    const user = userEvent.setup();
    await screen.findAllByText("Kurs A");
    await user.click(screen.getAllByRole("button", { name: /kurs löschen kurs a/i })[0]);

    expect(screen.getByLabelText("Kurs löschen")).toBeInTheDocument();
    await user.keyboard("{Escape}");
    await waitFor(() => {
      expect(screen.queryByLabelText("Kurs löschen")).not.toBeInTheDocument();
    });
  });

  it("öffnet Mitglieder- und Termine-Dialog über Statusleisten-Icons", async () => {
    const adminMembership: UserTenantMembership = {
      ...baseMembership,
      role: "admin",
    };
    const mockCourses: Course[] = [
      {
        tenantId: "default-tenant",
        id: 1,
        name: "Kurs A",
        weekday: "Mon",
        time: "10:00",
        capacity: 10,
        status: "active",
        planningMode: "rolling_continuous",
        participants: [],
        dates: ["2099-06-16"],
      },
    ];

    renderList({ courses: mockCourses, membership: adminMembership });

    const user = userEvent.setup();
    await screen.findAllByText("Kurs A");

    const membersButtons = screen.getAllByRole("button", { name: /mitglieder bearbeiten kurs a/i });
    await user.click(membersButtons[membersButtons.length - 1]);
    expect(screen.getByLabelText("Kursmitglieder bearbeiten")).toBeInTheDocument();
    await user.keyboard("{Escape}");
    await waitFor(() => {
      expect(screen.queryByLabelText("Kursmitglieder bearbeiten")).not.toBeInTheDocument();
    });

    const datesButtons = screen.getAllByRole("button", { name: /termine bearbeiten kurs a/i });
    await user.click(datesButtons[datesButtons.length - 1]);
    expect(screen.getByLabelText("Kurstermine bearbeiten")).toBeInTheDocument();
    expect(screen.getByText(/Durchlaufend \(rollend\)/i)).toBeInTheDocument();
  });

  it("benachrichtigt onRefresh nach Mitglieder-Speichern", async () => {
    const adminMembership: UserTenantMembership = {
      ...baseMembership,
      role: "admin",
    };
    const mockCourses: Course[] = [
      {
        tenantId: "default-tenant",
        id: 1,
        name: "Kurs A",
        weekday: "Mon",
        time: "10:00",
        capacity: 10,
        status: "active",
        planningMode: "rolling_continuous",
        participants: [],
        dates: ["2099-06-16"],
      },
    ];
    const onRefresh = vi.fn().mockResolvedValue(undefined);
    mockedGetParticipants.mockResolvedValue([
      { participantId: "luna", status: "active" },
    ]);
    mockedUpdateCourse.mockResolvedValue({
      ...mockCourses[0],
      participants: ["luna"],
    });

    renderList({ courses: mockCourses, membership: adminMembership, onRefresh });

    const user = userEvent.setup();
    expect(screen.getAllByText("Kurs A").length).toBeGreaterThan(0);
    const membersButtons = screen.getAllByRole("button", { name: /mitglieder bearbeiten kurs a/i });
    await user.click(membersButtons[membersButtons.length - 1]);

    await screen.findByLabelText("Kursmitglieder bearbeiten");
    await user.click(screen.getByRole("button", { name: /weitere mitglieder/i }));
    await user.selectOptions(await screen.findByLabelText("luna gültig ab"), "2099-06-16");
    await user.click(screen.getByRole("button", { name: /mitglieder speichern/i }));

    await waitFor(() => {
      expect(mockedUpdateCourse).toHaveBeenCalled();
      expect(onRefresh).toHaveBeenCalled();
    });
  });

  it("speichert Serienplanung mit excludedDates im Termine-Dialog", async () => {
    const adminMembership: UserTenantMembership = {
      ...baseMembership,
      role: "admin",
    };
    // Future window so this stays normal draft planning (not #331 replan).
    const mockCourses: Course[] = [
      {
        tenantId: "default-tenant",
        id: 1,
        name: "Kurs A",
        weekday: "Tue",
        time: "10:00",
        capacity: 10,
        status: "draft",
        planningMode: "bounded_series",
        seriesStartDate: "2099-01-01",
        seriesEndDate: "2099-01-31",
        excludedDates: [],
        participants: [],
        dates: ["2099-01-06"],
      },
    ];
    mockedUpdateCourse.mockResolvedValue(mockCourses[0]);

    renderList({ courses: mockCourses, membership: adminMembership });

    const user = userEvent.setup();
    await screen.findAllByText("Kurs A");
    const datesButtons = screen.getAllByRole("button", { name: /termine bearbeiten kurs a/i });
    await user.click(datesButtons[datesButtons.length - 1]);

    expect(screen.getByLabelText("Startdatum Wert")).toHaveTextContent(formatDateForDisplay("2099-01-01"));
    expect(screen.getByLabelText("Enddatum Wert")).toHaveTextContent(formatDateForDisplay("2099-01-31"));

    await user.click(screen.getByRole("button", { name: /kalender für zeitraum öffnen/i }));
    expect(screen.getByRole("button", { name: /kalender schließen/i })).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: /datum 2099-01-05/i }));
    await user.click(screen.getByRole("button", { name: /datum 2099-01-26/i }));
    await waitFor(() => {
      expect(screen.getByLabelText("Startdatum Wert")).toHaveTextContent(formatDateForDisplay("2099-01-05"));
      expect(screen.getByLabelText("Enddatum Wert")).toHaveTextContent(formatDateForDisplay("2099-01-26"));
    });
    await user.click(screen.getByRole("button", { name: /kalender schließen/i }));
    expect(screen.queryByRole("button", { name: /datum 2099-01-13/i })).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: /kalender für ausnahmetermin öffnen/i }));
    const excludedCell = screen.getByRole("button", { name: /ausnahme datum 2099-01-13/i });
    await user.click(excludedCell);
    expect(screen.getByText(formatDateForDisplay("2099-01-13"))).toBeInTheDocument();
    await user.click(excludedCell);
    expect(screen.getByText(/keine ausgeschlossenen termine/i)).toBeInTheDocument();
    await user.click(excludedCell);
    expect(screen.getByText(formatDateForDisplay("2099-01-13"))).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /kalender schließen/i }));
    expect(screen.queryByRole("button", { name: /ausnahme datum 2099-01-13/i })).not.toBeInTheDocument();

    const saveButtons = screen.getAllByRole("button", { name: /termine übernehmen/i });
    await user.click(saveButtons[saveButtons.length - 1]);

    await waitFor(() => {
      expect(mockedUpdateCourse).toHaveBeenCalledWith(
        "1",
        expect.objectContaining({
          planningMode: "bounded_series",
          visibilityMode: "fixed_window",
          seriesStartDate: "2099-01-05",
          seriesEndDate: "2099-01-26",
          excludedDates: ["2099-01-13"],
          replanPending: false,
        }),
      );
    });
  });
});

