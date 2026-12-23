import { useCallback, useEffect, useRef } from "react";
import axios from "axios";
import { getEffectiveWaitlist } from "../lib/waitlist";
import { findOverrideForCourseDate, sameInstant } from "../lib/dates";
import { overrideCourseUidFields, swapCourseUidFields } from "../lib/courseUid";
import { Swap, CourseDateOverride, Course, CourseEnrollment, User, TenantSettings } from "shared/types";
import {
  resolveActorParticipantRef,
  includesParticipantRef,
  type ParticipantActor,
} from "shared/participantActor";
import {
  isCancellationReturnRequest,
  placeCancellationReturnRequest,
} from "shared/cancellationReturnRequest";
import {
  addUserUniqueCaseInsensitive,
  canCancelSwap,
  canCreateSwapFromOrigin,
  includesUserCaseInsensitive,
  isShortNoticeCancelled,
  isSwapTargetInCutoffWindow,
  isWithinCancellationSwapCutoff,
  removeUserCaseInsensitive,
  resolveCancellationSwapCutoffMinutes,
} from "shared/cancellationSwapCutoff";
import { resolveWaitlistNoPromoteWithinMinutes } from "shared/waitlistBuffer";
import {
  evaluateStaffOccupancy,
  hasRegularBookingCapacity,
  resolveEffectiveOccupancy,
  resolveMaxCapacity,
  resolveStaffOverCapacityMode,
} from "shared/courseCapacity";
import { resolveEffectiveTermOccupancy, resolveStemForDate } from "shared/courseEnrollment";
import {
  resolveEffectiveTermParticipants,
  withRegularCancellation,
  withoutRegularCancellation,
} from "shared/overrideOccupancy";
import { createSwap, deleteSwap, processPromotions, processRingSwaps } from "../api/swaps";
import { createOverride, updateOverride } from "../api/overrides";
import {
  promoteWaitlistPerson as promoteWaitlistPersonApi,
  type PromoteWaitlistApiError,
} from "../api/promoteWaitlist";
import { apiErrorCode, apiErrorMessage } from "../lib/apiErrorMessage";

function overrideMatchesCourseDate(
  override: CourseDateOverride,
  courseId: number,
  dateIso: string,
): boolean {
  return override.courseId === courseId && sameInstant(override.date, dateIso);
}

function buildOverridePatch(
  before: CourseDateOverride,
  after: CourseDateOverride,
): Partial<CourseDateOverride> {
  const patch: Partial<CourseDateOverride> = {};
  if (JSON.stringify(before.participants) !== JSON.stringify(after.participants)) {
    patch.participants = after.participants;
  }
  if (
    JSON.stringify(before.cancelledParticipants ?? null) !==
    JSON.stringify(after.cancelledParticipants ?? null)
  ) {
    patch.cancelledParticipants = after.cancelledParticipants ?? [];
  }
  if (JSON.stringify(before.swapped) !== JSON.stringify(after.swapped)) {
    patch.swapped = after.swapped;
  }
  if (JSON.stringify(before.waitlist) !== JSON.stringify(after.waitlist)) {
    patch.waitlist = after.waitlist;
  }
  if (
    JSON.stringify(before.shortNoticeCancellations ?? []) !==
    JSON.stringify(after.shortNoticeCancellations ?? [])
  ) {
    patch.shortNoticeCancellations = after.shortNoticeCancellations ?? [];
  }
  return patch;
}

function findOverrideIndex(
  list: CourseDateOverride[],
  courseId: number,
  dateIso: string,
): number {
  // sameInstant / overrideMatchesCourseDate — nicht striktes date === (#462)
  return list.findIndex((o) => overrideMatchesCourseDate(o, courseId, dateIso));
}

function upsertCourseDateOverride(
  prev: CourseDateOverride[],
  next: CourseDateOverride,
  courseId: number,
  dateIso: string,
): CourseDateOverride[] {
  const idx = findOverrideIndex(prev, courseId, dateIso);
  if (idx >= 0) {
    const updated = [...prev];
    updated[idx] = next;
    return updated;
  }
  return [...prev, next];
}

/** Delta-Override: kein Stamm-Copy; Legacy-Snapshots beim Schreiben migrieren. */
function toDeltaOverrideBase(
  course: Course | undefined,
  courseId: number,
  dateIso: string,
  existing?: CourseDateOverride | null,
): CourseDateOverride {
  if (existing && Array.isArray(existing.cancelledParticipants)) {
    return {
      ...existing,
      participants: existing.participants ?? [],
      cancelledParticipants: [...existing.cancelledParticipants],
      swapped: [...(existing.swapped ?? [])],
      waitlist: [...(existing.waitlist ?? [])],
      shortNoticeCancellations: [...(existing.shortNoticeCancellations ?? [])],
    };
  }
  if (existing && course) {
    const resolved = resolveEffectiveTermParticipants(course, existing);
    return {
      ...existing,
      participants: [],
      cancelledParticipants: resolved.cancelledParticipants,
      swapped: resolved.swapped,
      waitlist: [...(existing.waitlist ?? [])],
      shortNoticeCancellations: [...(existing.shortNoticeCancellations ?? [])],
    };
  }
  return {
    courseId,
    date: dateIso,
    participants: [],
    cancelledParticipants: [],
    swapped: [],
    waitlist: [],
    shortNoticeCancellations: [],
    ...(course ? overrideCourseUidFields(course) : {}),
    ...(existing?.anonymousTrialCount ? { anonymousTrialCount: existing.anonymousTrialCount } : {}),
  };
}

async function persistCourseDateOverride(
  courseId: number,
  dateIso: string,
  next: CourseDateOverride,
  exists: boolean,
): Promise<void> {
  const payload: Partial<CourseDateOverride> = {
    participants: next.participants,
    cancelledParticipants: next.cancelledParticipants ?? [],
    swapped: next.swapped ?? [],
    waitlist: next.waitlist ?? [],
    shortNoticeCancellations: next.shortNoticeCancellations ?? [],
  };
  if (next.anonymousTrialCount !== undefined) {
    payload.anonymousTrialCount = next.anonymousTrialCount;
  }
  if (exists) {
    await updateOverride(courseId, dateIso, payload);
  } else {
    await createOverride({ ...next, courseId, date: dateIso });
  }
}

/** Behält shortNotice, falls API-Antwort das Feld (noch) nicht liefert. */
function mergeOverridesPreservingShortNotice(
  prev: CourseDateOverride[],
  next: CourseDateOverride[],
): CourseDateOverride[] {
  return next.map((o) => {
    const prior = prev.find(
      (p) => p.courseId === o.courseId && sameInstant(p.date, o.date),
    );
    if (
      prior?.shortNoticeCancellations?.length &&
      !o.shortNoticeCancellations?.length
    ) {
      return { ...o, shortNoticeCancellations: prior.shortNoticeCancellations };
    }
    return o;
  });
}

