import { useCallback, useEffect, useRef, useState } from "react";
import { buildCourseOccurrenceLocal } from "shared/courseStatus";
import type { Course, CourseDateOverride, CourseEnrollment, Swap, TenantSettings, User } from "shared/types";
import { weekAnchorForOccurrence } from "../lib/courseWeek";
import { isParticipantCourseWindDown } from "../lib/courseTermActions";
import {
  getWeekViewCardDates,
  preferredWeekCardDate,
  type WeekCourseRow,
} from "../lib/courseWeekOccurrences";
import { isTouchCoarseViewport, scrollIntoViewWithStickyChrome } from "../lib/scrollWithStickyChrome";
import type { TodayFocusTarget } from "../lib/weekTodayFocus";
import type { ParticipantActor } from "shared/participantActor";
import CourseCard from "./CourseCard";

export type TodayFocusRequest = TodayFocusTarget & { nonce: number };

type Props = {
  weekAnchor: Date;
  onWeekAnchorChange: (weekStart: Date) => void;
  loading: boolean;
  error: string | null;
  /** Soft error after critical path succeeded (e.g. swaps/roster). */
  deferredError?: string | null;
  rows: WeekCourseRow[];
  hiddenPastCourseCount?: number;
  courses: Course[];
  overrides: CourseDateOverride[];
  enrollments?: CourseEnrollment[];
  swaps: Swap[];
  currentUser: User;
  actor: ParticipantActor;
  participantNameByRef?: Map<string, string>;
  canSeeCourseManagement: boolean;
  tenantSettings?: TenantSettings;
  waitlistNoPromoteWithinMinutes?: number | null;
  /** One-shot focus from „Heute“ (scroll + highlight + select occurrence). */
  todayFocusRequest?: TodayFocusRequest | null;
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
  confirmSwap: (
    fromCourse: Course,
    fromDateIso: string,
    toCourseId: number,
    toDateIso: string,
    userName: string,
  ) => void;
  requestSwap: (
    fromCourse: Course,
    fromDateIso: string,
    toCourseId: number,
    toDateIso: string,
    userName: string,
  ) => void;
  cancelSwap: (swap: Swap, clickedCourseId: number, clickedDateIso: string) => void;
  canManageGuestSeats?: boolean;
  onAdjustGuestCount?: (course: Course, dateIso: string, delta: 1 | -1) => Promise<void>;
  onPromoteWaitlistPerson?: (
    course: Course,
    dateIso: string,
    participantId: string,
  ) => Promise<void>;
};

