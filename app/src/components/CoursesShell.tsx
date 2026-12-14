import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ChevronLeft, ChevronRight, RefreshCw, User as UserIcon } from "lucide-react";
import CourseList from "./CourseList";
import CourseWeekView from "./CourseWeekView";
import { User, Tenant, UserTenantMembership, DEFAULT_TENANT_ID } from "shared/types";
import { addWeeks, formatWeekNavLabel, startOfWeekMonday } from "../lib/courseWeek";
import {
  buildWeekAnchorStorageKey,
  clampWeekAnchor,
  readStoredWeekAnchor,
  resolveInitialWeekAnchor,
  writeStoredWeekAnchor,
} from "../lib/weekNavPersistence";
import { resolveMyCoursesToggle } from "../lib/weekMyCoursesFilter";
import { pickTodayFocusTarget } from "../lib/weekTodayFocus";
import { getActorUserId } from "../api/delegation";
import { useCoursesData } from "../hooks/useCoursesData";
import type { TodayFocusRequest } from "./CourseWeekView";

/** Mindestabstand zwischen automatischen Soft-Refreshes bei Tab-Visibility (#399). */
const SOFT_REFRESH_VISIBILITY_DEBOUNCE_MS = 30_000;

export type CourseViewMode = "week" | "courses";

type Props = {
  currentUser: User;
  tenant?: Tenant;
  membership?: UserTenantMembership;
  forceParticipantView?: boolean;
  waitlistNoPromoteWithinMinutes?: number | null;
  weekFilterOnlyMyCoursesDefault?: boolean | null;
};

