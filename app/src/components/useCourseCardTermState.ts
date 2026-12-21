import { useEffect, useMemo, useState } from "react";
import type { Course, CourseDateOverride, CourseEnrollment, Swap, TenantSettings } from "shared/types";
import {
  includesParticipantRef,
  matchesSwapParticipant,
  resolveActorParticipantRef,
  type ParticipantActor,
} from "shared/participantActor";
import {
  buildCourseOccurrenceLocal,
  getInactiveGraceLastDayIso,
  isCourseInInactiveGracePeriod,
  isWithinPostCourseEndGrace,
  isOccurrenceInPast,
  lastScheduledOccurrenceIso,
  looksLikeAutomaticallyInactive,
} from "shared/courseStatus";
import { resolveSwapWindow } from "shared/tenantSettings";
import {
  canCancelSwap,
  canCreateSwapFromOrigin,
  hasEffectiveCancellation,
  isRegularCancellation,
  isShortNoticeCancelled,
  isWithinCancellationSwapCutoff,
  resolveCancellationSwapCutoffMinutes,
} from "shared/cancellationSwapCutoff";
import { isCancellationReturnRequest } from "shared/cancellationReturnRequest";
import { resolveEffectiveTermOccupancy, resolveStemForDate } from "shared/courseEnrollment";
import { getAvailableDates, getWaitlistDates, toDateKey } from "../lib/dates";
import { resolveInactiveParticipantNotice, resolvePastTermNotice, PREVIEW_TERM_NOTICE } from "../lib/courseCardLabels";
import { canRequestSwapFromPastCancelledOrigin, isTermInParticipantSwapGrace } from "../lib/courseTermActions";
import { formatSwapStatusLine } from "../lib/courseTermActionLabels";
import { isExcludedCourseDate } from "../lib/courseWeekOccurrences";
import { isWeekViewPreviewTerm } from "../lib/weekViewPreview";
import type { SwapSettings } from "../types";

export type AbsenceToggleOutcome = "cancelled" | "shortNoticeCancelled" | "undo";

function sameDayUTC(a: Date, b: Date) {
  return (
    a.getUTCFullYear() === b.getUTCFullYear() &&
    a.getUTCMonth() === b.getUTCMonth() &&
    a.getUTCDate() === b.getUTCDate()
  );
}

export type UseCourseCardTermStateParams = {
  course: Course;
  allCourses: Course[];
  actor: ParticipantActor;
  dates: Date[];
  overrides: CourseDateOverride[];
  enrollments?: CourseEnrollment[];
  swaps: Swap[];
  participantActionsLocked?: boolean;
  tenantSettings?: TenantSettings;
  /** Persönlicher Wartelisten-Puffer (#438) für Zieltermin-Filter. */
  waitlistNoPromoteWithinMinutes?: number | null;
  initialSelectedDate?: Date;
  includePastTermsInSelect?: boolean;
};