export default function CourseWeekView({
  weekAnchor,
  onWeekAnchorChange,
  loading,
  error,
  deferredError = null,
  rows,
  hiddenPastCourseCount = 0,
  courses,
  overrides,
  enrollments = [],
  swaps,
  currentUser,
  actor,
  participantNameByRef,
  canSeeCourseManagement,
  tenantSettings,
  waitlistNoPromoteWithinMinutes,
  todayFocusRequest = null,
  onToggleAbsence,
  onWithdrawReturnRequest,
  confirmSwap,
  requestSwap,
  cancelSwap,
  canManageGuestSeats = false,
  onAdjustGuestCount,
  onPromoteWaitlistPerson,
}: Props) {
  const cardHostRefs = useRef(new Map<number, HTMLDivElement>());
  const [highlightedCourseId, setHighlightedCourseId] = useState<number | null>(null);

  const handleDateChange = useCallback(
    (date: Date) => {
      const nextAnchor = weekAnchorForOccurrence(date, weekAnchor);
      if (nextAnchor.getTime() !== weekAnchor.getTime()) {
        onWeekAnchorChange(nextAnchor);
      }
    },
    [weekAnchor, onWeekAnchorChange],
  );

  useEffect(() => {
    if (!todayFocusRequest) return;
    const host = cardHostRefs.current.get(todayFocusRequest.courseId);
    if (!host) return;

    scrollIntoViewWithStickyChrome(host);
    const card = host.querySelector<HTMLElement>(".course-card");
    if (!isTouchCoarseViewport()) {
      card?.focus({ preventScroll: true });
    }
    setHighlightedCourseId(todayFocusRequest.courseId);

    const clearHighlight = window.setTimeout(() => {
      setHighlightedCourseId((current) =>
        current === todayFocusRequest.courseId ? null : current,
      );
    }, 1600);
    return () => window.clearTimeout(clearHighlight);
  }, [todayFocusRequest]);

  if (loading) {
    return (
      <div className="course-week-view" role="status" aria-live="polite">
        Kurse werden geladen…
      </div>
    );
  }

  if (error) {
    return (
      <div className="course-week-view" role="alert">
        {error}
      </div>
    );
  }

  if (rows.length === 0) {
    return (
      <div className="course-week-view muted" role="status" style={{ textAlign: "center", padding: "2rem" }}>
        {deferredError && (
          <p className="muted" role="status" aria-live="polite" style={{ marginBottom: "0.75rem" }}>
            {deferredError}
          </p>
        )}
        In dieser Kalenderwoche sind keine Termine sichtbar.
      </div>
    );
  }

  return (
    <div className="course-week-view" role="region" aria-label="Wochenansicht">
      {deferredError && (
        <p className="muted" role="status" aria-live="polite">
          {deferredError}
        </p>
      )}
      {hiddenPastCourseCount > 0 && (
        <p className="course-week-view-faded-hint muted" role="status">
          {hiddenPastCourseCount} weitere
          {hiddenPastCourseCount === 1 ? "r Kurs" : " Kurse"} in dieser Woche
          {hiddenPastCourseCount === 1 ? " ist" : " sind"} bereits abgelaufen und nicht mehr im Nachlauf.
        </p>
      )}
      <div className="grid">
        {rows.map(({ course, occurrences, cardDateIsos }) => {
          const cardDates = getWeekViewCardDates(
            course,
            weekAnchor,
            tenantSettings,
            undefined,
            cardDateIsos,
          );
          const focusDate =
            todayFocusRequest?.courseId === course.id
              ? buildCourseOccurrenceLocal(todayFocusRequest.dateIso, course.time)
              : null;
          const initialSelectedDate =
            focusDate ?? preferredWeekCardDate(course, weekAnchor, undefined, occurrences);

          return (
            <div
              key={`${course.id}-${weekAnchor.getTime()}`}
              ref={(node) => {
                if (node) cardHostRefs.current.set(course.id, node);
                else cardHostRefs.current.delete(course.id);
              }}
            >
              <CourseCard
                course={course}
                allCourses={courses}
                currentUser={currentUser}
                actor={actor}
                participantNameByRef={participantNameByRef}
                showOverbookingDetails={canSeeCourseManagement}
                canManageGuestSeats={canManageGuestSeats}
                onAdjustGuestCount={onAdjustGuestCount}
                onPromoteWaitlistPerson={onPromoteWaitlistPerson}
                dates={cardDates}
                overrides={overrides}
                enrollments={enrollments}
                swaps={swaps}
                participantActionsLocked={
                  !canSeeCourseManagement &&
                  isParticipantCourseWindDown(course, tenantSettings)
                }
                tenantSettings={tenantSettings}
                waitlistNoPromoteWithinMinutes={waitlistNoPromoteWithinMinutes}
                initialSelectedDate={initialSelectedDate}
                highlighted={highlightedCourseId === course.id}
                includePastTermsInSelect
                onDateChange={handleDateChange}
                onToggleAbsence={onToggleAbsence}
                onWithdrawReturnRequest={onWithdrawReturnRequest}
                confirmSwap={confirmSwap}
                requestSwap={requestSwap}
                cancelSwap={cancelSwap}
              />
            </div>
          );
        })}
      </div>
    </div>
  );
}
