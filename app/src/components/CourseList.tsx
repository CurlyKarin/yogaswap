import CourseCard from "./CourseCard";
import CourseDatesDialog from "./CourseDatesDialog";
import CourseCreateDialog from "./CourseCreateDialog";
import CourseEditDialog from "./CourseEditDialog";
import CourseDeleteDialog from "./CourseDeleteDialog";
import CourseMembersDialog from "./CourseMembersDialog";
import { useEffect, useState, useMemo, useCallback, useRef, type KeyboardEvent, type RefObject } from "react";
import { Plus, Pencil, Trash2, Users, CalendarDays } from "lucide-react";
import {
  Course,
  CourseDateOverride,
  CourseEnrollment,
  CoursePlanningMode,
  CourseStatus,
  Swap,
  User,
  Tenant,
  UserTenantMembership,
  DEFAULT_TENANT_ID,
} from "shared/types";
import {
  isPlanningModeChangeLocked,
  isPlannedEndDateAllowed,
  isRollingInactiveBlocked,
  PLANNING_MODE_LOCKED_MESSAGE,
  PLANNED_END_INVALID_MESSAGE,
  ROLLING_INACTIVE_USE_PLANNED_END_MESSAGE,
} from "shared/courseEditPolicy";
import {
  resolveInstructorCanManageCourseTerms,
  resolveInstructorCanPlanRollingCourseTerms,
  resolveInstructorHasCourseManagementRestrictions,
  resolveRollingPlanningHorizonWeeks,
} from "shared/tenantSettings";
import { resolveMaxCapacity, validateOverbookLimit } from "shared/courseCapacity";
import {
  DEFAULT_COURSE_DURATION_MINUTES,
  MAX_COURSE_DURATION_MINUTES,
  MIN_COURSE_DURATION_MINUTES,
  parseCourseDurationMinutesInput,
} from "shared/courseDuration";
import { getCourseDates } from "../lib/dates";
import { courseDatesForMembersDialog } from "../lib/courseMembersDialogModel";
import { WEEKDAY_OPTIONS } from "../lib/weekdayLabels";
import {
  createCourse,
  deleteCourse,
  updateCourse,
} from "../api/courses";
import type { ParticipantRosterEntry } from "../api/participants";
import { getParticipants } from "../api/participants";
import type { InstructorCandidate } from "./CourseInstructorsField";
import {
  canManageCourseTerms,
  canSeeCourse,
  canShowParticipantCourseCard,
} from "shared/permissions";
import { isActorOnCourseStem, type EnrollmentChange } from "shared/courseEnrollment";
import {
  looksLikeAutomaticallyInactive,
  wouldAutoDeactivateOnReconcile,
} from "shared/courseStatus";
import { isParticipantCourseWindDown } from "../lib/courseTermActions";
import {
  buildParticipantNameByRefMap,
  resolveActorFromMembership,
} from "../lib/participants";
import { courseApiPathKey } from "../lib/courseUid";

type Props = {
  currentUser: User;
  tenant?: Tenant;
  waitlistNoPromoteWithinMinutes?: number | null;
  membership?: UserTenantMembership;
  forceParticipantView?: boolean;
  /** Gemeinsamer Datenstand aus CoursesShell / useCoursesData (#328). */
  courses: Course[];
  overrides: CourseDateOverride[];
  enrollments: CourseEnrollment[];
  swaps: Swap[];
  participantRoster: ParticipantRosterEntry[];
  loading: boolean;
  error: string | null;
  deferredError?: string | null;
  onRefresh: () => Promise<void>;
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
  adjustGuestCount: (course: Course, dateIso: string, delta: 1 | -1) => Promise<void>;
  promoteWaitlistPerson: (
    course: Course,
    dateIso: string,
    participantId: string,
  ) => Promise<void>;
  canManageGuestSeats: boolean;
};

type CourseEditorState = {
  id: number;
  name: string;
  weekday: string;
  time: string;
  durationMinutes: string;
  capacity: string;
  overbookLimit: string;
  status: CourseStatus;
  planningMode: CoursePlanningMode;
  plannedEndDate: string | null;
  instructors: string[];
};

type CourseCreateState = {
  name: string;
  weekday: string;
  time: string;
  durationMinutes: string;
  capacity: string;
  overbookLimit: string;
  status: CourseStatus;
  planningMode: CoursePlanningMode;
  instructors: string[];
};

const STATUS_OPTIONS: Array<{ value: CourseStatus; label: string }> = [
  { value: "inactive", label: "Inaktiv" },
  { value: "draft", label: "In Planung" },
  { value: "active", label: "Aktiv" },
];

const PLANNING_MODE_OPTIONS: Array<{ value: CoursePlanningMode; label: string }> = [
  { value: "bounded_series", label: "Kursblock (fixes Fenster)" },
  { value: "rolling_continuous", label: "Durchlaufend (rollende Sicht)" },
];

