import { APIGatewayProxyEvent, APIGatewayProxyResult } from "aws-lambda";
import { GetItemCommand, QueryCommand, UpdateItemCommand, DeleteItemCommand } from "@aws-sdk/client-dynamodb";
import {
  isCancellationReturnRequest,
  isOccurrenceInPast,
  isSwapTargetInCutoffWindow,
  listIncludesAnyUserRef,
  listsAfterReturnReinstatement,
  resolveEffectiveTermOccupancy,
  resolveStemForDate,
  type Course,
  type CourseDateOverride,
  type CourseEnrollment,
  type Swap,
  type UserTenantMembership,
} from "@yogaswap/shared";
import { dynamoClient } from "../shared/dynamoClient";
import { getTenantContext } from "../shared/tenantContext";
import { resolveLegacyCourseIdFromPathSegment } from "../shared/courseUid";
import { loadTenantSettings } from "../shared/tenantSettingsLoader";
import { canManageParticipants } from "../shared/permissions";
import { mapOverrideItem } from "../shared/overrideDynamo";
import { courseCapacityFromDynamoItem } from "../shared/courseCapacityDynamo";
import { queryCourseEnrollments } from "../shared/courseEnrollmentDynamo";
import { dynamoItemToSwap } from "../shared/swapDynamo";
import {
  ACTIVE_ORIGIN_SWAP_BLOCKS_RETURN_REQUEST,
  userHasActiveSwapFromOrigin,
} from "../shared/originSwapReturnGuard";
import { gateStaffOccupancy } from "../shared/staffCapacityGate";
import { resolveAppBaseUrlForTenant } from "../shared/appBaseUrl";
import { notifyParticipantAbsenceWithdrawn } from "../shared/notifications/termAbsenceNotifications";
import {
  activatePendingWaitlistSwap,
  WaitlistPromotionConflictError,
} from "../shared/waitlistPromotionActivation";
import { runWaitlistPromotionsForTenant } from "../processPromotions/index";

const client = dynamoClient;

type PromoteBody = {
  participantId?: string;
  confirmExceedMaxCapacity?: boolean;
  acknowledgeCutoff?: boolean;
};

function parseBody(event: APIGatewayProxyEvent): PromoteBody {
  if (!event.body) return {};
  try {
    const parsed = JSON.parse(event.body);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return parsed as PromoteBody;
  } catch {
    return {};
  }
}

function normalized(value: string | undefined): string {
  return (value ?? "").trim().toLowerCase();
}

function includesUserCaseInsensitive(values: string[] | undefined, user: string): boolean {
  if (!values) return false;
  const target = normalized(user);
  return values.some((entry) => normalized(entry) === target);
}

function removeUserCaseInsensitive(values: string[] | undefined, user: string): string[] {
  if (!values) return [];
  const target = normalized(user);
  return values.filter((entry) => normalized(entry) !== target);
}

function stringList(values: string[]) {
  return { L: values.map((value) => ({ S: value })) };
}

async function loadCourseTime(
  tenantId: string,
  coursesTable: string,
  courseId: number,
): Promise<string | null> {
  const response = await client.send(
    new GetItemCommand({
      TableName: coursesTable,
      Key: { tenantId: { S: tenantId }, courseId: { S: String(courseId) } },
      ConsistentRead: true,
    }),
  );
  if (!response.Item) return null;
  return response.Item.time?.S ?? "";
}

