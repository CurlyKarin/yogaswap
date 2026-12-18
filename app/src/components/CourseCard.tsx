import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { Swap, CourseDateOverride, Course, CourseEnrollment, User, TenantSettings } from "shared/types";
import type { ParticipantActor } from "shared/participantActor";
import { formatAbsenceAnnouncement } from "../lib/courseCardLabels";
import { buildTermStaffFooterLines } from "../lib/termSwapMovements";
import CourseCardDetails from "./CourseCardDetails";
import CourseTermActions from "./CourseTermActions";
import {
  useCourseCardTermState,
  type AbsenceToggleOutcome,
} from "./useCourseCardTermState";

type Props = {
  course: Course;
  allCourses: Course[];
  currentUser: User;
  actor: ParticipantActor;
  participantNameByRef?: Map<string, string>;
  showOverbookingDetails?: boolean;
  dates: Date[];
  overrides: CourseDateOverride[];
  enrollments?: CourseEnrollment[];
  swaps: Swap[];
  /** Teilnehmer-Ansicht: keine neuen Absagen/Tauschanfragen bei inaktivem Kurs. */
  participantActionsLocked?: boolean;
  tenantSettings?: TenantSettings;
  waitlistNoPromoteWithinMinutes?: number | null;
  onToggleAbsence: (
    course: Course,
    dateIso: string,
    userName: string,
  ) => Promise<boolean | "returnRequested">;
  onWithdrawReturnRequest: (
    course: Course,
    dateIso: string,
    userName: string,
  ) => Promise<boolean>;
  confirmSwap: (fromCourse: Course, fromDateIso: string, toCourseId: number, toDateIso: string, userName: string) => void;
  requestSwap: (fromCourse: Course, fromDateIso: string, toCourseId: number, toDateIso: string, userName: string) => void;
  cancelSwap: (swap: Swap, clickedCourseId: number, clickedDateIso: string) => void;
  /** Wochenansicht: vorausgewählter Termin beim Wechsel der Kalenderwoche. */
  initialSelectedDate?: Date;
  /** Wochenansicht: z. B. Kalenderwoche anpassen, wenn ein anderer Termin gewählt wird. */
  onDateChange?: (date: Date) => void;
  /** Wochenansicht: Termine der angezeigten KW auch in der Vergangenheit im Dropdown. */
  includePastTermsInSelect?: boolean;
  /** Kurz hervorheben (z. B. nach „Heute“). */
  highlighted?: boolean;
  canManageGuestSeats?: boolean;
  onAdjustGuestCount?: (course: Course, dateIso: string, delta: 1 | -1) => Promise<void>;
  onPromoteWaitlistPerson?: (
    course: Course,
    dateIso: string,
    participantId: string,
  ) => Promise<void>;
};