export default function CoursesShell({
  currentUser,
  tenant,
  membership,
  forceParticipantView = false,
  waitlistNoPromoteWithinMinutes,
  weekFilterOnlyMyCoursesDefault,
}: Props) {
  const effectiveMembership = useMemo(() => {
    if (!forceParticipantView) return membership;
    return {
      tenantId: membership?.tenantId ?? tenant?.tenantId ?? DEFAULT_TENANT_ID,
      role: "participant" as const,
      userId: currentUser.nickname,
    };
  }, [membership, forceParticipantView, tenant?.tenantId, currentUser.nickname]);

  const resolvedRole = effectiveMembership?.role ?? currentUser.role;
  const canSeeCourseManagement = resolvedRole === "admin" || resolvedRole === "instructor";

  const weekAnchorStorageKey = useMemo(() => {
    const tenantId = tenant?.tenantId ?? membership?.tenantId ?? DEFAULT_TENANT_ID;
    const userId = getActorUserId() ?? currentUser.nickname;
    return buildWeekAnchorStorageKey(tenantId, userId);
  }, [tenant?.tenantId, membership?.tenantId, currentUser.nickname]);

  const [viewMode, setViewMode] = useState<CourseViewMode>("week");
  const [weekAnchor, setWeekAnchorState] = useState(() => {
    const stored = readStoredWeekAnchor(weekAnchorStorageKey);
    return stored ?? startOfWeekMonday(new Date());
  });
  const prevWeekAnchorStorageKeyRef = useRef(weekAnchorStorageKey);

  // Role default (#406), optional personal override (#439). Session toggle still overrides until role change.
  const [onlyMyCourses, setOnlyMyCourses] = useState(
    () =>
      resolveMyCoursesToggle(
        resolvedRole,
        forceParticipantView ? null : weekFilterOnlyMyCoursesDefault,
      ).defaultOnlyMy,
  );
  const [myCoursesToggleTouched, setMyCoursesToggleTouched] = useState(false);
  const [pendingTodayFocus, setPendingTodayFocus] = useState(false);
  const [todayFocusRequest, setTodayFocusRequest] = useState<TodayFocusRequest | null>(null);

  const {
    loading,
    refreshing,
    error,
    deferredError,
    fetchData,
    softRefresh,
    courses,
    weekCourseRows,
    hiddenPastCourseCount,
    overrides,
    enrollments,
    swaps,
    participantRoster,
    confirmSwap,
    requestSwap,
    cancelSwap,
    onToggleAbsence,
    withdrawReturnRequest,
    adjustGuestCount,
    promoteWaitlistPerson,
    canManageGuestSeats,
    earliestWeekAnchor,
    latestWeekAnchor,
    actor,
    participantNameByRef,
  } = useCoursesData({
    currentUser,
    tenant,
    membership,
    forceParticipantView,
    weekAnchor,
    onlyMyCourses,
    waitlistNoPromoteWithinMinutes,
  });

  const lastVisibilitySoftRefreshAtRef = useRef(0);

  // #399: Tab wieder sichtbar → Kursdaten soft refreshen (debounced; Session bleibt #318 in App).
  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState !== "visible") return;
      const now = Date.now();
      if (now - lastVisibilitySoftRefreshAtRef.current < SOFT_REFRESH_VISIBILITY_DEBOUNCE_MS) {
        return;
      }
      lastVisibilitySoftRefreshAtRef.current = now;
      void softRefresh();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [softRefresh]);

  const myCoursesToggle = useMemo(
    () =>
      resolveMyCoursesToggle(
        resolvedRole,
        forceParticipantView ? null : weekFilterOnlyMyCoursesDefault,
      ),
    [resolvedRole, forceParticipantView, weekFilterOnlyMyCoursesDefault],
  );

  useEffect(() => {
    if (!myCoursesToggleTouched) {
      setOnlyMyCourses(myCoursesToggle.defaultOnlyMy);
    }
  }, [myCoursesToggle.defaultOnlyMy, myCoursesToggleTouched]);

  useEffect(() => {
    setMyCoursesToggleTouched(false);
  }, [resolvedRole]);

  const setWeekAnchor = useCallback(
    (update: Date | ((prev: Date) => Date)) => {
      setWeekAnchorState((prev) => {
        const next = typeof update === "function" ? update(prev) : update;
        const clamped = clampWeekAnchor(next, earliestWeekAnchor, latestWeekAnchor);
        writeStoredWeekAnchor(weekAnchorStorageKey, clamped);
        return clamped;
      });
    },
    [earliestWeekAnchor, latestWeekAnchor, weekAnchorStorageKey],
  );

  useEffect(() => {
    if (!pendingTodayFocus || loading) return;
    const currentWeek = startOfWeekMonday(new Date());
    if (weekAnchor.getTime() !== currentWeek.getTime()) return;

    const target = pickTodayFocusTarget(weekCourseRows, actor, swaps);
    setTodayFocusRequest(target ? { ...target, nonce: Date.now() } : null);
    setPendingTodayFocus(false);
  }, [pendingTodayFocus, loading, weekAnchor, weekCourseRows, actor, swaps]);

  const jumpToToday = useCallback(() => {
    setWeekAnchor(startOfWeekMonday(new Date()));
    setPendingTodayFocus(true);
  }, [setWeekAnchor]);

  useEffect(() => {
    if (prevWeekAnchorStorageKeyRef.current === weekAnchorStorageKey) return;
    prevWeekAnchorStorageKeyRef.current = weekAnchorStorageKey;
    const resolved = resolveInitialWeekAnchor(
      weekAnchorStorageKey,
      earliestWeekAnchor,
      latestWeekAnchor,
    );
    setWeekAnchorState(resolved);
    writeStoredWeekAnchor(weekAnchorStorageKey, resolved);
  }, [weekAnchorStorageKey, earliestWeekAnchor, latestWeekAnchor]);

  useEffect(() => {
    // Während Laden nicht klemmen: earliest/latest sind sonst oft „heute“ und
    // überschreiben eine aus sessionStorage wiederhergestellte Zukunfts-KW.
    if (loading) return;
    setWeekAnchorState((prev) => {
      const clamped = clampWeekAnchor(prev, earliestWeekAnchor, latestWeekAnchor);
      if (clamped.getTime() === prev.getTime()) return prev;
      writeStoredWeekAnchor(weekAnchorStorageKey, clamped);
      return clamped;
    });
  }, [earliestWeekAnchor, latestWeekAnchor, weekAnchorStorageKey, loading]);

  useEffect(() => {
    if (!canSeeCourseManagement && viewMode === "courses") {
      setViewMode("week");
    }
  }, [canSeeCourseManagement, viewMode]);

  const weekLabel = formatWeekNavLabel(weekAnchor);
  const canGoToPreviousWeek = weekAnchor.getTime() > earliestWeekAnchor.getTime();
  const canGoToNextWeek = weekAnchor.getTime() < latestWeekAnchor.getTime();
  const prevWeekBtnRef = useRef<HTMLButtonElement>(null);
  const nextWeekBtnRef = useRef<HTMLButtonElement>(null);
  const [weekLimitAnnouncement, setWeekLimitAnnouncement] = useState("");

  const softRefreshButton = (
    <button
      type="button"
      className={`course-week-nav-btn course-views-refresh-btn${refreshing ? " is-busy" : ""}`}
      aria-label={refreshing ? "Kursdaten werden aktualisiert" : "Kursdaten aktualisieren"}
      title="Kursdaten aktualisieren"
      aria-busy={refreshing || undefined}
      disabled={refreshing || loading}
      onClick={() => {
        void softRefresh();
      }}
    >
      <RefreshCw size={18} aria-hidden="true" className={refreshing ? "is-spinning" : undefined} />
    </button>
  );

  useEffect(() => {
    if (canGoToPreviousWeek) {
      setWeekLimitAnnouncement("");
      return;
    }
    const prevBtn = prevWeekBtnRef.current;
    if (prevBtn && document.activeElement === prevBtn) {
      setWeekLimitAnnouncement("Früheste sichtbare Kalenderwoche erreicht.");
      nextWeekBtnRef.current?.focus();
    }
  }, [canGoToPreviousWeek, weekAnchor]);

  useEffect(() => {
    if (canGoToNextWeek) return;
    const nextBtn = nextWeekBtnRef.current;
    if (nextBtn && document.activeElement === nextBtn) {
      setWeekLimitAnnouncement("Späteste sichtbare Kalenderwoche erreicht.");
      prevWeekBtnRef.current?.focus();
    }
  }, [canGoToNextWeek, weekAnchor]);

  return (
    <>
      <div
        id="course-toolbar"
        className={`course-views-toolbar${
          canSeeCourseManagement ? " course-views-toolbar--with-toggle" : ""
        }`}
      >
        {canSeeCourseManagement && (
          <div className="course-views-toggle" role="group" aria-label="Kursansicht">
            <button
              type="button"
              className={`course-views-toggle-btn${viewMode === "week" ? " is-active" : ""}`}
              aria-pressed={viewMode === "week"}
              aria-controls="course-week-panel"
              onClick={() => setViewMode("week")}
            >
              Wochenansicht
            </button>
            <button
              type="button"
              className={`course-views-toggle-btn${viewMode === "courses" ? " is-active" : ""}`}
              aria-pressed={viewMode === "courses"}
              aria-controls="course-list-panel"
              onClick={() => setViewMode("courses")}
            >
              Kursübersicht
            </button>
          </div>
        )}

        {viewMode === "week" && (
          <nav className="course-week-nav" aria-label="Kalenderwoche">
            <span
              id="course-week-nav-limit-status"
              role="status"
              aria-live="polite"
              aria-atomic="true"
              className="visually-hidden"
            >
              {weekLimitAnnouncement}
            </span>
            <span id="course-week-nav-prev-limit" className="visually-hidden">
              Früheste sichtbare Kalenderwoche erreicht
            </span>
            <span id="course-week-nav-next-limit" className="visually-hidden">
              Späteste sichtbare Kalenderwoche erreicht
            </span>
            {/* Desktop: alles in einer Zeile. Mobile+Toggle: Heute bei KW-Nav, Icons neben Ansichts-Toggle. */}
            <div className="course-week-nav-primary">
              <div className="course-week-nav-core">
                <button
                  ref={prevWeekBtnRef}
                  type="button"
                  className="course-week-nav-btn"
                  aria-label="Vorherige Woche"
                  disabled={!canGoToPreviousWeek}
                  aria-describedby={!canGoToPreviousWeek ? "course-week-nav-prev-limit" : undefined}
                  onClick={() =>
                    setWeekAnchor((prev) => {
                      const next = addWeeks(prev, -1);
                      return next.getTime() < earliestWeekAnchor.getTime()
                        ? earliestWeekAnchor
                        : next;
                    })
                  }
                >
                  <ChevronLeft size={18} aria-hidden="true" />
                </button>
                <span
                  id="course-week-nav-label"
                  className="course-week-nav-label"
                  aria-live="polite"
                  aria-atomic="true"
                >
                  {weekLabel}
                </span>
                <button
                  ref={nextWeekBtnRef}
                  type="button"
                  className="course-week-nav-btn"
                  aria-label="Nächste Woche"
                  disabled={!canGoToNextWeek}
                  aria-describedby={!canGoToNextWeek ? "course-week-nav-next-limit" : undefined}
                  onClick={() =>
                    setWeekAnchor((prev) => {
                      const next = addWeeks(prev, 1);
                      return next.getTime() > latestWeekAnchor.getTime()
                        ? latestWeekAnchor
                        : next;
                    })
                  }
                >
                  <ChevronRight size={18} aria-hidden="true" />
                </button>
              </div>
              <button
                type="button"
                className="course-week-nav-today"
                aria-label="Zur aktuellen Kalenderwoche und zum laufenden oder nächsten Kurs springen"
                title="Aktuelle Woche und laufenden bzw. nächsten Kurs anzeigen"
                onClick={jumpToToday}
              >
                Heute
              </button>
            </div>
            <div className="course-week-nav-icons">
              <button
                type="button"
                className={`course-week-nav-btn course-week-nav-my-courses${onlyMyCourses ? " is-active" : ""}`}
                aria-pressed={onlyMyCourses}
                aria-label={
                  onlyMyCourses
                    ? "Nur meine Kurse anzeigen, inkl. Kursleitung (aktiv)"
                    : "Nur meine Kurse anzeigen, inkl. Kursleitung"
                }
                title={
                  onlyMyCourses
                    ? "Nur Kurse mit deiner Beteiligung inkl. Kursleitung — Klick zeigt alle Kurse"
                    : "Alle Kurse der Woche — Klick filtert auf deine Beteiligung inkl. Kursleitung"
                }
                disabled={!myCoursesToggle.canToggle}
                onClick={() => {
                  setMyCoursesToggleTouched(true);
                  setOnlyMyCourses((prev) => !prev);
                }}
              >
                <UserIcon size={18} aria-hidden="true" />
              </button>
              {softRefreshButton}
            </div>
          </nav>
        )}

        {viewMode === "courses" && softRefreshButton}
      </div>

      {viewMode === "week" && (
        <section
          id="course-week-panel"
          className="course-week-panel"
          aria-label="Wochenansicht"
          aria-describedby="course-views-hint"
        >
          <p id="course-views-hint" className="muted course-views-hint">
            In deinen Kursen: „Termin absagen“ oder „Tauschen anfragen“ wählen.
          </p>
          <CourseWeekView
            weekAnchor={weekAnchor}
            onWeekAnchorChange={setWeekAnchor}
            loading={loading}
            error={error}
            deferredError={deferredError}
            rows={weekCourseRows}
            hiddenPastCourseCount={hiddenPastCourseCount}
            courses={courses}
            overrides={overrides}
            enrollments={enrollments}
            swaps={swaps}
            currentUser={currentUser}
            actor={actor}
            participantNameByRef={participantNameByRef}
            canSeeCourseManagement={canSeeCourseManagement}
            tenantSettings={tenant?.settings}
            waitlistNoPromoteWithinMinutes={waitlistNoPromoteWithinMinutes}
            todayFocusRequest={todayFocusRequest}
            onToggleAbsence={onToggleAbsence}
            onWithdrawReturnRequest={withdrawReturnRequest}
            confirmSwap={confirmSwap}
            requestSwap={requestSwap}
            cancelSwap={cancelSwap}
            canManageGuestSeats={canManageGuestSeats}
            onAdjustGuestCount={adjustGuestCount}
            onPromoteWaitlistPerson={promoteWaitlistPerson}
          />
        </section>
      )}

      {viewMode === "courses" && canSeeCourseManagement && (
        <section id="course-list-panel" className="course-list-panel" aria-label="Kursübersicht">
          <CourseList
            currentUser={currentUser}
            tenant={tenant}
            membership={membership}
            forceParticipantView={forceParticipantView}
            courses={courses}
            overrides={overrides}
            enrollments={enrollments}
            swaps={swaps}
            participantRoster={participantRoster}
            loading={loading}
            error={error}
            deferredError={deferredError}
            onRefresh={fetchData}
            onToggleAbsence={onToggleAbsence}
            onWithdrawReturnRequest={withdrawReturnRequest}
            confirmSwap={confirmSwap}
            requestSwap={requestSwap}
            cancelSwap={cancelSwap}
            adjustGuestCount={adjustGuestCount}
            promoteWaitlistPerson={promoteWaitlistPerson}
            canManageGuestSeats={canManageGuestSeats}
            waitlistNoPromoteWithinMinutes={waitlistNoPromoteWithinMinutes}
          />
        </section>
      )}
    </>
  );
};
