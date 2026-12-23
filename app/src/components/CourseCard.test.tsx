import { describe, it, expect, vi } from "vitest";
import { render, screen, fireEvent, cleanup, waitFor, within } from "@testing-library/react";
import React from "react";
import { afterEach } from "vitest";
import CourseCard from "./CourseCard";
import type { Course, CourseDateOverride, Swap, User } from "shared/types";

const baseCourse: Course = {
  tenantId: "default-tenant",
  id: 1,
  name: "Yoga Basic",
  weekday: "Monday",
  time: "10:00",
  capacity: 10,
  participants: ["alice"],
  dates: ["2099-06-16"],
};

const baseUser: User = {
  nickname: "alice",
  email: "",
  role: "participant",
};

const baseOverride: CourseDateOverride = {
  courseId: 1,
  date: "2099-06-16",
  participants: ["alice"],
  swapped: [],
  waitlist: [],
};

const baseSwap: Swap = {
  participantId: "alice",
  fromCourseId: 1,
  fromDate: "2099-06-16",
  toCourseId: 2,
  toDate: "2099-06-17",
  status: "pending",
};

const selectedTermActionName = (action: string) =>
  new RegExp(`${action}, yoga basic, 16\\.06\\.2099`, "i");

function openSwapModal() {
  const [swapButton] = screen.getAllByRole("button", {
    name: selectedTermActionName("Tauschen anfragen"),
  });
  fireEvent.click(swapButton);
}

function renderCourseCard(
  overrides: Partial<React.ComponentProps<typeof CourseCard>> = {},
  options?: { now?: Date },
) {
  const now = options?.now ?? new Date("2099-06-10T10:00:00Z");
  const dates = [new Date("2099-06-16T10:00:00Z")];

  const props: React.ComponentProps<typeof CourseCard> = {
    course: baseCourse,
    allCourses: [baseCourse],
    currentUser: baseUser,
    actor: { nickname: baseUser.nickname },
    dates,
    overrides: [baseOverride],
    swaps: [],
    onToggleAbsence: vi.fn().mockResolvedValue(true),
    onWithdrawReturnRequest: vi.fn().mockResolvedValue(true),
    confirmSwap: vi.fn(),
    requestSwap: vi.fn(),
    cancelSwap: vi.fn(),
    ...overrides,
  };

  // Fix system time for deterministic date rendering
  vi.setSystemTime(now);
  const result = render(<CourseCard {...props} />);
  return { ...result, props };
}

