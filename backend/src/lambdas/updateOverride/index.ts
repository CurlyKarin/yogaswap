import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { GetItemCommand, UpdateItemCommand } from '@aws-sdk/client-dynamodb';
import {
  ACTIVE_ORIGIN_SWAP_BLOCKS_RETURN,
  ACTIVE_ORIGIN_SWAP_BLOCKS_RETURN_REQUEST,
  nicknamesLeavingRegularCancellation,
  nicknamesNewlyOnCancellationReturnRequest,
  userHasActiveSwapFromOrigin,
} from '../shared/originSwapReturnGuard';
import { getTenantContext } from '../shared/tenantContext';
import { resolveAppBaseUrlForTenant } from '../shared/appBaseUrl';
import { dynamoClient } from '../shared/dynamoClient';
import { getDelegationErrorResponse } from '../shared/delegation';
import { getDelegationSubjectPolicyErrorResponse } from '../shared/delegationSubjectPolicy';
import { resolveLegacyCourseIdFromPathSegment } from '../shared/courseUid';
import { loadTenantSettings } from '../shared/tenantSettingsLoader';
import {
  mergeOverrideUpdate,
  validateSelfServiceOverrideTransition,
  validateShortNoticeParticipantsInvariant,
  type OverrideUpdateBody,
} from '../shared/cutoffOverrideValidation';
import { mapOverrideItem, mapStringList, stringListAttribute, anonymousTrialCountAttribute } from '../shared/overrideDynamo';
import { courseCapacityFromDynamoItem, validateParticipantsForCourse } from '../shared/courseCapacityDynamo';
import {
  resolveEffectiveOccupancy,
  resolveEffectiveTermOccupancy,
  resolveStemForDate,
  shouldNotifyInstructorsForTermParticipation,
  validateAnonymousTrialCount,
} from '@yogaswap/shared';
import type { TenantSettings, UserTenantMembership } from '@yogaswap/shared';
import { queryCourseEnrollments } from '../shared/courseEnrollmentDynamo';
import { gateStaffOccupancy } from '../shared/staffCapacityGate';
import { canManageParticipants } from '../shared/permissions';
import { resolveSelfServiceAbsenceKind } from '../shared/notifications/resolveSelfServiceAbsenceKind';
import { detectInstructorTermParticipationEvents } from '../shared/notifications/detectInstructorTermParticipationEvents';
import {
  notifyInstructorsTermParticipationChanged,
  notifyParticipantAbsenceWithdrawn,
  notifyParticipantTermReleased,
} from '../shared/notifications/termAbsenceNotifications';

const client = dynamoClient;

