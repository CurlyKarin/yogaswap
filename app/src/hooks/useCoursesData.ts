import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Course,
  CourseDateOverride,
  CourseEnrollment,
  Swap,
  User,
  Tenant,
  UserTenantMembership,
  DEFAULT_TENANT_ID,
} from "shared/types";
import { isActorOnCourseStem } from "shared/courseEnrollment";
import { resolveActorParticipantRef } from "shared/participantActor";
import { canSeeCourse, canManageParticipants, canShowParticipantCourseCard, isActiveCourseForWeekView } from "shared/permissions";
import { getCourses } from "../api/courses";
import { getCourseEnrollments } from "../api/courseEnrollments";
import { getOverrides } from "../api/overrides";
import { getSwaps, getSwapsByStatus } from "../api/swaps";
import { getParticipantRoster, type ParticipantRosterEntry } from "../api/participants";
import { getCourseDates } from "../lib/dates";
import { canShowCourseInPastWeek, computeEarliestWeekAnchor } from "../lib/courseTermActions";
import { computeLatestWeekAnchor } from "../lib/weekViewPreview";
import { collectWeekOccurrences, type WeekCourseRow } from "../lib/courseWeekOccurrences";
import {
  actorMatchesInstructorList,
  hasStemOrInstructorInvolvement,
  isPersonallyInvolvedInCourse,
  narrowWeekOccurrencesForOnlyMyCourses,
  personalSwapDateIsosForCourse,
} from "../lib/weekMyCoursesFilter";
import {
  buildParticipantNameByRefMap,
  resolveActorFromMembership,
} from "../lib/participants";
import { useCourseSwaps } from "../components/useCourseSwaps";

const WEEKDAY_ORDER: Record<string, number> = {
  Mon: 1,
  Monday: 1,
  Tue: 2,
  Tuesday: 2,
  Wed: 3,
  Wednesday: 3,
  Thu: 4,
  Thursday: 4,
  Fri: 5,
  Friday: 5,
  Sat: 6,
  Saturday: 6,
  Sun: 7,
  Sunday: 7,
};

function sortCoursesForDisplay(a: Course, b: Course): number {
  const weekdayA = WEEKDAY_ORDER[a.weekday] ?? 99;
  const weekdayB = WEEKDAY_ORDER[b.weekday] ?? 99;
  if (weekdayA !== weekdayB) return weekdayA - weekdayB;
  if (a.time !== b.time) return a.time.localeCompare(b.time);
  return a.id - b.id;
}