/** Ersatzanspruch erlischt, sobald die Person wirklich zurück auf dem Termin ist. */
async function clearOriginSwapsAfterReturn(params: {
  tenantId: string;
  swapsTable: string;
  overridesTable: string;
  coursesTable: string;
  participantId: string;
  courseId: number;
  date: string;
}): Promise<void> {
  const userSwapsData = await client.send(
    new QueryCommand({
      TableName: params.swapsTable,
      KeyConditionExpression: "tenantId = :tid AND begins_with(#sk, :prefix)",
      ExpressionAttributeNames: { "#sk": "user_swapId" },
      ExpressionAttributeValues: {
        ":tid": { S: params.tenantId },
        ":prefix": { S: `${params.participantId}#` },
      },
      ConsistentRead: true,
    }),
  );
  const originSwaps = (userSwapsData.Items || [])
    .map((item) => dynamoItemToSwap(item))
    .filter(
      (swap): swap is Swap =>
        swap != null &&
        swap.fromCourseId === params.courseId &&
        swap.fromDate === params.date,
    );
  if (originSwaps.length === 0) return;

  const swapsToClear: Swap[] = [];
  for (const swap of originSwaps) {
    if (swap.status === "active") {
      const targetTime = await loadCourseTime(params.tenantId, params.coursesTable, swap.toCourseId);
      // Fail closed: ohne Kurszeit das vergangene Ziel nicht umschreiben (#479).
      if (targetTime == null || isOccurrenceInPast(swap.toDate, targetTime)) {
        continue;
      }
    }
    swapsToClear.push(swap);
  }
  if (swapsToClear.length === 0) return;

  for (const swap of swapsToClear) {
    const swapId = `${swap.fromDate}_${swap.fromCourseId}_${swap.toDate}_${swap.toCourseId}`;
    await client.send(
      new DeleteItemCommand({
        TableName: params.swapsTable,
        Key: {
          tenantId: { S: params.tenantId },
          user_swapId: { S: `${params.participantId}#${swapId}` },
        },
      }),
    );
  }

  const overridesData = await client.send(
    new QueryCommand({
      TableName: params.overridesTable,
      KeyConditionExpression: "tenantId = :tid",
      ExpressionAttributeValues: { ":tid": { S: params.tenantId } },
      ConsistentRead: true,
    }),
  );
  for (const item of overridesData.Items || []) {
    const override = mapOverrideItem(item);
    const affected = swapsToClear.filter(
      (swap) => swap.toCourseId === override.courseId && swap.toDate === override.date,
    );
    if (affected.length === 0) continue;
    const hadActive = affected.some((swap) => swap.status === "active");
    const nextWaitlist = removeUserCaseInsensitive(override.waitlist, params.participantId);
    const nextSwapped = hadActive
      ? removeUserCaseInsensitive(override.swapped, params.participantId)
      : (override.swapped ?? []);
    const nextShortNotice = hadActive
      ? removeUserCaseInsensitive(override.shortNoticeCancellations, params.participantId)
      : (override.shortNoticeCancellations ?? []);
    await client.send(
      new UpdateItemCommand({
        TableName: params.overridesTable,
        Key: {
          tenantId: { S: params.tenantId },
          courseId_date: { S: `${override.courseId}_${override.date}` },
        },
        UpdateExpression:
          "SET #waitlist = :waitlist, #swapped = :swapped, #shortNotice = :shortNotice",
        ExpressionAttributeNames: {
          "#waitlist": "waitlist",
          "#swapped": "swapped",
          "#shortNotice": "shortNoticeCancellations",
        },
        ExpressionAttributeValues: {
          ":waitlist": stringList(nextWaitlist),
          ":swapped": stringList(nextSwapped),
          ":shortNotice": stringList(nextShortNotice),
        },
      }),
    );
  }
}