export const handler = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  const { tenantId, userId, actingForUserId } = getTenantContext(event);
  console.log('updateOverride tenant context', { tenantId, userId, actingForUserId });
  const delegationErrorResponse = getDelegationErrorResponse({
    action: "update_override",
    actorUserId: userId,
    actingForUserId,
  });
  if (delegationErrorResponse) return delegationErrorResponse;
  const subjectPolicyError = await getDelegationSubjectPolicyErrorResponse({
    client,
    tenantsTable: process.env.TENANTS_TABLE,
    participantsTable: process.env.PARTICIPANTS_TABLE,
    tenantId,
    actingForUserId,
  });
  if (subjectPolicyError) return subjectPolicyError;
  const overridesTable = process.env.OVERRIDES_TABLE;
  const coursesTable = process.env.COURSES_TABLE;
  const tenantsTable = process.env.TENANTS_TABLE;
  const rawCourseId = event.pathParameters?.courseId?.trim();
  const date = event.pathParameters?.date?.trim();

  try {
    if (!overridesTable || !coursesTable) {
      return {
        statusCode: 500,
        body: JSON.stringify({ error: 'OVERRIDES_TABLE or COURSES_TABLE env var is not set' }),
      };
    }
    if (!rawCourseId || !date) {
      return { statusCode: 400, body: JSON.stringify({ error: 'Missing courseId or date' }) };
    }

    const resolvedPath = await resolveLegacyCourseIdFromPathSegment(
      client,
      coursesTable,
      tenantId,
      rawCourseId,
    );
    if (!resolvedPath.ok) {
      return { statusCode: resolvedPath.statusCode, body: resolvedPath.body };
    }
    const legacyCourseId = resolvedPath.legacyCourseId;

    const updates = JSON.parse(event.body || '{}') as OverrideUpdateBody;

    const hasUpdatableField =
      updates.participants !== undefined ||
      updates.cancelledParticipants !== undefined ||
      updates.swapped !== undefined ||
      updates.waitlist !== undefined ||
      updates.shortNoticeCancellations !== undefined ||
      updates.anonymousTrialCount !== undefined;
    if (!hasUpdatableField) {
      return { statusCode: 400, body: JSON.stringify({ error: 'No fields to update' }) };
    }

    if (updates.participants) {
      if (!Array.isArray(updates.participants) || updates.participants.some((p: unknown) => typeof p !== 'string')) {
        return { statusCode: 400, body: JSON.stringify({ error: 'Invalid participants array' }) };
      }
    }
    if (updates.cancelledParticipants !== undefined) {
      if (
        !Array.isArray(updates.cancelledParticipants) ||
        updates.cancelledParticipants.some((p: unknown) => typeof p !== 'string')
      ) {
        return { statusCode: 400, body: JSON.stringify({ error: 'Invalid cancelledParticipants array' }) };
      }
    }
    if (updates.swapped) {
      if (!Array.isArray(updates.swapped) || updates.swapped.some((s: unknown) => typeof s !== 'string')) {
        return { statusCode: 400, body: JSON.stringify({ error: 'Invalid swapped array' }) };
      }
    }
    if (updates.waitlist) {
      if (!Array.isArray(updates.waitlist) || updates.waitlist.some((w: unknown) => typeof w !== 'string')) {
        return { statusCode: 400, body: JSON.stringify({ error: 'Invalid waitlist array' }) };
      }
    }
    if (updates.shortNoticeCancellations) {
      if (
        !Array.isArray(updates.shortNoticeCancellations) ||
        updates.shortNoticeCancellations.some((w: unknown) => typeof w !== 'string')
      ) {
        return { statusCode: 400, body: JSON.stringify({ error: 'Invalid shortNoticeCancellations array' }) };
      }
    }
    if (updates.anonymousTrialCount !== undefined) {
      const guestCountError = validateAnonymousTrialCount(updates.anonymousTrialCount);
      if (guestCountError) {
        return { statusCode: 400, body: JSON.stringify({ error: guestCountError }) };
      }
    }

    const courseResp = await client.send(
      new GetItemCommand({
        TableName: coursesTable,
        Key: { tenantId: { S: tenantId }, courseId: { S: legacyCourseId } },
        ConsistentRead: true,
      }),
    );
    if (!courseResp.Item) {
      return { statusCode: 404, body: JSON.stringify({ error: 'Course not found' }) };
    }
    const courseTime = courseResp.Item.time?.S ?? '';
    const courseName = courseResp.Item.name?.S ?? `Kurs ${legacyCourseId}`;
    const courseInstructors =
      courseResp.Item.instructors?.L?.map((entry) => entry.S?.trim() ?? "").filter(Boolean) ?? [];
    const baseParticipants = mapStringList(courseResp.Item.participants);
    const capacityFields = courseCapacityFromDynamoItem(courseResp.Item);
    const enrollmentsTable = process.env.COURSE_ENROLLMENTS_TABLE;
    const enrollments = enrollmentsTable
      ? await queryCourseEnrollments({
          client,
          tableName: enrollmentsTable,
          tenantId,
          courseId: Number(legacyCourseId),
        })
      : [];
    const courseForOccupancy = {
      id: Number(legacyCourseId),
      participants: baseParticipants,
    };
    const stemOnDate = resolveStemForDate(courseForOccupancy, enrollments, date);

    const courseId_date = `${legacyCourseId}_${date}`;
    const existingResp = await client.send(
      new GetItemCommand({
        TableName: overridesTable,
        Key: { tenantId: { S: tenantId }, courseId_date: { S: courseId_date } },
        ConsistentRead: true,
      }),
    );
    const before = existingResp.Item ? mapOverrideItem(existingResp.Item) : null;
    if (before) {
      before.courseId = Number(legacyCourseId);
      before.date = date;
    }

    const swapsTable = process.env.SWAPS_TABLE;
    if (updates.cancelledParticipants !== undefined && swapsTable) {
      const mergedForReturn = mergeOverrideUpdate(before, baseParticipants, updates);
      const returning = nicknamesLeavingRegularCancellation(
        before?.cancelledParticipants,
        mergedForReturn.cancelledParticipants,
      );
      for (const nickname of returning) {
        const blocked = await userHasActiveSwapFromOrigin({
          client,
          swapsTable,
          tenantId,
          user: nickname,
          courseId: Number(legacyCourseId),
          date,
        });
        if (blocked) {
          return {
            statusCode: 400,
            body: JSON.stringify({ error: ACTIVE_ORIGIN_SWAP_BLOCKS_RETURN }),
          };
        }
      }
    }

    if (updates.waitlist !== undefined && swapsTable) {
      const mergedForReturnRequest = mergeOverrideUpdate(before, baseParticipants, updates);
      const newlyRequested = nicknamesNewlyOnCancellationReturnRequest({
        beforeCancelled: before?.cancelledParticipants,
        beforeWaitlist: before?.waitlist,
        afterCancelled: mergedForReturnRequest.cancelledParticipants,
        afterWaitlist: mergedForReturnRequest.waitlist,
      });
      for (const nickname of newlyRequested) {
        const blocked = await userHasActiveSwapFromOrigin({
          client,
          swapsTable,
          tenantId,
          user: nickname,
          courseId: Number(legacyCourseId),
          date,
        });
        if (blocked) {
          return {
            statusCode: 400,
            body: JSON.stringify({ error: ACTIVE_ORIGIN_SWAP_BLOCKS_RETURN_REQUEST }),
          };
        }
      }
    }

    const touchesCutoffFields =
      updates.participants !== undefined ||
      updates.cancelledParticipants !== undefined ||
      updates.shortNoticeCancellations !== undefined;

    const subjectNickname = actingForUserId ?? userId;
    let selfServiceAbsenceKind: ReturnType<typeof resolveSelfServiceAbsenceKind> = null;
    let tenantSettings: TenantSettings | undefined;
    let mergedAfterForMail: ReturnType<typeof mergeOverrideUpdate> | null = null;
    if (touchesCutoffFields && subjectNickname && tenantsTable) {
      tenantSettings = await loadTenantSettings(client, tenantsTable, tenantId);
      const merged = mergeOverrideUpdate(before, baseParticipants, updates);
      merged.courseId = Number(legacyCourseId);
      merged.date = date;
      mergedAfterForMail = merged;

      const invariantError = validateShortNoticeParticipantsInvariant(merged, stemOnDate);
      if (invariantError) {
        return { statusCode: 400, body: JSON.stringify({ error: invariantError }) };
      }

      const transitionError = validateSelfServiceOverrideTransition({
        actorNickname: subjectNickname,
        courseTime,
        dateIso: date,
        tenantSettings,
        before,
        after: merged,
        baseParticipants: stemOnDate,
      });
      if (transitionError) {
        return { statusCode: 400, body: JSON.stringify({ error: transitionError }) };
      }

      selfServiceAbsenceKind = resolveSelfServiceAbsenceKind({
        actorNickname: subjectNickname,
        courseTime,
        dateIso: date,
        tenantSettings,
        before,
        after: merged,
        baseParticipants: stemOnDate,
      });
    }

    if (
      updates.participants !== undefined ||
      updates.cancelledParticipants !== undefined ||
      updates.swapped !== undefined ||
      updates.anonymousTrialCount !== undefined
    ) {
      const merged = mergeOverrideUpdate(before, baseParticipants, updates);
      const effective = resolveEffectiveTermOccupancy(
        courseForOccupancy,
        merged,
        enrollments,
        date,
      );
      const previousEffective = resolveEffectiveTermOccupancy(
        courseForOccupancy,
        before,
        enrollments,
        date,
      );
      const capacityError = validateParticipantsForCourse(
        effective.participants,
        capacityFields,
        merged.anonymousTrialCount ?? 0,
      );
      if (capacityError) {
        // Soft-Überschreiten nur für Gast ± (#427). Roster: nur Erhöhungen hart blocken —
        // Absage/SN/Swap-Cancel nach Soft-Exceed dürfen auch bei weiterhin > max (#458).
        const guestOnlySoftPath =
          updates.anonymousTrialCount !== undefined &&
          updates.participants === undefined &&
          updates.cancelledParticipants === undefined &&
          updates.swapped === undefined;
        const previousOccupancy = resolveEffectiveOccupancy(
          previousEffective.participants.length,
          before?.anonymousTrialCount ?? 0,
        );
        const nextOccupancy = resolveEffectiveOccupancy(
          effective.participants.length,
          merged.anonymousTrialCount ?? 0,
        );
        if (guestOnlySoftPath) {
          const previousGuests = before?.anonymousTrialCount ?? 0;
          const nextGuests = merged.anonymousTrialCount ?? 0;
          // Verringern (oder gleich) immer erlauben — auch wenn danach noch über maxCapacity.
          const isGuestIncrease = nextGuests > previousGuests;
          if (isGuestIncrease) {
            if (!tenantSettings && tenantsTable) {
              tenantSettings = await loadTenantSettings(client, tenantsTable, tenantId);
            }
            // #456: Soft-Exceed nur für Staff mit canManageParticipants.
            const membershipsTable = process.env.MEMBERSHIPS_TABLE;
            if (!userId || !membershipsTable) {
              return { statusCode: 403, body: JSON.stringify({ error: 'Forbidden' }) };
            }
            const membershipResp = await client.send(
              new GetItemCommand({
                TableName: membershipsTable,
                Key: {
                  tenantId: { S: tenantId },
                  userId: { S: userId },
                },
                ConsistentRead: true,
              }),
            );
            const actorRole = membershipResp.Item?.role?.S;
            if (actorRole !== 'admin' && actorRole !== 'instructor') {
              return { statusCode: 403, body: JSON.stringify({ error: 'Forbidden' }) };
            }
            const membership: UserTenantMembership = {
              tenantId,
              userId,
              role: actorRole,
            };
            if (!canManageParticipants(membership, tenantSettings)) {
              return { statusCode: 403, body: JSON.stringify({ error: 'Forbidden' }) };
            }
            const gate = gateStaffOccupancy({
              participantCount: effective.participants.length,
              course: capacityFields,
              guestCount: nextGuests,
              tenantSettings,
              confirmExceedMaxCapacity: updates.confirmExceedMaxCapacity === true,
            });
            if (!gate.ok) {
              return { statusCode: gate.statusCode, body: JSON.stringify(gate.body) };
            }
          }
        } else if (nextOccupancy > previousOccupancy) {
          return { statusCode: 400, body: JSON.stringify({ error: capacityError }) };
        }
      }
    }

    let updateExpression = 'SET';
    const expressionAttributeValues: Record<string, any> = {};
    const expressionAttributeNames: Record<string, string> = {};

    if (updates.participants !== undefined) {
      updateExpression += ' #participants = :participants,';
      expressionAttributeNames['#participants'] = 'participants';
      expressionAttributeValues[':participants'] = stringListAttribute(updates.participants);
    }

    if (updates.cancelledParticipants !== undefined) {
      updateExpression += ' #cancelledParticipants = :cancelledParticipants,';
      expressionAttributeNames['#cancelledParticipants'] = 'cancelledParticipants';
      expressionAttributeValues[':cancelledParticipants'] = stringListAttribute(
        updates.cancelledParticipants,
      );
    }

    if (updates.swapped !== undefined) {
      updateExpression += ' #swapped = :swapped,';
      expressionAttributeNames['#swapped'] = 'swapped';
      expressionAttributeValues[':swapped'] = stringListAttribute(updates.swapped);
    }

    if (updates.waitlist !== undefined) {
      updateExpression += ' #waitlist = :waitlist,';
      expressionAttributeNames['#waitlist'] = 'waitlist';
      expressionAttributeValues[':waitlist'] = stringListAttribute(updates.waitlist);
    }

    if (updates.shortNoticeCancellations !== undefined) {
      updateExpression += ' #shortNotice = :shortNotice,';
      expressionAttributeNames['#shortNotice'] = 'shortNoticeCancellations';
      expressionAttributeValues[':shortNotice'] = stringListAttribute(updates.shortNoticeCancellations);
    }

    if (updates.anonymousTrialCount !== undefined) {
      updateExpression += ' #anonymousTrialCount = :anonymousTrialCount,';
      expressionAttributeNames['#anonymousTrialCount'] = 'anonymousTrialCount';
      expressionAttributeValues[':anonymousTrialCount'] =
        updates.anonymousTrialCount > 0
          ? anonymousTrialCountAttribute(updates.anonymousTrialCount)
          : { N: '0' };
    }

    updateExpression += ' #actorUserId = :actorUserId, #actingForUserId = :actingForUserId,';
    expressionAttributeNames['#actorUserId'] = 'actorUserId';
    expressionAttributeNames['#actingForUserId'] = 'actingForUserId';
    expressionAttributeValues[':actorUserId'] = userId ? { S: userId } : { NULL: true };
    expressionAttributeValues[':actingForUserId'] = actingForUserId ? { S: actingForUserId } : { NULL: true };

    updateExpression = updateExpression.slice(0, -1);

    await client.send(
      new UpdateItemCommand({
        TableName: overridesTable,
        Key: { tenantId: { S: tenantId }, courseId_date: { S: courseId_date } },
        UpdateExpression: updateExpression,
        ExpressionAttributeNames: expressionAttributeNames,
        ExpressionAttributeValues: expressionAttributeValues,
      })
    );

    if (selfServiceAbsenceKind === "term_released" && subjectNickname) {
      try {
        const baseUrl = resolveAppBaseUrlForTenant(tenantId);
        const mailSummary = await notifyParticipantTermReleased(client, {
          tenantId,
          userId: subjectNickname,
          courseName,
          dateIso: date,
          time: courseTime,
          participantsTable: process.env.PARTICIPANTS_TABLE,
          sesSourceEmail: process.env.SES_SOURCE_EMAIL,
          baseUrl,
        });
        console.info("updateOverride term released mail summary", {
          tenantId,
          courseId: legacyCourseId,
          date,
          userId: subjectNickname,
          ...mailSummary,
        });
      } catch (notificationError) {
        console.warn("updateOverride term released notification failed", {
          tenantId,
          courseId: legacyCourseId,
          date,
          error: notificationError,
        });
      }
    }

    if (selfServiceAbsenceKind === "absence_withdrawn" && subjectNickname) {
      try {
        const baseUrl = resolveAppBaseUrlForTenant(tenantId);
        const mailSummary = await notifyParticipantAbsenceWithdrawn(client, {
          tenantId,
          userId: subjectNickname,
          courseName,
          dateIso: date,
          time: courseTime,
          participantsTable: process.env.PARTICIPANTS_TABLE,
          sesSourceEmail: process.env.SES_SOURCE_EMAIL,
          baseUrl,
        });
        console.info("updateOverride absence withdrawn mail summary", {
          tenantId,
          courseId: legacyCourseId,
          date,
          userId: subjectNickname,
          ...mailSummary,
        });
      } catch (notificationError) {
        console.warn("updateOverride absence withdrawn notification failed", {
          tenantId,
          courseId: legacyCourseId,
          date,
          error: notificationError,
        });
      }
    }

    // #398: Kursleitung bei Termin-Absagen (RC/SN), wenn Studio-Setting + Zeitfenster.
    if (
      mergedAfterForMail &&
      courseInstructors.length > 0 &&
      shouldNotifyInstructorsForTermParticipation(tenantSettings, date, courseTime)
    ) {
      const instructorEvents = detectInstructorTermParticipationEvents({
        before,
        after: mergedAfterForMail,
        stemParticipants: stemOnDate,
      });
      if (instructorEvents.length > 0) {
        try {
          const baseUrl = resolveAppBaseUrlForTenant(tenantId);
          for (const event of instructorEvents) {
            const mailSummary = await notifyInstructorsTermParticipationChanged(client, {
              tenantId,
              instructorUserIds: courseInstructors,
              kind: event.kind,
              memberNickname: event.memberNickname,
              courseName,
              dateIso: date,
              time: courseTime,
              participantsTable: process.env.PARTICIPANTS_TABLE,
              sesSourceEmail: process.env.SES_SOURCE_EMAIL,
              baseUrl,
            });
            console.info("updateOverride instructor term participation mail summary", {
              tenantId,
              courseId: legacyCourseId,
              date,
              kind: event.kind,
              memberNickname: event.memberNickname,
              ...mailSummary,
            });
          }
        } catch (notificationError) {
          console.warn("updateOverride instructor term participation notification failed", {
            tenantId,
            courseId: legacyCourseId,
            date,
            error: notificationError,
          });
        }
      }
    }

    return { statusCode: 200, body: JSON.stringify({ message: 'Override updated' }) };
  } catch (error) {
    console.error('Error updating override:', error);
    return { statusCode: 500, body: JSON.stringify({ error: 'Failed to update override' }) };
  }
};