function planningModeHint(mode: CoursePlanningMode): string {
  if (mode === "rolling_continuous") {
    return "Durchlaufend: Termine sind rollend sichtbar (z. B. 8 Wochen in die Zukunft).";
  }
  return "Kursblock: z. B. Quartal oder Kursreihe. Das Endedatum ist der letzte Tag für Teilnahme und Tausch.";
}

function toIsoDateOnly(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function addDays(date: Date, days: number): Date {
  const next = new Date(date);
  next.setDate(next.getDate() + days);
  return next;
}

function buildSchedulingFromMode(mode: CoursePlanningMode) {
  if (mode === "rolling_continuous") {
    return {
      planningMode: "rolling_continuous" as const,
      visibilityMode: "rolling_horizon" as const,
    };
  }

  const today = new Date();
  const start = toIsoDateOnly(today);
  const end = toIsoDateOnly(addDays(today, 90));
  return {
    planningMode: "bounded_series" as const,
    visibilityMode: "fixed_window" as const,
    seriesStartDate: start,
    seriesEndDate: end,
    visibleFrom: start,
    visibleUntil: end,
  };
}

const FOCUSABLE_SELECTOR = [
  "button:not([disabled])",
  "input:not([disabled])",
  "select:not([disabled])",
  "textarea:not([disabled])",
  "[href]",
  "[tabindex]:not([tabindex='-1'])",
].join(", ");

function getFocusableElements(node: HTMLElement): HTMLElement[] {
  return Array.from(node.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR));
}

function toEditorState(course: Course): CourseEditorState {
  return {
    id: course.id,
    name: course.name,
    weekday: course.weekday,
    time: course.time,
    durationMinutes: String(course.durationMinutes ?? DEFAULT_COURSE_DURATION_MINUTES),
    capacity: String(course.capacity),
    overbookLimit: String(course.overbookLimit ?? 0),
    status: course.status ?? "active",
    planningMode: course.planningMode ?? "bounded_series",
    plannedEndDate: course.plannedEndDate?.trim() ? course.plannedEndDate.trim() : null,
    instructors: [...(course.instructors ?? [])],
  };
}

function sameInstructorList(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  const normalize = (list: string[]) =>
    list.map((entry) => entry.trim().toLowerCase()).sort((left, right) => left.localeCompare(right));
  const left = normalize(a);
  const right = normalize(b);
  return left.every((entry, index) => entry === right[index]);
}

function emptyCreateState(): CourseCreateState {
  return {
    name: "",
    weekday: "Mon",
    time: "18:00",
    durationMinutes: String(DEFAULT_COURSE_DURATION_MINUTES),
    capacity: "10",
    overbookLimit: "0",
    status: "draft",
    planningMode: "bounded_series",
    instructors: [],
  };
}

