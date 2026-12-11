import { useId } from "react";
import { CalendarRange, CalendarX, Clock3, History } from "lucide-react";
import type { Course, TenantSettings } from "shared/types";
import {
  evaluateStaffOccupancy,
  resolveGuestCount,
  resolveMaxCapacity,
  resolveOverbookLimit,
  resolveEffectiveOccupancy,
  resolveStaffOverCapacityMode,
} from "shared/courseCapacity";
import { toDateKey } from "../lib/dates";
import {
  excludedTermOptionSuffix,
  lastTermOptionSuffix,
  participantChipAriaLabel,
  previewTermOptionSuffix,
  guestChipAriaLabel,
  cancelledChipAriaLabel,
  GUEST_CHIP_LABEL,
  resolveCourseScheduleDisplay,
  returnRequestChipAriaLabel,
  TERM_MARKER_CUTOFF_LABEL,
  TERM_MARKER_EXCLUDED_LABEL,
  TERM_MARKER_PAST_LABEL,
  TERM_MARKER_PREVIEW_LABEL,
  termSelectAriaLabel,
  termSelectDisabledHint,
  waitlistChipAriaLabel,
} from "../lib/courseCardLabels";
import { isExcludedCourseDate } from "../lib/courseWeekOccurrences";
import { isWeekViewPreviewTerm } from "../lib/weekViewPreview";
import type { CourseCardTermState } from "./useCourseCardTermState";
import { displayNameForParticipantRef } from "../lib/participants";
import { matchesParticipantRef } from "shared/participantActor";
import { isCancellationReturnRequest } from "shared/cancellationReturnRequest";
import GuestSeatControls from "./GuestSeatControls";
import WaitlistPromoteControls from "./WaitlistPromoteControls";
import TermDateSelect from "./TermDateSelect";

type CourseCardDetailsProps = {
  course: Course;
  dates: Date[];
  showOverbookingDetails: boolean;
  canManageGuestSeats?: boolean;
  guestSeatSaving?: boolean;
  onAdjustGuestCount?: (delta: 1 | -1) => void;
  waitlistPromoteSaving?: boolean;
  onPromoteWaitlistPerson?: (participantId: string) => void | Promise<void>;
  includePastTermsInSelect: boolean;
  tenantSettings?: TenantSettings;
  termState: CourseCardTermState;
  participantNameByRef?: Map<string, string>;
  selectedDate: string;
  onSelectedDateChange: (isoValue: string, date: Date) => void;
  titleId: string;
  scheduleDescId: string;
};