export const handler = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  const coursesTable = process.env.COURSES_TABLE;
  const overridesTable = process.env.OVERRIDES_TABLE;
  const swapsTable = process.env.SWAPS_TABLE;
  const membershipsTable = process.env.MEMBERSHIPS_TABLE;
  const tenantsTable = process.env.TENANTS_TABLE;
  const enrollmentsTable = process.env.COURSE_ENROLLMENTS_TABLE;

  if (!coursesTable || !overridesTable || !swapsTable || !membershipsTable || !tenantsTable) {
    return {
      statusCode: 500,
      body: JSON.stringify({ error: "Required env vars are missing for promoteWaitlist" }),
    };
  }

  const rawCourseId = event.pathParameters?.courseId?.trim();
  const date = event.pathParameters?.date?.trim();
  if (!rawCourseId || !date) {
    return { statusCode: 400, body: JSON.stringify({ error: "Missing courseId or date in path" }) };
  }

  const { tenantId, userId: actorUserId } = getTenantContext(event);
  if (!actorUserId) {
    return { statusCode: 403, body: JSON.stringify({ error: "Forbidden" }) };
  }

  const body = parseBody(event);
  const participantId =
    typeof body.participantId === "string" ? body.participantId.trim() : "";
  if (!participantId) {
    return {
      statusCode: 400,
      body: JSON.stringify({ error: "participantId is required" }),
    };
  }

  try {
    const membershipResp = await client.send(
      new GetItemCommand({
        TableName: membershipsTable,
        Key: {
          tenantId: { S: tenantId },
          userId: { S: actorUserId },
        },
        ConsistentRead: true,
      }),
    );
    const actorRole = membershipResp.Item?.role?.S;
    if (actorRole !== "admin" && actorRole !== "instructor") {
      return { statusCode: 403, body: JSON.stringify({ error: "Forbidden" }) };
    }

    const tenantSettings = await loadTenantSettings(client, tenantsTable, tenantId);
    const membership: UserTenantMembership = {
      tenantId,
      userId: actorUserId,
      role: actorRole,
    };
    if (!canManageParticipants(membership, tenantSettings)) {
      return { statusCode: 403, body: JSON.stringify({ error: "Forbidden" }) };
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
    const courseId = Number(resolvedPath.legacyCourseId);

    const courseResp = await client.send(
      new GetItemCommand({
        TableName: coursesTable,
        Key: {
          tenantId: { S: tenantId },
          courseId: { S: resolvedPath.legacyCourseId },
        },
        ConsistentRead: true,
      }),
    );
    if (!courseResp.Item) {
      return { statusCode: 404, body: JSON.stringify({ error: "Course not found" }) };
    }
    const targetCourse: Course = {
      id: courseId,
      name: courseResp.Item.name?.S ?? `Kurs ${courseId}`,
      weekday: courseResp.Item.weekday?.S ?? "",
      time: courseResp.Item.time?.S ?? "",
      capacity: Number(courseResp.Item.capacity?.N ?? 0),
      overbookLimit: courseResp.Item.overbookLimit?.N
        ? Number(courseResp.Item.overbookLimit.N)
        : 0,
      participants: courseResp.Item.participants?.L
        ? courseResp.Item.participants.L.map((p) => p.S ?? "").filter(Boolean)
        : [],
      dates: courseResp.Item.dates?.L
        ? courseResp.Item.dates.L.map((d) => d.S ?? "").filter(Boolean)
        : [],
    };
    const capacityFields = courseCapacityFromDynamoItem(courseResp.Item);
    const courseTime = targetCourse.time;

    const overrideResp = await client.send(
      new GetItemCommand({
        TableName: overridesTable,
        Key: {
          tenantId: { S: tenantId },
          courseId_date: { S: `${courseId}_${date}` },
        },
        ConsistentRead: true,
      }),
    );
    if (!overrideResp.Item) {
      return {
        statusCode: 404,
        body: JSON.stringify({ error: "Kein Override mit Warteliste für diesen Termin." }),
      };
    }
    const targetOverride = mapOverrideItem(overrideResp.Item);
    targetOverride.courseId = courseId;
    targetOverride.date = date;

    if (!includesUserCaseInsensitive(targetOverride.waitlist, participantId)) {
      return {
        statusCode: 400,
        body: JSON.stringify({
          error: "Die Person steht nicht auf der Warteliste dieses Termins.",
        }),
      };
    }

    const isReturnRequest = isCancellationReturnRequest(
      participantId,
      targetOverride.cancelledParticipants,
      targetOverride.waitlist,
    );

    let correspondingSwap: Swap | undefined;
    let pendingSwaps: Swap[] = [];
    if (!isReturnRequest) {
      const pendingSwapsData = await client.send(
        new QueryCommand({
          TableName: swapsTable,
          KeyConditionExpression: "tenantId = :tid",
          FilterExpression: "#s = :s",
          ExpressionAttributeNames: { "#s": "status" },
          ExpressionAttributeValues: { ":tid": { S: tenantId }, ":s": { S: "pending" } },
          ConsistentRead: true,
        }),
      );
      pendingSwaps = (pendingSwapsData.Items || [])
        .map((item) => dynamoItemToSwap(item))
        .filter((swap): swap is Swap => swap != null);

      correspondingSwap = pendingSwaps.find(
        (s) =>
          normalized(s.participantId) === normalized(participantId) &&
          s.toCourseId === courseId &&
          s.toDate === date,
      );
      if (!correspondingSwap) {
        return {
          statusCode: 400,
          body: JSON.stringify({
            error: "Kein offener Tausch (pending) für diese Wartelisten-Person gefunden.",
          }),
        };
      }
    }

    const allEnrollments: CourseEnrollment[] = enrollmentsTable
      ? await queryCourseEnrollments({
          client,
          tableName: enrollmentsTable,
          tenantId,
        })
      : [];

    const participantCount = resolveEffectiveTermOccupancy(
      targetCourse,
      targetOverride,
      allEnrollments,
      date,
    ).participants.length;
    const guestCount = targetOverride.anonymousTrialCount ?? 0;

    // Staff-Promote: Belegung nach Übernahme = +1 benannte Person
    const gate = gateStaffOccupancy({
      participantCount: participantCount + 1,
      course: capacityFields,
      guestCount,
      tenantSettings,
      confirmExceedMaxCapacity: body.confirmExceedMaxCapacity === true,
    });
    if (!gate.ok) {
      return { statusCode: gate.statusCode, body: JSON.stringify(gate.body) };
    }

    const inCutoff = isSwapTargetInCutoffWindow(date, courseTime, tenantSettings);
    if (inCutoff && body.acknowledgeCutoff !== true) {
      return {
        statusCode: 409,
        body: JSON.stringify({
          error: "Dieser Termin liegt kurz vor Kursbeginn (Absagefrist).",
          code: "cutoff_needs_ack",
        }),
      };
    }

    if (isReturnRequest) {
      const blockedByActiveOriginSwap = await userHasActiveSwapFromOrigin({
        client,
        swapsTable,
        tenantId,
        user: participantId,
        courseId,
        date,
      });
      if (blockedByActiveOriginSwap) {
        return {
          statusCode: 400,
          body: JSON.stringify({ error: ACTIVE_ORIGIN_SWAP_BLOCKS_RETURN_REQUEST }),
        };
      }
      const stem = resolveStemForDate(targetCourse, allEnrollments, date);
      const onStem =
        listIncludesAnyUserRef(stem, [participantId]) ||
        listIncludesAnyUserRef(targetCourse.participants, [participantId]);
      const nextLists = listsAfterReturnReinstatement({
        user: participantId,
        cancelledParticipants: targetOverride.cancelledParticipants,
        waitlist: targetOverride.waitlist,
        swapped: targetOverride.swapped,
        onStem,
      });
      const storedWaitlist = targetOverride.waitlist ?? [];
      const storedCancelled = targetOverride.cancelledParticipants ?? [];
      const storedSwapped = targetOverride.swapped ?? [];
      const expectedGuests = targetOverride.anonymousTrialCount ?? 0;
      try {
        await client.send(
          new UpdateItemCommand({
            TableName: overridesTable,
            Key: {
              tenantId: { S: tenantId },
              courseId_date: { S: `${courseId}_${date}` },
            },
            UpdateExpression:
              "SET #participants = :participants, #cancelledParticipants = :cancelledParticipants, #swapped = :swapped, #waitlist = :waitlist",
            ConditionExpression:
              "((:wlSize = :zero AND attribute_not_exists(#waitlist)) OR size(#waitlist) = :wlSize) AND ((:swSize = :zero AND attribute_not_exists(#swapped)) OR size(#swapped) = :swSize) AND ((:cancelSize = :zero AND attribute_not_exists(#cancelledParticipants)) OR size(#cancelledParticipants) = :cancelSize) AND ((:guestN = :zero AND attribute_not_exists(#guests)) OR #guests = :guestN)",
            ExpressionAttributeNames: {
              "#participants": "participants",
              "#cancelledParticipants": "cancelledParticipants",
              "#swapped": "swapped",
              "#waitlist": "waitlist",
              "#guests": "anonymousTrialCount",
            },
            ExpressionAttributeValues: {
              ":participants": { L: [] },
              ":cancelledParticipants": stringList(nextLists.cancelledParticipants),
              ":swapped": stringList(nextLists.swapped),
              ":waitlist": stringList(nextLists.waitlist),
              ":wlSize": { N: String(storedWaitlist.length) },
              ":swSize": { N: String(storedSwapped.length) },
              ":cancelSize": { N: String(storedCancelled.length) },
              ":guestN": { N: String(expectedGuests) },
              ":zero": { N: "0" },
            },
          }),
        );
      } catch (reinstateErr) {
        const name =
          reinstateErr && typeof reinstateErr === "object" && "name" in reinstateErr
            ? String((reinstateErr as { name: string }).name)
            : "";
        if (name === "ConditionalCheckFailedException") {
          return {
            statusCode: 409,
            body: JSON.stringify({
              error: "Wartelisten-Übernahme kollidierte mit einer parallelen Änderung.",
              code: "promote_conflict",
            }),
          };
        }
        throw reinstateErr;
      }

      const canonical =
        storedWaitlist.find((entry) => normalized(entry) === normalized(participantId)) ??
        participantId;
      await clearOriginSwapsAfterReturn({
        tenantId,
        swapsTable,
        overridesTable,
        coursesTable,
        participantId: canonical,
        courseId,
        date,
      });
      try {
        await notifyParticipantAbsenceWithdrawn(client, {
          tenantId,
          userId: canonical,
          courseName: targetCourse.name,
          dateIso: date,
          time: courseTime,
          participantsTable: process.env.PARTICIPANTS_TABLE,
          sesSourceEmail: process.env.SES_SOURCE_EMAIL,
          baseUrl: resolveAppBaseUrlForTenant(tenantId) || undefined,
        });
      } catch (mailErr) {
        console.warn("promoteWaitlist return reinstatement mail failed", mailErr);
      }
    } else if (correspondingSwap) {
    const coursesData = await client.send(
      new QueryCommand({
        TableName: coursesTable,
        KeyConditionExpression: "tenantId = :tid",
        ExpressionAttributeValues: { ":tid": { S: tenantId } },
        ConsistentRead: true,
      }),
    );
    const courses: Course[] = (coursesData.Items || []).map((item) => ({
      id: Number(item.id?.N ?? item.courseId?.S ?? 0),
      name: item.name?.S ?? "",
      weekday: item.weekday?.S ?? "",
      time: item.time?.S ?? "",
      capacity: Number(item.capacity?.N ?? 0),
      overbookLimit: item.overbookLimit?.N ? Number(item.overbookLimit.N) : 0,
      participants: item.participants?.L
        ? item.participants.L.map((p) => p.S ?? "").filter(Boolean)
        : [],
      dates: item.dates?.L ? item.dates.L.map((d) => d.S ?? "").filter(Boolean) : [],
    }));

    const overridesData = await client.send(
      new QueryCommand({
        TableName: overridesTable,
        KeyConditionExpression: "tenantId = :tid",
        ExpressionAttributeValues: { ":tid": { S: tenantId } },
        ConsistentRead: true,
      }),
    );
    const allOverrides: CourseDateOverride[] = (overridesData.Items || []).map((item) =>
      mapOverrideItem(item),
    );

    try {
      await activatePendingWaitlistSwap({
        client,
        tenantId,
        actorUserId,
        correspondingSwap,
        targetOverride,
        targetCourse,
        allOverrides,
        courses,
        allEnrollments,
        pendingSwaps,
      });
    } catch (activateErr) {
      if (activateErr instanceof WaitlistPromotionConflictError) {
        return {
          statusCode: 409,
          body: JSON.stringify({
            error: activateErr.message,
            code: "promote_conflict",
          }),
        };
      }
      throw activateErr;
    }
    }

    // #459: Nach Staff-Übernahme Promotion-Pass (freier Ursprung / weitere WL).
    // Fehler hier darf die bereits gelungene Übernahme nicht verwerfen.
    let updatedSwaps: Swap[];
    let updatedOverrides: CourseDateOverride[];
    let promotionsRun = false;
    let promotionsPromoted = 0;
    try {
      const promo = await runWaitlistPromotionsForTenant({ tenantId });
      updatedSwaps = promo.swaps;
      updatedOverrides = promo.overrides;
      promotionsRun = true;
      promotionsPromoted = promo.promoted;
    } catch (promoErr) {
      console.warn("promoteWaitlist: processPromotions after activate failed", promoErr);
      // Activate ist committed — immer 200; Re-Query nur Best Effort (Bugbot High #459).
      try {
        const updatedSwapsData = await client.send(
          new QueryCommand({
            TableName: swapsTable,
            KeyConditionExpression: "tenantId = :tid",
            ExpressionAttributeValues: { ":tid": { S: tenantId } },
            ConsistentRead: true,
          }),
        );
        updatedSwaps = (updatedSwapsData.Items || [])
          .map((item) => dynamoItemToSwap(item))
          .filter((swap): swap is Swap => swap != null);

        const updatedOverridesData = await client.send(
          new QueryCommand({
            TableName: overridesTable,
            KeyConditionExpression: "tenantId = :tid",
            ExpressionAttributeValues: { ":tid": { S: tenantId } },
            ConsistentRead: true,
          }),
        );
        updatedOverrides = (updatedOverridesData.Items || []).map((item) =>
          mapOverrideItem(item),
        );
      } catch (reloadErr) {
        console.warn("promoteWaitlist: post-activate reload failed", reloadErr);
        updatedSwaps = [];
        updatedOverrides = [];
      }
    }

    // Nach Confirm bleibt evaluation.status "needs_confirm"; Flag = Soft-Exceed genutzt.
    const exceededMaxCapacity = gate.evaluation.status === "needs_confirm";

    return {
      statusCode: 200,
      body: JSON.stringify({
        message: "Wartelisten-Person übernommen",
        promotedParticipantId: correspondingSwap?.participantId ?? participantId,
        promotedBy: actorUserId,
        acknowledgedCutoff: inCutoff,
        exceededMaxCapacity,
        promotionsRun,
        promotionsPromoted,
        swaps: updatedSwaps,
        overrides: updatedOverrides,
      }),
    };
  } catch (err) {
    console.error("promoteWaitlist failed", err);
    return {
      statusCode: 500,
      body: JSON.stringify({ error: "Internal server error" }),
    };
  }
};