describe("CourseCard", () => {
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it("rendert Kurskarte als article mit Kurs-Kontext im Namen", () => {
    renderCourseCard();

    const article = screen.getByRole("article", { name: /kurs:\s*yoga basic/i });
    expect(article).toHaveClass("course-card");
    const heading = screen.getByRole("heading", { name: /kurs:\s*yoga basic/i, level: 3 });
    expect(heading).toHaveTextContent("Yoga Basic");
    expect(article).toHaveAttribute("aria-labelledby", heading.id);
    expect(article).toHaveAttribute("aria-describedby");
    const scheduleDescId = article.getAttribute("aria-describedby");
    expect(scheduleDescId).toBeTruthy();
    const schedule = document.getElementById(scheduleDescId!);
    expect(schedule).not.toBeNull();
    if (!schedule) return;

    expect(schedule).toHaveTextContent(/Montag\s*·\s*10:00\s*–\s*11:30/);
    expect(schedule).toHaveAttribute("aria-label", "Montag · 10:00 – 11:30");
    expect(schedule.querySelector(".course-schedule-weekday")).toHaveTextContent("Montag");
    expect(schedule.querySelector(".course-schedule-time")).toHaveTextContent("10:00 – 11:30");
  });

  it("verknüpft Terminauswahl mit kursbezogenem Label", () => {
    renderCourseCard();

    const select = screen.getByRole("combobox", { name: /termin für yoga basic/i });
    const visibleLabel = screen.getByText("Termine");
    expect(visibleLabel.tagName).toBe("LABEL");
    expect(visibleLabel).toHaveAttribute("for", select.id);
    expect(visibleLabel).toHaveAttribute("aria-label", "Termin für Yoga Basic");
    expect(select).toHaveClass("term-date-select");
  });

  it("zeigt Kursleitung kompakt auf der Kachel (#319)", () => {
    renderCourseCard({
      course: { ...baseCourse, instructors: ["Maya", "Ines"] },
      allCourses: [{ ...baseCourse, instructors: ["Maya", "Ines"] }],
    });

    expect(screen.getByLabelText(/Kursleitung: Maya, Ines/i)).toHaveTextContent(
      "Kursleitung: Maya, Ines",
    );
  });

  it("blendet Kursleitung aus wenn keine zugeordnet ist (#319)", () => {
    renderCourseCard({
      course: { ...baseCourse, instructors: [] },
    });
    expect(screen.queryByText(/Kursleitung:/i)).not.toBeInTheDocument();
  });

  it("verknüpft Teilnehmer-Chips mit beschrifteter Liste", () => {
    renderCourseCard({
      overrides: [
        {
          ...baseOverride,
          participants: ["alice", "bob"],
        },
      ],
    });

    expect(screen.getByRole("list", { name: /Teilnehmer/i })).toBeInTheDocument();
    expect(screen.getByRole("list", { name: /Warteliste/i })).toBeInTheDocument();
    expect(screen.getByText("bob")).toHaveAttribute("aria-label", "bob, regulär eingetragen");
  });

  it("zeigt Gast-Chips für alle Rollen und zählt sie in der Kapazität", () => {
    const { container } = renderCourseCard({
      overrides: [
        {
          ...baseOverride,
          participants: ["alice", "bob"],
          anonymousTrialCount: 2,
        },
      ],
    });

    const guestChips = container.querySelectorAll(".chip.guest");
    expect(guestChips).toHaveLength(2);
    expect(guestChips[0]).toHaveTextContent("Gast");
    expect(guestChips[0]).toHaveAttribute("aria-label", "Gastplatz 1 von 2");
    expect(guestChips[1]).toHaveAttribute("aria-label", "Gastplatz 2 von 2");
    expect(screen.getByText("4/10")).toBeInTheDocument();
  });

  it("zeigt nur Gast-Chips wenn keine benannten Teilnehmer eingetragen sind", () => {
    const { container } = renderCourseCard({
      overrides: [
        {
          ...baseOverride,
          participants: [],
          cancelledParticipants: ["alice"],
          anonymousTrialCount: 1,
        },
      ],
    });

    expect(container.querySelectorAll(".chip.guest")).toHaveLength(1);
    expect(screen.queryByLabelText("Keine Teilnehmer eingetragen")).not.toBeInTheDocument();
    expect(screen.getByText("1/10")).toBeInTheDocument();
  });

  it("reduziert freie Plätze um Gastbelegung", () => {
    renderCourseCard({
      course: { ...baseCourse, capacity: 4 },
      overrides: [
        {
          ...baseOverride,
          participants: ["alice", "bob", "carol"],
          anonymousTrialCount: 1,
        },
      ],
    });

    expect(screen.getByText("4/4")).toBeInTheDocument();
    expect(screen.queryByLabelText("Freier Platz")).not.toBeInTheDocument();
  });

  it("zeigt Gast-Steuerung nur für Management und ruft Handler auf", async () => {
    const onAdjustGuestCount = vi.fn().mockResolvedValue(undefined);
    renderCourseCard({
      canManageGuestSeats: true,
      onAdjustGuestCount,
    });

    expect(screen.getByRole("group", { name: /Gastplätze verwalten/i })).toBeInTheDocument();
    expect(screen.getByText("Gäste")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /Gastplatz hinzufügen/i }));
    expect(onAdjustGuestCount).toHaveBeenCalledWith(baseCourse, "2099-06-16", 1);
  });

  it("blendet Gast-Steuerung für Teilnehmer aus", () => {
    renderCourseCard({ canManageGuestSeats: false });

    expect(screen.queryByText("Gäste")).not.toBeInTheDocument();
    expect(screen.queryByRole("group", { name: /Gastplätze verwalten/i })).not.toBeInTheDocument();
  });

  it("zeigt Wartelisten-Übernahme für Management und ruft Handler auf", async () => {
    const onPromoteWaitlistPerson = vi.fn().mockResolvedValue(undefined);
    const overrideWithWaitlist: CourseDateOverride = {
      ...baseOverride,
      waitlist: ["carol", "dana"],
    };
    renderCourseCard({
      canManageGuestSeats: true,
      onPromoteWaitlistPerson,
      overrides: [overrideWithWaitlist],
    });

    expect(screen.getByRole("group", { name: /Warteliste übernehmen/i })).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText(/Person von der Warteliste wählen/i), {
      target: { value: "carol" },
    });
    fireEvent.click(screen.getByRole("button", { name: /^Übernehmen$/i }));
    expect(onPromoteWaitlistPerson).toHaveBeenCalledWith(baseCourse, "2099-06-16", "carol");
  });

  it("blendet Wartelisten-Übernahme für Teilnehmer aus", () => {
    const overrideWithWaitlist: CourseDateOverride = {
      ...baseOverride,
      waitlist: ["carol"],
    };
    renderCourseCard({
      canManageGuestSeats: false,
      overrides: [overrideWithWaitlist],
    });
    expect(screen.queryByRole("group", { name: /Warteliste übernehmen/i })).not.toBeInTheDocument();
  });

  it("blendet Gast-Steuerung im Nachlauf aus", () => {
    renderCourseCard(
      {
        canManageGuestSeats: true,
        onAdjustGuestCount: vi.fn(),
        includePastTermsInSelect: true,
        initialSelectedDate: new Date("2099-06-16T10:00:00Z"),
      },
      { now: new Date("2099-06-17T10:00:00Z") },
    );

    expect(screen.queryByText("Gäste")).not.toBeInTheDocument();
    expect(screen.queryByRole("group", { name: /Gastplätze verwalten/i })).not.toBeInTheDocument();
  });

  it("markiert eigene kurzfristige Absage mit chip-self und short-notice", () => {
    const overrideSn: CourseDateOverride = {
      ...baseOverride,
      participants: ["alice"],
      shortNoticeCancellations: ["alice"],
    };

    const { container } = renderCourseCard({ overrides: [overrideSn] });

    const selfSn = container.querySelector(".chip.chip-self.short-notice");
    expect(selfSn).toHaveTextContent("alice");
    expect(selfSn).toHaveAttribute(
      "aria-label",
      "alice, du, kurzfristig abgesagt, Platz bleibt belegt",
    );
  });

  it("zeigt getauschte und kurzfristig abgesagte andere Teilnehmer dezenter als den eigenen Chip", () => {
    const overrideMixed: CourseDateOverride = {
      ...baseOverride,
      participants: ["alice", "bob", "carol"],
      swapped: ["bob"],
      shortNoticeCancellations: ["carol"],
    };

    const { container } = renderCourseCard({ overrides: [overrideMixed] });

    expect(container.querySelector(".chip.chip-self")).toHaveTextContent("alice");
    expect(screen.getByText("bob").closest(".chip")).toHaveClass("swapped");
    expect(screen.getByText("bob").closest(".chip")).not.toHaveClass("chip-self");
    expect(screen.getByText("carol").closest(".chip")).toHaveClass("short-notice");
    expect(screen.getByText("carol").closest(".chip")).not.toHaveClass("chip-self");
    expect(screen.getByText("bob").closest(".chip")).toHaveAttribute("aria-label", "bob, getauscht");
    expect(screen.getByText("carol").closest(".chip")).toHaveAttribute(
      "aria-label",
      "carol, kurzfristig abgesagt, Platz bleibt belegt",
    );
    expect(container.querySelector(".chip.chip-self")).toHaveAttribute("aria-label", "alice, du");
  });

  it("hebt den eigenen Chip in der Teilnehmerliste grün und auf der Warteliste gelb hervor", () => {
    const overrideWithWaitlist: CourseDateOverride = {
      ...baseOverride,
      participants: ["alice", "bob"],
      waitlist: ["alice", "carol"],
    };

    const { container } = renderCourseCard({ overrides: [overrideWithWaitlist] });

    expect(container.querySelector(".chip.chip-self:not(.wait)")).toHaveTextContent("alice");
    const selfWait = container.querySelector(".chip.wait.chip-self");
    expect(selfWait).toHaveTextContent("alice");
    expect(selfWait).toHaveAttribute(
      "aria-label",
      "alice, du, offene Tauschanfrage (Warteliste)",
    );
    expect(screen.getByText("carol").closest(".chip")).toHaveClass("wait");
    expect(screen.getByText("carol").closest(".chip")).not.toHaveClass("chip-self");
    expect(screen.getByText("carol").closest(".chip")).toHaveAttribute(
      "aria-label",
      "carol, offene Tauschanfrage (Warteliste)",
    );
    expect(screen.getByText("bob").closest(".chip")).not.toHaveClass("chip-self");
  });

  it("zeigt rechtzeitige Absagen nur mit Kursverwaltung (#371)", () => {
    const overrideCancelled: CourseDateOverride = {
      ...baseOverride,
      participants: [],
      cancelledParticipants: ["alice"],
    };

    const participantView = renderCourseCard({
      overrides: [overrideCancelled],
      showOverbookingDetails: false,
    });
    expect(participantView.queryByText("Abgesagt")).not.toBeInTheDocument();
    expect(participantView.container.querySelector(".chip.cancelled")).toBeNull();
    participantView.unmount();

    const { container } = renderCourseCard({
      overrides: [overrideCancelled],
      showOverbookingDetails: true,
    });
    expect(screen.getByText("Abgesagt")).toBeInTheDocument();
    const cancelledChip = container.querySelector(".chip.cancelled");
    expect(cancelledChip).toHaveTextContent("alice");
    expect(cancelledChip).toHaveClass("chip-self");
    expect(cancelledChip).toHaveAttribute("aria-label", "alice, du, rechtzeitig abgesagt");
  });

  it("listet Absagen und Tausche im Fuß nur mit Kursverwaltung (#414)", () => {
    const targetCourse: Course = {
      ...baseCourse,
      id: 2,
      name: "Yoga Advanced",
      dates: ["2099-06-17"],
      participants: [],
    };
    const activeSwap: Swap = {
      participantId: "alice",
      fromCourseId: 1,
      fromDate: "2099-06-16",
      toCourseId: 2,
      toDate: "2099-06-17",
      status: "active",
    };
    // Beobachter bob: nicht am Termin, kein eigener Tausch → Fußhinweis in Teilnehmer-Sicht.
    const staffishOverride: CourseDateOverride = {
      ...baseOverride,
      participants: [],
      cancelledParticipants: ["alice", "barbara"],
      shortNoticeCancellations: ["carol"],
      swapped: [],
    };

    const participantView = renderCourseCard({
      actor: { nickname: "bob" },
      currentUser: { nickname: "bob", email: "", role: "participant" },
      overrides: [staffishOverride],
      swaps: [activeSwap],
      allCourses: [baseCourse, targetCourse],
      showOverbookingDetails: false,
    });
    expect(
      participantView.queryByText("alice → Yoga Advanced · 17.06.2099"),
    ).not.toBeInTheDocument();
    expect(participantView.getByText("Nicht in diesem Termin eingetragen")).toBeInTheDocument();
    participantView.unmount();

    renderCourseCard({
      actor: { nickname: "bob" },
      currentUser: { nickname: "bob", email: "", role: "admin" },
      overrides: [staffishOverride],
      swaps: [activeSwap],
      allCourses: [baseCourse, targetCourse],
      showOverbookingDetails: true,
    });
    expect(screen.getByText(/Absagen & Tausche \(3\)/i)).toBeInTheDocument();
    expect(screen.getByText("carol · kurzfristig abgesagt")).toBeInTheDocument();
    expect(screen.getByText("barbara · abgesagt, noch ohne Anfrage")).toBeInTheDocument();
    expect(screen.getByText("alice → Yoga Advanced · 17.06.2099")).toBeInTheDocument();
    // alice hat ausgehenden Tausch → keine „noch ohne Anfrage“-Zeile
    expect(screen.queryByText(/alice · abgesagt/i)).not.toBeInTheDocument();
    expect(screen.queryByText("Nicht in diesem Termin eingetragen")).not.toBeInTheDocument();
  });

  it("färbt fremde RC-Absagen blass rot, ohne chip-self", () => {
    const overrideCancelled: CourseDateOverride = {
      ...baseOverride,
      participants: [],
      cancelledParticipants: ["bob"],
    };

    const { container } = renderCourseCard({
      overrides: [overrideCancelled],
      showOverbookingDetails: true,
    });
    const cancelledChip = container.querySelector(".chip.cancelled");
    expect(cancelledChip).toHaveTextContent("bob");
    expect(cancelledChip).not.toHaveClass("chip-self");
    expect(cancelledChip).toHaveAttribute("aria-label", "bob, rechtzeitig abgesagt");
  });

  it("listet kurzfristige Absagen nicht unter Abgesagt, sondern als short-notice Chip (#371/#376)", () => {
    const overrideSn: CourseDateOverride = {
      ...baseOverride,
      participants: ["alice", "bob"],
      shortNoticeCancellations: ["alice"],
      cancelledParticipants: [],
    };

    const { container } = renderCourseCard({
      overrides: [overrideSn],
      showOverbookingDetails: true,
    });

    expect(screen.getByText("Abgesagt")).toBeInTheDocument();
    expect(container.querySelector(".chip.cancelled")).toBeNull();
    expect(screen.getByText("Keine Absagen")).toBeInTheDocument();
    expect(container.querySelector(".chip.chip-self.short-notice")).toHaveTextContent("alice");
  });

  it("zeigt Hinweis bei gesperrter Teilnehmer-Ansicht für inaktiven Kurs", () => {
    const inactiveCourse: Course = {
      ...baseCourse,
      status: "inactive",
      planningMode: "bounded_series",
      seriesEndDate: "2099-01-01",
      dates: [],
    };

    renderCourseCard({
      course: inactiveCourse,
      dates: [],
      overrides: [],
      participantActionsLocked: true,
    });

    expect(screen.getByText(/automatisch beendet/i)).toBeInTheDocument();
    expect(screen.queryByText("Automatisch inaktiv")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Termin absagen/i })).not.toBeInTheDocument();
  });

  it("zeigt terminspezifischen Nachlauf-Hinweis bei gesperrter Ansicht", () => {
    const now = new Date(Date.UTC(2026, 5, 17, 12, 0, 0));
    const activePostEndCourse: Course = {
      ...baseCourse,
      status: "active",
      planningMode: "bounded_series",
      seriesEndDate: "2026-08-31",
      dates: ["2026-06-10", "2026-06-17"],
      time: "10:00",
    };

    renderCourseCard(
      {
        course: activePostEndCourse,
        dates: [],
        overrides: [],
        participantActionsLocked: true,
        tenantSettings: { inactiveGraceDaysAfterCourseEnd: 7 },
        initialSelectedDate: new Date(Date.UTC(2026, 5, 17, 10, 0, 0)),
      },
      { now },
    );

    expect(
      screen.getByText(/Vergangener Termin im Nachlauf — Tausch nur nach rechtzeitiger Absage/i),
    ).toBeInTheDocument();
    expect(screen.queryByText(/Offene Tausche kannst du noch bis/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/automatisch beendet/i)).not.toBeInTheDocument();
  });

  it("zeigt im Nachlauf Termin-Override statt Stammteilnehmer in der Kursübersicht", () => {
    const now = new Date(Date.UTC(2026, 5, 20, 12, 0, 0));
    const course: Course = {
      ...baseCourse,
      participants: ["alice", "bob"],
      dates: ["2026-06-17"],
      seriesEndDate: "2026-08-31",
      time: "10:00",
    };
    const termOverride: CourseDateOverride = {
      courseId: 1,
      date: "2026-06-17",
      participants: ["carol"],
      swapped: ["alice"],
      waitlist: [],
    };

    renderCourseCard(
      {
        course,
        dates: [],
        overrides: [termOverride],
        participantActionsLocked: true,
        tenantSettings: { inactiveGraceDaysAfterCourseEnd: 7 },
      },
      { now },
    );

    expect(screen.getByText("carol")).toBeInTheDocument();
    expect(screen.queryByText("bob")).not.toBeInTheDocument();
  });

  it("zeigt nach abgelaufenem Nachlauf Stammteilnehmer in der Kursübersicht", () => {
    const now = new Date(Date.UTC(2026, 7, 1, 12, 0, 0));
    const course: Course = {
      ...baseCourse,
      status: "inactive",
      participants: ["alice", "bob"],
      dates: ["2026-06-17"],
      seriesEndDate: "2026-06-30",
      time: "10:00",
    };
    const termOverride: CourseDateOverride = {
      courseId: 1,
      date: "2026-06-17",
      participants: ["carol"],
      swapped: ["alice"],
      waitlist: [],
    };

    renderCourseCard(
      {
        course,
        dates: [],
        overrides: [termOverride],
        tenantSettings: { inactiveGraceDaysAfterCourseEnd: 7 },
      },
      { now },
    );

    expect(screen.getByText("alice")).toBeInTheDocument();
    expect(screen.getByText("bob")).toBeInTheDocument();
    expect(screen.queryByText("carol")).not.toBeInTheDocument();
    const select = screen.getByRole("combobox", { name: /termin für yoga basic/i });
    expect(select).toBeDisabled();
    expect(select).toHaveTextContent("—");
  });

  it("kennzeichnet vom Studio abgesagte Termine in der Wochenansicht", () => {
    const weekCourse: Course = {
      ...baseCourse,
      dates: ["2099-06-16", "2099-06-18"],
      excludedDates: ["2099-06-16"],
    };

    renderCourseCard({
      course: weekCourse,
      dates: [new Date("2099-06-16T10:00:00Z"), new Date("2099-06-18T10:00:00Z")],
      includePastTermsInSelect: true,
      initialSelectedDate: new Date("2099-06-16T10:00:00Z"),
    });

    expect(screen.getByRole("img", { name: /Termin entfällt \(vom Studio abgesagt\)/i })).toBeInTheDocument();
    expect(screen.getByText(/vom Studio abgesagt/i)).toBeInTheDocument();
    expect(screen.getByLabelText("Kapazität entfällt")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Termin absagen/i })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("combobox", { name: /termin für yoga basic/i }));
    expect(screen.getByRole("option", { name: /6\/16\/2099 \(entfällt\)/i })).toBeInTheDocument();
  });

  it("zeigt keinen Phantom-Termin bei leerem dates trotz seriesEndDate", () => {
    const phantomCourse: Course = {
      ...baseCourse,
      weekday: "Tue",
      seriesStartDate: "2026-06-07",
      seriesEndDate: "2026-06-07",
      dates: [],
      status: "active",
      planningMode: "bounded_series",
    };

    vi.setSystemTime(new Date("2026-06-10T12:00:00Z"));
    renderCourseCard({
      course: phantomCourse,
      dates: [],
      overrides: [],
    });

    const select = screen.getByRole("combobox", { name: /termin für yoga basic/i });
    expect(select).toBeDisabled();
    expect(screen.queryByText(/letzter termin/i)).not.toBeInTheDocument();
    const hintId = select.getAttribute("aria-describedby");
    expect(document.getElementById(hintId!)).toHaveTextContent(
      /kein termin im kurszeitraum für yoga basic/i,
    );
  });

  it("deaktiviert Datumsauswahl, wenn keine zukünftigen Termine vorhanden sind", () => {
    const courseWithoutFutureDates: Course = {
      ...baseCourse,
      dates: ["2000-01-01"],
    };

    renderCourseCard({
      course: courseWithoutFutureDates,
      dates: [],
      overrides: [],
    });

    const select = screen.getByRole("combobox", { name: /termin für yoga basic/i });
    expect(select).toBeDisabled();
    const hintId = select.getAttribute("aria-describedby");
    expect(hintId).toBeTruthy();
    expect(document.getElementById(hintId!)).toHaveTextContent(
      /keine anstehenden termine für yoga basic/i,
    );
  });

  it("benennt Kernaktionen mit Termin- und Kurskontext für Screenreader", () => {
    renderCourseCard();

    expect(
      screen.getByRole("button", { name: selectedTermActionName("Termin absagen") }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: selectedTermActionName("Tauschen anfragen") }),
    ).toBeInTheDocument();
  });

  it("enthält Tausch-Status im aria-label der Aktion", () => {
    const targetCourse: Course = {
      ...baseCourse,
      id: 2,
      name: "Yoga Advanced",
    };

    renderCourseCard({
      swaps: [baseSwap],
      allCourses: [baseCourse, targetCourse],
    });

    const cancelButton = screen.getByRole("button", {
      name: selectedTermActionName("Tauschanfragen abbrechen"),
    });
    expect(cancelButton.getAttribute("aria-label")).toMatch(
      /Tauschanfrage für 17\.06\.2099 · Yoga Advanced/i,
    );
  });

  it("ruft onToggleAbsence auf, wenn 'Termin absagen' geklickt wird", async () => {
    const onToggleAbsence = vi.fn().mockResolvedValue(true);

    const { props } = renderCourseCard({ onToggleAbsence });

    const button = screen.getByRole("button", { name: selectedTermActionName("Termin absagen") });
    fireEvent.click(button);

    await waitFor(() => {
      expect(onToggleAbsence).toHaveBeenCalledTimes(1);
    });
    const [courseArg, dateIsoArg, userNameArg] = onToggleAbsence.mock.calls[0];
    expect(courseArg).toEqual(props.course);
    expect(userNameArg).toBe("alice");
    expect(typeof dateIsoArg).toBe("string");
  });

  it("meldet erfolgreiche Terminabsage über aria-live", async () => {
    const onToggleAbsence = vi.fn().mockImplementation(
      () => new Promise((resolve) => setTimeout(() => resolve(true), 0)),
    );

    renderCourseCard({ onToggleAbsence });

    fireEvent.click(screen.getByRole("button", { name: selectedTermActionName("Termin absagen") }));

    expect(screen.getByText(/speichere absage/i)).toBeInTheDocument();

    await waitFor(() => {
      expect(screen.getByText(/termin abgesagt für yoga basic, 16\.06\.2099/i)).toBeInTheDocument();
    });
  });

  it("meldet Absage-Rücknahme über aria-live", async () => {
    const cancelledOverride: CourseDateOverride = {
      ...baseOverride,
      participants: [],
      cancelledParticipants: ["alice"],
    };

    renderCourseCard({
      overrides: [cancelledOverride],
    });

    fireEvent.click(
      screen.getByRole("button", { name: selectedTermActionName("Absage zurücknehmen") }),
    );

    await waitFor(() => {
      expect(
        screen.getByText(/absage zurückgenommen für yoga basic, 16\.06\.2099/i),
      ).toBeInTheDocument();
    });
  });

  it("zeigt Rückkehr-Anfrage in der Warteliste durchgestrichen (#453)", () => {
    renderCourseCard({
      canManageGuestSeats: true,
      onPromoteWaitlistPerson: vi.fn(),
      overrides: [
        {
          ...baseOverride,
          participants: [],
          cancelledParticipants: ["anton"],
          waitlist: ["anton", "carol"],
        },
      ],
    });

    const waitlist = screen.getByRole("list", { name: /Warteliste/i });
    const anton = within(waitlist).getByText("anton");
    expect(anton).toHaveClass("cancelled");
    expect(anton).toHaveAttribute("aria-label", "anton, abgesagt, Anfrage auf Rücknahme");
    expect(within(waitlist).getByText("carol")).toHaveClass("wait");
    expect(screen.getByRole("option", { name: "anton (Anfrage auf Rücknahme)" })).toBeInTheDocument();
  });

  it("zeigt der Kursleitung die Anfrage auf Rücknahme im Kartenfuß (#453)", () => {
    renderCourseCard({
      showOverbookingDetails: true,
      overrides: [
        {
          ...baseOverride,
          participants: [],
          cancelledParticipants: ["anton"],
          waitlist: ["anton"],
        },
      ],
    });

    expect(screen.getByText("anton · abgesagt, Anfrage auf Rücknahme")).toBeInTheDocument();
    expect(screen.queryByText("anton · abgesagt, noch ohne Anfrage")).not.toBeInTheDocument();
  });

  it("zeigt statt Absage zurücknehmen den roten Button zum Zurückziehen der Anfrage (#453)", () => {
    const onWithdrawReturnRequest = vi.fn().mockResolvedValue(true);
    renderCourseCard({
      onWithdrawReturnRequest,
      overrides: [
        {
          ...baseOverride,
          participants: [],
          cancelledParticipants: ["alice"],
          waitlist: ["alice"],
        },
      ],
    });

    expect(
      screen.queryByRole("button", { name: selectedTermActionName("Absage zurücknehmen") }),
    ).not.toBeInTheDocument();
    const withdraw = screen.getByRole("button", {
      name: selectedTermActionName("Anfrage zurückziehen"),
    });
    expect(withdraw).toHaveClass("danger");
    fireEvent.click(withdraw);
    expect(onWithdrawReturnRequest).toHaveBeenCalledWith(
      expect.objectContaining({ id: 1 }),
      "2099-06-16",
      "alice",
    );
  });

  it("meldet Anfrage auf Rücknahme über aria-live (#453)", async () => {
    const onToggleAbsence = vi.fn().mockResolvedValue("returnRequested");
    renderCourseCard({
      onToggleAbsence,
      overrides: [
        {
          ...baseOverride,
          participants: [],
          cancelledParticipants: ["alice"],
        },
      ],
    });

    fireEvent.click(
      screen.getByRole("button", { name: selectedTermActionName("Absage zurücknehmen") }),
    );

    await waitFor(() => {
      expect(screen.getByText(/anfrage auf rücknahme für yoga basic, 16\.06\.2099/i)).toBeInTheDocument();
    });
  });

  it("blendet Tausch abbrechen aus, wenn Ursprung und Ziel vergangen sind", () => {
    const pastOrigin = "2020-01-06";
    const pastTarget = "2020-01-13";
    const course: Course = {
      ...baseCourse,
      dates: [pastOrigin],
      participants: ["alice"],
    };
    const targetCourse: Course = {
      ...baseCourse,
      id: 2,
      name: "Yoga Advanced",
      dates: [pastTarget],
    };
    const swaps: Swap[] = [
      {
        ...baseSwap,
        fromDate: pastOrigin,
        toDate: pastTarget,
        toCourseId: 2,
        status: "active",
      },
    ];

    vi.setSystemTime(new Date(2026, 0, 1, 12, 0));
    renderCourseCard({
      course,
      allCourses: [course, targetCourse],
      dates: [new Date(`${pastOrigin}T12:00:00.000Z`)],
      overrides: [
        {
          courseId: 1,
          date: pastOrigin,
          participants: [],
          swapped: ["alice"],
        },
      ],
      swaps,
      includePastTermsInSelect: true,
    });

    expect(screen.queryByRole("button", { name: /Tausch abbrechen/i })).not.toBeInTheDocument();
  });

  it("blendet Aktionen am Ursprung aus, wenn das aktive Tauschziel schon vorbei ist (#479)", () => {
    const originDate = "2099-06-16";
    const pastTarget = "2099-06-05";
    const course: Course = {
      ...baseCourse,
      dates: [originDate],
      participants: ["alice"],
    };
    const targetCourse: Course = {
      ...baseCourse,
      id: 2,
      name: "Yoga Advanced",
      dates: [pastTarget],
      participants: [],
    };
    const swaps: Swap[] = [
      {
        participantId: "alice",
        fromCourseId: 1,
        fromDate: originDate,
        toCourseId: 2,
        toDate: pastTarget,
        status: "active",
      },
    ];

    renderCourseCard({
      course,
      allCourses: [course, targetCourse],
      dates: [new Date(`${originDate}T10:00:00Z`)],
      overrides: [
        {
          courseId: 1,
          date: originDate,
          participants: [],
          cancelledParticipants: ["alice"],
          swapped: [],
          waitlist: [],
        },
      ],
      swaps,
      showOverbookingDetails: true,
      currentUser: { nickname: "alice", email: "", role: "admin" },
    });

    expect(screen.queryByRole("button", { name: /Tausch abbrechen/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Absage zurücknehmen/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Anderen Termin wählen/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Weitere Tauschanfrage/i })).not.toBeInTheDocument();
    expect(screen.getByText(/Getauscht mit 05\.06\.2099 · Yoga Advanced/i)).toBeInTheDocument();
    expect(screen.getByText("alice → Yoga Advanced · 05.06.2099")).toBeInTheDocument();
  });

  it("bietet keine weitere Tauschanfrage, wenn das aktive Ziel schon vorbei ist (#479)", () => {
    const originDate = "2099-06-16";
    const pastTarget = "2099-06-05";
    const pendingTarget = "2099-06-20";
    const targetCourse: Course = {
      ...baseCourse,
      id: 2,
      name: "Yoga Advanced",
      dates: [pastTarget, pendingTarget],
      participants: [],
    };
    const swaps: Swap[] = [
      {
        participantId: "alice",
        fromCourseId: 1,
        fromDate: originDate,
        toCourseId: 2,
        toDate: pendingTarget,
        status: "pending",
      },
      {
        participantId: "alice",
        fromCourseId: 1,
        fromDate: originDate,
        toCourseId: 2,
        toDate: pastTarget,
        status: "active",
      },
    ];

    renderCourseCard({
      allCourses: [baseCourse, targetCourse],
      overrides: [
        {
          ...baseOverride,
          participants: [],
          cancelledParticipants: ["alice"],
        },
      ],
      swaps,
    });

    expect(
      screen.queryByRole("button", { name: selectedTermActionName("Weitere Tauschanfrage") }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: selectedTermActionName("Anderen Termin wählen") }),
    ).not.toBeInTheDocument();
  });

  it("lässt erfüllten Tausch abbrechen, solange beide Termine noch bevorstehen (#479)", () => {
    const originDate = "2099-06-16";
    const futureTarget = "2099-06-17";
    const targetCourse: Course = {
      ...baseCourse,
      id: 2,
      name: "Yoga Advanced",
      dates: [futureTarget],
      participants: [],
    };
    const swaps: Swap[] = [
      {
        participantId: "alice",
        fromCourseId: 1,
        fromDate: originDate,
        toCourseId: 2,
        toDate: futureTarget,
        status: "active",
      },
    ];

    renderCourseCard({
      allCourses: [baseCourse, targetCourse],
      overrides: [
        {
          ...baseOverride,
          participants: [],
          cancelledParticipants: ["alice"],
        },
      ],
      swaps,
    });

    expect(
      screen.getByRole("button", { name: selectedTermActionName("Tausch abbrechen") }),
    ).toBeInTheDocument();
  });

  it("lässt offene Tauschanfrage abbrechen, auch wenn das Ziel schon vorbei ist (#479)", () => {
    const pastTarget = "2099-06-05";
    const targetCourse: Course = {
      ...baseCourse,
      id: 2,
      name: "Yoga Advanced",
      dates: [pastTarget],
      participants: [],
    };
    const swaps: Swap[] = [
      {
        ...baseSwap,
        toDate: pastTarget,
        status: "pending",
      },
    ];

    renderCourseCard({
      allCourses: [baseCourse, targetCourse],
      swaps,
    });

    expect(
      screen.getByRole("button", { name: selectedTermActionName("Tauschanfragen abbrechen") }),
    ).toBeInTheDocument();
  });

  it("ruft cancelSwap auf, wenn 'Tauschanfragen abbrechen' geklickt wird", () => {
    const cancelSwap = vi.fn();
    const swaps: Swap[] = [baseSwap];

    renderCourseCard({ swaps, cancelSwap });

    const button = screen.getByRole("button", {
      name: selectedTermActionName("Tauschanfragen abbrechen"),
    });
    fireEvent.click(button);

    expect(cancelSwap).toHaveBeenCalledTimes(1);
    const [swapArg, clickedCourseId, clickedDateIso] = cancelSwap.mock.calls[0];
    expect(swapArg).toEqual(baseSwap);
    expect(clickedCourseId).toBe(1);
    expect(clickedDateIso).toBe("2099-06-16");
  });

  it("zeigt Status-Text für eine pending Tauschanfrage an", () => {
    const swaps: Swap[] = [
      {
        ...baseSwap,
        status: "pending",
      },
    ];

    const targetCourse: Course = {
      ...baseCourse,
      id: 2,
      name: "Yoga Advanced",
    };

    renderCourseCard({
      swaps,
      allCourses: [baseCourse, targetCourse],
    });

    expect(
      screen.getByText(/Tauschanfrage für .*Yoga Advanced/i),
    ).toBeInTheDocument();
  });

  it("zeigt im Swap-Modal den Titel „Anderen Termin wählen“ nach eigener Absage", () => {
    const cancelledOverride: CourseDateOverride = {
      courseId: 1,
      date: "2099-06-16",
      participants: [],
      cancelledParticipants: ["alice"],
      swapped: [],
      waitlist: [],
    };
    const alternativeCourse: Course = {
      ...baseCourse,
      id: 2,
      name: "Yoga Abend",
      dates: ["2099-06-20"],
      participants: [],
    };

    renderCourseCard({
      allCourses: [baseCourse, alternativeCourse],
      overrides: [cancelledOverride],
    });

    fireEvent.click(screen.getByRole("button", { name: selectedTermActionName("Anderen Termin wählen") }));
    expect(screen.getByRole("heading", { name: /Anderen Termin wählen/i })).toBeInTheDocument();
    expect(screen.queryByText(/folgt/i)).not.toBeInTheDocument();
  });

  it("öffnet das Swap-Modal aus der Kurskarte", () => {
    const alternativeCourse: Course = {
      ...baseCourse,
      id: 2,
      name: "Yoga Abend",
      dates: ["2099-06-20"],
      participants: [],
    };

    renderCourseCard({
      allCourses: [baseCourse, alternativeCourse],
    });

    openSwapModal();

    expect(
      screen.getByRole("dialog", { name: /Tauschanfrage starten, Yoga Basic, 16\.06\.2099/i }),
    ).toBeInTheDocument();
  });

  it("öffnet das Swap-Modal und ruft confirmSwap bzw. requestSwap korrekt auf", () => {
    const confirmSwap = vi.fn();
    const requestSwap = vi.fn();

    const alternativeCourse: Course = {
      ...baseCourse,
      id: 2,
      name: "Yoga Abend",
      dates: ["2099-06-20"],
      participants: [],
    };

    const overrideWithWaitlist: CourseDateOverride = {
      courseId: 2,
      date: "2099-06-21",
      participants: ["bob"],
      swapped: [],
      waitlist: [],
    };

    renderCourseCard({
      confirmSwap,
      requestSwap,
      allCourses: [baseCourse, alternativeCourse],
      overrides: [baseOverride, overrideWithWaitlist],
    });

    // Swap-Modal öffnen (es kann mehrere gleich benannte Buttons geben)
    const [swapButton] = screen.getAllByRole("button", {
      name: selectedTermActionName("Tauschen anfragen"),
    });
    fireEvent.click(swapButton);

    expect(screen.getByRole("dialog", { name: /Tauschanfrage starten, Yoga Basic, 16\.06\.2099/i })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: /Tauschanfrage starten/i })).toBeInTheDocument();

    // Es gibt mindestens einen freien Ersatztermin
    expect(screen.getByText(/Es stehen 1 freie Termin\(e\) zur Auswahl\./i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Hilfe: Freie Tauschtermine/i })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Hilfe: Warteliste im Tauschdialog/i })).toBeInTheDocument();

    const freeSlotsHint = screen.getByRole("button", { name: /Hilfe: Freie Tauschtermine/i });
    fireEvent.click(freeSlotsHint);
    expect(screen.getByRole("region", { name: /Freie Tauschtermine/i })).toHaveTextContent(
      /gleichzeitig von deinem aktuellen Termin ab/i,
    );

    // Button ist deaktiviert und bleibt es auch, da keine Auswahl möglich ist
    const confirmButton = screen.getByRole("button", { name: /Bestätigen/i });
    expect(confirmButton).toBeDisabled();

    fireEvent.click(confirmButton);
    expect(confirmSwap).not.toHaveBeenCalled();
    expect(requestSwap).not.toHaveBeenCalled();
  });

  it("blendet bereits angefragte Zielkurse in der Auswahl aus", () => {
    const confirmSwap = vi.fn();
    const requestSwap = vi.fn();
    const existingPendingToCourse2: Swap = {
      participantId: "alice",
      fromCourseId: 1,
      fromDate: "2099-06-16",
      toCourseId: 2,
      toDate: "2099-06-20",
      status: "pending",
    };
    const course2: Course = {
      ...baseCourse,
      id: 2,
      name: "Yoga Abend",
      participants: [],
      dates: ["2099-06-20"],
      status: "active",
    };
    const course3: Course = {
      ...baseCourse,
      id: 3,
      name: "Yoga Morgen",
      participants: [],
      dates: ["2099-06-21"],
      status: "active",
    };

    renderCourseCard({
      confirmSwap,
      requestSwap,
      swaps: [existingPendingToCourse2],
      allCourses: [baseCourse, course2, course3],
      overrides: [baseOverride],
    });

    const swapButtons = screen.getAllByRole("button", {
      name: selectedTermActionName("Weitere Tauschanfrage"),
    });
    fireEvent.click(swapButtons[swapButtons.length - 1]);

    expect(screen.getByRole("dialog", { name: /Tauschanfrage starten, Yoga Basic, 16\.06\.2099/i })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: /Tauschanfrage starten/i })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("combobox", { name: /Freien Termin auswählen/i }));
    // Kurs 2 ist bereits angefragt → nur Kurs 3 bleibt als freie Option
    expect(screen.getAllByRole("option")).toHaveLength(1);
    expect(screen.queryByRole("option", { name: /Yoga Abend/i })).not.toBeInTheDocument();
  });
});