export default function CourseCardDetails({
  course,
  dates,
  showOverbookingDetails,
  canManageGuestSeats = false,
  guestSeatSaving = false,
  onAdjustGuestCount,
  waitlistPromoteSaving = false,
  onPromoteWaitlistPerson,
  includePastTermsInSelect,
  tenantSettings,
  termState,
  participantNameByRef,
  selectedDate,
  onSelectedDateChange,
  titleId,
  scheduleDescId,
}: CourseCardDetailsProps) {
  const termSelectId = useId();
  const termSelectDisabledHintId = useId();
  const participantsLabelId = useId();
  const cancelledLabelId = useId();
  const waitlistLabelId = useId();

  const {
    participants,
    swapped,
    shortNotice,
    waitlist,
    cancelledParticipants,
    guestCount: rawGuestCount,
    actor,
    hasNoUpcomingDates,
    showLastTermInSelect,
    showLastTermMarkerInSelect,
    lastActualOccurrenceIso,
    lastOccurrenceDate,
    showPastGraceMarker,
    showCutoffMarker,
    showExcludedTermMarker,
    showPreviewMarker,
    isPastOccurrence,
    termSelectDisabled,
  } = termState;

  const overbookLimit = resolveOverbookLimit(course);
  const maxCapacity = resolveMaxCapacity(course);
  const guestCount = resolveGuestCount(rawGuestCount);
  const effectiveOccupancy = resolveEffectiveOccupancy(participants.length, guestCount);
  const regularFreeSpots = Math.max(0, course.capacity - effectiveOccupancy);
  const overbookFreeSpots = Math.max(0, maxCapacity - Math.max(effectiveOccupancy, course.capacity));
  const visibleFreeSpots = showOverbookingDetails
    ? regularFreeSpots + overbookFreeSpots
    : regularFreeSpots;
  const addGuestEvaluation = evaluateStaffOccupancy(
    participants.length,
    course,
    guestCount + 1,
    resolveStaffOverCapacityMode(tenantSettings),
  );
  const canAddGuest = addGuestEvaluation.status !== "blocked";
  const canRemoveGuest = guestCount > 0;
  const showGuestControls =
    canManageGuestSeats &&
    !showExcludedTermMarker &&
    !showPreviewMarker &&
    !hasNoUpcomingDates &&
    !isPastOccurrence &&
    !!onAdjustGuestCount;
  const showWaitlistPromote =
    canManageGuestSeats &&
    !showExcludedTermMarker &&
    !showPreviewMarker &&
    !hasNoUpcomingDates &&
    !isPastOccurrence &&
    !!onPromoteWaitlistPerson &&
    waitlist.length > 0;

  const schedule = resolveCourseScheduleDisplay(
    course.weekday,
    course.time,
    undefined,
    course.durationMinutes,
  );

  return (
    <>
      <div className="course-head">
        <div className="course-head-primary">
          <div className="course-head-title">
            <h3 id={titleId}>
              <span className="visually-hidden">Kurs: </span>
              {course.name}
            </h3>
          </div>
          <div
            className="course-head-schedule"
            id={scheduleDescId}
            aria-label={schedule.ariaLabel}
          >
            <div className="course-schedule-primary" aria-hidden="true">
              <span className="course-schedule-weekday">{schedule.weekdayLabel}</span>
              <span className="course-schedule-separator">·</span>
              <span className="course-schedule-time">{schedule.time}</span>
            </div>
            {schedule.roomLabel && (
              <div className="course-schedule-room" aria-hidden="true">
                {schedule.roomLabel}
              </div>
            )}
            {(course.instructors?.length ?? 0) > 0 && (
              <div
                className="course-instructors-display"
                aria-label={`Kursleitung: ${(course.instructors ?? [])
                  .map((ref) => displayNameForParticipantRef(ref, participantNameByRef))
                  .join(", ")}`}
              >
                Kursleitung:{" "}
                {(course.instructors ?? [])
                  .map((ref) => displayNameForParticipantRef(ref, participantNameByRef))
                  .join(", ")}
              </div>
            )}
          </div>
        </div>
        {(showPastGraceMarker ||
          showCutoffMarker ||
          showExcludedTermMarker ||
          showPreviewMarker) && (
          <div className="course-head-meta">
            <div className="course-term-visual-markers" role="status">
              {showExcludedTermMarker && (
                <span
                  className="course-term-visual-marker course-term-visual-marker--excluded"
                  role="img"
                  aria-label={TERM_MARKER_EXCLUDED_LABEL}
                  title={TERM_MARKER_EXCLUDED_LABEL}
                >
                  <CalendarX size={12} aria-hidden="true" />
                </span>
              )}
              {showPreviewMarker && (
                <span
                  className="course-term-visual-marker course-term-visual-marker--preview"
                  role="img"
                  aria-label={TERM_MARKER_PREVIEW_LABEL}
                  title={TERM_MARKER_PREVIEW_LABEL}
                >
                  <CalendarRange size={12} aria-hidden="true" />
                </span>
              )}
              {showPastGraceMarker && (
                <span
                  className="course-term-visual-marker course-term-visual-marker--past"
                  role="img"
                  aria-label={TERM_MARKER_PAST_LABEL}
                  title={TERM_MARKER_PAST_LABEL}
                >
                  <History size={12} aria-hidden="true" />
                </span>
              )}
              {showCutoffMarker && (
                <span
                  className="course-term-visual-marker course-term-visual-marker--cutoff"
                  role="img"
                  aria-label={TERM_MARKER_CUTOFF_LABEL}
                  title={TERM_MARKER_CUTOFF_LABEL}
                >
                  <Clock3 size={12} aria-hidden="true" />
                </span>
              )}
            </div>
          </div>
        )}
      </div>

      <div className="course-row">
        <div className="muted course-row-label">Kapazität</div>
        <div className="course-row-value">
          {showExcludedTermMarker ? (
            <span className="muted" aria-label="Kapazität entfällt">
              entfällt
            </span>
          ) : (
            <>
              {effectiveOccupancy}/{course.capacity}
              {showOverbookingDetails && overbookLimit > 0 && ` (+${overbookLimit})`}
            </>
          )}
        </div>
      </div>

      <div className="course-row">
        {termSelectDisabled && (
          <span id={termSelectDisabledHintId} className="visually-hidden">
            {termSelectDisabledHint(course.name, (course.dates ?? []).length > 0)}
          </span>
        )}
        <label
          htmlFor={termSelectId}
          className="muted course-row-label"
          aria-label={termSelectAriaLabel(course.name)}
        >
          Termine
        </label>
        <TermDateSelect
          id={termSelectId}
          value={termSelectDisabled ? "" : selectedDate}
          disabled={termSelectDisabled}
          aria-describedby={termSelectDisabled ? termSelectDisabledHintId : undefined}
          options={
            showLastTermInSelect && lastOccurrenceDate
              ? [
                  {
                    value: lastOccurrenceDate.toISOString(),
                    label: `${lastOccurrenceDate.toLocaleDateString()}${lastTermOptionSuffix()}`,
                  },
                ]
              : hasNoUpcomingDates
                ? [{ value: "", label: "—", disabled: true }]
                : (includePastTermsInSelect ? dates : dates.filter((d) => d >= new Date())).map(
                    (date) => {
                      const dateIso = toDateKey(date);
                      const excludedLabel = isExcludedCourseDate(course, dateIso)
                        ? excludedTermOptionSuffix()
                        : "";
                      const previewLabel = isWeekViewPreviewTerm(course, dateIso, tenantSettings)
                        ? previewTermOptionSuffix()
                        : "";
                      const lastTermLabel =
                        showLastTermMarkerInSelect && dateIso === lastActualOccurrenceIso
                          ? lastTermOptionSuffix()
                          : "";
                      return {
                        value: date.toISOString(),
                        label: `${date.toLocaleDateString()}${excludedLabel}${previewLabel}${lastTermLabel}`,
                      };
                    },
                  )
          }
          onChange={(nextValue) => {
            onSelectedDateChange(nextValue, new Date(nextValue));
          }}
        />
      </div>

      {showGuestControls && (
        <div className="course-row guest-seats-row">
          <div className="muted guest-seats-label course-row-label">Gäste</div>
          <GuestSeatControls
            guestCount={guestCount}
            canAddGuest={canAddGuest}
            canRemoveGuest={canRemoveGuest}
            saving={guestSeatSaving}
            onAddGuest={() => onAdjustGuestCount!(1)}
            onRemoveGuest={() => onAdjustGuestCount!(-1)}
          />
        </div>
      )}

      <div className="course-row list-row">
        <div id={participantsLabelId} className="label muted">
          Teilnehmer
        </div>
        <ul className="chips" aria-labelledby={participantsLabelId}>
          {showExcludedTermMarker ? (
            <li className="chip muted small" aria-label="Keine Teilnehmer, Termin entfällt">
              —
            </li>
          ) : (
            <>
              {participants.length === 0 && guestCount === 0 && (
                <li className="chip" aria-label="Keine Teilnehmer eingetragen">
                  —
                </li>
              )}
              {participants.map((name) => {
                const displayName = displayNameForParticipantRef(name, participantNameByRef);
                const isSelf = matchesParticipantRef(name, actor);
                const isSn = shortNotice.some((entry) => entry.toLowerCase() === name.toLowerCase());
                const isSwapped = swapped.some((entry) => entry.toLowerCase() === name.toLowerCase());
                const chipLabel = participantChipAriaLabel(displayName, { isSelf, isSn, isSwapped });
                return (
                  <li
                    className={`chip${isSelf ? " chip-self" : ""}${
                      isSn ? " short-notice" : isSwapped ? " swapped" : ""
                    }`}
                    key={name}
                    aria-label={chipLabel}
                    title={isSn ? "Kurzfristig abgesagt — Platz bleibt belegt" : undefined}
                  >
                    {displayName}
                  </li>
                );
              })}
              {guestCount > 0 &&
                Array.from({ length: guestCount }, (_, idx) => (
                  <li
                    className="chip guest"
                    key={`guest-${idx}`}
                    aria-label={guestChipAriaLabel(idx + 1, guestCount)}
                  >
                    {GUEST_CHIP_LABEL}
                  </li>
                ))}
              {visibleFreeSpots > 0 &&
                Array.from({ length: regularFreeSpots }).map((_, idx) => (
                  <li className="chip free" key={`free-${idx}`} aria-label="Freier Platz">
                    frei
                  </li>
                ))}
              {showOverbookingDetails &&
                overbookFreeSpots > 0 &&
                Array.from({ length: overbookFreeSpots }).map((_, idx) => (
                  <li
                    className="chip overbook-free"
                    key={`overbook-free-${idx}`}
                    aria-label="Freier Überplanungsplatz"
                  >
                    +frei
                  </li>
                ))}
            </>
          )}
        </ul>
      </div>

      {showOverbookingDetails && (
        <div className="course-row list-row">
          <div id={cancelledLabelId} className="label muted">
            Abgesagt
          </div>
          <ul className="chips" aria-labelledby={cancelledLabelId}>
            {showExcludedTermMarker ? (
              <li className="chip muted small" aria-label="Keine Absagen, Termin entfällt">
                —
              </li>
            ) : cancelledParticipants.length === 0 ? (
              <li className="chip muted small">Keine Absagen</li>
            ) : (
              cancelledParticipants.map((name) => {
                const displayName = displayNameForParticipantRef(name, participantNameByRef);
                const isSelf = matchesParticipantRef(name, actor);
                return (
                  <li
                    className={`chip cancelled${isSelf ? " chip-self" : ""}`}
                    key={name}
                    aria-label={cancelledChipAriaLabel(displayName, isSelf)}
                  >
                    {displayName}
                  </li>
                );
              })
            )}
          </ul>
        </div>
      )}

      <div className="course-row list-row">
        <div id={waitlistLabelId} className="label muted">
          Warteliste
        </div>
        <div className="waitlist-row-content">
          <ul className="chips" aria-labelledby={waitlistLabelId}>
            {showExcludedTermMarker ? (
              <li className="chip muted small" aria-label="Keine Warteliste, Termin entfällt">
                —
              </li>
            ) : waitlist.length === 0 ? (
              <li className="chip muted small">Keine Anfragen</li>
            ) : (
              waitlist.map((name) => {
                const displayName = displayNameForParticipantRef(name, participantNameByRef);
                const isSelf = matchesParticipantRef(name, actor);
                const isReturn = isCancellationReturnRequest(
                  name,
                  cancelledParticipants,
                  waitlist,
                );
                return (
                  <li
                    className={`chip ${isReturn ? "cancelled" : "wait"}${isSelf ? " chip-self" : ""}`}
                    key={name}
                    aria-label={
                      isReturn
                        ? returnRequestChipAriaLabel(displayName, isSelf)
                        : waitlistChipAriaLabel(displayName, isSelf)
                    }
                  >
                    {displayName}
                  </li>
                );
              })
            )}
          </ul>
          {showWaitlistPromote && (
            <WaitlistPromoteControls
              waitlist={waitlist}
              displayNameFor={(ref) => {
                const name = displayNameForParticipantRef(ref, participantNameByRef);
                return isCancellationReturnRequest(ref, cancelledParticipants, waitlist)
                  ? `${name} (Anfrage auf Rücknahme)`
                  : name;
              }}
              saving={waitlistPromoteSaving}
              onPromote={(participantId) => onPromoteWaitlistPerson!(participantId)}
            />
          )}
        </div>
      </div>
    </>
  );
}