export default function CourseList({
  currentUser,
  tenant,
  membership,
  forceParticipantView = false,
  courses,
  overrides,
  enrollments,
  swaps,
  participantRoster,
  loading,
  error,
  deferredError = null,
  onRefresh,
  onToggleAbsence,
  onWithdrawReturnRequest,
  confirmSwap,
  requestSwap,
  cancelSwap,
  adjustGuestCount,
  promoteWaitlistPerson,
  canManageGuestSeats,
  waitlistNoPromoteWithinMinutes,
}: Props) {
  const [createOpen, setCreateOpen] = useState(false);
  const [editOpen, setEditOpen] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [createState, setCreateState] = useState<CourseCreateState>(emptyCreateState);
  const [editState, setEditState] = useState<CourseEditorState | null>(null);
  const [editInitialState, setEditInitialState] = useState<CourseEditorState | null>(null);
  const [instructorCandidates, setInstructorCandidates] = useState<InstructorCandidate[]>([]);
  const [instructorCandidatesLoading, setInstructorCandidatesLoading] = useState(false);
  const [deleteTargetId, setDeleteTargetId] = useState<number | null>(null);
  const [membersTargetId, setMembersTargetId] = useState<number | null>(null);
  const [datesTargetId, setDatesTargetId] = useState<number | null>(null);
  const createModalRef = useRef<HTMLDivElement | null>(null);
  const editModalRef = useRef<HTMLDivElement | null>(null);
  const deleteModalRef = useRef<HTMLDivElement | null>(null);
  const membersModalRef = useRef<HTMLDivElement | null>(null);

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

  /** Ohne Dynamo-Membership (häufig bei Teilnehmer:innen): Rolle aus Cognito + Tenant für Kachel-Sichtbarkeit. */
  const membershipForPermissions = useMemo<UserTenantMembership>(() => {
    if (effectiveMembership) return effectiveMembership;
    return {
      userId: currentUser.nickname,
      tenantId: tenant?.tenantId ?? DEFAULT_TENANT_ID,
      role: currentUser.role,
    };
  }, [effectiveMembership, tenant?.tenantId, currentUser.nickname, currentUser.role]);

  const resolvedRole = effectiveMembership?.role ?? currentUser.role;
  const isAdmin = resolvedRole === "admin";
  const isInstructor = resolvedRole === "instructor";
  const hasCourseMgmtRestrictions = resolveInstructorHasCourseManagementRestrictions(
    tenant?.settings,
  );
  const canSeeCourseManagement = isAdmin || isInstructor;
  // Ohne Einschränkungen: Kursleitung verwaltet Kurse voll (wie Admin).
  const canManageCourses = isAdmin || (isInstructor && !hasCourseMgmtRestrictions);
  const canConfigureOverbooking = isAdmin || isInstructor;
  const editOverbookingOnly = canConfigureOverbooking && !canManageCourses;

  const actor = useMemo(
    () => resolveActorFromMembership(currentUser.nickname, effectiveMembership, participantRoster),
    [currentUser.nickname, effectiveMembership, participantRoster],
  );
  const participantNameByRef = useMemo(
    () => buildParticipantNameByRefMap(participantRoster),
    [participantRoster],
  );

  const isAssignedInstructor = useCallback(
    (course: Course) =>
      (course.instructors ?? []).some(
        (entry) => entry.toLowerCase() === actor.nickname.toLowerCase(),
      ),
    [actor.nickname],
  );

  const canCancelTermsForCourse = useCallback(
    (course: Course) => {
      if (canManageCourses) return true;
      if (!hasCourseMgmtRestrictions) return false;
      if (!resolveInstructorCanManageCourseTerms(tenant?.settings)) return false;
      return canManageCourseTerms(membershipForPermissions, tenant?.settings, {
        course,
        isActorAssignedInstructor: isAssignedInstructor(course),
      });
    },
    [
      canManageCourses,
      hasCourseMgmtRestrictions,
      membershipForPermissions,
      tenant?.settings,
      isAssignedInstructor,
    ],
  );

  const canPlanRollingTermsForCourse = useCallback(
    (course: Course) => {
      if (canManageCourses) return true;
      if (!hasCourseMgmtRestrictions) return false;
      if (!resolveInstructorCanPlanRollingCourseTerms(tenant?.settings)) return false;
      return isInstructor && isAssignedInstructor(course);
    },
    [
      canManageCourses,
      hasCourseMgmtRestrictions,
      tenant?.settings,
      isInstructor,
      isAssignedInstructor,
    ],
  );

  const refreshAfterMutation = useCallback(async () => {
    await onRefresh();
  }, [onRefresh]);

  const todayIso = useMemo(() => {
    const now = new Date();
    const year = now.getFullYear();
    const month = String(now.getMonth() + 1).padStart(2, "0");
    const day = String(now.getDate()).padStart(2, "0");
    return `${year}-${month}-${day}`;
  }, []);

  const visibleCourses = useMemo(() => {
    return courses.filter((course) =>
      canSeeCourse(membershipForPermissions, tenant?.settings, course, {
        isTaughtByUser: (course.instructors ?? []).some((p) => p.toLowerCase() === actor.nickname.toLowerCase()),
        isBookedByUser: isActorOnCourseStem(course, enrollments, actor, todayIso),
      }),
    );
  }, [courses, membershipForPermissions, tenant?.settings, actor, enrollments, todayIso]);

  const participantCoursesToRender = useMemo(() => {
    const hasVisibleCourseDates = (c: Course) => getCourseDates(c).length > 0;
    const seeCtx = (course: Course) => ({
      isTaughtByUser: (course.instructors ?? []).some((p) => p.toLowerCase() === actor.nickname.toLowerCase()),
      isBookedByUser: isActorOnCourseStem(course, enrollments, actor, todayIso),
    });
    return visibleCourses.filter((c) =>
      canShowParticipantCourseCard(membershipForPermissions, tenant?.settings, c, {
        ...seeCtx(c),
        hasVisibleCourseDates: hasVisibleCourseDates(c),
      }),
    );
  }, [visibleCourses, membershipForPermissions, tenant?.settings, actor, enrollments, todayIso]);
  const coursesToRender = canSeeCourseManagement ? visibleCourses : participantCoursesToRender;
  const deleteTargetCourse = deleteTargetId
    ? visibleCourses.find((course) => course.id === deleteTargetId)
    : undefined;
  const editTargetCourse = editState
    ? visibleCourses.find((course) => course.id === editState.id)
    : undefined;
  const membersTargetCourse = membersTargetId
    ? visibleCourses.find((course) => course.id === membersTargetId)
    : undefined;
  const datesTargetCourse = datesTargetId
    ? visibleCourses.find((course) => course.id === datesTargetId)
    : undefined;

  const resetFormError = () => setFormError(null);

  const openCreateModal = () => {
    setCreateState(emptyCreateState());
    resetFormError();
    setCreateOpen(true);
  };

  useEffect(() => {
    if (!createOpen && !editOpen) return;
    if (!canManageCourses) return;
    let cancelled = false;
    setInstructorCandidatesLoading(true);
    void getParticipants({ includeOrphaned: false })
      .then((items) => {
        if (cancelled) return;
        const candidates: InstructorCandidate[] = items
          .filter((entry) => entry.role === "admin" || entry.role === "instructor")
          .map((entry) => ({
            userId: entry.userId,
            displayName: entry.displayName,
            role: entry.role,
          }))
          .sort((left, right) =>
            (left.displayName || left.userId).localeCompare(right.displayName || right.userId, "de"),
          );
        setInstructorCandidates(candidates);
      })
      .catch(() => {
        if (!cancelled) setInstructorCandidates([]);
      })
      .finally(() => {
        if (!cancelled) setInstructorCandidatesLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [createOpen, editOpen, canManageCourses]);

  const openEditModal = (course: Course) => {
    const next = toEditorState(course);
    setEditState(next);
    setEditInitialState(next);
    resetFormError();
    setEditOpen(true);
  };

  const openDeleteModal = (courseId: number) => {
    setDeleteTargetId(courseId);
    resetFormError();
    setDeleteOpen(true);
  };

  const openMembersModal = (courseId: number) => {
    setMembersTargetId(courseId);
    resetFormError();
  };

  const openDatesModal = (courseId: number) => {
    setDatesTargetId(courseId);
    resetFormError();
  };

  const parseCapacity = (capacityText: string): number | null => {
    const parsed = Number.parseInt(capacityText, 10);
    if (!Number.isInteger(parsed) || parsed < 0) return null;
    return parsed;
  };

  const parseOverbookLimit = (overbookText: string): number | null => {
    const parsed = Number.parseInt(overbookText, 10);
    if (!Number.isInteger(parsed) || parsed < 0) return null;
    return parsed;
  };

  const closeCreateModal = () => {
    if (saving) return;
    setCreateOpen(false);
  };

  const closeEditModal = () => {
    if (saving) return;
    setEditOpen(false);
    setEditState(null);
    setEditInitialState(null);
  };

  const closeDeleteModal = () => {
    if (saving) return;
    setDeleteOpen(false);
    setDeleteTargetId(null);
  };

  const closeMembersModal = () => {
    if (saving) return;
    setMembersTargetId(null);
  };

  const closeDatesModal = () => {
    if (saving) return;
    setDatesTargetId(null);
  };

  const handleFocusTrap = (event: KeyboardEvent<HTMLDivElement>, modalRef: RefObject<HTMLDivElement | null>) => {
    if (event.key !== "Tab") return;
    const modalNode = modalRef.current;
    if (!modalNode) return;
    event.preventDefault();

    const focusables = getFocusableElements(modalNode);
    if (focusables.length === 0) {
      modalNode.focus();
      return;
    }

    const active = document.activeElement as HTMLElement | null;
    const currentIndex = active ? focusables.indexOf(active) : -1;

    if (currentIndex === -1) {
      focusables[0].focus();
      return;
    }

    const nextIndex = event.shiftKey
      ? (currentIndex - 1 + focusables.length) % focusables.length
      : (currentIndex + 1) % focusables.length;
    focusables[nextIndex].focus();
  };

  const createNameValid = createState.name.trim().length > 0;
  const createCapacityValid = parseCapacity(createState.capacity) != null;
  const createOverbookValid = parseOverbookLimit(createState.overbookLimit) != null;
  const createDurationValid = parseCourseDurationMinutesInput(createState.durationMinutes) != null;
  const canSubmitCreate =
    canManageCourses &&
    !saving &&
    createNameValid &&
    createCapacityValid &&
    createOverbookValid &&
    createDurationValid;

  const editNameValid = (editState?.name.trim().length ?? 0) > 0;
  const editCapacityValid = editState ? parseCapacity(editState.capacity) != null : false;
  const editOverbookValid = editState ? parseOverbookLimit(editState.overbookLimit) != null : false;
  const editDurationValid = editState
    ? parseCourseDurationMinutesInput(editState.durationMinutes) != null
    : false;
  const editChanged =
    !!editState &&
    !!editInitialState &&
    (editState.name !== editInitialState.name ||
      editState.weekday !== editInitialState.weekday ||
      editState.time !== editInitialState.time ||
      editState.durationMinutes !== editInitialState.durationMinutes ||
      editState.capacity !== editInitialState.capacity ||
      editState.overbookLimit !== editInitialState.overbookLimit ||
      editState.status !== editInitialState.status ||
      editState.planningMode !== editInitialState.planningMode ||
      editState.plannedEndDate !== editInitialState.plannedEndDate ||
      !sameInstructorList(editState.instructors, editInitialState.instructors));
  const editOverbookChanged =
    !!editState && !!editInitialState && editState.overbookLimit !== editInitialState.overbookLimit;
  const canSubmitEdit = editOverbookingOnly
    ? canConfigureOverbooking && !saving && !!editState && editOverbookValid && editOverbookChanged
    : canManageCourses &&
      !saving &&
      !!editState &&
      editNameValid &&
      editCapacityValid &&
      editDurationValid &&
      editChanged;

  const handleCreateDialogKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    handleFocusTrap(event, createModalRef);
    if (event.key === "Enter" && !(event.target instanceof HTMLTextAreaElement)) {
      event.preventDefault();
      saveCreateCourse();
    }
  };

  const handleEditDialogKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    handleFocusTrap(event, editModalRef);
    if (event.key === "Enter" && !(event.target instanceof HTMLTextAreaElement)) {
      event.preventDefault();
      saveEditCourse();
    }
  };

  const handleDeleteDialogKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    handleFocusTrap(event, deleteModalRef);
    if (event.key === "Enter") {
      event.preventDefault();
      confirmDeleteCourse();
    }
  };

  useEffect(() => {
    if (!createOpen && !editOpen && !deleteOpen && !membersTargetId && !datesTargetId) return;

    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (saving) return;
      event.preventDefault();
      if (datesTargetId) {
        setDatesTargetId(null);
      } else if (membersTargetId) {
        setMembersTargetId(null);
      } else if (deleteOpen) {
        setDeleteOpen(false);
        setDeleteTargetId(null);
      } else if (editOpen) {
        setEditOpen(false);
        setEditState(null);
        setEditInitialState(null);
      } else if (createOpen) {
        setCreateOpen(false);
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [createOpen, editOpen, deleteOpen, membersTargetId, datesTargetId, saving]);

  const saveCreateCourse = async () => {
    if (!canManageCourses) return;
    const trimmedName = createState.name.trim();
    if (!trimmedName) {
      setFormError("Bitte einen Kursnamen eingeben.");
      return;
    }
    const capacity = parseCapacity(createState.capacity);
    if (capacity == null) {
      setFormError("Kapazität muss eine nicht-negative ganze Zahl sein.");
      return;
    }
    const overbookLimit = parseOverbookLimit(createState.overbookLimit);
    if (overbookLimit == null) {
      setFormError("Überplanung muss eine nicht-negative ganze Zahl sein.");
      return;
    }
    const durationMinutes = parseCourseDurationMinutesInput(createState.durationMinutes);
    if (durationMinutes == null) {
      setFormError(
        `Dauer muss eine ganze Zahl zwischen ${MIN_COURSE_DURATION_MINUTES} und ${MAX_COURSE_DURATION_MINUTES} Minuten sein.`,
      );
      return;
    }
    const overbookError = validateOverbookLimit(capacity, overbookLimit);
    if (overbookError) {
      setFormError(overbookError);
      return;
    }

    setSaving(true);
    setFormError(null);
    try {
      await createCourse({
        name: trimmedName,
        weekday: createState.weekday,
        time: createState.time,
        durationMinutes,
        capacity,
        overbookLimit,
        status: createState.status,
        instructors: createState.instructors,
        ...buildSchedulingFromMode(createState.planningMode),
      });
      closeCreateModal();
      await refreshAfterMutation();
    } catch (err) {
      console.error("Failed to create course", err);
      setFormError("Kurs konnte nicht angelegt werden.");
    } finally {
      setSaving(false);
    }
  };

  const saveEditCourse = async () => {
    if (!editState) return;
    if (editOverbookingOnly) {
      if (!canConfigureOverbooking || !editOverbookChanged) return;
      const overbookLimit = parseOverbookLimit(editState.overbookLimit);
      if (overbookLimit == null) {
        setFormError("Überplanung muss eine nicht-negative ganze Zahl sein.");
        return;
      }
      const courseForEdit = visibleCourses.find((c) => c.id === editState.id);
      if (!courseForEdit) {
        setFormError("Kurs nicht gefunden.");
        return;
      }
      const overbookError = validateOverbookLimit(courseForEdit.capacity, overbookLimit);
      if (overbookError) {
        setFormError(overbookError);
        return;
      }
      setSaving(true);
      setFormError(null);
      try {
        await updateCourse(courseApiPathKey(courseForEdit), { overbookLimit });
        closeEditModal();
        await refreshAfterMutation();
      } catch (err) {
        console.error("Failed to update course overbooking", err);
        setFormError(err instanceof Error ? err.message : "Überplanung konnte nicht gespeichert werden.");
      } finally {
        setSaving(false);
      }
      return;
    }
    if (!canManageCourses || !editChanged) return;
    const trimmedName = editState.name.trim();
    if (!trimmedName) {
      setFormError("Bitte einen Kursnamen eingeben.");
      return;
    }
    const capacity = parseCapacity(editState.capacity);
    if (capacity == null) {
      setFormError("Kapazität muss eine nicht-negative ganze Zahl sein.");
      return;
    }
    const overbookLimit = parseOverbookLimit(editState.overbookLimit);
    if (overbookLimit == null) {
      setFormError("Überplanung muss eine nicht-negative ganze Zahl sein.");
      return;
    }
    const durationMinutes = parseCourseDurationMinutesInput(editState.durationMinutes);
    if (durationMinutes == null) {
      setFormError(
        `Dauer muss eine ganze Zahl zwischen ${MIN_COURSE_DURATION_MINUTES} und ${MAX_COURSE_DURATION_MINUTES} Minuten sein.`,
      );
      return;
    }
    const overbookError = validateOverbookLimit(capacity, overbookLimit);
    if (overbookError) {
      setFormError(overbookError);
      return;
    }

    setSaving(true);
    setFormError(null);
    try {
      const courseForEdit = visibleCourses.find((c) => c.id === editState.id);
      if (!courseForEdit) {
        setFormError("Kurs nicht gefunden.");
        return;
      }
      const previousPlanningMode = courseForEdit.planningMode ?? "bounded_series";
      const planningModeChanged = editState.planningMode !== previousPlanningMode;
      const planningModeLocked = isPlanningModeChangeLocked({
        status: courseForEdit.status,
        participants: courseForEdit.participants,
      });
      if (planningModeChanged && planningModeLocked) {
        setFormError(PLANNING_MODE_LOCKED_MESSAGE);
        return;
      }
      if (
        editState.status === "inactive" &&
        isRollingInactiveBlocked({
          status: courseForEdit.status,
          planningMode: courseForEdit.planningMode,
          participants: courseForEdit.participants,
        })
      ) {
        setFormError(ROLLING_INACTIVE_USE_PLANNED_END_MESSAGE);
        return;
      }
      const rollingPlanningHorizonWeeks = resolveRollingPlanningHorizonWeeks(tenant?.settings);
      const plannedEndChanged = editState.plannedEndDate !== editInitialState?.plannedEndDate;
      if (
        plannedEndChanged &&
        editState.plannedEndDate &&
        !isPlannedEndDateAllowed(editState.plannedEndDate, rollingPlanningHorizonWeeks)
      ) {
        setFormError(PLANNED_END_INVALID_MESSAGE);
        return;
      }
      await updateCourse(courseApiPathKey(courseForEdit), {
        name: trimmedName,
        weekday: editState.weekday,
        time: editState.time,
        durationMinutes,
        capacity,
        overbookLimit,
        status: editState.status,
        instructors: editState.instructors,
        ...(planningModeChanged ? buildSchedulingFromMode(editState.planningMode) : {}),
        ...(plannedEndChanged
          ? { plannedEndDate: editState.plannedEndDate }
          : {}),
      });
      closeEditModal();
      await refreshAfterMutation();
    } catch (err) {
      console.error("Failed to update course", err);
      setFormError(err instanceof Error ? err.message : "Kurs konnte nicht gespeichert werden.");
    } finally {
      setSaving(false);
    }
  };

  const confirmDeleteCourse = async () => {
    if (!canManageCourses || !deleteTargetCourse) return;
    setSaving(true);
    setFormError(null);
    try {
      await deleteCourse(courseApiPathKey(deleteTargetCourse));
      closeDeleteModal();
      await refreshAfterMutation();
    } catch (err) {
      console.error("Failed to delete course", err);
      setFormError(err instanceof Error ? err.message : "Kurs konnte nicht gelöscht werden.");
    } finally {
      setSaving(false);
    }
  };

  const saveCourseMembers = async (
    courseId: number,
    participants: string[],
    enrollmentChanges?: EnrollmentChange[],
  ) => {
    if (!canManageCourses) return;
    const targetCourse = visibleCourses.find((c) => c.id === courseId);
    if (!targetCourse) {
      setFormError("Kurs nicht gefunden.");
      return;
    }
    setSaving(true);
    setFormError(null);
    try {
      await updateCourse(courseApiPathKey(targetCourse), {
        participants,
        ...(enrollmentChanges && enrollmentChanges.length > 0 ? { enrollmentChanges } : {}),
      });
      closeMembersModal();
      await refreshAfterMutation();
    } catch (err) {
      console.error("Failed to update course members", err);
      setFormError(err instanceof Error ? err.message : "Mitglieder konnten nicht gespeichert werden.");
    } finally {
      setSaving(false);
    }
  };


  if (loading) {
    return (
      <div role="status" aria-live="polite">
        Loading...
      </div>
    );
  }
  if (error) {
    return <div role="alert">{error}</div>;
  }

  if (!canSeeCourseManagement && participantCoursesToRender.length === 0) {
    return (
      <div className="course-list-empty muted" role="status" aria-live="polite">
        Aktuell keine Kurse in dieser Ansicht — z. B. keine anstehenden Termine, Kurse in Planung, Sichtbarkeit nach Buchung/Lehrkraft oder abgelaufener Nachlauf bei inaktiven Kursen.
      </div>
    );
  }

  return (
    <>
      {deferredError && (
        <p className="muted" role="status" aria-live="polite">
          {deferredError}
        </p>
      )}
      {canSeeCourseManagement && (
        <div className="course-management-toolbar">
          <div className="course-management-title-group">
            <h3 className="course-management-title">Kurse verwalten</h3>
            {!canManageCourses && (
              <span className="muted" style={{ fontSize: 12 }}>
                {canConfigureOverbooking
                  ? "Trainerin: Überplanung pro Kurs bearbeiten; Anlegen/Löschen nur Admin."
                  : "Nur Admin kann Kurse anlegen, bearbeiten oder löschen."}
              </span>
            )}
          </div>
          <div style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
            <button
              type="button"
              onClick={openCreateModal}
              disabled={!canManageCourses || saving}
              title={canManageCourses ? "Neuen Kurs anlegen" : "Nur Admin kann Kurse anlegen"}
              aria-label="Kurs anlegen"
            >
              <span style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                <Plus size={16} aria-hidden="true" />
                Kurs
              </span>
            </button>
          </div>
        </div>
      )}

      {coursesToRender.length === 0 ? (
        <div className="course-list-empty muted" role="status" aria-live="polite">
          Aktuell sind noch keine Kurse angelegt. Lege oben den ersten Kurs an.
        </div>
      ) : (
        <div className="grid" role="region" aria-label="Kursübersicht">
          {coursesToRender.map((course) => {
            const dates = getCourseDates(course);
            const hasUpcomingDates = dates.length > 0;
            const statusLabel =
              STATUS_OPTIONS.find((entry) => entry.value === (course.status ?? "active"))?.label ?? "Aktiv";
            const statusHint = looksLikeAutomaticallyInactive(course, hasUpcomingDates)
              ? " · automatisch inaktiv"
              : wouldAutoDeactivateOnReconcile(course, hasUpcomingDates)
                ? " · wird beim Speichern inaktiv"
                : "";
            return (
              <div key={course.id}>
                {canSeeCourseManagement && (
                  <div className="course-card-actions-row">
                    <span className="course-card-actions-status">
                      Status:{" "}
                      <strong>
                        {statusLabel}
                        {statusHint}
                      </strong>
                    </span>
                    <div className="course-card-actions-buttons">
                      <button
                        type="button"
                        title={canManageCourses ? "Mitglieder bearbeiten" : "Nur Admin kann Mitglieder bearbeiten"}
                        aria-label={`Mitglieder bearbeiten ${course.name}`}
                        disabled={!canManageCourses || saving}
                        onClick={() => openMembersModal(course.id)}
                      >
                        <Users size={14} aria-hidden="true" />
                      </button>
                      <button
                        type="button"
                        title={
                          !(
                            canManageCourses ||
                            canCancelTermsForCourse(course) ||
                            canPlanRollingTermsForCourse(course)
                          )
                            ? resolveInstructorCanManageCourseTerms(tenant?.settings) ||
                              resolveInstructorCanPlanRollingCourseTerms(tenant?.settings)
                              ? "Termine nur an eigenen Kursen (Kursleitung zuordnen)"
                              : "Kursterminverwaltung ist studioweit aus"
                            : (course.status ?? "active") === "inactive"
                              ? "Termine ansehen (nur lesbar — für Änderungen Status auf In Planung setzen)"
                              : canManageCourses || canPlanRollingTermsForCourse(course)
                                ? "Termine bearbeiten"
                                : "Termin absagen"
                        }
                        aria-label={
                          (course.status ?? "active") === "inactive"
                            ? `Termine ansehen ${course.name}`
                            : canManageCourses || canPlanRollingTermsForCourse(course)
                              ? `Termine bearbeiten ${course.name}`
                              : `Termin absagen ${course.name}`
                        }
                        disabled={
                          !(
                            canManageCourses ||
                            canCancelTermsForCourse(course) ||
                            canPlanRollingTermsForCourse(course)
                          ) || saving
                        }
                        onClick={() => openDatesModal(course.id)}
                      >
                        <CalendarDays size={14} aria-hidden="true" />
                      </button>
                      <button
                        type="button"
                        title={
                          canManageCourses
                            ? "Kurs bearbeiten"
                            : canConfigureOverbooking
                              ? "Überplanung bearbeiten"
                              : "Nur Admin kann Kurse bearbeiten"
                        }
                        aria-label={
                          canManageCourses
                            ? `Kurs bearbeiten ${course.name}`
                            : `Überplanung bearbeiten ${course.name}`
                        }
                        disabled={!(canManageCourses || canConfigureOverbooking) || saving}
                        onClick={() => openEditModal(course)}
                      >
                        <Pencil size={14} aria-hidden="true" />
                      </button>
                      <button
                        type="button"
                        title={canManageCourses ? "Kurs löschen" : "Nur Admin kann Kurse löschen"}
                        aria-label={`Kurs löschen ${course.name}`}
                        disabled={!canManageCourses || saving}
                        onClick={() => openDeleteModal(course.id)}
                      >
                        <Trash2 size={14} aria-hidden="true" />
                      </button>
                    </div>
                  </div>
                )}
                <CourseCard
                  course={course}
                  allCourses={courses}
                  currentUser={currentUser}
                  actor={actor}
                  participantNameByRef={participantNameByRef}
                  showOverbookingDetails={canSeeCourseManagement}
                  canManageGuestSeats={canManageGuestSeats}
                  onAdjustGuestCount={adjustGuestCount}
                  onPromoteWaitlistPerson={promoteWaitlistPerson}
                  dates={dates}
                  overrides={overrides}
                  enrollments={enrollments}
                  swaps={swaps}
                  participantActionsLocked={
                    !canSeeCourseManagement &&
                    isParticipantCourseWindDown(course, tenant?.settings)
                  }
                  tenantSettings={tenant?.settings}
                  waitlistNoPromoteWithinMinutes={waitlistNoPromoteWithinMinutes}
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
      )}

      <CourseCreateDialog
        open={createOpen}
        saving={saving}
        formError={formError}
        state={createState}
        canSubmit={canSubmitCreate}
        modalRef={createModalRef}
        weekdayOptions={WEEKDAY_OPTIONS}
        statusOptions={STATUS_OPTIONS}
        planningModeOptions={PLANNING_MODE_OPTIONS}
        planningModeHint={planningModeHint}
        instructorCandidates={instructorCandidates}
        instructorCandidatesLoading={instructorCandidatesLoading}
        onKeyDown={handleCreateDialogKeyDown}
        onClose={closeCreateModal}
        onSave={saveCreateCourse}
        onChange={setCreateState}
      />

      <CourseEditDialog
        open={editOpen}
        saving={saving}
        formError={formError}
        state={editState}
        canSubmit={canSubmitEdit}
        modalRef={editModalRef}
        weekdayOptions={WEEKDAY_OPTIONS}
        statusOptions={STATUS_OPTIONS}
        planningModeOptions={PLANNING_MODE_OPTIONS}
        planningModeHint={planningModeHint}
        planningModeLocked={
          !!editTargetCourse &&
          isPlanningModeChangeLocked({
            status: editTargetCourse.status,
            participants: editTargetCourse.participants,
          })
        }
        planningModeLockedHint={PLANNING_MODE_LOCKED_MESSAGE}
        rollingInactiveBlocked={
          !!editTargetCourse &&
          isRollingInactiveBlocked({
            status: editTargetCourse.status,
            planningMode: editTargetCourse.planningMode,
            participants: editTargetCourse.participants,
          })
        }
        rollingInactiveHint={ROLLING_INACTIVE_USE_PLANNED_END_MESSAGE}
        rollingPlanningHorizonWeeks={resolveRollingPlanningHorizonWeeks(tenant?.settings)}
        overbookingOnlyMode={editOverbookingOnly}
        instructorCandidates={instructorCandidates}
        instructorCandidatesLoading={instructorCandidatesLoading}
        onKeyDown={handleEditDialogKeyDown}
        onClose={closeEditModal}
        onSave={saveEditCourse}
        onChange={(next) => setEditState(next)}
      />

      <CourseMembersDialog
        open={!!membersTargetCourse}
        saving={saving}
        courseId={membersTargetCourse?.id}
        courseName={membersTargetCourse?.name}
        courseStatus={membersTargetCourse?.status}
        courseDates={
          membersTargetCourse ? courseDatesForMembersDialog(membersTargetCourse) : []
        }
        courseTime={membersTargetCourse?.time}
        tenantSettings={tenant?.settings}
        enrollments={enrollments}
        maxCapacity={
          membersTargetCourse ? resolveMaxCapacity(membersTargetCourse) : 0
        }
        initialParticipants={membersTargetCourse?.participants ?? []}
        formError={formError}
        modalRef={membersModalRef}
        onKeyDown={(event) => {
          handleFocusTrap(event, membersModalRef);
        }}
        onClose={closeMembersModal}
        onSaveParticipants={saveCourseMembers}
      />

      <CourseDatesDialog
        course={datesTargetCourse ?? null}
        overrides={overrides}
        enrollments={enrollments}
        swaps={swaps}
        canManageCourses={canManageCourses}
        canCancelCourseTerms={
          !!datesTargetCourse && canCancelTermsForCourse(datesTargetCourse)
        }
        canPlanRollingCourseTerms={
          !!datesTargetCourse && canPlanRollingTermsForCourse(datesTargetCourse)
        }
        tenantSettings={tenant?.settings}
        onClose={closeDatesModal}
        onSaved={refreshAfterMutation}
      />

      <CourseDeleteDialog
        open={deleteOpen}
        saving={saving}
        formError={formError}
        courseName={deleteTargetCourse?.name}
        modalRef={deleteModalRef}
        onKeyDown={handleDeleteDialogKeyDown}
        onClose={closeDeleteModal}
        onConfirmDelete={confirmDeleteCourse}
      />
    </>
  );
}