export function useCourseCardTermState({
  course,
  allCourses,
  actor,
  dates,
  overrides,
  enrollments = [],
  swaps,
  participantActionsLocked = false,
  tenantSettings,
  waitlistNoPromoteWithinMinutes,
  initialSelectedDate,
  includePastTermsInSelect = false,
}: UseCourseCardTermStateParams) {
  const swapWindow: SwapSettings = useMemo(
    () => resolveSwapWindow(tenantSettings),
    [tenantSettings],
  );

  const [selectedDate, setSelectedDate] = useState<string>(
    () => (initialSelectedDate ?? dates[0])?.toISOString() || "",
  );

  const actorRef = resolveActorParticipantRef(actor);
  const userName = actorRef;
  const selectedDateKey = toDateKey(new Date(selectedDate));

  const override = useMemo(
    () =>
      overrides.find((o) =>
        o.courseId === course.id && sameDayUTC(new Date(o.date), new Date(selectedDate)),
      ),
    [overrides, course.id, selectedDate],
  );

  const lastActualOccurrenceIso = useMemo(
    () => lastScheduledOccurrenceIso({ dates: course.dates }),
    [course.dates],
  );
  const inPostEndGrace = isWithinPostCourseEndGrace(course, tenantSettings);

  const hasNoUpcomingDates = dates.length === 0;
  /** Im Nachlauf letzter Termin: Override; sonst Zukunftstermin-Override; nach Frist: Stamm. */
  const useTermScopedParticipantState =
    !hasNoUpcomingDates ||
    (hasNoUpcomingDates && inPostEndGrace && lastActualOccurrenceIso != null);
  const stemForSelectedDate = resolveStemForDate(course, enrollments, selectedDateKey);
  const effectiveTerm = useTermScopedParticipantState
    ? resolveEffectiveTermOccupancy(course, override, enrollments, selectedDateKey)
    : null;
  const participants = effectiveTerm?.participants ?? course.participants;
  // Chip-Markierung „getauscht“ nur aus dem Override-Feld, nicht aus Legacy-Ableitung.
  const swapped = useTermScopedParticipantState ? (override?.swapped ?? []) : [];
  const shortNotice = useTermScopedParticipantState
    ? (override?.shortNoticeCancellations ?? [])
    : [];
  const waitlist = useTermScopedParticipantState ? (override?.waitlist ?? []) : [];
  const cancelledParticipants = useTermScopedParticipantState
    ? (override?.cancelledParticipants ?? [])
    : [];
  const guestCount = useTermScopedParticipantState ? (override?.anonymousTrialCount ?? 0) : 0;

  const userNameLower = actorRef.toLowerCase();
  const isParticipant = includesParticipantRef(participants, actor);
  // #384: Stamm immer über stemOn / Enrollments (Cache nur Fallback ohne Segmente).
  const originallyParticipant = includesParticipantRef(stemForSelectedDate, actor);
  const isShortNotice = isShortNoticeCancelled(override, userName);
  const hasCancelled = hasEffectiveCancellation(
    originallyParticipant,
    override,
    participants,
    userName,
  );
  const cutoffMinutes = resolveCancellationSwapCutoffMinutes(tenantSettings);
  const originInCutoff = isWithinCancellationSwapCutoff(
    selectedDateKey,
    course.time,
    cutoffMinutes,
  );
  const hasActiveOriginSwapWithPastTarget = swaps.some((s) => {
    if (
      !matchesSwapParticipant(s, actor) ||
      s.status !== "active" ||
      s.fromCourseId !== course.id ||
      s.fromDate !== selectedDateKey
    ) {
      return false;
    }
    const targetTime = allCourses.find((entry) => entry.id === s.toCourseId)?.time ?? "";
    return isOccurrenceInPast(s.toDate, targetTime);
  });
  const canSwapFromOrigin =
    (originallyParticipant || hasCancelled) &&
    !hasActiveOriginSwapWithPastTarget &&
    canCreateSwapFromOrigin({
      isoDate: selectedDateKey,
      courseTime: course.time,
      tenantSettings,
      override,
      userName,
      participants,
      originallyParticipant,
    });
  const hasActiveSwapFromOrigin = swaps.some(
    (s) =>
      matchesSwapParticipant(s, actor) &&
      s.status === "active" &&
      s.fromCourseId === course.id &&
      s.fromDate === selectedDateKey,
  );
  const hasRegularCancellation = isRegularCancellation(
    originallyParticipant,
    override,
    participants,
    userName,
  );
  const canUndoRegularAbsence =
    hasCancelled && !isShortNotice && !isParticipant && !hasActiveOriginSwapWithPastTarget;
  const hasCancellationReturnRequest = isCancellationReturnRequest(
    userName,
    cancelledParticipants,
    waitlist,
  );

  const pendingSwapsFromOrigin = useMemo(
    () =>
      swaps.filter(
        (s) =>
          matchesSwapParticipant(s, actor) &&
          s.fromCourseId === course.id &&
          s.fromDate === selectedDateKey &&
          s.status === "pending",
      ),
    [swaps, actor, course.id, selectedDateKey],
  );

  const existingPendingTargetCourseIds = useMemo(
    () => new Set(pendingSwapsFromOrigin.map((swap) => swap.toCourseId)),
    [pendingSwapsFromOrigin],
  );

  const availableSwapDates = useMemo(
    () =>
      getAvailableDates(
        allCourses,
        overrides,
        actor,
        swapWindow,
        new Date(selectedDate),
        undefined,
        tenantSettings,
        enrollments,
        course,
      )
        .filter((option) => !existingPendingTargetCourseIds.has(option.course.id))
        .sort((a, b) => a.date.getTime() - b.date.getTime()),
    [allCourses, overrides, enrollments, actor, selectedDate, existingPendingTargetCourseIds, swapWindow, tenantSettings, course],
  );

  const waitlistDates = useMemo(
    () =>
      getWaitlistDates(
        allCourses,
        overrides,
        actor,
        swapWindow,
        new Date(selectedDate),
        undefined,
        tenantSettings,
        enrollments,
        course,
        waitlistNoPromoteWithinMinutes,
      )
        .filter((option) => !existingPendingTargetCourseIds.has(option.course.id))
        .sort((a, b) => a.date.getTime() - b.date.getTime()),
    [
      allCourses,
      overrides,
      enrollments,
      actor,
      selectedDate,
      existingPendingTargetCourseIds,
      swapWindow,
      tenantSettings,
      course,
      waitlistNoPromoteWithinMinutes,
    ],
  );

  const swapForThisTerm = useMemo(
    () =>
      swaps.find(
        (s) =>
          matchesSwapParticipant(s, actor) &&
          ((s.fromCourseId === course.id && s.fromDate === selectedDateKey) ||
            (s.toCourseId === course.id && s.toDate === selectedDateKey)),
      ),
    [swaps, actor, course.id, selectedDateKey],
  );

  const allSwapsForThisTerm = useMemo(
    () =>
      swaps.filter(
        (s) =>
          (s.fromCourseId === course.id && s.fromDate === selectedDateKey && matchesSwapParticipant(s, actor)) ||
          (s.toCourseId === course.id && s.toDate === selectedDateKey && matchesSwapParticipant(s, actor)),
      ),
    [swaps, actor, course.id, selectedDateKey],
  );

  const swapForWaitlist = useMemo(
    () =>
      swaps.find(
        (s) =>
          matchesSwapParticipant(s, actor) &&
          s.toCourseId === course.id &&
          s.toDate === selectedDateKey &&
          s.status === "pending",
      ),
    [swaps, actor, course.id, selectedDateKey],
  );

  const pendingCount = pendingSwapsFromOrigin.length;
  const hasPendingRequestsFromOrigin = pendingCount > 0;

  const hasUpcomingDates = dates.length > 0;
  const courseStatus = course.status ?? "active";
  const isInactiveCourse = courseStatus === "inactive";
  const inInactiveGrace =
    isInactiveCourse && isCourseInInactiveGracePeriod(course, tenantSettings);
  const graceLastIso =
    inPostEndGrace || inInactiveGrace
      ? getInactiveGraceLastDayIso(course, tenantSettings)
      : undefined;
  const lastOccurrenceDate =
    lastActualOccurrenceIso != null
      ? buildCourseOccurrenceLocal(lastActualOccurrenceIso, course.time)
      : null;
  const showLastTermInSelect =
    hasNoUpcomingDates && lastOccurrenceDate != null && inPostEndGrace;
  const showLastTermMarkerInSelect =
    lastActualOccurrenceIso != null &&
    (showLastTermInSelect ||
      (includePastTermsInSelect &&
        isTermInParticipantSwapGrace(lastActualOccurrenceIso, course, tenantSettings)));
  const showAutoInactiveBadge =
    participantActionsLocked && looksLikeAutomaticallyInactive(course, hasUpcomingDates);
  const userSwapsOnCourse = useMemo(
    () =>
      swaps.filter(
        (s) =>
          matchesSwapParticipant(s, actor) &&
          (s.fromCourseId === course.id || s.toCourseId === course.id),
      ),
    [swaps, actor, course.id],
  );
  const cancellableUserSwapsOnCourse = useMemo(
    () => userSwapsOnCourse.filter((swap) => canCancelSwap(swap, allCourses)),
    [userSwapsOnCourse, allCourses],
  );
  const isPastOccurrence = isOccurrenceInPast(selectedDateKey, course.time);
  const isSelectedTermExcluded = isExcludedCourseDate(course, selectedDateKey);
  const isSelectedTermPreview = isWeekViewPreviewTerm(
    course,
    selectedDateKey,
    tenantSettings,
  );
  const termInSwapGrace = isTermInParticipantSwapGrace(selectedDateKey, course, tenantSettings);
  const showPastGraceMarker =
    (includePastTermsInSelect || participantActionsLocked) &&
    isPastOccurrence &&
    !isSelectedTermExcluded &&
    !isSelectedTermPreview &&
    termInSwapGrace;
  const showCutoffMarker =
    includePastTermsInSelect &&
    !isPastOccurrence &&
    !isSelectedTermExcluded &&
    !isSelectedTermPreview &&
    originInCutoff;
  const showExcludedTermMarker = includePastTermsInSelect && isSelectedTermExcluded;
  const showPreviewMarker = includePastTermsInSelect && isSelectedTermPreview;
  const canUseFullTermActions =
    !participantActionsLocked &&
    !isSelectedTermPreview &&
    hasUpcomingDates &&
    (isParticipant || originallyParticipant) &&
    !isPastOccurrence &&
    !isSelectedTermExcluded;
  const canRequestPastRcSwap =
    !isSelectedTermPreview &&
    canRequestSwapFromPastCancelledOrigin({
      isoDate: selectedDateKey,
      courseTime: course.time,
      course,
      tenantSettings,
      override,
      userName,
      participants,
      originallyParticipant,
    });
  const canSwapFromPastCancelled = swapForThisTerm == null && canRequestPastRcSwap;
  const canRequestMorePastRcSwaps =
    canRequestPastRcSwap &&
    hasPendingRequestsFromOrigin &&
    canCreateSwapFromOrigin({
      isoDate: selectedDateKey,
      courseTime: course.time,
      tenantSettings,
      override,
      userName,
      participants,
      originallyParticipant,
    });
  const swapForThisTermCancellable =
    swapForThisTerm != null && canCancelSwap(swapForThisTerm, allCourses);
  const showPastTermSwapActions =
    !isSelectedTermExcluded &&
    !isSelectedTermPreview &&
    isPastOccurrence &&
    (isParticipant || originallyParticipant || hasCancelled) &&
    (swapForThisTermCancellable || canSwapFromPastCancelled || canRequestMorePastRcSwaps);
  const excludedTermNotice = showExcludedTermMarker
    ? "Dieser Termin entfällt — vom Studio abgesagt."
    : null;
  const previewTermNotice = showPreviewMarker ? PREVIEW_TERM_NOTICE : null;

  const isAutomaticallyInactive =
    isInactiveCourse && looksLikeAutomaticallyInactive(course, hasUpcomingDates);
  const pastTermNotice =
    isPastOccurrence && !isSelectedTermExcluded
      ? resolvePastTermNotice({
          inSwapGrace: termInSwapGrace,
          hasRegularCancellation,
          hasShortNoticeCancellation: isShortNotice,
          hasPendingSwapFromOrigin: hasPendingRequestsFromOrigin,
          hasActiveSwapFromOrigin,
          canRequestAlternativeTerm: canRequestPastRcSwap && !hasPendingRequestsFromOrigin,
        })
      : null;
  const inactiveNotice =
    participantActionsLocked && !pastTermNotice && !isPastOccurrence
      ? resolveInactiveParticipantNotice({ isAutomaticallyInactive })
      : null;

  useEffect(() => {
    if (includePastTermsInSelect) return;
    if (showLastTermInSelect && lastOccurrenceDate) {
      setSelectedDate(lastOccurrenceDate.toISOString());
    }
  }, [includePastTermsInSelect, showLastTermInSelect, lastActualOccurrenceIso, course.time, lastOccurrenceDate]);

  const initialSelectedTime = initialSelectedDate?.getTime();
  useEffect(() => {
    if (initialSelectedTime == null) return;
    setSelectedDate(new Date(initialSelectedTime).toISOString());
  }, [initialSelectedTime]);

  const termSelectDisabled = hasNoUpcomingDates && !showLastTermInSelect;

  const swapStatusLines = useMemo(
    () =>
      allSwapsForThisTerm.map((swap) => formatSwapStatusLine(swap, course.id, allCourses)),
    [allSwapsForThisTerm, course.id, allCourses],
  );

  const showCutoffHint =
    canUseFullTermActions &&
    !swapForThisTerm &&
    originInCutoff &&
    (originallyParticipant || hasCancelled) &&
    !canSwapFromOrigin;

  const cutoffStatusLabel = showCutoffHint
    ? `Weniger als ${cutoffMinutes} Minuten vor Termin, kein Tausch mehr möglich`
    : undefined;

  const swapStatusExtras = swapStatusLines.length > 0 ? swapStatusLines : undefined;
  const cutoffExtras = cutoffStatusLabel ? [cutoffStatusLabel] : undefined;
  const termActionExtras = [...(swapStatusExtras ?? []), ...(cutoffExtras ?? [])];

  const swapPendingAbsenceAction = useMemo((): {
    action: string;
    outcome: AbsenceToggleOutcome;
  } | null => {
    if (swapForThisTerm?.status === "pending" && originallyParticipant) {
      return {
        action: hasCancelled ? "Absage zurücknehmen" : "Termin absagen",
        outcome: hasCancelled ? "undo" : "cancelled",
      };
    }
    return null;
  }, [swapForThisTerm, originallyParticipant, hasCancelled]);

  const primaryAbsenceAction = useMemo((): {
    action: string;
    outcome: AbsenceToggleOutcome;
  } | null => {
    if (isShortNotice) {
      return { action: "Absage zurücknehmen", outcome: "undo" };
    }
    if (isParticipant) {
      return {
        action: "Termin absagen",
        outcome: originInCutoff ? "shortNoticeCancelled" : "cancelled",
      };
    }
    if (canUndoRegularAbsence) {
      return { action: "Absage zurücknehmen", outcome: "undo" };
    }
    return null;
  }, [isShortNotice, isParticipant, canUndoRegularAbsence, originInCutoff]);

  const swapModalTitle = hasCancelled ? "Anderen Termin wählen" : "Tauschanfrage starten";

  return {
    swapWindow,
    selectedDate,
    setSelectedDate,
    selectedDateKey,
    override,
    participants,
    swapped,
    shortNotice,
    waitlist,
    cancelledParticipants,
    guestCount,
    userName,
    userNameLower,
    actorRef,
    actor,
    isParticipant,
    originallyParticipant,
    isShortNotice,
    hasCancelled,
    cutoffMinutes,
    originInCutoff,
    canSwapFromOrigin,
    canUndoRegularAbsence,
    hasCancellationReturnRequest,
    pendingSwapsFromOrigin,
    pendingCount,
    hasPendingRequestsFromOrigin,
    availableSwapDates,
    waitlistDates,
    swapForThisTerm,
    allSwapsForThisTerm,
    swapForWaitlist,
    hasNoUpcomingDates,
    hasUpcomingDates,
    inPostEndGrace,
    useTermScopedParticipantState,
    showLastTermInSelect,
    showLastTermMarkerInSelect,
    lastActualOccurrenceIso,
    lastOccurrenceDate,
    showAutoInactiveBadge,
    graceLastIso,
    userSwapsOnCourse,
    cancellableUserSwapsOnCourse,
    isPastOccurrence,
    isSelectedTermExcluded,
    isSelectedTermPreview,
    showPastGraceMarker,
    showCutoffMarker,
    showExcludedTermMarker,
    showPreviewMarker,
    canUseFullTermActions,
    canSwapFromPastCancelled,
    canRequestMorePastRcSwaps,
    swapForThisTermCancellable,
    showPastTermSwapActions,
    excludedTermNotice,
    previewTermNotice,
    inactiveNotice,
    pastTermNotice,
    termSelectDisabled,
    swapStatusLines,
    showCutoffHint,
    cutoffStatusLabel,
    termActionExtras,
    swapPendingAbsenceAction,
    primaryAbsenceAction,
    swapModalTitle,
  };
}

export type CourseCardTermState = ReturnType<typeof useCourseCardTermState>;