function dedupeSwaps(values: Swap[]): Swap[] {
  const seen = new Set<string>();
  const result: Swap[] = [];
  for (const swap of values) {
    const key = `${swap.participantId}#${swap.fromCourseId}#${swap.fromDate}#${swap.toCourseId}#${swap.toDate}#${swap.status}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(swap);
  }
  return result;
}

type Options = {
  currentUser: User;
  tenant?: Tenant;
  membership?: UserTenantMembership;
  forceParticipantView?: boolean;
  weekAnchor: Date;
  /** When true, week rows are limited to courses with personal involvement. */
  onlyMyCourses?: boolean;
  waitlistNoPromoteWithinMinutes?: number | null;
};

export function useCoursesData({
  currentUser,
  tenant,
  membership,
  forceParticipantView = false,
  weekAnchor,
  onlyMyCourses = false,
  waitlistNoPromoteWithinMinutes,
}: Options) {
  const [swaps, setSwaps] = useState<Swap[]>([]);
  const [overrides, setOverrides] = useState<CourseDateOverride[]>([]);
  const [enrollments, setEnrollments] = useState<CourseEnrollment[]>([]);
  const [courses, setCourses] = useState<Course[]>([]);
  const [participantRoster, setParticipantRoster] = useState<ParticipantRosterEntry[]>([]);
  const [loading, setLoading] = useState(true);
  /** Soft-Refresh (#399): Daten neu laden, ohne die Liste durch loading zu leeren. */
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** Phase-2-Fehler (#372): Kurse bleiben sichtbar, Tausch/Roster fehlen. */
  const [deferredError, setDeferredError] = useState<string | null>(null);
  const fetchGenerationRef = useRef(0);

  const effectiveMembership = useMemo<UserTenantMembership | undefined>(() => {
    if (!membership) return undefined;
    if (!forceParticipantView) return membership;
    // Vertretung: Subject ist currentUser.nickname — Admin-participantId nicht übernehmen.
    return {
      tenantId: membership.tenantId,
      role: "participant",
      userId: currentUser.nickname,
    };
  }, [membership, forceParticipantView, currentUser.nickname]);

  const membershipForPermissions = useMemo<UserTenantMembership>(() => {
    if (effectiveMembership) return effectiveMembership;
    return {
      userId: currentUser.nickname,
      tenantId: tenant?.tenantId ?? DEFAULT_TENANT_ID,
      role: currentUser.role,
    };
  }, [effectiveMembership, tenant?.tenantId, currentUser.nickname, currentUser.role]);

  const resolvedRole = effectiveMembership?.role ?? currentUser.role;
  const canSeeCourseManagement = resolvedRole === "admin" || resolvedRole === "instructor";

  // Subject = effectiveUser (Vertretung: vertretene Person), nicht getActorUserId (Admin).
  const actor = useMemo(
    () => resolveActorFromMembership(currentUser.nickname, effectiveMembership, participantRoster),
    [currentUser.nickname, effectiveMembership, participantRoster],
  );
  /** Extra aliases for course.instructors match (membership.userId may differ from nickname). #406 */
  const instructorMatchAliases = useMemo(
    () => [effectiveMembership?.userId, effectiveMembership?.participantId],
    [effectiveMembership?.userId, effectiveMembership?.participantId],
  );
  const actorRef = useMemo(() => resolveActorParticipantRef(actor), [actor]);
  const participantNameByRef = useMemo(
    () => buildParticipantNameByRefMap(participantRoster),
    [participantRoster],
  );

  const todayIso = useMemo(() => {
    const now = new Date();
    const year = now.getFullYear();
    const month = String(now.getMonth() + 1).padStart(2, "0");
    const day = String(now.getDate()).padStart(2, "0");
    return `${year}-${month}-${day}`;
  }, []);

  const courseContext = useCallback(
    (course: Course) => ({
      isTaughtByUser: actorMatchesInstructorList(
        course.instructors,
        actor,
        instructorMatchAliases,
      ),
      isBookedByUser: isActorOnCourseStem(course, enrollments, actor, todayIso),
    }),
    [actor, enrollments, todayIso, instructorMatchAliases],
  );

  const fetchData = useCallback(async (options?: { soft?: boolean }) => {
    const soft = options?.soft === true;
    const generation = ++fetchGenerationRef.current;
    const isCurrent = () => generation === fetchGenerationRef.current;

    try {
      if (soft) {
        setRefreshing(true);
      } else {
        setLoading(true);
      }
      setDeferredError(null);

      // Phase 1 (#328): kritischer Pfad — UI kann mit Kursen/Occupancy rendern.
      const [courseData, overrideData, enrollmentData] = await Promise.all([
        getCourses(),
        getOverrides(),
        getCourseEnrollments(),
      ]);
      if (!isCurrent()) return;
      setCourses(courseData.sort(sortCoursesForDisplay));
      setOverrides(Array.isArray(overrideData) ? overrideData : []);
      setEnrollments(Array.isArray(enrollmentData) ? enrollmentData : []);
      setError(null);
      // #372: Bei onlyMyCourses hängen Zeilen an Swaps — Loading bis Phase 2, kein leerer Flash.
      // Soft-Refresh (#399): loading bleibt false — bestehende Kacheln stehen.
      if (!soft && !onlyMyCourses) {
        setLoading(false);
      }
    } catch (err) {
      console.error("Error in useCoursesData (critical path):", err);
      if (!isCurrent()) return;
      setError("Failed to load data");
      if (!soft) {
        setSwaps([]);
        setEnrollments([]);
        setParticipantRoster([]);
      }
      setDeferredError(null);
      setLoading(false);
      setRefreshing(false);
      return;
    }

    // Phase 2 (#328): Swaps staffeln + Roster — nicht im gleichen Burst wie Phase 1.
    try {
      let swapsData: Swap[] = [];
      if (canSeeCourseManagement) {
        const pending = await getSwapsByStatus("pending");
        const active = await getSwapsByStatus("active");
        swapsData = dedupeSwaps([...pending, ...active]);
      } else {
        swapsData = await getSwaps(actorRef);
      }
      const rosterData = await getParticipantRoster().catch(() => []);
      if (!isCurrent()) return;
      setSwaps(swapsData);
      setParticipantRoster(rosterData);
      setDeferredError(null);
    } catch (err) {
      console.error("Error in useCoursesData (deferred path):", err);
      if (!isCurrent()) return;
      setSwaps([]);
      setParticipantRoster([]);
      setDeferredError("Tauschdaten konnten nicht geladen werden.");
    } finally {
      if (isCurrent()) {
        setLoading(false);
        setRefreshing(false);
      }
    }
  }, [canSeeCourseManagement, actorRef, onlyMyCourses]);

  const softRefresh = useCallback(() => fetchData({ soft: true }), [fetchData]);

  useEffect(() => {
    fetchData();
  }, [fetchData]);

  const swapHandlers = useCourseSwaps(
    courses,
    overrides,
    setOverrides,
    swaps,
    setSwaps,
    currentUser,
    actor,
    fetchData,
    tenant?.settings,
    enrollments,
    waitlistNoPromoteWithinMinutes,
  );

  const visibleCourses = useMemo(() => {
    return courses.filter((course) =>
      canSeeCourse(membershipForPermissions, tenant?.settings, course, courseContext(course)),
    );
  }, [courses, membershipForPermissions, tenant?.settings, courseContext]);

  /** Wochenansicht (#336): draft/inactive ausblenden — Verwaltung bleibt in der Kursliste. */
  const weekVisibleCourses = useMemo(
    () => visibleCourses.filter(isActiveCourseForWeekView),
    [visibleCourses],
  );

  const weekCourseRows = useMemo((): { rows: WeekCourseRow[]; hiddenPastCourses: number } => {
    const rows: WeekCourseRow[] = [];
    let hiddenPastCourses = 0;
    for (const course of weekVisibleCourses) {
      const occurrences = collectWeekOccurrences(course, weekAnchor, tenant?.settings);
      if (occurrences.length === 0) continue;

      if (!canShowCourseInPastWeek(course, weekAnchor, tenant?.settings)) {
        hiddenPastCourses += 1;
        continue;
      }

      if (!canSeeCourseManagement) {
        const hasUpcoming = getCourseDates(course).length > 0;
        const show = canShowParticipantCourseCard(membershipForPermissions, tenant?.settings, course, {
          ...courseContext(course),
          hasVisibleCourseDates: hasUpcoming || occurrences.length > 0,
        });
        if (!show) continue;
      }

      if (
        onlyMyCourses &&
        !isPersonallyInvolvedInCourse(
          course,
          actor,
          swaps,
          enrollments,
          instructorMatchAliases,
        )
      ) {
        continue;
      }

      let weekOccurrences = occurrences;
      let cardDateIsos: string[] | undefined;
      if (
        onlyMyCourses &&
        !hasStemOrInstructorInvolvement(
          course,
          actor,
          enrollments,
          todayIso,
          instructorMatchAliases,
        )
      ) {
        weekOccurrences = narrowWeekOccurrencesForOnlyMyCourses(
          course,
          occurrences,
          actor,
          swaps,
          enrollments,
          instructorMatchAliases,
        );
        if (weekOccurrences.length === 0) continue;
        cardDateIsos = Array.from(personalSwapDateIsosForCourse(course.id, actor, swaps)).sort(
          (a, b) => a.localeCompare(b),
        );
      }

      rows.push({
        course,
        occurrences: weekOccurrences,
        ...(cardDateIsos ? { cardDateIsos } : {}),
      });
    }
    return {
      rows: rows.sort((a, b) => sortCoursesForDisplay(a.course, b.course)),
      hiddenPastCourses,
    };
  }, [
    weekVisibleCourses,
    weekAnchor,
    canSeeCourseManagement,
    membershipForPermissions,
    tenant?.settings,
    courseContext,
    onlyMyCourses,
    actor,
    swaps,
    enrollments,
    instructorMatchAliases,
    todayIso,
  ]);

  const earliestWeekAnchor = useMemo(
    () => computeEarliestWeekAnchor(weekVisibleCourses, tenant?.settings),
    [weekVisibleCourses, tenant?.settings],
  );

  const latestWeekAnchor = useMemo(
    () => computeLatestWeekAnchor(weekVisibleCourses, tenant?.settings),
    [weekVisibleCourses, tenant?.settings],
  );

  return {
    loading,
    refreshing,
    error,
    deferredError,
    fetchData,
    softRefresh,
    courses,
    overrides: swapHandlers.overrides,
    enrollments,
    swaps,
    participantRoster,
    visibleCourses,
    weekCourseRows: weekCourseRows.rows,
    hiddenPastCourseCount: weekCourseRows.hiddenPastCourses,
    earliestWeekAnchor,
    latestWeekAnchor,
    canSeeCourseManagement,
    membershipForPermissions,
    confirmSwap: swapHandlers.confirmSwap,
    requestSwap: swapHandlers.requestSwap,
    cancelSwap: swapHandlers.cancelSwap,
    onToggleAbsence: swapHandlers.onToggleAbsence,
    withdrawReturnRequest: swapHandlers.withdrawReturnRequest,
    adjustGuestCount: swapHandlers.adjustGuestCount,
    promoteWaitlistPerson: swapHandlers.promoteWaitlistPerson,
    canManageGuestSeats: canManageParticipants(membershipForPermissions, tenant?.settings),
    actor,
    actorRef,
    participantNameByRef,
  };
}