export default function CourseCard({
  course,
  allCourses,
  actor,
  participantNameByRef,
  showOverbookingDetails = false,
  dates,
  overrides,
  enrollments = [],
  swaps,
  participantActionsLocked = false,
  tenantSettings,
  waitlistNoPromoteWithinMinutes,
  onToggleAbsence,
  onWithdrawReturnRequest,
  confirmSwap,
  requestSwap,
  cancelSwap,
  initialSelectedDate,
  onDateChange,
  includePastTermsInSelect = false,
  highlighted = false,
  canManageGuestSeats = false,
  onAdjustGuestCount,
  onPromoteWaitlistPerson,
}: Props) {
  const termState = useCourseCardTermState({
    course,
    allCourses,
    actor,
    dates,
    overrides,
    enrollments,
    swaps,
    participantActionsLocked,
    tenantSettings,
    waitlistNoPromoteWithinMinutes,
    initialSelectedDate,
    includePastTermsInSelect,
  });
  const {
    selectedDate,
    setSelectedDate,
    selectedDateKey,
    userName,
    hasNoUpcomingDates,
    inactiveNotice,
    excludedTermNotice,
    previewTermNotice,
    pastTermNotice,
    showPreviewMarker,
    cancelledParticipants,
    shortNotice,
    waitlist,
  } = termState;

  const [showSwapModal, setShowSwapModal] = useState(false);
  const [absenceSaving, setAbsenceSaving] = useState(false);
  const [absenceAnnouncement, setAbsenceAnnouncement] = useState("");
  const absenceButtonRef = useRef<HTMLButtonElement>(null);
  const restoreAbsenceFocusRef = useRef(false);

  const [guestSeatSaving, setGuestSeatSaving] = useState(false);
  const [waitlistPromoteSaving, setWaitlistPromoteSaving] = useState(false);

  const handleAdjustGuestCount = useCallback(
    async (delta: 1 | -1) => {
      if (!onAdjustGuestCount || guestSeatSaving) return;
      setGuestSeatSaving(true);
      try {
        await onAdjustGuestCount(course, selectedDateKey, delta);
      } finally {
        setGuestSeatSaving(false);
      }
    },
    [course, guestSeatSaving, onAdjustGuestCount, selectedDateKey],
  );

  const handlePromoteWaitlistPerson = useCallback(
    async (participantId: string) => {
      if (!onPromoteWaitlistPerson || waitlistPromoteSaving) return;
      setWaitlistPromoteSaving(true);
      try {
        await onPromoteWaitlistPerson(course, selectedDateKey, participantId);
      } finally {
        setWaitlistPromoteSaving(false);
      }
    },
    [course, onPromoteWaitlistPerson, selectedDateKey, waitlistPromoteSaving],
  );

  // Kursverwaltung: Tausch-Linien im Fußbereich (#414) — kein Teilnehmer-Fußhinweis.
  const notEnrolledInTermHint = showOverbookingDetails ? null : (
    <div className="muted">Nicht in diesem Termin eingetragen</div>
  );

  const termStaffFooterLines = useMemo(
    () =>
      showOverbookingDetails && !excludedTermNotice
        ? buildTermStaffFooterLines({
            courseId: course.id,
            dateIso: selectedDateKey,
            swaps,
            allCourses,
            cancelledParticipants,
            shortNoticeCancellations: shortNotice,
            waitlist,
            participantNameByRef,
          })
        : [],
    [
      showOverbookingDetails,
      excludedTermNotice,
      course.id,
      selectedDateKey,
      swaps,
      allCourses,
      cancelledParticipants,
      shortNotice,
      waitlist,
      participantNameByRef,
    ],
  );

  const titleId = useId();
  const scheduleDescId = useId();

  const handleToggleAbsence = useCallback(
    async (outcome: AbsenceToggleOutcome) => {
      if (absenceSaving) return;
      setAbsenceSaving(true);
      setAbsenceAnnouncement(formatAbsenceAnnouncement(course.name, selectedDateKey, "saving"));
      try {
        const succeeded = await onToggleAbsence(course, selectedDateKey, userName);
        if (!succeeded) {
          setAbsenceAnnouncement("");
          return;
        }
        restoreAbsenceFocusRef.current = true;
        setAbsenceAnnouncement(
          formatAbsenceAnnouncement(
            course.name,
            selectedDateKey,
            succeeded === "returnRequested" ? "returnRequested" : outcome,
          ),
        );
      } catch {
        setAbsenceAnnouncement(formatAbsenceAnnouncement(course.name, selectedDateKey, "error"));
      } finally {
        setAbsenceSaving(false);
      }
    },
    [absenceSaving, course, onToggleAbsence, selectedDateKey, userName],
  );

  const handleWithdrawReturnRequest = useCallback(async () => {
    if (absenceSaving) return;
    setAbsenceSaving(true);
    setAbsenceAnnouncement(formatAbsenceAnnouncement(course.name, selectedDateKey, "saving"));
    try {
      const succeeded = await onWithdrawReturnRequest(course, selectedDateKey, userName);
      if (!succeeded) {
        setAbsenceAnnouncement("");
        return;
      }
      restoreAbsenceFocusRef.current = true;
      setAbsenceAnnouncement(
        formatAbsenceAnnouncement(course.name, selectedDateKey, "returnWithdrawn"),
      );
    } catch {
      setAbsenceAnnouncement(formatAbsenceAnnouncement(course.name, selectedDateKey, "error"));
    } finally {
      setAbsenceSaving(false);
    }
  }, [absenceSaving, course, onWithdrawReturnRequest, selectedDateKey, userName]);

  useEffect(() => {
    setAbsenceAnnouncement("");
  }, [selectedDateKey]);

  useEffect(() => {
    if (!restoreAbsenceFocusRef.current) return;
    absenceButtonRef.current?.focus();
    restoreAbsenceFocusRef.current = false;
  });

  const openSwapModal = useCallback(() => {
    setShowSwapModal(true);
  }, []);

  const closeSwapModal = useCallback(() => {
    setShowSwapModal(false);
  }, []);

  const handleSelectedDateChange = useCallback(
    (isoValue: string, date: Date) => {
      setSelectedDate(isoValue);
      onDateChange?.(date);
    },
    [onDateChange, setSelectedDate],
  );

  return (
    <article
      tabIndex={-1}
      className={`course-card${participantActionsLocked ? " course-card--inactive-participant" : ""}${showPreviewMarker ? " course-card--preview-term" : ""}${highlighted ? " course-card--today-focus" : ""}`}
      aria-labelledby={titleId}
      aria-describedby={scheduleDescId}
    >
      <span
        role="status"
        aria-live="polite"
        aria-atomic="true"
        className="visually-hidden"
      >
        {absenceAnnouncement}
      </span>
      <CourseCardDetails
        course={course}
        dates={dates}
        participantNameByRef={participantNameByRef}
        showOverbookingDetails={showOverbookingDetails}
        canManageGuestSeats={canManageGuestSeats}
        guestSeatSaving={guestSeatSaving}
        onAdjustGuestCount={onAdjustGuestCount ? handleAdjustGuestCount : undefined}
        waitlistPromoteSaving={waitlistPromoteSaving}
        onPromoteWaitlistPerson={
          onPromoteWaitlistPerson ? handlePromoteWaitlistPerson : undefined
        }
        includePastTermsInSelect={includePastTermsInSelect}
        tenantSettings={tenantSettings}
        termState={termState}
        selectedDate={selectedDate}
        onSelectedDateChange={handleSelectedDateChange}
        titleId={titleId}
        scheduleDescId={scheduleDescId}
      />
      <div className="course-card-footer">
        {excludedTermNotice && (
          <div className="course-card-footer-notice" role="status">
            <span className="muted small">{excludedTermNotice}</span>
          </div>
        )}
        {previewTermNotice && (
          <div className="course-card-footer-notice" role="status">
            <span className="muted small">{previewTermNotice}</span>
          </div>
        )}
        {inactiveNotice && !pastTermNotice && (
          <div className="course-card-footer-notice" role="status">
            <span className="muted small">{inactiveNotice}</span>
          </div>
        )}
        {termStaffFooterLines.length > 0 && (
          <details className="course-card-footer-notice term-staff-footer" open>
            <summary className="muted small term-staff-footer-summary">
              Absagen &amp; Tausche ({termStaffFooterLines.length})
            </summary>
            <div className="term-swap-movements" role="status">
              {termStaffFooterLines.map((entry) => (
                <div key={entry.key} className="muted small term-swap-movement">
                  {entry.line}
                </div>
              ))}
            </div>
          </details>
        )}
        <CourseTermActions
        course={course}
        allCourses={allCourses}
        overrides={overrides}
        userName={userName}
        selectedDate={selectedDate}
        includePastTermsInSelect={includePastTermsInSelect}
        participantActionsLocked={participantActionsLocked}
        hasNoUpcomingDates={hasNoUpcomingDates}
        termState={termState}
        absenceSaving={absenceSaving}
        absenceButtonRef={absenceButtonRef}
        showSwapModal={showSwapModal}
        notEnrolledInTermHint={notEnrolledInTermHint}
        onToggleAbsence={handleToggleAbsence}
        onWithdrawReturnRequest={() => {
          void handleWithdrawReturnRequest();
        }}
        onOpenSwapModal={openSwapModal}
        onCloseSwapModal={closeSwapModal}
        onCancelSwap={cancelSwap}
        onConfirmSwap={(targetCourseId, targetDateIso) =>
          confirmSwap(course, selectedDateKey, targetCourseId, targetDateIso, userName)
        }
        onRequestSwap={(targetCourseId, targetDateIso) =>
          requestSwap(course, selectedDateKey, targetCourseId, targetDateIso, userName)
        }
        />
      </div>
    </article>
  );
}