function equalsIgnoreCase(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

function matchesNamedParticipant(participantId: string | undefined, ref: string): boolean {
  return participantId != null && equalsIgnoreCase(participantId, ref);
}

function sameParticipantRef(left: string | undefined, right: string | undefined): boolean {
  return left != null && right != null && equalsIgnoreCase(left, right);
}

function isOnStemForDate(
  course: Course,
  enrollments: CourseEnrollment[],
  dateIso: string,
  actor: ParticipantActor,
): boolean {
  const stem = resolveStemForDate(course, enrollments, dateIso);
  const list = stem.length > 0 ? stem : course.participants;
  return includesParticipantRef(list, actor);
}

export function useCourseSwaps(
  courses: Course[],
  overrides: CourseDateOverride[], 
  setOverrides: React.Dispatch<React.SetStateAction<CourseDateOverride[]>>, 
  swaps: Swap[], 
  setSwaps: React.Dispatch<React.SetStateAction<Swap[]>>, 
  currentUser: User,
  actor: ParticipantActor,
  fetchData: () => Promise<void>,
  tenantSettings?: TenantSettings,
  enrollments: CourseEnrollment[] = [],
  waitlistNoPromoteWithinMinutes?: number | null,
) {
  const actorRef = resolveActorParticipantRef(actor);
  const waitlistTargetCutoffMinutes = resolveWaitlistNoPromoteWithinMinutes(
    waitlistNoPromoteWithinMinutes,
    resolveCancellationSwapCutoffMinutes(tenantSettings),
  );
  const requestSwapRef = useRef<(fromCourse: Course, fromDateIso: string, toCourseId: number, toDateIso: string, userName: string) => Promise<void>>(null!);
  // Filtere Overrides für aktuelle und zukünftige Termine
  // Fallback auf leeres Array, wenn overrides undefined oder kein Array ist
  const filteredOverrides = overrides;

  useEffect(() => {
    console.log('🔄 Filtered Overrides:', filteredOverrides);
    console.log('🔄 Swaps:', swaps);
  }, [filteredOverrides, swaps]);

  /**
   * onToggleAbsence: Funktion zum Aktivieren und Deaktivieren von Absagen
   * Wenn ein Tausch bereits aktiv ist, wird er deaktiviert.
   * Wenn ein Tausch nicht existiert, wird er erstellt.
   * Wenn ein Tausch offen ist, wird er abgelehnt.
   * @param {Course} course - der Kurs, für den der Tausch erstellt werden soll
   * @param {string} dateIso - das Datum im ISO-Format, für den der Tausch erstellt werden soll
   * @param {string} userName - der Benutzername, unter dem der Tausch erstellt werden soll
   */
  const cleanupPendingSwapsFromOrigin = useCallback(
    async (fromCourseId: number, fromDateIso: string, userName: string) => {
      const pendingFromOrigin = swaps.filter(
        (s) =>
          s.status === "pending" &&
          matchesNamedParticipant(s.participantId, userName) &&
          s.fromCourseId === fromCourseId &&
          s.fromDate === fromDateIso,
      );
      if (pendingFromOrigin.length === 0) return;

      await Promise.all(pendingFromOrigin.map((s) => deleteSwap(s)));
      setSwaps((prev) =>
        prev.filter(
          (s) =>
            !pendingFromOrigin.some(
              (p) =>
                p.fromCourseId === s.fromCourseId &&
                p.fromDate === s.fromDate &&
                p.toCourseId === s.toCourseId &&
                p.toDate === s.toDate &&
                sameParticipantRef(p.participantId, s.participantId),
            ),
        ),
      );
      setOverrides((prev) =>
        prev.map((o) => {
          const affected = pendingFromOrigin.filter(
            (p) => p.toCourseId === o.courseId && p.toDate === o.date,
          );
          if (affected.length === 0) return o;
          const usersToRemove = new Set(
            affected.flatMap((p) => (p.participantId ? [p.participantId.toLowerCase()] : [])),
          );
          const waitlistAfter = (o.waitlist ?? []).filter((u) => !usersToRemove.has(u.toLowerCase()));
          if (waitlistAfter.length === (o.waitlist ?? []).length) return o;
          updateOverride(o.courseId, o.date, { waitlist: waitlistAfter });
          return { ...o, waitlist: waitlistAfter };
        }),
      );
    },
    [swaps, setOverrides, setSwaps],
  );

  const cleanupAllSwapsFromOrigin = useCallback(
    async (fromCourseId: number, fromDateIso: string, userName: string) => {
      const originSwaps = swaps.filter(
        (s) =>
          matchesNamedParticipant(s.participantId, userName) &&
          s.fromCourseId === fromCourseId &&
          sameInstant(s.fromDate, fromDateIso),
      );
      if (originSwaps.length === 0) return;

      await Promise.all(originSwaps.map((s) => deleteSwap(s)));
      setSwaps((prev) =>
        prev.filter(
          (s) =>
            !originSwaps.some(
              (o) =>
                sameParticipantRef(o.participantId, s.participantId) &&
                o.fromCourseId === s.fromCourseId &&
                sameInstant(o.fromDate, s.fromDate) &&
                o.toCourseId === s.toCourseId &&
                sameInstant(o.toDate, s.toDate),
            ),
        ),
      );

      setOverrides((prev) =>
        prev.map((o) => {
          const next = { ...o };
          const before = { ...o };
          for (const swap of originSwaps) {
            if (overrideMatchesCourseDate(o, swap.fromCourseId, swap.fromDate)) {
              if (swap.status === "active") {
                next.swapped = (next.swapped ?? []).filter((u) => !matchesNamedParticipant(swap.participantId, u));
                next.participants = next.participants.filter((p) => !matchesNamedParticipant(swap.participantId, p));
              } else {
                next.waitlist = (next.waitlist ?? []).filter((u) => !matchesNamedParticipant(swap.participantId, u));
              }
            }
            if (overrideMatchesCourseDate(o, swap.toCourseId, swap.toDate)) {
              if (swap.status === "active") {
                next.participants = next.participants.filter((p) => !matchesNamedParticipant(swap.participantId, p));
                next.swapped = (next.swapped ?? []).filter((u) => !matchesNamedParticipant(swap.participantId, u));
                // #462: hängendes SN am Ziel mitentfernen
                if (swap.participantId) {
                  next.shortNoticeCancellations = removeUserCaseInsensitive(
                    next.shortNoticeCancellations ?? [],
                    swap.participantId,
                  );
                }
              } else {
                next.waitlist = (next.waitlist ?? []).filter((u) => !matchesNamedParticipant(swap.participantId, u));
              }
            }
          }
          if (
            JSON.stringify(before.participants) !== JSON.stringify(next.participants) ||
            JSON.stringify(before.swapped) !== JSON.stringify(next.swapped) ||
            JSON.stringify(before.waitlist) !== JSON.stringify(next.waitlist) ||
            JSON.stringify(before.shortNoticeCancellations ?? []) !==
              JSON.stringify(next.shortNoticeCancellations ?? [])
          ) {
            updateOverride(o.courseId, o.date, {
              participants: next.participants,
              swapped: next.swapped,
              waitlist: next.waitlist,
              shortNoticeCancellations: next.shortNoticeCancellations ?? [],
            });
          }
          return next;
        }),
      );
    },
    [swaps, setOverrides, setSwaps],
  );

  const onToggleAbsence = useCallback(
    async (course: Course, dateIso: string, userName: string) => {
      try {
      const cutoffMinutes = resolveCancellationSwapCutoffMinutes(tenantSettings);
      const inCutoff = isWithinCancellationSwapCutoff(dateIso, course.time, cutoffMinutes);

      const existingOverride = filteredOverrides.find((o) =>
        overrideMatchesCourseDate(o, course.id, dateIso),
      );
      const isSn = isShortNoticeCancelled(existingOverride, userName);
      const effectiveParticipants = resolveEffectiveTermOccupancy(
        course,
        existingOverride,
        enrollments,
        dateIso,
      ).participants;
      const isIn = includesUserCaseInsensitive(effectiveParticipants, userName);

      // Absage (nicht RC-Rücknahme) blockieren, solange aktiver Tausch vom Ursprung läuft.
      // RC-Rücknahme darf aktive zukünftige Swaps mit Warnung aufheben (docs/short-notice-cancellation.md).
      const hasActiveSwapFromOrigin = swaps.some(
        (s: Swap) =>
          matchesNamedParticipant(s.participantId, userName) &&
          s.fromCourseId === course.id &&
          sameInstant(s.fromDate, dateIso) &&
          s.status === "active",
      );
      if (hasActiveSwapFromOrigin && (isIn || isSn)) {
        alert("Absagen nicht möglich, solange ein aktiver Tausch vom Ursprungstermin besteht.");
        return false;
      }

      if (isIn && !isSn && !inCutoff) {
        const waitlist = getEffectiveWaitlist(course, filteredOverrides, dateIso);
        if (waitlist.length > 0) {
          const proceed = confirm(
            `Achtung: Für diesen Termin existiert eine Warteliste (${waitlist.length} Person(en)). ` +
              `Deine Absage hat direkte Auswirkungen – jemand rückt automatisch nach. Möchtest du fortfahren?`,
          );
          if (!proceed) return false;
        }
      }

      const originSwaps = swaps.filter(
        (s) =>
          matchesNamedParticipant(s.participantId, userName) &&
          s.fromCourseId === course.id &&
          sameInstant(s.fromDate, dateIso),
      );
      const pendingCount = originSwaps.filter((s) => s.status === "pending").length;
      const activeFutureCount = originSwaps.filter(
        (s) => s.status === "active" && new Date(s.toDate) >= new Date(),
      ).length;
      const activePastCount = originSwaps.filter(
        (s) => s.status === "active" && new Date(s.toDate) < new Date(),
      ).length;

      const existingIndex = findOverrideIndex(filteredOverrides, course.id, dateIso);
      const baseOverride = toDeltaOverrideBase(
        course,
        course.id,
        dateIso,
        existingIndex >= 0 ? filteredOverrides[existingIndex] : null,
      );

      const maxCapacity = resolveMaxCapacity(course);
      let nextCancelled = [...(baseOverride.cancelledParticipants ?? [])];
      let nextSwapped = [...(baseOverride.swapped ?? [])];
      let nextShortNotice = [...(baseOverride.shortNoticeCancellations ?? [])];
      let nextWaitlist = [...(baseOverride.waitlist ?? [])];
      const onStem = isOnStemForDate(course, enrollments, dateIso, actor);
      let returnRequested = false;

      if (!isIn && !isSn) {
        if (activePastCount > 0) {
          alert("Diese Absage kann nicht mehr zurückgenommen werden, weil ein aktiver Tausch in der Vergangenheit liegt.");
          return false;
        }
        const previewCancelled = withoutRegularCancellation(nextCancelled, userName);
        const previewSwapped = onStem
          ? nextSwapped
          : addUserUniqueCaseInsensitive(nextSwapped, userName);
        const preview = resolveEffectiveTermOccupancy(
          course,
          {
            ...baseOverride,
            cancelledParticipants: previewCancelled,
            swapped: previewSwapped,
          },
          enrollments,
          dateIso,
        );
        const nextOccupancy = resolveEffectiveOccupancy(
          preview.participants.length,
          baseOverride.anonymousTrialCount,
        );
        if (nextOccupancy > maxCapacity) {
          // #453: kein Platz bis Raumgrenze → RC bleibt, Anfrage vorn auf der Warteliste.
          if (isCancellationReturnRequest(userName, nextCancelled, nextWaitlist)) {
            alert("Du stehst schon mit einer Anfrage auf Rücknahme auf der Warteliste.");
            return false;
          }
          const proceed = confirm(
            "Kein freier Platz bis zur Raumgrenze. Anfrage auf Rücknahme stellen? Du bleibst abgesagt und stehst auf der Warteliste vor normalen Tauschanfragen. Vor dem Cutoff kommst du automatisch zurück, sobald ein Platz frei ist, auch innerhalb deines eigenen Zeitpuffers. Offene Tausche von diesem Termin enden dann.",
          );
          if (!proceed) return false;
          nextWaitlist = placeCancellationReturnRequest(nextWaitlist, nextCancelled, userName);
          returnRequested = true;
        } else {
          const warningParts: string[] = [
            "Absage zurücknehmen und wieder am Termin teilnehmen?",
            "Der Anspruch auf Ersatztermin erlischt.",
          ];
          if (pendingCount > 0) {
            warningParts.push(`Offene Tauschanfragen (${pendingCount}) werden gelöscht.`);
          }
          if (activeFutureCount > 0) {
            warningParts.push(`Aktive zukünftige Tauschvorgänge (${activeFutureCount}) werden aufgehoben.`);
          }
          const proceed = confirm(warningParts.join(" "));
          if (!proceed) return false;
          if (originSwaps.length > 0) {
            await cleanupAllSwapsFromOrigin(course.id, dateIso, userName);
          }
          nextCancelled = previewCancelled;
          nextSwapped = previewSwapped;
          nextWaitlist = removeUserCaseInsensitive(nextWaitlist, userName);
        }
      } else if (isSn) {
        nextShortNotice = removeUserCaseInsensitive(nextShortNotice, userName);
      } else if (isIn && inCutoff) {
        nextShortNotice = addUserUniqueCaseInsensitive(nextShortNotice, userName);
      } else if (isIn) {
        if (onStem) {
          nextCancelled = withRegularCancellation(nextCancelled, userName);
        }
        nextSwapped = removeUserCaseInsensitive(nextSwapped, userName);
      }

      const nextOverride: CourseDateOverride = {
        ...baseOverride,
        participants: [],
        cancelledParticipants: nextCancelled,
        swapped: nextSwapped,
        waitlist: nextWaitlist,
        shortNoticeCancellations: nextShortNotice,
      };

      await persistCourseDateOverride(course.id, dateIso, nextOverride, existingIndex >= 0);
      setOverrides((prev) => upsertCourseDateOverride(prev, nextOverride, course.id, dateIso));

      if (isIn && !isSn && inCutoff) {
        await cleanupPendingSwapsFromOrigin(course.id, dateIso, userName);
      }

      console.log('Calling processPromotions for onToggleAbsence...');
      const response = await processPromotions(); // Nachrücken übernehmen
      console.log('processPromotions completed, calling fetchData...');

      if (response && response.swaps && response.overrides) {
        setSwaps(response.swaps);
        setOverrides((prev) => mergeOverridesPreservingShortNotice(prev, response.overrides!));
      } else {
        console.warn('No valid response from processPromotions, falling back to fetchData');
        await fetchData();
      }

      return returnRequested ? "returnRequested" : true;
    } catch (err) {
      console.error('Error in onToggleAbsence:', err);
      const apiError =
        err &&
        typeof err === "object" &&
        "response" in err &&
        (err as { response?: { data?: { error?: unknown } } }).response?.data?.error;
      const detail = typeof apiError === "string" && apiError.trim() ? apiError.trim() : null;
      alert(
        detail
          ? `Absage konnte nicht gespeichert werden: ${detail}`
          : "Fehler beim Speichern der Absage. Bitte erneut versuchen.",
      );
      await fetchData();
      return false;
    }
    },
    // courses, currentUser.nickname kept so callback updates when they change
    // eslint-disable-next-line react-hooks/exhaustive-deps -- setOverrides/setSwaps stable; courses/nickname intentional
    [courses, filteredOverrides, enrollments, swaps, actorRef, fetchData, setOverrides, setSwaps, tenantSettings, cleanupPendingSwapsFromOrigin, cleanupAllSwapsFromOrigin]
  );

  /**
   * Bestätigt einen Tausch.
   * @param {Course} fromCourse - der Kurs, von dem der Tausch kommt
   * @param {string} fromDateIso - das Datum des Tausches im ISO-Format
   * @param {number} toCourseId - die ID des Kurses, zu dem der Tausch geht
   * @param {string} toDateIso - das Datum des Tausches im ISO-Format
   * @param {string} userName - der Name des Benutzers, der den Tausch durchführen soll
   * @returns {Promise<void>} - das zurückgegebene Promise
   */
  const assertCanSwapFromOrigin = (fromCourse: Course, fromDateIso: string, userName: string) => {
    const override = filteredOverrides.find(
      (o) => o.courseId === fromCourse.id && o.date === fromDateIso,
    );
    const participants = resolveEffectiveTermOccupancy(
      fromCourse,
      override,
      enrollments,
      fromDateIso,
    ).participants;
    const originallyParticipant = resolveStemForDate(fromCourse, enrollments, fromDateIso).some((p) =>
      equalsIgnoreCase(p, userName),
    );
    if (
      !canCreateSwapFromOrigin({
        isoDate: fromDateIso,
        courseTime: fromCourse.time,
        tenantSettings,
        override,
        userName,
        participants,
        originallyParticipant,
      })
    ) {
      alert("In diesem Zeitfenster ist kein Tausch vom Ursprungstermin mehr möglich.");
      return false;
    }
    return true;
  };

  const assertSwapTargetNotInCutoff = (targetCourse: Course, toDateIso: string): boolean => {
    if (isSwapTargetInCutoffWindow(toDateIso, targetCourse.time, tenantSettings)) {
      alert(
        "Für diesen Zieltermin ist keine Tauschanfrage mehr möglich (kurz vor Kursbeginn).",
      );
      return false;
    }
    return true;
  };

  const confirmSwap = useCallback(
    async (fromCourse: Course, fromDateIso: string, toCourseId: number, toDateIso: string, userName: string) => {
      try {
        if (!assertCanSwapFromOrigin(fromCourse, fromDateIso, userName)) return;

        // Swap nur 1x aktiv pro User+Termin
        // TODO: nur zur Sicherheit hier drin, Prüfen!!!
        const existing = swaps.find(
          (s) =>
            matchesNamedParticipant(s.participantId, userName) &&
            s.fromCourseId === fromCourse.id &&
            s.fromDate === fromDateIso &&
            s.status === "active"
        );
        if (existing) {
          alert("Du hast bereits einen aktiven Tausch für diesen Termin!");
          return;
        }

        // Kapazitäts-Check (vorher, damit nichts halb geändert wird)
        const targetCourse = courses.find((c) => c.id === toCourseId);
        if (!targetCourse) {
          alert("Zielkurs nicht gefunden.");
          return;
        }
        if (!assertSwapTargetNotInCutoff(targetCourse, toDateIso)) return;

        const existingTargetOverride = filteredOverrides.find(
          (o) => o.courseId === toCourseId && o.date === toDateIso
        );

        // Wenn es bereits eine Warteliste gibt -> NICHT bestätigen, sondern in die Warteliste (requestSwap)
        const hasWaitlist =
          !!(existingTargetOverride && Array.isArray(existingTargetOverride.waitlist) && existingTargetOverride.waitlist.length > 0);

        if (hasWaitlist) {
          // automatischer Fallback: statt direktem Eintragen -> Warteliste
          requestSwapRef.current(fromCourse, fromDateIso, toCourseId, toDateIso, userName);
          alert("Dieser Termin hat bereits eine Warteliste. Du wurdest in die Warteliste eingetragen.");
          return;
        }

        const effectiveTargetParticipants = resolveEffectiveTermOccupancy(
          targetCourse,
          existingTargetOverride,
          enrollments,
          toDateIso,
        ).participants;

        if (!hasRegularBookingCapacity(effectiveTargetParticipants.length, targetCourse)) {
          alert("Der gewählte Ersatztermin ist inzwischen voll.");
          return;
        }

        // Overrides zuerst serverseitig persistieren (wie Absage), erst dann Swap aktiv.
        // Früher: API-Calls in setOverrides ohne await → Race: Ziel ok, Ursprung fehlt (#411).
        const originIdx = findOverrideIndex(filteredOverrides, fromCourse.id, fromDateIso);
        const originOverride = toDeltaOverrideBase(
          fromCourse,
          fromCourse.id,
          fromDateIso,
          originIdx >= 0 ? filteredOverrides[originIdx] : null,
        );
        const onOriginStem = isOnStemForDate(fromCourse, enrollments, fromDateIso, actor);
        const originNextOverride: CourseDateOverride = {
          ...originOverride,
          participants: [],
          cancelledParticipants: onOriginStem
            ? withRegularCancellation(originOverride.cancelledParticipants, userName)
            : [...(originOverride.cancelledParticipants ?? [])],
          swapped: removeUserCaseInsensitive(originOverride.swapped ?? [], userName),
          waitlist: removeUserCaseInsensitive(originOverride.waitlist ?? [], userName),
        };

        const targetIdx = findOverrideIndex(filteredOverrides, toCourseId, toDateIso);
        const targetOverride = toDeltaOverrideBase(
          targetCourse,
          toCourseId,
          toDateIso,
          targetIdx >= 0 ? filteredOverrides[targetIdx] : null,
        );
        const targetNextOverride: CourseDateOverride = {
          ...targetOverride,
          participants: [],
          cancelledParticipants: targetOverride.cancelledParticipants ?? [],
          swapped: addUserUniqueCaseInsensitive(targetOverride.swapped ?? [], userName),
          waitlist: removeUserCaseInsensitive(targetOverride.waitlist ?? [], userName),
        };

        await persistCourseDateOverride(fromCourse.id, fromDateIso, originNextOverride, originIdx >= 0);
        await persistCourseDateOverride(toCourseId, toDateIso, targetNextOverride, targetIdx >= 0);
        setOverrides((prev) => {
          let next = upsertCourseDateOverride(prev, originNextOverride, fromCourse.id, fromDateIso);
          next = upsertCourseDateOverride(next, targetNextOverride, toCourseId, toDateIso);
          return next;
        });

        // Swap-Verwaltung
        const newSwap: Swap = {
          participantId: userName,
          fromCourseId: fromCourse.id,
          fromDate: fromDateIso,
          toCourseId,
          toDate: toDateIso,
          status: 'active',
          ...swapCourseUidFields(fromCourse, targetCourse),
        };
        await createSwap(newSwap);

        // Nach erfolgreichem Tausch alle übrigen pending Anfragen vom selben Ursprung auflösen.
        const pendingFromSameOrigin = swaps.filter(
          (s) =>
            s.status === "pending" &&
            matchesNamedParticipant(s.participantId, userName) &&
            s.fromCourseId === fromCourse.id &&
            s.fromDate === fromDateIso &&
            !(s.toCourseId === toCourseId && s.toDate === toDateIso)
        );
        if (pendingFromSameOrigin.length > 0) {
          await Promise.all(
            pendingFromSameOrigin.map(async (pending) => {
              try {
                await deleteSwap(pending);
              } catch (err) {
                // createSwap räumt übrige pending Anfragen bereits serverseitig auf.
                if (axios.isAxiosError(err) && err.response?.status === 404) return;
                throw err;
              }
            }),
          );

          setOverrides((prev) =>
            prev.map((override) => {
              const affectedPending = pendingFromSameOrigin.filter((swap) =>
                overrideMatchesCourseDate(override, swap.toCourseId, swap.toDate),
              );
              if (affectedPending.length === 0) return override;
              const usersToRemove = new Set(
                affectedPending.flatMap((swap) =>
                  swap.participantId ? [swap.participantId.toLowerCase()] : [],
                ),
              );
              const waitlistBefore = override.waitlist ?? [];
              const waitlistAfter = waitlistBefore.filter(
                (entry) => !usersToRemove.has(entry.toLowerCase())
              );
              if (waitlistAfter.length === waitlistBefore.length) return override;
              updateOverride(override.courseId, override.date, { waitlist: waitlistAfter });
              return {
                ...override,
                waitlist: waitlistAfter,
              };
            })
          );
        }

        console.log('Calling processPromotions for confirmSwap...');
        const response = await processPromotions();
        console.log('processPromotions response:', response);

        if (response && response.swaps && response.overrides) {
          setSwaps(response.swaps);
          setOverrides((prev) => mergeOverridesPreservingShortNotice(prev, response.overrides!));
        } else {
          console.warn('No valid response from processPromotions, falling back to fetchData');
          await fetchData();
        }
      } catch (err) {
        console.error('Error in confirmSwap:', err);
        alert('Fehler beim Bestätigen des Tauschs. Daten werden neu geladen.');
        await fetchData();
      }
    },
    // requestSwap via ref to avoid circular dependency (confirmSwap -> requestSwap)
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [courses, filteredOverrides, enrollments, swaps, actorRef, fetchData, setOverrides, setSwaps, tenantSettings]
  );

  /**
   * Swap löschen / am Ziel kurzfristig absagen.
   *
   * `clickedDateIso` ist nötig, damit Same-Course-Datums-Tausche (Ursprung und Ziel
   * gleiche Kurs-ID) Origin vs. Ziel korrekt unterscheiden (#458).
   */
  const cancelSwap = useCallback(
    async (swap: Swap, clickedCourseId: number, clickedDateIso: string) => {
      try {
        console.log("[cancelSwap use] START", { swap, clickedCourseId, clickedDateIso, swaps });
        if (!canCancelSwap(swap, courses)) {
          alert(
            swap.status === "active"
              ? "Dieser Tausch kann nicht mehr abgebrochen werden — der Zieltermin liegt in der Vergangenheit."
              : "Dieser Tausch kann nicht mehr abgebrochen werden — Ursprung und Zieltermin liegen in der Vergangenheit.",
          );
          return;
        }
        // Kurs-ID allein reicht nicht: Rolling-Kurse tauschen oft zwischen zwei Terminen desselben Kurses.
        const isOrigin =
          swap.fromCourseId === clickedCourseId && sameInstant(swap.fromDate, clickedDateIso);
        const targetCourse = courses.find((c) => c.id === swap.toCourseId);
        const cutoffMinutes = resolveCancellationSwapCutoffMinutes(tenantSettings);
        const targetInCutoff =
          targetCourse &&
          isWithinCancellationSwapCutoff(swap.toDate, targetCourse.time, cutoffMinutes);

        if (swap.status === "active" && !isOrigin && targetInCutoff) {
          const participantId = swap.participantId;
          if (!participantId) {
            console.error("Invalid swap data: missing participantId", swap);
            return;
          }
          const targetOverride = findOverrideForCourseDate(
            filteredOverrides,
            swap.toCourseId,
            swap.toDate,
          );
          const isSn = isShortNoticeCancelled(targetOverride, participantId);
          const baseOverride = toDeltaOverrideBase(
            targetCourse,
            swap.toCourseId,
            swap.toDate,
            targetOverride ?? null,
          );
          const nextShortNotice = isSn
            ? removeUserCaseInsensitive(baseOverride.shortNoticeCancellations ?? [], participantId)
            : addUserUniqueCaseInsensitive(baseOverride.shortNoticeCancellations ?? [], participantId);
          const nextSwapped = addUserUniqueCaseInsensitive(baseOverride.swapped ?? [], participantId);

          const nextOverride: CourseDateOverride = {
            ...baseOverride,
            participants: [],
            cancelledParticipants: baseOverride.cancelledParticipants ?? [],
            swapped: nextSwapped,
            shortNoticeCancellations: nextShortNotice,
          };
          const idx = findOverrideIndex(filteredOverrides, swap.toCourseId, swap.toDate);
          try {
            await persistCourseDateOverride(
              swap.toCourseId,
              swap.toDate,
              nextOverride,
              idx >= 0,
            );
            setOverrides((prev) =>
              upsertCourseDateOverride(prev, nextOverride, swap.toCourseId, swap.toDate),
            );
          } catch (err) {
            console.error("Error in cancelSwap (cutoff SN):", err);
            alert("Fehler beim Speichern der Absage. Bitte erneut versuchen.");
            await fetchData();
          }
          return;
        }

        console.log("[cancelSwap] START", { swap, clickedCourseId, clickedDateIso, isOrigin });

        const swapsToDelete = isOrigin
          ? swaps.filter((s) => {
              if (
                s.participantId !== swap.participantId ||
                s.fromCourseId !== swap.fromCourseId ||
                s.fromDate !== swap.fromDate
              ) {
                return false;
              }
              if (s.status === "pending") return true;
              // Offene Anfrage abbrechen darf einen erfüllten Tausch nicht mitlöschen.
              if (swap.status !== "active") return false;
              return canCancelSwap(s, courses);
            })
          : [swap];

        // Overrides zuerst bereinigen, dann Swap löschen (#458): sonst bleibt bei
        // abgelehntem Override-Update (z. B. Cutoff) die Person in `swapped` ohne Swap.
        const overridePatches: Array<{
          courseId: number;
          date: string;
          patch: Partial<CourseDateOverride>;
          next: CourseDateOverride;
        }> = [];

        const nextOverrides = filteredOverrides.map((o) => {
          const newO = { ...o };
          const before = { ...o };

          for (const s of swapsToDelete) {
            if (!s.participantId) continue;
            const userLower = s.participantId.toLowerCase();

            if (
              isOrigin &&
              overrideMatchesCourseDate(o, s.fromCourseId, s.fromDate) &&
              s.status === "active"
            ) {
              // Ursprung bleibt RC; nur Swap-Reste bereinigen
              newO.swapped = (newO.swapped ?? []).filter((u) => u.toLowerCase() !== userLower);
              if (Array.isArray(newO.cancelledParticipants)) {
                newO.participants = [];
              } else {
                newO.participants = (newO.participants ?? []).filter(
                  (p) => p.toLowerCase() !== userLower,
                );
              }
            }

            const cleansTarget =
              (isOrigin && overrideMatchesCourseDate(o, s.toCourseId, s.toDate)) ||
              (!isOrigin && overrideMatchesCourseDate(o, swap.toCourseId, swap.toDate));

            if (cleansTarget) {
              if (s.status === "active") {
                newO.swapped = (newO.swapped ?? []).filter((u) => u.toLowerCase() !== userLower);
                // Full-Cancel: hängendes SN mitentfernen, sonst bleibt Platz „belegt“ (#462)
                newO.shortNoticeCancellations = removeUserCaseInsensitive(
                  newO.shortNoticeCancellations ?? [],
                  s.participantId,
                );
                if (Array.isArray(newO.cancelledParticipants)) {
                  newO.participants = [];
                } else {
                  newO.participants = (newO.participants ?? []).filter(
                    (p) => p.toLowerCase() !== userLower,
                  );
                }
              } else if (s.status === "pending") {
                newO.waitlist = (newO.waitlist ?? []).filter((u) => u.toLowerCase() !== userLower);
              }
            }
          }

          const patch = buildOverridePatch(before, newO);
          if (Object.keys(patch).length > 0) {
            overridePatches.push({
              courseId: o.courseId,
              date: o.date,
              patch,
              next: newO,
            });
          }
          return newO;
        });

        await Promise.all(
          overridePatches.map(({ courseId, date, patch }) => updateOverride(courseId, date, patch)),
        );
        if (overridePatches.length > 0) {
          setOverrides(() => nextOverrides);
        }

        await Promise.all(
          swapsToDelete.map(async (s) => {
            if (!s.fromDate || !s.fromCourseId || !s.toDate || !s.toCourseId || !s.participantId) {
              console.error("Invalid swap data:", s);
              return;
            }
            console.log("[cancelSwap] Deleting swap:", s);
            await deleteSwap(s);
          }),
        );

        try {
          await processRingSwaps();
        } catch (ringError) {
          console.warn("processRingSwaps failed after cancelSwap, continue with processPromotions", ringError);
        }

        console.log('Calling processPromotions for cancelSwap...');
        const response = await processPromotions();
        console.log('processPromotions response:', response);

        if (response && response.swaps && response.overrides) {
          setSwaps(response.swaps);
          setOverrides((prev) => mergeOverridesPreservingShortNotice(prev, response.overrides!));
        } else {
          console.warn('No valid response from processPromotions, falling back to fetchData');
          await fetchData();
        }
      } catch (err) {
        console.error('Error in cancelSwap:', err);
        alert('Fehler beim Stornieren des Tauschs. Daten werden neu geladen.');
        await fetchData();
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps -- actorRef intentional for refresh
    [swaps, courses, filteredOverrides, enrollments, actorRef, fetchData, setOverrides, setSwaps, tenantSettings]
  );

  /**
   * Tausch anfragen
   * @param {Course} fromCourse - Quellkurs
   * @param {string} fromDateIso - Quell-Datum (ISO-String)
   * @param {number} toCourseId - Zielkurs-ID
   * @param {string} toDateIso - Ziel-Datum (ISO-String)
   * @param {string} userName - Name des anfragenden Nutzers
   * @returns {Promise<void>} - Daten werden neu geladen, wenn der Tausch erfolgreich war
   */
  const requestSwap = useCallback(
    async (fromCourse: Course, fromDateIso: string, toCourseId: number, toDateIso: string, userName: string) => {
      try {
        if (!assertCanSwapFromOrigin(fromCourse, fromDateIso, userName)) return;

        const existingActive = swaps.find(
          (s) =>
            matchesNamedParticipant(s.participantId, userName) &&
            s.fromCourseId === fromCourse.id &&
            s.fromDate === fromDateIso &&
            s.status === "active",
        );
        if (existingActive) {
          alert("Du hast bereits einen aktiven Tausch für diesen Termin!");
          return;
        }

        // 1) prüfen, ob schon ein Swap existiert
        const existing = swaps.find(
          (s) =>
            matchesNamedParticipant(s.participantId, userName) &&
            s.fromCourseId === fromCourse.id &&
            s.fromDate === fromDateIso &&
            s.toCourseId === toCourseId &&
            sameInstant(s.toDate, toDateIso),
        );
        if (existing) {
          alert("Du hast diese Anfrage bereits gestellt!");
          return;
        }

        // 2) Zielkurs suchen
        const targetCourse = courses.find((c) => c.id === toCourseId);
        if (!targetCourse) {
          alert("Zielkurs nicht gefunden.");
          return;
        }
        if (
          isWithinCancellationSwapCutoff(
            toDateIso,
            targetCourse.time,
            waitlistTargetCutoffMinutes,
          )
        ) {
          alert(
            "Für diesen Zieltermin ist keine Wartelisten-Anfrage mehr möglich (persönlicher Zeitpuffer / Absagefrist).",
          );
          return;
        }

        const existingTargetOverride = findOverrideForCourseDate(
          filteredOverrides,
          toCourseId,
          toDateIso,
        );
        const targetDateKey = existingTargetOverride?.date ?? toDateIso;

        const hasPendingSwapToTarget = swaps.some(
          (s) =>
            s.status === "pending" &&
            matchesNamedParticipant(s.participantId, userName) &&
            s.fromCourseId === fromCourse.id &&
            s.fromDate === fromDateIso &&
            s.toCourseId === toCourseId &&
            sameInstant(s.toDate, targetDateKey),
        );

        // 3) Warteliste in Overrides ergänzen (API-Aufrufe außerhalb von setState)
        const userNameLowerForWaitlist = userName.toLowerCase();

        const appendWaitlist = (current: string[] | undefined): string[] => {
          const base = current ?? [];
          if (base.some((entry) => entry.toLowerCase() === userNameLowerForWaitlist)) {
            return base;
          }
          return [...base, userName];
        };

        const persistWaitlistUpdate = async (nextWaitlist: string[]) => {
          await updateOverride(toCourseId, targetDateKey, { waitlist: nextWaitlist });
          setOverrides((prev) =>
            prev.map((o) =>
              overrideMatchesCourseDate(o, toCourseId, targetDateKey)
                ? { ...o, waitlist: nextWaitlist }
                : o,
            ),
          );
        };

        const alreadyOnWaitlist = existingTargetOverride?.waitlist?.some(
          (entry) => entry.toLowerCase() === userNameLowerForWaitlist,
        );

        if (alreadyOnWaitlist && hasPendingSwapToTarget) {
          alert("Du hast diese Anfrage bereits gestellt!");
          return;
        }

        if (!alreadyOnWaitlist) {
          if (existingTargetOverride) {
            await persistWaitlistUpdate(appendWaitlist(existingTargetOverride.waitlist));
          } else {
            const nextOverride: CourseDateOverride = {
              courseId: toCourseId,
              date: targetDateKey,
              participants: [],
              cancelledParticipants: [],
              swapped: [],
              waitlist: [userName],
              ...overrideCourseUidFields(targetCourse),
            };
            try {
              await createOverride(nextOverride);
              setOverrides((prev) => [...prev, nextOverride]);
            } catch (err) {
              if (axios.isAxiosError(err) && err.response?.status === 409) {
                const existingWaitlist = Array.isArray(err.response.data?.override?.waitlist)
                  ? (err.response.data.override.waitlist as string[])
                  : [];
                const nextWaitlist = appendWaitlist(existingWaitlist);
                if (
                  nextWaitlist.some((entry) => entry.toLowerCase() === userNameLowerForWaitlist)
                ) {
                  await persistWaitlistUpdate(nextWaitlist);
                }
              } else {
                throw err;
              }
            }
          }
        }

        // 4) Swap mit Status "pending" speichern
        const newSwap: Swap = {
          participantId: userName,
          fromCourseId: fromCourse.id,
          fromDate: fromDateIso,
          toCourseId,
          toDate: targetDateKey,
          status: 'pending',
          ...swapCourseUidFields(fromCourse, targetCourse),
        };
        await createSwap(newSwap);

        console.log("Calling processRingSwaps for requestSwap...");
        try {
          const ringResult = await processRingSwaps();
          console.log("processRingSwaps response:", ringResult);
        } catch (ringError) {
          // Ringtausch-Analyse ist entkoppelt; Fehler blockieren den normalen Promotion-Flow nicht.
          console.warn("processRingSwaps failed, continue with processPromotions", ringError);
        }

        console.log('Calling processPromotions for requestSwap...');
        const response = await processPromotions();
        console.log('processPromotions response:', response);

        if (response && response.swaps && response.overrides) {
          setSwaps(response.swaps);
          setOverrides((prev) => mergeOverridesPreservingShortNotice(prev, response.overrides!));
        } else {
          console.warn('No valid response from processPromotions, falling back to fetchData');
          await fetchData();
        }
      } catch (err) {
        console.error('Error in requestSwap:', err);
        alert('Fehler beim Anfragen des Tauschs. Daten werden neu geladen.');
        await fetchData();
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps -- actorRef intentional for refresh
    [
      courses,
      swaps,
      filteredOverrides,
      enrollments,
      actorRef,
      fetchData,
      setOverrides,
      setSwaps,
      tenantSettings,
      waitlistTargetCutoffMinutes,
    ]
  );

  requestSwapRef.current = requestSwap;

  const adjustGuestCount = useCallback(
    async (course: Course, dateIso: string, delta: 1 | -1) => {
      const existingIndex = findOverrideIndex(filteredOverrides, course.id, dateIso);
      const existing = existingIndex >= 0 ? filteredOverrides[existingIndex] : null;
      const effectiveNamed = resolveEffectiveTermOccupancy(
        course,
        existing,
        enrollments,
        dateIso,
      ).participants;
      const currentGuests = existing?.anonymousTrialCount ?? 0;
      const nextGuests = currentGuests + delta;
      if (nextGuests < 0) return;

      let confirmExceedMaxCapacity = false;
      if (delta > 0) {
        const evaluation = evaluateStaffOccupancy(
          effectiveNamed.length,
          course,
          nextGuests,
          resolveStaffOverCapacityMode(tenantSettings),
        );
        if (evaluation.status === "blocked") {
          alert(evaluation.message);
          return;
        }
        if (evaluation.status === "needs_confirm") {
          const ok = window.confirm(
            `${evaluation.message}\n\nTrotzdem Gastplatz hinzufügen?`,
          );
          if (!ok) return;
          confirmExceedMaxCapacity = true;
        }
      }

      const nextOverride: CourseDateOverride = {
        ...toDeltaOverrideBase(course, course.id, dateIso, existing),
        ...(nextGuests > 0 ? { anonymousTrialCount: nextGuests } : {}),
      };
      if (nextGuests <= 0) {
        delete nextOverride.anonymousTrialCount;
      }

      setOverrides((prev) => upsertCourseDateOverride(prev, nextOverride, course.id, dateIso));

      const persistGuests = async (confirmExceed: boolean) => {
        if (existing) {
          await updateOverride(course.id, dateIso, {
            anonymousTrialCount: nextGuests,
            ...(confirmExceed ? { confirmExceedMaxCapacity: true } : {}),
          });
        } else {
          await createOverride({
            ...nextOverride,
            ...(confirmExceed ? { confirmExceedMaxCapacity: true } : {}),
          });
        }
        if (delta < 0) {
          const response = await processPromotions();
          if (response?.overrides) {
            setOverrides((prev) => mergeOverridesPreservingShortNotice(prev, response.overrides!));
          } else {
            await fetchData();
          }
        } else {
          await fetchData();
        }
      };

      try {
        await persistGuests(confirmExceedMaxCapacity);
      } catch (err) {
        console.error("Error adjusting guest count:", err);
        const code = apiErrorCode(err);
        if (code === "capacity_exceeded_needs_confirm" && delta > 0) {
          // Server verlangt Bestätigung (z. B. Stale lokal / Race) — einmal nachfragen und retry.
          const ok = window.confirm(
            `${apiErrorMessage(err, "Raumgrenze würde überschritten.")}\n\nTrotzdem Gastplatz hinzufügen?`,
          );
          if (!ok) {
            await fetchData();
            return;
          }
          try {
            await persistGuests(true);
            return;
          } catch (retryErr) {
            console.error("Retry adjusting guest count failed:", retryErr);
            alert(apiErrorMessage(retryErr, "Gastplatz konnte nicht gespeichert werden."));
            await fetchData();
            return;
          }
        }
        if (code === "capacity_exceeded_blocked") {
          alert(apiErrorMessage(err, "Raumgrenze erreicht — Aktion blockiert."));
        } else {
          alert("Gastplatz konnte nicht gespeichert werden. Daten werden neu geladen.");
        }
        await fetchData();
      }
    },
    [filteredOverrides, enrollments, fetchData, setOverrides, tenantSettings],
  );

  const promoteWaitlistPerson = useCallback(
    async (course: Course, dateIso: string, participantId: string) => {
      const trimmed = participantId.trim();
      if (!trimmed) return;

      const existingIndex = findOverrideIndex(filteredOverrides, course.id, dateIso);
      const existing = existingIndex >= 0 ? filteredOverrides[existingIndex] : null;
      const effectiveNamed = resolveEffectiveTermOccupancy(
        course,
        existing,
        enrollments,
        dateIso,
      ).participants;
      const guestCount = existing?.anonymousTrialCount ?? 0;
      const mode = resolveStaffOverCapacityMode(tenantSettings);

      let confirmExceedMaxCapacity = false;
      const evaluation = evaluateStaffOccupancy(
        effectiveNamed.length + 1,
        course,
        guestCount,
        mode,
      );
      if (evaluation.status === "blocked") {
        alert(evaluation.message);
        return;
      }
      if (evaluation.status === "needs_confirm") {
        const ok = window.confirm(
          `${evaluation.message}\n\nTrotzdem von der Warteliste übernehmen?`,
        );
        if (!ok) return;
        confirmExceedMaxCapacity = true;
      }

      let acknowledgeCutoff = false;
      if (isSwapTargetInCutoffWindow(dateIso, course.time, tenantSettings)) {
        const ok = window.confirm(
          "Dieser Termin liegt kurz vor Kursbeginn (Absagefrist).\n\nTrotzdem übernehmen?",
        );
        if (!ok) return;
        acknowledgeCutoff = true;
      }

      const applyPromoteThenPromotions = async (response: {
        swaps?: Swap[];
        overrides?: CourseDateOverride[];
      }) => {
        if (response.overrides) {
          setOverrides((prev) =>
            mergeOverridesPreservingShortNotice(prev, response.overrides!),
          );
        }
        if (response.swaps) {
          setSwaps(response.swaps);
        }
        // #459: Safety-net Client-Pass (Backend läuft Promote→Promotions bereits).
        // Unvollständige 200-Antwort → immer fetchData (Bugbot-Medium aus #461).
        try {
          const promo = await processPromotions();
          if (Array.isArray(promo?.swaps) && Array.isArray(promo?.overrides)) {
            setSwaps(promo.swaps);
            setOverrides((prev) =>
              mergeOverridesPreservingShortNotice(prev, promo.overrides!),
            );
          } else {
            await fetchData();
          }
        } catch (promoErr) {
          console.warn("processPromotions after staff promote failed:", promoErr);
          await fetchData();
        }
      };

      try {
        const response = await promoteWaitlistPersonApi(course.id, dateIso, {
          participantId: trimmed,
          ...(confirmExceedMaxCapacity ? { confirmExceedMaxCapacity: true } : {}),
          ...(acknowledgeCutoff ? { acknowledgeCutoff: true } : {}),
        });
        await applyPromoteThenPromotions(response);
      } catch (err) {
        console.error("Error promoting waitlist person:", err);
        const apiErr = err as PromoteWaitlistApiError;
        const code = apiErr.code ?? apiErrorCode(err);
        if (code === "capacity_exceeded_needs_confirm" || code === "cutoff_needs_ack") {
          // Server verlangt Bestätigung, die lokal fehlte — einmal nachfragen und retry.
          const confirmCapacity = code === "capacity_exceeded_needs_confirm"
            ? window.confirm(
                `${apiErrorMessage(err, "Raumgrenze würde überschritten.")}\n\nTrotzdem übernehmen?`,
              )
            : true;
          const confirmCutoff = code === "cutoff_needs_ack"
            ? window.confirm(
                `${apiErrorMessage(err, "Kurz vor Kursbeginn.")}\n\nTrotzdem übernehmen?`,
              )
            : true;
          if (!confirmCapacity || !confirmCutoff) return;
          try {
            const response = await promoteWaitlistPersonApi(course.id, dateIso, {
              participantId: trimmed,
              confirmExceedMaxCapacity:
                confirmExceedMaxCapacity || code === "capacity_exceeded_needs_confirm",
              acknowledgeCutoff: acknowledgeCutoff || code === "cutoff_needs_ack",
            });
            await applyPromoteThenPromotions(response);
            return;
          } catch (retryErr) {
            console.error("Retry promote waitlist failed:", retryErr);
            alert(apiErrorMessage(retryErr, "Wartelisten-Übernahme fehlgeschlagen."));
            await fetchData();
            return;
          }
        }
        alert(apiErrorMessage(err, "Wartelisten-Übernahme fehlgeschlagen."));
        await fetchData();
      }
    },
    [filteredOverrides, enrollments, fetchData, setOverrides, setSwaps, tenantSettings],
  );

  console.log("return useCourseSwaps");

  const withdrawReturnRequest = useCallback(
    async (course: Course, dateIso: string, userName: string) => {
      try {
        const existingIndex = findOverrideIndex(filteredOverrides, course.id, dateIso);
        const baseOverride = toDeltaOverrideBase(
          course,
          course.id,
          dateIso,
          existingIndex >= 0 ? filteredOverrides[existingIndex] : null,
        );
        if (
          !isCancellationReturnRequest(
            userName,
            baseOverride.cancelledParticipants,
            baseOverride.waitlist,
          )
        ) {
          return false;
        }
        const proceed = confirm(
          "Anfrage auf Rücknahme zurückziehen? Du bleibst abgesagt und stehst nicht mehr auf der Warteliste. Offene Tauschanfragen bleiben.",
        );
        if (!proceed) return false;

        const nextOverride: CourseDateOverride = {
          ...baseOverride,
          participants: [],
          waitlist: removeUserCaseInsensitive(baseOverride.waitlist ?? [], userName),
        };
        await persistCourseDateOverride(course.id, dateIso, nextOverride, existingIndex >= 0);
        setOverrides((prev) => upsertCourseDateOverride(prev, nextOverride, course.id, dateIso));
        return true;
      } catch (err) {
        console.error("Error in withdrawReturnRequest:", err);
        alert("Anfrage auf Rücknahme konnte nicht zurückgezogen werden.");
        return false;
      }
    },
    [filteredOverrides, setOverrides],
  );

  return {
    overrides: filteredOverrides, // Rückgabe der gefilterten Overrides
    swaps,
    confirmSwap,
    requestSwap,
    cancelSwap,
    onToggleAbsence,
    withdrawReturnRequest,
    adjustGuestCount,
    promoteWaitlistPerson,
  };

}
